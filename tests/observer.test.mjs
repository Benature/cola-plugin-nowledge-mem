import assert from "node:assert/strict";
import test from "node:test";
import { HttpError } from "../dist/client.js";
import { buildMemoryContextBlock, ConversationObserver } from "../dist/observer.js";
import { stableThreadId } from "../dist/utils.js";

function settings(overrides = {}) {
  return {
    apiUrl: "http://127.0.0.1:14242",
    apiKey: "",
    space: "",
    spaceTemplate: "",
    recallPolicy: "balanced_thread_once",
    autoCapture: true,
    maxRecallResults: 5,
    ...overrides,
  };
}

test("stableThreadId derives cola-prefixed IDs", () => {
  const first = stableThreadId(["desktop", "abc"]);
  const second = stableThreadId(["desktop", "abc"]);

  assert.equal(first, second);
  assert.match(first, /^cola-[a-f0-9]{12}$/);
});

test("observer creates thread on first flush after append 404, then appends deltas", async () => {
  const calls = [];
  const client = {
    appendThread: async (id, messages) => {
      calls.push({ op: "append", id, messages });
      if (calls.length === 1) throw new HttpError("HTTP 404: not found", 404);
      return {};
    },
    createThread: async (title, content, messages, source, id) => {
      calls.push({ op: "create", title, content, messages, source, id });
      return {};
    },
    readWorkingMemory: async () => ({ available: false, content: "" }),
    search: async () => [],
  };
  const observer = new ConversationObserver(client, settings({ recallPolicy: "off" }), console);

  await observer.handleMessageEvent({ sessionId: "s1", message: { role: "user", content: "hello" } });
  await observer.handleMessageEvent({ sessionId: "s1", message: { role: "assistant", content: "hi" } });
  await observer.flushSession("s1");
  await observer.handleMessageEvent({ sessionId: "s1", message: { role: "user", content: "again" } });
  await observer.handleMessageEvent({ sessionId: "s1", message: { role: "assistant", content: "done" } });
  await observer.flushSession("s1");
  await observer.dispose();

  assert.equal(calls[0].op, "append");
  assert.equal(calls[1].op, "create");
  assert.equal(calls[1].source, "cola");
  assert.equal(calls[2].op, "append");
  assert.equal(calls[2].messages.length, 2);
});

test("observer captures SDK assistant message stream", async () => {
  const calls = [];
  const client = {
    appendThread: async (id, messages) => {
      calls.push({ op: "append", id, messages });
      throw new HttpError("HTTP 404: not found", 404);
    },
    createThread: async (title, content, messages, source, id) => {
      calls.push({ op: "create", title, content, messages, source, id });
      return {};
    },
    readWorkingMemory: async () => ({ available: false, content: "" }),
    search: async () => [],
  };
  const observer = new ConversationObserver(client, settings({ recallPolicy: "off" }), console);

  await observer.handleMessageEvent({ sessionId: "s-sdk", message: { role: "user", content: "hello from user" } });
  await observer.handleAssistantMessageStart({ type: "message:start", sessionId: "s-sdk", origin: { kind: "desktop" } });
  await observer.handleAssistantMessageUpdate({ type: "message:update", sessionId: "s-sdk", origin: { kind: "desktop" }, deltaText: "hel" });
  await observer.handleAssistantMessageUpdate({ type: "message:update", sessionId: "s-sdk", origin: { kind: "desktop" }, deltaText: "lo" });
  await observer.handleAssistantMessageEnd({ type: "message:end", sessionId: "s-sdk", origin: { kind: "desktop" }, text: "hello" });
  await observer.flushSession("s-sdk");
  await observer.dispose();

  const createCall = calls.find((call) => call.op === "create");
  assert.ok(createCall);
  assert.deepEqual(createCall.messages.map((message) => message.role), ["user", "assistant"]);
  assert.equal(createCall.messages[1].content, "hello");
});

test("recall injects into mutable payload once per thread", async () => {
  const client = {
    appendThread: async () => ({}),
    createThread: async () => ({}),
    readWorkingMemory: async () => ({ available: true, content: "Focus: Cola plugin" }),
    search: async () => [{ id: "mem-1", title: "Decision", content: "Use HTTP", score: 0.8 }],
  };
  const observer = new ConversationObserver(client, settings(), console);
  const event = { sessionId: "s1", message: { role: "user", content: "What did we decide about memory transport?" } };

  await observer.handleMessageEvent(event);
  await observer.handleMessageEvent({ sessionId: "s1", message: { role: "user", content: "Second eligible message" } });
  await observer.dispose();

  assert.match(event.message.content, /<nowledge_mem_context>/);
  assert.match(event.message.content, /Focus: Cola plugin/);
});

test("recall degrades when payload is not mutable", async () => {
  const client = {
    appendThread: async () => ({}),
    createThread: async () => ({}),
    readWorkingMemory: async () => ({ available: true, content: "Focus" }),
    search: async () => [{ id: "mem-1", title: "Hit", content: "Content", score: 0.8 }],
  };
  const logs = [];
  const observer = new ConversationObserver(client, settings(), { info: (message) => logs.push(message) });
  const frozenMessage = Object.freeze({ role: "user", content: "Recall should not mutate this" });

  await observer.handleMessageEvent({ sessionId: "s1", message: frozenMessage });
  await observer.dispose();

  assert.ok(logs.some((line) => String(line).includes("not mutable")));
});

test("context block is empty without working memory or memories", () => {
  assert.equal(buildMemoryContextBlock({ available: false, content: "" }, []), "");
});

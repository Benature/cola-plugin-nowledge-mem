import type { NowledgeMemClient } from "./client.js";
import type { Logger, PluginSettings, ThreadMessage } from "./types.js";
import {
  escapeForInline,
  extractText,
  normalizeItems,
  stableThreadId,
} from "./utils.js";

type Disposable = { dispose?: () => void } | (() => void);

type RuntimeEvents = {
  on?: (eventName: string, handler: (event: unknown) => void | Promise<void>, options?: unknown) => Disposable | void;
};

export type ObserverRuntime = {
  events?: RuntimeEvents;
  logger?: Logger;
};

export type MessageEvent = {
  sessionKey: string;
  sessionId: unknown;
  role: "user" | "assistant" | "system";
  content: string;
  setContent?: (next: string) => boolean;
};

type ThreadBuffer = {
  title: string;
  messages: ThreadMessage[];
  savedCount: number;
  nowledgeThreadId: string;
  flushing: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};

export class ConversationObserver {
  private readonly buffers = new Map<string, ThreadBuffer>();
  private readonly assistantStreams = new Map<string, string>();
  private readonly recalledSessions = new Set<string>();
  private readonly disposables: Disposable[] = [];

  constructor(
    private readonly client: NowledgeMemClient,
    private readonly settings: PluginSettings,
    private readonly logger: Logger = console,
  ) {}

  start(runtime: ObserverRuntime): Disposable {
    const events = runtime.events;
    const register = (name: string, handler: (event: unknown) => void | Promise<void>) => {
      if (!events?.on) return;
      try {
        const disposable = events.on(name, handler, { scope: "all" });
        if (disposable) this.disposables.push(disposable);
      } catch (error) {
        this.logger.warn?.(
          `nowledge-mem: failed to subscribe ${name}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    };

    // Current Cola SDK emits assistant messages as a stream:
    // message:start -> message:update(deltaText)* -> message:end(text).
    register("message:start", (event) => this.handleAssistantMessageStart(event));
    register("message:update", (event) => this.handleAssistantMessageUpdate(event));
    register("message:end", (event) => this.handleAssistantMessageEnd(event));
    register("turn:end", (event) => this.handleTurnEnd(event));

    // Keep legacy/tolerant subscriptions for older runtimes and tests that provide
    // complete message payloads. Unsupported names are ignored by runtimes that
    // validate event names, and failures are logged at warn level above.
    register("message:*", (event) => this.handleMessageEvent(event));
    register("message", (event) => this.handleMessageEvent(event));
    register("message:create", (event) => this.handleMessageEvent(event));
    register("message:created", (event) => this.handleMessageEvent(event));

    return {
      dispose: () => this.dispose(),
    };
  }

  async dispose(): Promise<void> {
    for (const disposable of this.disposables.splice(0)) {
      try {
        if (typeof disposable === "function") {
          disposable();
        } else {
          disposable.dispose?.();
        }
      } catch {
        // Ignore teardown errors.
      }
    }
    const flushes: Promise<void>[] = [];
    for (const [sessionKey, buffer] of this.buffers) {
      if (buffer.timer) {
        clearTimeout(buffer.timer);
        buffer.timer = null;
      }
      if (this.settings.autoCapture && buffer.messages.length > buffer.savedCount) {
        flushes.push(this.flushSession(sessionKey));
      }
    }
    await Promise.allSettled(flushes);
  }

  normalizeMessageEvent(event: unknown): MessageEvent | null {
    const record = asRecord(event);
    const message = asRecord(record.message || record.payload || record.data || event);
    const role = normalizeRole(message.role ?? record.role ?? message.authorRole ?? record.authorRole);
    if (!role) return null;

    const content =
      extractText(message.content) ||
      extractText(message.text) ||
      extractText(message.markdown) ||
      extractText(record.content) ||
      extractText(record.text);
    if (!content.trim()) return null;

    const sessionId =
      record.sessionId ??
      message.sessionId ??
      record.conversationId ??
      message.conversationId ??
      record.threadId ??
      message.threadId ??
      record.origin ??
      "default";
    const sessionKey = typeof sessionId === "string" ? sessionId : JSON.stringify(sessionId);

    return {
      sessionKey,
      sessionId,
      role,
      content,
      setContent: buildContentSetter(event, record, message),
    };
  }

  async handleMessageEvent(event: unknown): Promise<void> {
    const normalized = this.normalizeMessageEvent(event);
    if (!normalized) return;

    if (this.settings.autoCapture) {
      const buffer = this.ensureBuffer(normalized.sessionKey, normalized.sessionId);
      buffer.messages.push({ role: normalized.role, content: normalized.content });
      if (normalized.role === "assistant") this.resetIdleTimer(normalized.sessionKey);
    }

    if (normalized.role === "user") {
      await this.maybeInjectRecall(normalized);
    }
  }

  async handleAssistantMessageStart(event: unknown): Promise<void> {
    const sessionId = resolveSessionId(event);
    if (sessionId === undefined) return;
    this.assistantStreams.set(sessionKeyFromSessionId(sessionId), "");
  }

  async handleAssistantMessageUpdate(event: unknown): Promise<void> {
    const record = asRecord(event);
    const sessionId = resolveSessionId(event);
    if (sessionId === undefined) return;
    const deltaText = extractText(record.deltaText);
    if (!deltaText) return;
    const sessionKey = sessionKeyFromSessionId(sessionId);
    this.assistantStreams.set(sessionKey, `${this.assistantStreams.get(sessionKey) ?? ""}${deltaText}`);
  }

  async handleAssistantMessageEnd(event: unknown): Promise<void> {
    const record = asRecord(event);
    const sessionId = resolveSessionId(event);
    if (sessionId === undefined) return;
    const sessionKey = sessionKeyFromSessionId(sessionId);
    const text = extractText(record.text) || this.assistantStreams.get(sessionKey) || "";
    this.assistantStreams.delete(sessionKey);
    if (!text.trim()) return;

    if (this.settings.autoCapture) {
      const buffer = this.ensureBuffer(sessionKey, sessionId);
      buffer.messages.push({ role: "assistant", content: text });
      this.resetIdleTimer(sessionKey);
    }
  }

  async handleTurnEnd(event: unknown): Promise<void> {
    const sessionId = resolveSessionId(event);
    if (sessionId === undefined) {
      const flushes = Array.from(this.buffers.keys()).map((key) => this.flushSession(key));
      await Promise.allSettled(flushes);
      return;
    }
    const key = sessionKeyFromSessionId(sessionId);
    await this.flushSession(key);
  }

  async flushSession(sessionKey: string): Promise<void> {
    const buffer = this.buffers.get(sessionKey);
    if (!buffer || buffer.messages.length < 2) return;
    if (buffer.messages.length <= buffer.savedCount) return;
    if (buffer.flushing) return;
    buffer.flushing = true;
    if (buffer.timer) {
      clearTimeout(buffer.timer);
      buffer.timer = null;
    }

    const snapshotCount = buffer.messages.length;
    try {
      if (buffer.savedCount > 0) {
        await this.client.appendThread(buffer.nowledgeThreadId, buffer.messages.slice(buffer.savedCount, snapshotCount));
      } else {
        const messages = buffer.messages.slice(0, snapshotCount);
        try {
          await this.client.appendThread(buffer.nowledgeThreadId, messages);
        } catch (error) {
          const notFound =
            error &&
            typeof error === "object" &&
            "status" in error &&
            Number((error as { status?: unknown }).status) === 404;
          if (!notFound && !/not found/i.test(error instanceof Error ? error.message : String(error))) {
            throw error;
          }
          await this.client.createThread(buffer.title, summarizeMessages(messages), messages, "cola", buffer.nowledgeThreadId);
        }
      }
      buffer.savedCount = snapshotCount;
    } catch (error) {
      this.logger.error?.(
        `nowledge-mem: thread sync failed for ${sessionKey}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      buffer.flushing = false;
    }
  }

  private async maybeInjectRecall(event: MessageEvent): Promise<void> {
    const policy = this.settings.recallPolicy;
    if (policy === "off" || policy === "strict_tools") return;
    if (event.content.trim().length < 8) return;
    if (policy === "balanced_thread_once" && this.recalledSessions.has(event.sessionKey)) return;

    try {
      const [workingMemory, searchResult] = await Promise.all([
        this.client.readWorkingMemory().catch(() => ({ available: false, content: "" })),
        this.client.search(event.content, this.settings.maxRecallResults).catch(() => []),
      ]);
      const contextBlock = buildMemoryContextBlock(workingMemory, searchResult);
      if (!contextBlock) return;
      if (!event.setContent?.(`${contextBlock}\n\n${event.content}`)) {
        this.logger.info?.("nowledge-mem: Cola message payload was not mutable; recall injection skipped");
        return;
      }
      if (policy === "balanced_thread_once") {
        this.recalledSessions.add(event.sessionKey);
      }
    } catch (error) {
      this.logger.error?.(
        `nowledge-mem: recall injection failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private ensureBuffer(sessionKey: string, sessionId: unknown): ThreadBuffer {
    let buffer = this.buffers.get(sessionKey);
    if (buffer) return buffer;
    buffer = {
      title: `Cola Session ${new Date().toISOString().slice(0, 10)}`,
      messages: [],
      savedCount: 0,
      nowledgeThreadId: stableThreadId(sessionId),
      flushing: false,
      timer: null,
    };
    this.buffers.set(sessionKey, buffer);
    return buffer;
  }

  private resetIdleTimer(sessionKey: string): void {
    const buffer = this.buffers.get(sessionKey);
    if (!buffer) return;
    if (buffer.timer) clearTimeout(buffer.timer);
    buffer.timer = setTimeout(() => {
      buffer.timer = null;
      void this.flushSession(sessionKey);
    }, 7_000);
  }
}

export function buildMemoryContextBlock(workingMemory: unknown, results: unknown[]): string {
  const sections: string[] = [];
  const wm = asRecord(workingMemory);
  if (wm.available && typeof wm.content === "string" && wm.content.trim()) {
    sections.push(`## Working Memory\n${wm.content.trim()}`);
  }
  const memories = results.length > 0 ? results : normalizeItems(results, ["memories", "results"]);
  if (memories.length > 0) {
    const lines = memories.slice(0, 8).map((item, index) => {
      const record = asRecord(item);
      const title = String(record.title || record.id || `Memory ${index + 1}`);
      const content = escapeForInline(String(record.content || record.text || ""), 260);
      const sourceThreadId = record.sourceThreadId ? ` sourceThreadId=${record.sourceThreadId}` : "";
      return `${index + 1}. ${title}${sourceThreadId}\n${content}`;
    });
    sections.push(`## Relevant Nowledge Mem\n${lines.join("\n")}`);
  }
  if (sections.length === 0) return "";
  return [
    "<nowledge_mem_context>",
    ...sections,
    "Use this context when relevant. Keep following the user's current instruction.",
    "</nowledge_mem_context>",
  ].join("\n");
}

function summarizeMessages(messages: ThreadMessage[]): string {
  return messages
    .slice(-8)
    .map((message) => `[${message.role}] ${escapeForInline(message.content, 280)}`)
    .join("\n")
    .slice(0, 1200);
}

function normalizeRole(input: unknown): "user" | "assistant" | "system" | null {
  if (input === "user" || input === "assistant" || input === "system") return input;
  if (input === "ai" || input === "agent" || input === "model") return "assistant";
  if (input === "human") return "user";
  return null;
}

function buildContentSetter(
  original: unknown,
  record: Record<string, unknown>,
  message: Record<string, unknown>,
): ((next: string) => boolean) | undefined {
  const candidates = [message, record];
  for (const candidate of candidates) {
    if (typeof candidate.content === "string") {
      return (next: string) => {
        try {
          candidate.content = next;
          return candidate.content === next;
        } catch {
          return false;
        }
      };
    }
    if (typeof candidate.text === "string") {
      return (next: string) => {
        try {
          candidate.text = next;
          return candidate.text === next;
        } catch {
          return false;
        }
      };
    }
  }
  if (original && typeof original === "object" && "setContent" in original) {
    const setter = (original as { setContent?: unknown }).setContent;
    if (typeof setter === "function") {
      return (next: string) => {
        setter(next);
        return true;
      };
    }
  }
  return undefined;
}

function resolveSessionId(event: unknown): unknown {
  const record = asRecord(event);
  const message = asRecord(record.message || record.payload || record.data);
  return record.sessionId ?? message.sessionId ?? record.conversationId ?? message.conversationId ?? record.threadId ?? message.threadId;
}

function sessionKeyFromSessionId(sessionId: unknown): string {
  return typeof sessionId === "string" ? sessionId : JSON.stringify(sessionId);
}

function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" ? (input as Record<string, unknown>) : {};
}

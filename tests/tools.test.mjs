import assert from "node:assert/strict";
import test from "node:test";
import { NowledgeMemClient } from "../dist/client.js";
import { buildTools } from "../dist/tools.js";
import { createFetchMock, createJsonResponse } from "./helpers.mjs";

function makeEnv(fetchImpl) {
  const settings = {
    apiUrl: "http://127.0.0.1:14242",
    apiKey: "",
    space: "",
    spaceTemplate: "",
    recallPolicy: "balanced_thread_once",
    autoCapture: true,
    maxRecallResults: 5,
  };
  return {
    client: new NowledgeMemClient({ fetchImpl }),
    settings,
    ambientSpaceSource: "default",
  };
}

test("store tool validates required text", async () => {
  const fetchImpl = createFetchMock(() => createJsonResponse({}));
  const tool = buildTools(makeEnv(fetchImpl)).find((item) => item.name === "nowledge_mem_store");

  const result = await tool.execute({});

  assert.equal(result.ok, false);
  assert.equal(result.error.code, "validation_error");
});

test("store tool skips near-duplicate memory", async () => {
  const fetchImpl = createFetchMock(() =>
    createJsonResponse({
      memories: [{ id: "mem-1", title: "Existing", content: "Same", relevance_score: 0.95 }],
    }),
  );
  const tool = buildTools(makeEnv(fetchImpl)).find((item) => item.name === "nowledge_mem_store");

  const result = await tool.execute({ text: "Same", title: "Existing" });

  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
  assert.equal(result.existingId, "mem-1");
  assert.equal(fetchImpl.calls.length, 1);
});

test("tool errors are structured", async () => {
  const fetchImpl = createFetchMock(() => createJsonResponse({ detail: "nope" }, { status: 403 }));
  const tool = buildTools(makeEnv(fetchImpl)).find((item) => item.name === "nowledge_mem_search");

  const result = await tool.execute({ query: "x" });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, "permission_denied");
  assert.equal(result.error.operation, "memory_search");
});

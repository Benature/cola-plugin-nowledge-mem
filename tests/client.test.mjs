import assert from "node:assert/strict";
import test from "node:test";
import { NowledgeMemClient } from "../dist/client.js";
import { createFetchMock, createJsonResponse, parseJsonBody } from "./helpers.mjs";

test("HTTP client adds auth header, normalizes URL, and injects space into query", async () => {
  const fetchImpl = createFetchMock((url) => {
    assert.equal(url, "https://mem.example.com/memories/search?q=cola&limit=3&space_id=Research");
    return createJsonResponse({ memories: [] });
  });
  const client = new NowledgeMemClient({
    apiUrl: "https://mem.example.com/",
    apiKey: "secret",
    space: "Research",
    fetchImpl,
  });

  await client.searchMemory("cola", { limit: 3 });

  assert.equal(fetchImpl.calls[0].init.headers.Authorization, "Bearer secret");
});

test("HTTP client injects space into object request bodies", async () => {
  const fetchImpl = createFetchMock(() => createJsonResponse({ memory: { id: "mem-1" } }));
  const client = new NowledgeMemClient({
    space: "Ops",
    fetchImpl,
  });

  await client.createMemory({ content: "Ship it" });

  assert.deepEqual(parseJsonBody(fetchImpl.calls[0]), {
    content: "Ship it",
    space_id: "Ops",
  });
});

test("HTTP client preserves explicit space_id in request body", async () => {
  const fetchImpl = createFetchMock(() => createJsonResponse({ memory: { id: "mem-1" } }));
  const client = new NowledgeMemClient({
    space: "Ops",
    fetchImpl,
  });

  await client.createMemory({ content: "Ship it", space_id: "Other" });

  assert.deepEqual(parseJsonBody(fetchImpl.calls[0]), {
    content: "Ship it",
    space_id: "Other",
  });
});

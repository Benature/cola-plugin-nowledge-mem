import assert from "node:assert/strict";

export function createJsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status || 200,
    headers: { "content-type": "application/json" },
  });
}

export function createFetchMock(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    return handler(url, init, calls.length);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

export function parseJsonBody(call) {
  assert.equal(typeof call.init.body, "string");
  return JSON.parse(call.init.body);
}

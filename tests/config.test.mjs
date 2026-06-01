import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveSettings } from "../dist/index.js";

function withNmemConfig(body, fn) {
  const dir = mkdtempSync(join(tmpdir(), "cola-plugin-nmem-"));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(body), "utf8");
  const previous = process.env.NMEM_CONFIG;
  process.env.NMEM_CONFIG = path;
  try {
    return fn(path);
  } finally {
    if (previous === undefined) delete process.env.NMEM_CONFIG;
    else process.env.NMEM_CONFIG = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("resolveSettings falls back to nmem CLI config when Cola config is unset", () => {
  withNmemConfig({ apiUrl: "https://mem.example.com/", apiKey: "nmem_secret" }, () => {
    const { settings } = resolveSettings(undefined);

    assert.equal(settings.apiUrl, "https://mem.example.com");
    assert.equal(settings.apiKey, "nmem_secret");
  });
});

test("resolveSettings keeps explicit Cola config above nmem CLI config", () => {
  withNmemConfig({ apiUrl: "https://mem.example.com/", apiKey: "nmem_secret" }, () => {
    const { settings } = resolveSettings({ apiUrl: "https://cola.example.com/", apiKey: "cola_secret" });

    assert.equal(settings.apiUrl, "https://cola.example.com");
    assert.equal(settings.apiKey, "cola_secret");
  });
});

test("resolveSettings treats built-in default apiUrl as unset and still falls back", () => {
  withNmemConfig({ apiUrl: "https://mem.example.com/", apiKey: "nmem_secret" }, () => {
    const { settings } = resolveSettings({ apiUrl: "http://127.0.0.1:14242", apiKey: "" });

    assert.equal(settings.apiUrl, "https://mem.example.com");
    assert.equal(settings.apiKey, "nmem_secret");
  });
});

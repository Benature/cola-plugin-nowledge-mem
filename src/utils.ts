import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Logger, RecallPolicy } from "./types.js";

export const DEFAULT_API_URL = "http://127.0.0.1:14242";

export type NmemCliConfig = {
  apiUrl?: string;
  apiKey?: string;
};

export function readNmemCliConfig(logger?: Logger): NmemCliConfig {
  const userHome = process.env.HOME;
  const userName = process.env.USER || process.env.LOGNAME;
  const candidates = [
    process.env.NMEM_CONFIG,
    userHome ? join(userHome, ".nowledge-mem", "config.json") : undefined,
    join(homedir(), ".nowledge-mem", "config.json"),
    userName ? join("/Users", userName, ".nowledge-mem", "config.json") : undefined,
  ].filter((item): item is string => typeof item === "string" && item.trim().length > 0);

  for (const path of candidates) {
    try {
      if (!existsSync(path)) continue;
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      return {
        apiUrl:
          typeof parsed.apiUrl === "string"
            ? parsed.apiUrl
            : typeof parsed.api_url === "string"
              ? parsed.api_url
              : undefined,
        apiKey:
          typeof parsed.apiKey === "string"
            ? parsed.apiKey
            : typeof parsed.api_key === "string"
              ? parsed.api_key
              : undefined,
      };
    } catch (error) {
      logger?.warn?.(
        `nowledge-mem: could not read nmem CLI config at ${path}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  return {};
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function normalizeUrl(url?: string): string {
  const trimmed = url?.trim();
  if (!trimmed) return DEFAULT_API_URL;
  return trimmed.replace(/\/+$/, "");
}

export function normalizeSpaceRef(raw?: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/\s+/g, " ");
}

export function resolveSpaceTemplate(template: string, logger?: Logger): string {
  const raw = normalizeSpaceRef(template);
  if (!raw) return "";
  try {
    return raw.replace(/\$\{([^}]+)\}/g, (_, envVar: string) => {
      const value = process.env[envVar];
      if (typeof value !== "string" || !value.trim()) {
        throw new Error(`environment variable ${envVar} is not set`);
      }
      return value.trim();
    });
  } catch (error) {
    logger?.warn?.(
      `nowledge-mem: could not resolve space template: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return "";
  }
}

export function resolveAmbientSpace(
  configuredSpace: string,
  configuredTemplate: string,
  logger?: Logger,
): { space: string; source: "settings" | "settings:template" | "env" | "default" } {
  const normalizedSpace = normalizeSpaceRef(configuredSpace);
  if (normalizedSpace || configuredSpace.length > 0) {
    return { space: normalizedSpace, source: "settings" };
  }

  const templated = normalizeSpaceRef(resolveSpaceTemplate(configuredTemplate, logger));
  if (templated) return { space: templated, source: "settings:template" };

  const envSpace = normalizeSpaceRef(process.env.NMEM_SPACE || process.env.NMEM_SPACE_ID || "");
  if (envSpace) return { space: envSpace, source: "env" };

  return { space: "", source: "default" };
}

export function normalizeRecallPolicy(raw?: unknown): RecallPolicy {
  if (
    raw === "off" ||
    raw === "balanced_thread_once" ||
    raw === "balanced_every_message" ||
    raw === "strict_tools"
  ) {
    return raw;
  }
  return "balanced_thread_once";
}

export function stableThreadId(sessionId: unknown): string {
  const material = typeof sessionId === "string" ? sessionId : JSON.stringify(sessionId ?? "default");
  return `cola-${createHash("sha1").update(material).digest("hex").slice(0, 12)}`;
}

export function extractText(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const record = item as Record<string, unknown>;
          if (typeof record.text === "string") return record.text;
          if (typeof record.content === "string") return record.content;
          if (typeof record.message === "string") return record.message;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (typeof content === "object") {
    const record = content as Record<string, unknown>;
    if (typeof record.text === "string") return record.text;
    if (typeof record.content === "string") return record.content;
    if (typeof record.message === "string") return record.message;
  }
  return "";
}

export function escapeForInline(text: string, maxLength = 220): string {
  const normalized = String(text ?? "").replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength)}...`;
}

export function extractThreadId(memory: unknown): string | null {
  if (!memory || typeof memory !== "object") return null;
  const record = memory as Record<string, unknown>;
  const sourceThread = record.source_thread;
  if (typeof sourceThread === "string") return sourceThread;
  if (sourceThread && typeof sourceThread === "object") {
    const nested = sourceThread as Record<string, unknown>;
    if (nested.id) return String(nested.id);
  }
  if (record.source_thread_id) return String(record.source_thread_id);
  if (record.metadata && typeof record.metadata === "object") {
    const metadata = record.metadata as Record<string, unknown>;
    if (metadata.source_thread_id) return String(metadata.source_thread_id);
  }
  return null;
}

export function validationError(operation: string, message: string) {
  return { ok: false, error: { code: "validation_error", operation, message } };
}

export function errorResult(error: unknown, operation: string) {
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  const status = error && typeof error === "object" && "status" in error
    ? Number((error as { status?: unknown }).status)
    : undefined;
  let code = "http_error";
  if (lower.includes("aborted") || lower.includes("timeout")) code = "timeout";
  else if (status === 401 || lower.includes("unauthorized")) code = "unauthorized";
  else if (status === 403 || lower.includes("permission")) code = "permission_denied";
  else if (status === 404 || lower.includes("not found")) code = "not_found";
  else if (lower.includes("failed to fetch") || lower.includes("fetch failed")) code = "connection_failed";
  else if (lower.includes("model") || lower.includes("embedding")) code = "model_unavailable";
  return { ok: false, error: { code, operation, message } };
}

export function normalizeItems(payload: unknown, preferredKeys: string[]): unknown[] {
  if (!payload || typeof payload !== "object") return [];
  const record = payload as Record<string, unknown>;
  for (const key of preferredKeys) {
    if (Array.isArray(record[key])) return record[key] as unknown[];
  }
  return [];
}

export function normalizeSearchResponse(payload: unknown, query: string, type: string) {
  const items = normalizeItems(payload, ["memories", "threads", "results"]);
  const total =
    payload && typeof payload === "object" && typeof (payload as Record<string, unknown>).total === "number"
      ? ((payload as Record<string, unknown>).total as number)
      : items.length;
  return { ok: true, type, query, total, items, raw: payload };
}

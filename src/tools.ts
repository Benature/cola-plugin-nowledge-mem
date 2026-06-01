import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { NowledgeMemClient } from "./client.js";
import type { Logger, PluginSettings, ToolResult, WorkingMemory } from "./types.js";
import {
  clamp,
  DEFAULT_API_URL,
  errorResult,
  extractThreadId,
  normalizeItems,
  normalizeSearchResponse,
  validationError,
} from "./utils.js";

const execFileAsync = promisify(execFile);

const VALID_UNIT_TYPES = new Set([
  "fact",
  "preference",
  "decision",
  "plan",
  "procedure",
  "learning",
  "context",
  "event",
]);

const VALID_TEMPORAL_CONTEXTS = new Set(["past", "present", "future", "timeless"]);

export type ToolDefinition = {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (input: unknown, ctx?: unknown) => Promise<ToolResult>;
};

export type ToolEnvironment = {
  client: NowledgeMemClient;
  settings: PluginSettings;
  ambientSpaceSource: string;
  logger?: Logger;
};

function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" ? (input as Record<string, unknown>) : {};
}

function stringValue(input: unknown): string {
  return typeof input === "string" ? input.trim() : "";
}

async function resolveCliDiagnostic(): Promise<{ available: boolean; command: string | null; version: string | null }> {
  try {
    const result = await execFileAsync("nmem", ["--version"], {
      timeout: 5_000,
      encoding: "utf8",
    });
    return {
      available: true,
      command: "nmem",
      version: `${result.stdout}${result.stderr}`.trim() || null,
    };
  } catch {
    return { available: false, command: null, version: null };
  }
}

function sourceThreadPayload(item: unknown): Record<string, unknown> {
  const sourceThreadId = extractThreadId(item);
  return sourceThreadId ? { sourceThreadId } : {};
}

export function buildTools(env: ToolEnvironment): ToolDefinition[] {
  const { client, settings, logger } = env;

  return [
    {
      name: "nowledge_mem_search",
      label: "Search Memory",
      description:
        "Search memories with optional filters and return ranked results. Results include sourceThreadId when available.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1 },
          limit: { type: "number", minimum: 1, maximum: 20, default: 5 },
          label: { type: "string" },
          time: { type: "string", enum: ["today", "week", "month", "year"] },
          importance: { type: "number", minimum: 0.1, maximum: 1 },
          mode: { type: "string", enum: ["fast", "deep"], default: "fast" },
        },
        required: ["query"],
      },
      async execute(input) {
        const record = asRecord(input);
        const query = stringValue(record.query);
        if (!query) return validationError("memory_search", "query is required");
        const limit = clamp(Number(record.limit ?? 5) || 5, 1, 20);
        try {
          const data = await client.searchMemory(query, {
            limit,
            label: stringValue(record.label) || undefined,
            time: stringValue(record.time) || undefined,
            importance: typeof record.importance === "number" ? record.importance : undefined,
            mode: record.mode === "deep" ? "deep" : "fast",
          });
          const result = normalizeSearchResponse(data, query, "memory");
          result.items = result.items.map((item) =>
            item && typeof item === "object" ? { ...(item as Record<string, unknown>), ...sourceThreadPayload(item) } : item,
          );
          return result;
        } catch (error) {
          return errorResult(error, "memory_search");
        }
      },
    },
    {
      name: "nowledge_mem_query",
      label: "Query Memory",
      description: "One-shot query. Searches memories first, then threads if memory search has no hits.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1 },
          limit: { type: "number", minimum: 1, maximum: 20, default: 8 },
        },
        required: ["query"],
      },
      async execute(input) {
        const record = asRecord(input);
        const query = stringValue(record.query);
        if (!query) return validationError("memory_query", "query is required");
        const limit = clamp(Number(record.limit ?? 8) || 8, 1, 20);
        try {
          const memoryResult = await client.searchMemory(query, { limit, mode: "fast" });
          const memoryItems = normalizeItems(memoryResult, ["memories", "results"]);
          if (memoryItems.length > 0) {
            return {
              ok: true,
              query,
              source: "memory",
              sourceReason: "memory_hits",
              total: memoryItems.length,
              items: memoryItems.map((item) =>
                item && typeof item === "object" ? { ...(item as Record<string, unknown>), ...sourceThreadPayload(item) } : item,
              ),
              raw: { memoryResult },
            };
          }
          const threadResult = await client.searchThreads(query, Math.min(limit, 10));
          const threadItems = normalizeItems(threadResult, ["threads", "results"]);
          return {
            ok: true,
            query,
            source: threadItems.length > 0 ? "threads" : "none",
            sourceReason: threadItems.length > 0 ? "memories_empty_fallback_to_threads" : "no_hits",
            total: threadItems.length,
            items: threadItems,
            raw: { memoryResult, threadResult },
          };
        } catch (error) {
          return errorResult(error, "memory_query");
        }
      },
    },
    {
      name: "nowledge_mem_store",
      label: "Store Memory",
      description:
        "Save a new insight, decision, preference, procedure, plan, or fact. Use proactively when something should persist.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", minLength: 1 },
          title: { type: "string", maxLength: 120 },
          unit_type: {
            type: "string",
            enum: ["fact", "preference", "decision", "plan", "procedure", "learning", "context", "event"],
          },
          importance: { type: "number", minimum: 0.1, maximum: 1 },
          labels: { type: "array", items: { type: "string" } },
          event_start: { type: "string" },
          event_end: { type: "string" },
          temporal_context: { type: "string", enum: ["past", "present", "future", "timeless"] },
          source: { type: "string", maxLength: 120 },
        },
        required: ["text"],
      },
      async execute(input) {
        const record = asRecord(input);
        const text = stringValue(record.text);
        if (!text) return validationError("memory_store", "text is required");
        const title = stringValue(record.title).slice(0, 120) || undefined;
        const unitType = typeof record.unit_type === "string" && VALID_UNIT_TYPES.has(record.unit_type)
          ? record.unit_type
          : undefined;
        const importance = typeof record.importance === "number" && Number.isFinite(record.importance)
          ? clamp(record.importance, 0.1, 1)
          : undefined;
        const labels = Array.isArray(record.labels)
          ? record.labels.map((item) => String(item).trim()).filter(Boolean).slice(0, 8)
          : [];
        const eventStart = stringValue(record.event_start) || undefined;
        const eventEnd = stringValue(record.event_end) || undefined;
        const temporalContext =
          typeof record.temporal_context === "string" && VALID_TEMPORAL_CONTEXTS.has(record.temporal_context)
            ? record.temporal_context
            : undefined;
        const source = stringValue(record.source).slice(0, 120) || "cola";

        try {
          const existing = await client.search(title || text.slice(0, 200), 3);
          if (existing.length > 0 && existing[0]?.score >= 0.9) {
            const top = existing[0];
            logger?.info?.(`nowledge-mem store skipped duplicate ${top.id}`);
            return {
              ok: true,
              skipped: true,
              reason: "duplicate",
              existingId: top.id,
              existingTitle: top.title,
              similarity: top.score,
            };
          }
        } catch {
          // Dedup is best-effort and should never block saving.
        }

        try {
          const body: Record<string, unknown> = { content: text, source };
          if (title) body.title = title;
          if (importance !== undefined) body.importance = importance;
          if (unitType) body.unit_type = unitType;
          if (labels.length > 0) body.labels = labels;
          if (eventStart) body.event_start = eventStart;
          if (eventEnd) body.event_end = eventEnd;
          if (temporalContext) body.temporal_context = temporalContext;
          const result = await client.createMemory(body);
          const resultRecord = asRecord(result);
          const memory = asRecord(resultRecord.memory || result);
          const id = String(memory.id ?? resultRecord.memory_id ?? "");
          return {
            ok: true,
            item: {
              id,
              title: title ?? String(memory.title ?? ""),
              content: text,
              unitType: memory.unit_type || unitType,
              labels: resultRecord.assigned_labels || labels,
              importance: importance ?? Number(memory.importance ?? 0.5),
              eventStart,
              eventEnd,
              temporalContext,
              source,
            },
            summary: `Saved${title ? `: ${title}` : ""}${unitType ? ` [${unitType}]` : ""} (id: ${id})`,
            raw: result,
          };
        } catch (error) {
          return errorResult(error, "memory_store");
        }
      },
    },
    {
      name: "nowledge_mem_show",
      label: "Show Memory",
      description: "Show full details for one memory by id.",
      parameters: {
        type: "object",
        properties: { id: { type: "string", minLength: 1 } },
        required: ["id"],
      },
      async execute(input) {
        const id = stringValue(asRecord(input).id);
        if (!id) return validationError("memory_show", "id is required");
        try {
          const item = await client.showMemory(id);
          return { ok: true, item, ...sourceThreadPayload(item) };
        } catch (error) {
          const result = errorResult(error, "memory_show");
          if (result.error.code === "not_found") return { ok: true, item: null, notFound: true };
          return result;
        }
      },
    },
    {
      name: "nowledge_mem_update",
      label: "Update Memory",
      description: "Update an existing memory by id.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1 },
          text: { type: "string" },
          title: { type: "string", maxLength: 120 },
          importance: { type: "number", minimum: 0.1, maximum: 1 },
        },
        required: ["id"],
      },
      async execute(input) {
        const record = asRecord(input);
        const id = stringValue(record.id);
        if (!id) return validationError("memory_update", "id is required");
        const body: Record<string, unknown> = {};
        if (stringValue(record.text)) body.content = stringValue(record.text);
        if (stringValue(record.title)) body.title = stringValue(record.title).slice(0, 120);
        if (typeof record.importance === "number" && Number.isFinite(record.importance)) {
          body.importance = clamp(record.importance, 0.1, 1);
        }
        if (Object.keys(body).length === 0) {
          return validationError("memory_update", "at least one of text/title/importance is required");
        }
        try {
          const item = await client.updateMemory(id, body);
          return { ok: true, id, changedFields: Object.keys(body), item };
        } catch (error) {
          return errorResult(error, "memory_update");
        }
      },
    },
    {
      name: "nowledge_mem_delete",
      label: "Delete Memory",
      description: "Delete a memory by id.",
      parameters: {
        type: "object",
        properties: { id: { type: "string", minLength: 1 } },
        required: ["id"],
      },
      async execute(input) {
        const id = stringValue(asRecord(input).id);
        if (!id) return validationError("memory_delete", "id is required");
        try {
          const item = await client.deleteMemory(id);
          return { ok: true, id, notFound: false, item };
        } catch (error) {
          const result = errorResult(error, "memory_delete");
          if (result.error.code === "not_found") return { ok: true, id, notFound: true };
          return result;
        }
      },
    },
    {
      name: "nowledge_mem_working_memory",
      label: "Read Working Memory",
      description: "Read the daily Working Memory briefing.",
      parameters: { type: "object", properties: {} },
      async execute() {
        try {
          const wm: WorkingMemory = await client.readWorkingMemory();
          return {
            ok: true,
            available: wm.available,
            content: wm.content,
            path: wm.path ?? null,
            lastModified: wm.lastModified ?? null,
          };
        } catch (error) {
          return errorResult(error, "working_memory");
        }
      },
    },
    {
      name: "nowledge_mem_status",
      label: "Check Status",
      description: "Check Nowledge Mem HTTP connectivity, optional nmem CLI availability, and current settings.",
      parameters: { type: "object", properties: {} },
      async execute() {
        const [health, cli] = await Promise.all([client.checkHealth(), resolveCliDiagnostic()]);
        return {
          ok: true,
          status: {
            connectionMode: client.apiUrl === DEFAULT_API_URL ? "local" : "remote",
            apiUrl: client.apiUrl,
            apiKeyConfigured: Boolean(client.apiKey),
            ambientSpace: client.space || "Default",
            ambientSpaceSource: env.ambientSpaceSource,
            serverConnected: health.connected,
            serverError: health.error,
            cliAvailable: cli.available,
            cliCommand: cli.command,
            cliVersion: cli.version,
            settings: {
              recallPolicy: settings.recallPolicy,
              autoCapture: settings.autoCapture,
              maxRecallResults: settings.maxRecallResults,
            },
          },
        };
      },
    },
    {
      name: "nowledge_mem_thread_search",
      label: "Search Threads",
      description: "Search saved conversations by keyword.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1 },
          limit: { type: "number", minimum: 1, maximum: 20, default: 5 },
          source: { type: "string" },
        },
        required: ["query"],
      },
      async execute(input) {
        const record = asRecord(input);
        const query = stringValue(record.query);
        if (!query) return validationError("thread_search", "query is required");
        try {
          const data = await client.searchThreads(query, Number(record.limit ?? 5), stringValue(record.source) || undefined);
          return normalizeSearchResponse(data, query, "thread");
        } catch (error) {
          return errorResult(error, "thread_search");
        }
      },
    },
    {
      name: "nowledge_mem_thread_show",
      label: "Show Thread",
      description: "Fetch messages from a saved conversation thread with pagination.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1 },
          limit: { type: "number", minimum: 1, maximum: 200, default: 30 },
          offset: { type: "number", minimum: 0, default: 0 },
        },
        required: ["id"],
      },
      async execute(input) {
        const record = asRecord(input);
        const id = stringValue(record.id);
        if (!id) return validationError("thread_show", "id is required");
        try {
          const limit = clamp(Number(record.limit ?? 30) || 30, 1, 200);
          const offset = Math.max(0, Math.floor(Number(record.offset ?? 0) || 0));
          const item = await client.showThread(id, limit, offset);
          const itemRecord = asRecord(item);
          const messages = Array.isArray(itemRecord.messages) ? itemRecord.messages : [];
          const totalMessages = Number(itemRecord.total_messages ?? itemRecord.message_count ?? messages.length);
          return {
            ok: true,
            item,
            totalMessages,
            offset,
            returnedMessages: messages.length,
            hasMore: totalMessages > 0 && offset + messages.length < totalMessages,
          };
        } catch (error) {
          const result = errorResult(error, "thread_show");
          if (result.error.code === "not_found") return { ok: true, item: null, notFound: true };
          return result;
        }
      },
    },
    {
      name: "nowledge_mem_thread_create",
      label: "Create Thread",
      description: "Create a saved thread from content or role/content messages.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", minLength: 1, maxLength: 160 },
          content: { type: "string" },
          messages: {
            type: "array",
            items: {
              type: "object",
              properties: {
                role: { type: "string", enum: ["user", "assistant", "system"] },
                content: { type: "string" },
              },
              required: ["role", "content"],
            },
          },
          source: { type: "string", maxLength: 120 },
        },
        required: ["title"],
      },
      async execute(input) {
        const record = asRecord(input);
        const title = stringValue(record.title).slice(0, 160);
        if (!title) return validationError("thread_create", "title is required");
        const content = stringValue(record.content);
        const messages = Array.isArray(record.messages)
          ? record.messages
              .map((message) => asRecord(message))
              .map((message) => ({
                role: (message.role === "assistant" || message.role === "system" ? message.role : "user") as
                  | "user"
                  | "assistant"
                  | "system",
                content: stringValue(message.content),
              }))
              .filter((message) => message.content)
          : [];
        if (!content && messages.length === 0) {
          return validationError("thread_create", "content or messages is required");
        }
        try {
          const item = await client.createThread(title, content, messages, stringValue(record.source) || "cola");
          return { ok: true, item };
        } catch (error) {
          return errorResult(error, "thread_create");
        }
      },
    },
    {
      name: "nowledge_mem_thread_delete",
      label: "Delete Thread",
      description: "Delete one saved thread. Optionally cascade delete extracted memories.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1 },
          cascade: { type: "boolean", default: false },
        },
        required: ["id"],
      },
      async execute(input) {
        const record = asRecord(input);
        const id = stringValue(record.id);
        if (!id) return validationError("thread_delete", "id is required");
        try {
          const item = await client.deleteThread(id, record.cascade === true);
          return { ok: true, id, notFound: false, item };
        } catch (error) {
          const result = errorResult(error, "thread_delete");
          if (result.error.code === "not_found") return { ok: true, id, notFound: true };
          return result;
        }
      },
    },
  ];
}

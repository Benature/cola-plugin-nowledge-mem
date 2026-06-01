import type { Logger, MemorySearchOptions, ThreadMessage, WorkingMemory } from "./types.js";
import { clamp, DEFAULT_API_URL, extractThreadId, normalizeSpaceRef, normalizeUrl } from "./utils.js";

export type NowledgeMemClientOptions = {
  apiUrl?: string;
  apiKey?: string;
  space?: string;
  fetchImpl?: typeof fetch;
  logger?: Logger;
};

export class HttpError extends Error {
  status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export class NowledgeMemClient {
  readonly apiUrl: string;
  readonly apiKey: string;
  readonly space: string;
  private readonly fetchImpl: typeof fetch;
  private readonly logger?: Logger;

  constructor(options: NowledgeMemClientOptions = {}) {
    this.apiUrl = normalizeUrl(options.apiUrl || DEFAULT_API_URL);
    this.apiKey = options.apiKey?.trim() || "";
    this.space = normalizeSpaceRef(options.space || "");
    this.fetchImpl = options.fetchImpl || fetch;
    this.logger = options.logger;
  }

  headers(init?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(init || {}),
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  withSpaceQuery(params?: Record<string, unknown>): Record<string, unknown> {
    const query = { ...(params || {}) };
    if (this.space && query.space_id === undefined && query.spaceId === undefined) {
      query.space_id = this.space;
    }
    return query;
  }

  withSpaceBody<T>(body: T): T | (T & { space_id: string }) {
    if (!this.space || body == null || Array.isArray(body) || typeof body !== "object") return body;
    if ("space_id" in body || "spaceId" in body) return body;
    return { ...(body as Record<string, unknown>), space_id: this.space } as T & { space_id: string };
  }

  async request<T = unknown>(
    method: string,
    path: string,
    options: {
      body?: unknown;
      params?: Record<string, unknown>;
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    const url = new URL(path, this.apiUrl);
    const query = this.withSpaceQuery(options.params);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
    try {
      const body = options.body === undefined ? undefined : JSON.stringify(this.withSpaceBody(options.body));
      const response = await this.fetchImpl(url.href, {
        method,
        headers: this.headers(),
        body,
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new HttpError(`HTTP ${response.status}: ${text.slice(0, 300)}`, response.status);
      }
      const contentType = response.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        return (await response.json()) as T;
      }
      return (await response.text()) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async checkHealth(): Promise<{ connected: boolean; error: string | null }> {
    try {
      await this.request("GET", "/health", { timeoutMs: 5_000 });
      return { connected: true, error: null };
    } catch (error) {
      this.logger?.debug?.("nowledge-mem health check failed", error);
      return {
        connected: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async search(query: string, limit = 5) {
    const data = await this.request<Record<string, unknown>>("GET", "/memories/search", {
      params: { q: query, limit: clamp(Number(limit) || 5, 1, 20) },
    });
    const memories = Array.isArray(data.memories)
      ? data.memories
      : Array.isArray(data.results)
        ? data.results
        : [];
    return memories.map((memory) => {
      const record = memory && typeof memory === "object" ? (memory as Record<string, unknown>) : {};
      return {
        id: String(record.id ?? ""),
        title: String(record.title ?? ""),
        content: String(record.content ?? ""),
        score: Number(record.relevance_score ?? record.score ?? record.similarity_score ?? 0),
        labels: Array.isArray(record.labels) ? record.labels : [],
        importance: Number(record.importance ?? record.rating ?? 0.5),
        sourceThreadId: extractThreadId(record),
        raw: record,
      };
    });
  }

  async searchMemory(query: string, options: MemorySearchOptions = {}) {
    const params: Record<string, unknown> = { q: query };
    if (options.limit !== undefined) params.limit = clamp(Number(options.limit) || 5, 1, 20);
    if (typeof options.label === "string" && options.label.trim()) params.labels = options.label.trim();
    if (typeof options.time === "string" && options.time.trim()) params.time_range = options.time.trim();
    if (typeof options.importance === "number" && Number.isFinite(options.importance)) {
      params.importance_min = clamp(options.importance, 0.1, 1);
    }
    if (options.mode === "deep") params.mode = "deep";
    return this.request("GET", "/memories/search", { params });
  }

  async showMemory(id: string) {
    return this.request("GET", `/memories/${encodeURIComponent(id)}`);
  }

  async createMemory(body: Record<string, unknown>) {
    return this.request("POST", "/memories", { body });
  }

  async updateMemory(id: string, body: Record<string, unknown>) {
    return this.request("PATCH", `/memories/${encodeURIComponent(id)}`, { body });
  }

  async deleteMemory(id: string) {
    return this.request("DELETE", `/memories/${encodeURIComponent(id)}`);
  }

  async readWorkingMemory(): Promise<WorkingMemory> {
    const data = await this.request<Record<string, unknown>>("GET", "/agent/working-memory");
    const content = typeof data.content === "string" ? data.content.trim() : "";
    return {
      available: content.length > 0,
      content,
      path: typeof data.path === "string" ? data.path : typeof data.file_path === "string" ? data.file_path : null,
      lastModified:
        typeof data.lastModified === "string"
          ? data.lastModified
          : typeof data.last_modified === "string"
            ? data.last_modified
            : null,
    };
  }

  async searchThreads(query: string, limit = 5, source?: string) {
    const params: Record<string, unknown> = { query, limit: clamp(Number(limit) || 5, 1, 50) };
    if (source) params.source = source;
    return this.request("GET", "/threads/search", { params });
  }

  async showThread(id: string, limit = 30, offset = 0) {
    return this.request("GET", `/threads/${encodeURIComponent(id)}`, {
      params: {
        limit: clamp(Math.floor(Number(limit) || 30), 1, 200),
        offset: Math.max(0, Math.floor(Number(offset) || 0)),
      },
    });
  }

  async createThread(
    title: string,
    content: string,
    messages: ThreadMessage[],
    source = "cola",
    id?: string,
  ) {
    const body: Record<string, unknown> = { title, source };
    if (id) body.thread_id = id;
    if (messages.length > 0) body.messages = messages;
    else if (content.trim()) body.messages = [{ role: "user", content: content.trim() }];
    return this.request("POST", "/threads", { body, timeoutMs: 30_000 });
  }

  async appendThread(threadId: string, messages: ThreadMessage[]) {
    return this.request("POST", `/threads/${encodeURIComponent(threadId)}/append`, {
      body: { messages, deduplicate: true },
      timeoutMs: 30_000,
    });
  }

  async deleteThread(id: string, cascade = false) {
    const params: Record<string, unknown> = {};
    if (cascade) params.cascade_delete_memories = true;
    return this.request("DELETE", `/threads/${encodeURIComponent(id)}`, { params });
  }
}

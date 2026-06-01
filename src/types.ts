export type RecallPolicy =
  | "off"
  | "balanced_thread_once"
  | "balanced_every_message"
  | "strict_tools";

export type ToolResult =
  | Record<string, unknown>
  | {
      ok: false;
      error: {
        code: string;
        operation: string;
        message: string;
      };
    };

export type Logger = {
  debug?: (...args: unknown[]) => void;
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
};

export type PluginSettings = {
  apiUrl: string;
  apiKey: string;
  space: string;
  spaceTemplate: string;
  recallPolicy: RecallPolicy;
  autoCapture: boolean;
  maxRecallResults: number;
};

export type MemorySearchOptions = {
  limit?: number;
  label?: string;
  time?: string;
  importance?: number;
  mode?: "fast" | "deep";
};

export type ThreadMessage = {
  role: "user" | "assistant" | "system";
  content: string;
};

export type WorkingMemory = {
  available: boolean;
  content: string;
  path?: string | null;
  lastModified?: string | null;
};

import { definePlugin } from "@marswave/cola-plugin-sdk";
import type { ChannelConfigSchema, PluginStartContext, PluginToolContext } from "@marswave/cola-plugin-sdk";
import { NowledgeMemClient } from "./client.js";
import { ConversationObserver } from "./observer.js";
import { buildTools } from "./tools.js";
import type { Logger, PluginSettings } from "./types.js";
import {
  clamp,
  DEFAULT_API_URL,
  normalizeRecallPolicy,
  normalizeUrl,
  readNmemCliConfig,
  resolveAmbientSpace,
} from "./utils.js";

type ConfigReader = {
  get?: (key: string) => unknown;
} | Readonly<Record<string, unknown>>;

function readConfig(config: ConfigReader | undefined, key: string, fallback: unknown): unknown {
  try {
    const value =
      config && typeof (config as { get?: unknown }).get === "function"
        ? (config as { get: (key: string) => unknown }).get(key)
        : config && key in config
          ? (config as Readonly<Record<string, unknown>>)[key]
          : undefined;
    return value === undefined ? fallback : value;
  } catch {
    return fallback;
  }
}

function adaptLogger(logger: Logger): Logger {
  return {
    debug: (...args) => logger.debug?.(args.map(String).join(" ")),
    info: (...args) => logger.info?.(args.map(String).join(" ")),
    warn: (...args) => logger.warn?.(args.map(String).join(" ")),
    error: (...args) => logger.error?.(args.map(String).join(" ")),
  };
}

export function resolveSettings(config: ConfigReader | undefined, logger?: Logger): {
  settings: PluginSettings;
  ambientSpaceSource: string;
} {
  const cliConfig = readNmemCliConfig(logger);
  const configuredApiUrl = String(readConfig(config, "apiUrl", "") || "").trim();
  const configuredApiKey = String(readConfig(config, "apiKey", "") || "").trim();
  const normalizedConfiguredApiUrl = configuredApiUrl ? normalizeUrl(configuredApiUrl) : "";
  const hasExplicitRemoteOrAuth = Boolean(
    configuredApiKey || (normalizedConfiguredApiUrl && normalizedConfiguredApiUrl !== DEFAULT_API_URL),
  );
  const apiUrl = hasExplicitRemoteOrAuth
    ? normalizeUrl(configuredApiUrl || DEFAULT_API_URL)
    : normalizeUrl(cliConfig.apiUrl || DEFAULT_API_URL);
  const apiKey = hasExplicitRemoteOrAuth ? configuredApiKey : configuredApiKey || String(cliConfig.apiKey || "").trim();
  const configuredSpace = String(readConfig(config, "space", "") || "");
  const spaceTemplate = String(readConfig(config, "spaceTemplate", "") || "");
  const ambientSpace = resolveAmbientSpace(configuredSpace, spaceTemplate, logger);
  const recallPolicy = normalizeRecallPolicy(readConfig(config, "recallPolicy", "balanced_thread_once"));
  const autoCapture = readConfig(config, "autoCapture", true) !== false;
  const maxRecallResults = clamp(Number(readConfig(config, "maxRecallResults", 5) || 5), 1, 20);

  return {
    ambientSpaceSource: ambientSpace.source,
    settings: {
      apiUrl,
      apiKey,
      space: ambientSpace.space,
      spaceTemplate,
      recallPolicy,
      autoCapture,
      maxRecallResults,
    },
  };
}

const configSchema: ChannelConfigSchema = {
  fields: [
    {
      key: "apiUrl",
      path: ["apiUrl"] as const,
      label: "API URL",
      type: "text",
      defaultValue: DEFAULT_API_URL,
      placeholder: DEFAULT_API_URL,
    },
    {
      key: "apiKey",
      path: ["apiKey"] as const,
      label: "API Key",
      type: "password",
      secret: true,
      required: false,
      placeholder: "nmem_...",
    },
    {
      key: "space",
      path: ["space"] as const,
      label: "Space",
      type: "text",
      required: false,
      placeholder: "Research Agent",
    },
    {
      key: "spaceTemplate",
      path: ["spaceTemplate"] as const,
      label: "Space Template",
      type: "text",
      required: false,
      placeholder: "${PROJECT_NAME}",
    },
    {
      key: "recallPolicy",
      path: ["recallPolicy"] as const,
      label: "Recall Policy",
      type: "select",
      defaultValue: "balanced_thread_once",
      options: [
        { label: "Balanced: once per thread", value: "balanced_thread_once" },
        { label: "Balanced: every message", value: "balanced_every_message" },
        { label: "Strict tools only", value: "strict_tools" },
        { label: "Off", value: "off" },
      ],
    },
    {
      key: "autoCapture",
      path: ["autoCapture"] as const,
      label: "Auto Capture",
      type: "boolean",
      defaultValue: true,
    },
    {
      key: "maxRecallResults",
      path: ["maxRecallResults"] as const,
      label: "Max Recall Results",
      type: "number",
      defaultValue: 5,
    },
  ],
};

const { settings: definitionSettings, ambientSpaceSource: definitionAmbientSpaceSource } = resolveSettings(
  undefined,
  console,
);
const definitionClient = new NowledgeMemClient({
  apiUrl: definitionSettings.apiUrl,
  apiKey: definitionSettings.apiKey,
  space: definitionSettings.space,
});

const toolDefinitions = buildTools({
  client: definitionClient,
  settings: definitionSettings,
  ambientSpaceSource: definitionAmbientSpaceSource,
  logger: adaptLogger(console),
}).map((tool) => ({
  name: tool.name,
  label: tool.label,
  description: tool.description,
  parameters: tool.parameters,
  scope: "global" as const,
  async execute(input: unknown, toolCtx: PluginToolContext) {
    const logger = adaptLogger((toolCtx?.logger ?? console) as Logger);
    const resolved = resolveSettings(toolCtx?.config, logger);
    const client = new NowledgeMemClient({
      apiUrl: resolved.settings.apiUrl,
      apiKey: resolved.settings.apiKey,
      space: resolved.settings.space,
      logger,
    });
    const freshTool = buildTools({
      client,
      settings: resolved.settings,
      ambientSpaceSource: resolved.ambientSpaceSource,
      logger,
    }).find((candidate) => candidate.name === tool.name);
    const result = freshTool
      ? await freshTool.execute(input, toolCtx)
      : { ok: false, error: { code: "internal_error", operation: tool.name, message: "tool not found" } };
    return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
  },
}));

let activeObserver: ConversationObserver | null = null;

const plugin = definePlugin({
  id: "nowledge-mem",
  meta: {
    label: "Nowledge Mem",
    description: "Personal memory tools, recall, and Cola conversation capture.",
  },
  channel: {
    meta: {
      label: "Nowledge Mem",
      description: "Personal memory tools, recall, and Cola conversation capture.",
      markdownCapable: true,
    },
    capabilities: {
      receive: {},
      send: {},
    },
    config: {
      schema: configSchema,
    },
  },
  tools: toolDefinitions,
  async start(ctx: PluginStartContext) {
    const logger = adaptLogger((ctx.logger ?? ctx.runtime?.logger ?? console) as Logger);
    const { settings, ambientSpaceSource } = resolveSettings(ctx.config, logger);
    const client = new NowledgeMemClient({
      apiUrl: settings.apiUrl,
      apiKey: settings.apiKey,
      space: settings.space,
      logger,
    });

    const observer = new ConversationObserver(client, settings, logger);
    observer.start({ events: ctx.runtime.events as never, logger });
    activeObserver = observer;

    logger.info?.(
      `nowledge-mem activated for Cola (recallPolicy=${settings.recallPolicy}, autoCapture=${settings.autoCapture}, mode=${
        settings.apiUrl === DEFAULT_API_URL ? "local" : `remote -> ${settings.apiUrl}`
      }, auth=${settings.apiKey ? "configured" : "none"}, space=${settings.space || "Default"}, spaceSource=${ambientSpaceSource})`,
    );

  },
  async stop() {
    await activeObserver?.dispose();
    activeObserver = null;
  },
});

export default plugin;

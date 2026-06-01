# Cola Nowledge Mem Plugin

Nowledge Mem tools, recall, and conversation capture for Cola.

This plugin follows the Alma integration shape: global `nowledge_mem_*` tools,
HTTP API as the primary transport, optional `nmem` CLI diagnostics, space-aware
execution, automatic thread capture, and best-effort recall injection.

## Capabilities

- Search, query, store, show, update, and delete memories.
- Read Working Memory.
- Search, show, create, and delete saved threads.
- Capture Cola conversations into Nowledge Mem threads with source `cola`.
- Best-effort automatic recall before user turns.
- Optional `nmem --version` status check; CLI is not used for data operations.

## Configuration

The plugin exposes these Cola config fields:

- `apiUrl`: defaults to `http://127.0.0.1:14242`
- `apiKey`: optional API key, sent as `Authorization: Bearer ...`
- `space`: optional fixed Nowledge Mem space
- `spaceTemplate`: optional `${ENV_VAR}` template used when `space` is empty
- `recallPolicy`: `off`, `balanced_thread_once`, `balanced_every_message`, or `strict_tools`
- `autoCapture`: defaults to `true`
- `maxRecallResults`: defaults to `5`

If no space is configured, the plugin inherits `NMEM_SPACE` or `NMEM_SPACE_ID`
when present, otherwise it uses the Default space.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

Install the plugin directory root in Cola after building:

```bash
cola plugin install /path/to/cola-plugin-nmem
```

## Tools

Cola will expose these as model-visible names like
`plugin__nowledge-mem__nowledge_mem_search`:

- `nowledge_mem_search`
- `nowledge_mem_query`
- `nowledge_mem_store`
- `nowledge_mem_show`
- `nowledge_mem_update`
- `nowledge_mem_delete`
- `nowledge_mem_working_memory`
- `nowledge_mem_status`
- `nowledge_mem_thread_search`
- `nowledge_mem_thread_show`
- `nowledge_mem_thread_create`
- `nowledge_mem_thread_delete`

## Observer Behavior

The observer subscribes to Cola activity events with `{ scope: "all" }`.
Payload shapes can vary across Cola versions, so capture and recall extraction
are intentionally tolerant.

When `autoCapture` is enabled, user and assistant messages are buffered per
session and synced to Nowledge Mem as stable `cola-<sha1(sessionId)>` threads.
Flush happens after assistant-message idle time, on `turn:end`, and when the
plugin is disposed.

When recall is enabled, the plugin fetches Working Memory and relevant memories
around eligible user messages. If the Cola event payload is mutable, the context
is injected before the user content. If it is not mutable, the plugin logs the
limitation and relies on the global tools.

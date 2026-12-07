# Session Inspector

Opt-in local prompt, context, and prompt-cache inspection for active and recent sessions under the **Usage & Logs → Sessions** dashboard tab.

## Capture and privacy boundary

Capture is **off by default** (`DEFAULT_SESSION_INSPECTOR_SETTINGS.enabled = false`). When disabled, `isSessionInspectorEnabled()` returns a cached boolean without parsing request bodies, allocating capture state, or touching disk.

Enabling capture from the dashboard (`PUT /api/session-inspector/settings`) or setting `OPENCODEX_SESSION_INSPECTOR=1` records unencrypted wire payloads in exact model-evaluation order so operators can inspect full system prompts, tool definitions, message histories, Anthropic `cache_control` breakpoints, estimated cache cutoffs, and prefix divergences across turns.

- Persistent settings live in `OPENCODEX_HOME/session-inspector/settings.json` (`0o600` in a `0o700` directory registered with `recordOwnedConfigPath`), independent of `config.json`.
- Captured sessions live in memory and (when `persistToDisk` is enabled) under `OPENCODEX_HOME/session-inspector/sessions/<sessionId>.json.gz` (`0o600`), stored as content-deduplicated gzipped envelopes (with automatic on-load migration from legacy uncompressed `.json` files) and bounded progressively by `maxSessions`, `maxTurnsPerSession`, and `maxDiskMb`.
- When `redactSecrets` is enabled (default), known secret/token patterns are redacted and authentication headers are excluded; large base64 media payloads are summarized rather than stored verbatim.

## Module ownership

- `src/session-inspector/types.ts` — Shared DTOs for wire-ordered prompt blocks, cache cutoffs, prefix divergence, tree placement, and settings.
- `src/session-inspector/parser.ts` — Decomposes Anthropic Messages (`tools → system → messages`), OpenAI Responses (`instructions → tools → input`), OpenAI Chat (`system → tools → messages`), and Google Gemini payloads into structured blocks with markdown heading anchors, tool call/result name resolution, and `cache_control` preservation.
- `src/session-inspector/analyzer.ts` — Content-only prefix comparison (ignoring moving `cache_control` markers), token-calibrated cache cutoff estimation, and lightweight linear/branching tree placement (forks branch off their best matching ancestor; compactions continue the main trunk).
- `src/session-inspector/response-capture.ts` — Streaming SSE and non-streaming JSON response extractors across Anthropic Messages, OpenAI Responses, and OpenAI Chat Completions so every turn captures thinking, assistant text, tool calls, and upstream message/response IDs.
- `src/session-inspector/thread-reconstruct.ts` — Normalizes volatile per-turn billing headers (`x-anthropic-billing-header`) and reconstructs full wire-ordered context for server-side thread/delta continuations (`thread.continue` / `previous_response_id`) with automatic repair for legacy stored sessions.
- `src/session-inspector/store.ts` — Settings persistence, session grouping (`conversationId` and `previousResponseId` linking with headerless fallback), deduplicated gzip persistence, bounded retention, and request/response capture lifecycle hooks wired via `src/session-inspector/request-log-hook.ts`.
- `src/server/management/session-inspector-routes.ts` — Lazy-loaded `/api/session-inspector/*` management endpoints registered in `src/server/management/route-registry.ts`.
- `gui/src/pages/Sessions.tsx` & `gui/src/components/session-inspector/` — Overview list and 4-column inspector (collapsible sessions rail, turn timeline/tree, structured prompt + model response view with markdown/code/XML formatting options & smart scroll memory, right-hand scroll-spy outline) under the `usage-logs` navigation group.

## Verification

- Backend parser, divergence, cutoff, tree placement, persistence, and management API coverage: `tests/server/session-inspector.test.ts`.
- GUI navigation and Session Manager rendering coverage: `gui/tests/sidebar-rows.test.ts` and `gui/tests/sessions-page.test.tsx`.

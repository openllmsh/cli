/**
 * Codex hosted web search — the provider-native search owner for `chatgpt`
 * native-runtime hops.
 *
 * The Codex app-server enables OpenAI's hosted `web_search` through
 * `thread/start.config`, not through `dynamicTools`. OpenLLM enables it ONLY
 * WHEN THE REQUEST DECLARES search (the served-kind decision of the walker's
 * shared tool decision): the provider owns search execution and continuation,
 * and the daemon never runs a managed search loop (see
 * `docs/refactor/2026-07-15-web-search-agent-boundary.md`). Always-on had no
 * tested reason (issue #1120 §1), so an undeclared turn gets
 * `web_search: "disabled"` written EXPLICITLY: omitting the key would inherit
 * Codex's own default.
 *
 * The model searches server-side and the grounded answer streams normally.
 * Completed hosted `webSearch` lifecycle items are RE-EMITTED through the
 * canonical chunk stream (`provider_tool_calls`) and re-encoded on client
 * wires (Anthropic: `server_tool_use` + `web_search_tool_result` blocks +
 * `usage.server_tool_use.web_search_requests`) — see the sinks in
 * `codex-app-server.ts` / `codex-tool-session.ts` and the messages encoders.
 *
 * Because the setting now follows the request, one conversation CAN flip
 * between hosted-search-on and -off across requests. A loaded thread ignores
 * `config` on resume, so the search bit joins the thread's context key
 * (`openThread` forks on a change) and the stored session key rotates on the
 * served set (`nativeSessionModelKey`), which also covers a daemon restart.
 */

import { suppressAlwaysServedClientTools } from "@openllmsh/sdk/protocol";

/**
 * The part of `thread/start.config` that holds in BOTH states:
 * `features.standalone_web_search: false` keeps the request on the hosted
 * `web_search` tool (production app-server traffic rejects the standalone
 * `web.run` namespace).
 */
const CODEX_WEB_SEARCH_BASE_CONFIG: Readonly<Record<string, unknown>> = {
  "features.standalone_web_search": false,
};

/**
 * `thread/start.config` payload enabling hosted search: `web_search: "live"`
 * requests live access; Codex resolves the effective mode against its own
 * permission profile.
 */
export const CODEX_HOSTED_WEB_SEARCH_CONFIG: Readonly<Record<string, unknown>> =
  {
    ...CODEX_WEB_SEARCH_BASE_CONFIG,
    web_search: "live",
  };

/** The payload when search is not declared: off, explicitly. */
export const CODEX_DISABLED_WEB_SEARCH_CONFIG: Readonly<
  Record<string, unknown>
> = {
  ...CODEX_WEB_SEARCH_BASE_CONFIG,
  web_search: "disabled",
};

/**
 * Hosted search and a client-executed `web_search` function must stay
 * mutually exclusive on one turn — exactly one search owner (the reference
 * OpenClaw rule). This is the always-served form (kept for the contract that
 * pins the one shared function); a turn's real rule is
 * `suppressServedKindClientTools(tools, served)`: when hosted search is
 * served, a client function tool named `web_search` is dropped from
 * `dynamicTools` registration; when it is not, the caller's own function
 * reaches the model. Every other client tool passes through unchanged.
 */
export const suppressHostedSearchClientTool = suppressAlwaysServedClientTools;

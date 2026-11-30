/**
 * The Codex app-server variant adapter (issue #1120 §3). `enable` is the
 * thread config that turns hosted `web_search` on; the config and the
 * same-name function suppression live in `codex-web-search.ts`.
 */
import type {
  TProviderToolRecord,
  TToolKind,
  TVariantAdapter,
} from "@openllmsh/sdk/protocol";
import { isolationFragmentOf, mapAdapterConfig } from "@openllmsh/sdk/protocol";
import {
  CODEX_DISABLED_WEB_SEARCH_CONFIG,
  CODEX_HOSTED_WEB_SEARCH_CONFIG,
} from "./codex-web-search";

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/**
 * A COMPLETED `webSearch` item (`item/completed`) as a search record. Only the
 * completed item carries the real query (`item/started` has an empty one); a
 * query-less item is noise, not a search. Model families report the query
 * differently: 5.4 puts it on BOTH `item.query` and `action.query`; 5.6 (sol)
 * fills `item.query` but nulls `action.query` and reports the fan-out only in
 * `action.queries`. Fall through all three so no family's search silently
 * drops.
 */
const codexSearchRecordsOf = (
  event: unknown,
): ReadonlyArray<TProviderToolRecord> => {
  const item = asRecord(event);
  if (item === null || item.type !== "webSearch") return [];
  const action = asRecord(item.action);
  const queries = Array.isArray(action?.queries)
    ? action.queries.filter(
        (q): q is string => typeof q === "string" && q.length > 0,
      )
    : [];
  const query =
    typeof item.query === "string" && item.query.length > 0
      ? item.query
      : typeof action?.query === "string" && action.query.length > 0
        ? action.query
        : (queries[0] ?? "");
  if (typeof item.id !== "string" || query.length === 0) return [];
  return [{ id: item.id, query, ...(queries.length > 0 ? { queries } : {}) }];
};

export const codexAppServerAdapter: TVariantAdapter = {
  provider: "chatgpt",
  variant: "app-server",
  id: "chatgpt:app-server",
  kinds: {
    web_search: {
      why: "Codex's hosted `web_search` runs server-side inside the turn; `features.standalone_web_search: false` keeps the hosted tool because production app-server traffic rejects the standalone `web.run` namespace.",
      evidence: "packages/cli/daemon/src/native-runtime/codex-web-search.ts",
    },
  },
  recordKinds: ["web_search"],
  isolation: [
    {
      key: "features.apps",
      off: false,
      why: "Codex's `apps` feature is on by default, so a bare turn reaches the serving account's connectors (`codex_apps`) without approval; it must be off unless the request's scopes include `account`.",
      evidence:
        "live check 2026-11-30: a bare thread called codex_apps -> chatgpt_space.list_pages and returned private page titles, and `features.apps: false` removed it (issue #1120 §7)",
    },
  ],
  isolate: (scopes) =>
    isolationFragmentOf("runtime", codexAppServerAdapter.isolation, scopes),
  enable: (req, served) =>
    served.includes("web_search")
      ? mapAdapterConfig(req, (config) => ({
          ...config,
          ...CODEX_HOSTED_WEB_SEARCH_CONFIG,
        }))
      : req,
  records: codexSearchRecordsOf,
};

/**
 * The `thread/start.config` search fragment for the served kinds: the
 * adapter's `enable` turns hosted search live for a served `web_search`, and
 * anything else keeps the explicit disabled state (omitting the key would
 * inherit Codex's own default).
 */
export const codexThreadSearchConfig = (
  served: ReadonlyArray<TToolKind> = [],
): Record<string, unknown> => {
  const enabled = codexAppServerAdapter.enable(
    { form: "runtime", config: { ...CODEX_DISABLED_WEB_SEARCH_CONFIG } },
    served,
  );
  return enabled.form === "runtime" ? { ...enabled.config } : {};
};

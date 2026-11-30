/**
 * The Codex app-server variant adapter (issue #1120 §3). `enable` is the
 * thread config that turns hosted `web_search` on; the config and the
 * same-name function suppression live in `codex-web-search.ts`.
 */
import type { TToolKind, TVariantAdapter } from "@openllmsh/sdk/protocol";
import { isolationFragmentOf, mapAdapterConfig } from "@openllmsh/sdk/protocol";
import { CODEX_HOSTED_WEB_SEARCH_CONFIG } from "./codex-web-search";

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
        "live check 2026-11-30: a bare thread called codex_apps -> chatgpt_space.list_pages and returned private page titles; `features.apps: false` removed it (issue #1120 §7)",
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
  // Filled in by the record-producer move (step 3b-3).
  records: () => [],
};

/**
 * The `thread/start.config` the adapter's `enable` yields for the served
 * kinds. Served today = always `web_search` (the always-on stub; the real
 * served-kind decision lands in step 4).
 */
export const codexThreadSearchConfig = (
  served: ReadonlyArray<TToolKind> = ["web_search"],
): Record<string, unknown> => {
  const enabled = codexAppServerAdapter.enable(
    { form: "runtime", config: {} },
    served,
  );
  return enabled.form === "runtime" ? { ...enabled.config } : {};
};

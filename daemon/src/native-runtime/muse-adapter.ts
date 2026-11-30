/**
 * The Muse msp variant adapter (issue #1120 §3). `enable` is the overlay's
 * `tools.web_search.mode`; Muse's own approval narrowing lives in
 * `muse-web-search.ts`.
 */
import type { TToolKind, TVariantAdapter } from "@openllmsh/sdk/protocol";
import { isolationFragmentOf, mapAdapterConfig } from "@openllmsh/sdk/protocol";

export const museMspAdapter: TVariantAdapter = {
  provider: "muse",
  variant: "msp",
  id: "muse:msp",
  kinds: {
    web_search: {
      why: "Muse runs its own built-in `web_search` in the Muse host, approved once for that one tool; completed calls are reported, never handed back as caller tool calls.",
      evidence: "packages/cli/daemon/src/native-runtime/muse-web-search.ts",
    },
  },
  recordKinds: ["web_search"],
  isolation: [],
  isolate: (scopes) => isolationFragmentOf("runtime", [], scopes),
  enable: (req, served) =>
    served.includes("web_search")
      ? mapAdapterConfig(req, (config) => ({
          ...config,
          webSearchMode: "hosted",
        }))
      : req,
  // Filled in by the record-producer move (step 3b-3).
  records: () => [],
};

/**
 * The overlay's `tools.web_search.mode` the adapter's `enable` yields for the
 * served kinds, or undefined when hosted search stays off. Capture passes the
 * always-served stub today; the real decision lands in step 4.
 */
export const museWebSearchModeOf = (
  served: ReadonlyArray<TToolKind> = ["web_search"],
): "hosted" | undefined => {
  const enabled = museMspAdapter.enable(
    { form: "runtime", config: {} },
    served,
  );
  return enabled.form === "runtime" && enabled.config.webSearchMode === "hosted"
    ? "hosted"
    : undefined;
};

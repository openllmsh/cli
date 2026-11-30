/**
 * The Muse msp variant adapter (issue #1120 §3). `enable` is the overlay's
 * `tools.web_search.mode`; Muse's own approval narrowing lives in
 * `muse-web-search.ts`.
 */
import type {
  TProviderToolRecord,
  TToolKind,
  TVariantAdapter,
} from "@openllmsh/sdk/protocol";
import { isolationFragmentOf, mapAdapterConfig } from "@openllmsh/sdk/protocol";
import type { TMuseSearchToolCall } from "./muse-web-search";
import { serverSearchCallFromMuseToolCall } from "./muse-web-search";

/** A folded Muse `toolCall` item as a search record (non-search tools, incomplete
 *  items and query-less payloads report nothing). */
const museSearchRecordsOf = (
  event: unknown,
): ReadonlyArray<TProviderToolRecord> => {
  if (event === null || typeof event !== "object") return [];
  const item = event as Partial<TMuseSearchToolCall>;
  if (typeof item.itemId !== "string") return [];
  const call = serverSearchCallFromMuseToolCall({
    ...item,
    itemId: item.itemId,
  });
  return call === null ? [] : [call];
};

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
  records: museSearchRecordsOf,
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

/**
 * The Muse msp variant adapter (issue #1120 §3). `enable` is the overlay's
 * `tools.web_search.mode`; Muse's own approval narrowing lives in
 * `muse-web-search.ts`.
 */
import type {
  TApprovalChoice,
  TProviderToolRecord,
  TToolKind,
  TToolScope,
  TVariantAdapter,
} from "@openllmsh/sdk/protocol";
import {
  isolateThenEnable,
  isolationFragmentOf,
  mapAdapterConfig,
  PUBLIC_TOOL_SCOPES,
} from "@openllmsh/sdk/protocol";
import type { TMuseToolNameMap } from "./muse-mcp-server";
import type {
  TMuseApprovalRequest,
  TMuseSearchToolCall,
} from "./muse-web-search";
import {
  decideMuseNativeApproval,
  denyMuseNativeApproval,
  isHostNativeWebSearchApproval,
  serverSearchCallFromMuseToolCall,
} from "./muse-web-search";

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

/** What `approve` reads: Muse's approval request, plus this turn's registered
 *  caller tools so approval of the caller's OWN tools stays independent of the
 *  served kinds. */
export type TMuseApprovalInput = {
  readonly request: TMuseApprovalRequest;
  readonly nameMap?: TMuseToolNameMap;
};

/**
 * Muse's approval, as the vendor's own choice. The hosted `web_search` is
 * approved once only when `web_search` is served; a caller tool Muse asks about
 * is approved once through the registered name map, whatever is served;
 * everything else is denied.
 */
const museApprove = (
  input: unknown,
  served: ReadonlyArray<TToolKind>,
): TApprovalChoice | null => {
  if (input === null || typeof input !== "object") return null;
  const { request, nameMap } = input as TMuseApprovalInput;
  if (
    !served.includes("web_search") &&
    isHostNativeWebSearchApproval(request)
  ) {
    return denyMuseNativeApproval(request);
  }
  return decideMuseNativeApproval(request, nameMap);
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
  approve: museApprove,
};

/**
 * The overlay's `tools.web_search.mode` the adapter's `enable` yields for the
 * served kinds, or undefined when hosted search stays off. Capture passes the
 * always-served stub today; the real decision lands in step 4.
 */
export const museWebSearchModeOf = (
  served: ReadonlyArray<TToolKind> = ["web_search"],
  scopes: ReadonlySet<TToolScope> = PUBLIC_TOOL_SCOPES,
): "hosted" | undefined => {
  const enabled = isolateThenEnable(
    museMspAdapter,
    { form: "runtime", config: {} },
    scopes,
    served,
  );
  return enabled.form === "runtime" && enabled.config.webSearchMode === "hosted"
    ? "hosted"
    : undefined;
};

/** The vendor's choice for one Muse approval request (see `museApprove`). */
export const museApprovalChoiceOf = (
  input: TMuseApprovalInput,
  served: ReadonlyArray<TToolKind> = ["web_search"],
): TApprovalChoice => {
  const choice = museApprove(input, served);
  if (choice === null) throw new Error("Muse approval produced no choice");
  return choice;
};

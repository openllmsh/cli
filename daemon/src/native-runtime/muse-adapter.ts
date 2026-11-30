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
  followsScope: true,
  isolation: [
    {
      key: "tools.artifact.enabled",
      off: false,
      why: "Muse's `artifact` tool publishes pages from the serving account (the vendor's publish path); it outlives the request, so it is an account-scope tool and stays off unless the request's scopes include `account`.",
      evidence:
        "live check 2026-12-01, muse 1.4.25: `muse serve -c tools.artifact.enabled=null` accepts the key, and the binary carries `capability_ceilings.tools.artifact.enabled` and publish strings, and the bare tool list of a public turn (25 tools) shows no artifact tool",
    },
    {
      key: "tools.web_fetch.enabled",
      off: false,
      why: "Muse's `web_fetch` is a machine-local fetch the model reaches on its own (a social-media probe called it on instagram.com with no approval request); the caller brings its own fetch, so it is pinned off unless the request's scopes include `account`.",
      evidence:
        "live check 2026-12-01, muse 1.4.25: the settings key is accepted via `muse serve -c tools.web_fetch.enabled=null`, and a public turn with `web_search` declared ran `muse.web_fetch` on https://www.instagram.com/nasa/ with no approval request",
    },
  ],
  isolate: (scopes) =>
    isolationFragmentOf("runtime", museMspAdapter.isolation, scopes),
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
 * served kinds, or undefined when hosted search stays off.
 */
export const museWebSearchModeOf = (
  served: ReadonlyArray<TToolKind>,
  scopes: ReadonlySet<TToolScope>,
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
  served: ReadonlyArray<TToolKind>,
): TApprovalChoice => {
  const choice = museApprove(input, served);
  if (choice === null) throw new Error("Muse approval produced no choice");
  return choice;
};

/**
 * The overlay settings the adapter's `isolate(scopes)` yields (dotted keys,
 * `tools.artifact.enabled: false` ...): empty under the account scope. Both
 * overlay forms (bridge and capture) write it.
 */
export const museIsolationSettingsOf = (
  scopes: ReadonlySet<TToolScope>,
): Readonly<Record<string, unknown>> => {
  const isolated = museMspAdapter.isolate(scopes);
  return isolated.form === "runtime" ? isolated.config : {};
};

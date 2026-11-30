import type { TToolArrival, TToolWire } from "@openllmsh/sdk/protocol";
import {
  allowedScopes,
  checkToolAccess,
  TOOL_ACCESS_ENFORCED,
} from "@openllmsh/sdk/protocol";
import { decodeToolKinds } from "@openllmsh/sdk/wire/lib/tool-kinds/decode";
import { logInfo } from "./logger";
import { accountScopeOf } from "./permission-claim";

export type TObserveToolAccessParams = {
  readonly req: Request;
  readonly wire: TToolWire;
  /** The raw inbound body, exactly as parsed from the caller's bytes. */
  readonly rawBody: unknown;
  /**
   * Arrivals this walk can serve: `owner` for a hop the requester's own key
   * reaches, `team` for a team hop or a request that arrived on a team grant
   * (decided by the signed grant, never a header).
   */
  readonly arrivals: ReadonlyArray<TToolArrival>;
};

/**
 * Observe tool access for one walk (issue #1120, "Observe, then enforce").
 *
 * Decodes the raw body once, judges it against the scopes each arrival may
 * use (account only on a valid signed claim: `accountScopeOf`; a missing
 * claim is public) and, while `TOOL_ACCESS_ENFORCED` is false, writes one
 * `tool-access` diagnostics line per refused arrival. Never prompt content:
 * only the kinds. The request is always served unchanged.
 */
export const observeToolAccess = async (
  params: TObserveToolAccessParams,
): Promise<void> => {
  const decoding = decodeToolKinds(params.wire, params.rawBody);
  if (!decoding.needsAccount) return;
  const account = await accountScopeOf(params.req);
  const key = {
    permissions:
      account.scope === "account"
        ? (["provider_account.use"] as const)
        : ([] as const),
  };
  for (const arrival of params.arrivals) {
    const verdict = checkToolAccess(decoding, allowedScopes(arrival, key));
    if (verdict.ok) continue;
    logInfo("tool-access", "refused", {
      kinds: verdict.kinds.join(","),
      arrival,
      enforced: TOOL_ACCESS_ENFORCED,
    });
  }
};

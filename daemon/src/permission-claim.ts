/**
 * What a request may do with this device's own provider accounts, decided from
 * ONE source: a cloud-signed permission claim (`@openllmsh/sdk/protocol`
 * `permission-claim.ts`) addressed to this device. A request with no valid
 * claim is public only.
 *
 * The claim arrives differently per consumer, and `accountScopeOf` reads each:
 *
 * - loopback: the claim on the signed plan the walk runs under
 *   (`plan-binding.ts`), else the cached claim of the caller's key
 *   (`loopback-claim-cache.ts`, keyed by `sha256(callerKey)`);
 * - tunnel, daemon or browser consumer: the `permission_claim` field of the
 *   stream OPEN, captured by the tunnel server (`withClaimArrival`);
 * - team hop: never. A team leg is decided by its signed team grant alone.
 *
 * Nothing here reads `x-openllm-tunneled`, the plan signature, or any other
 * caller-set header: every daemon holds the per-user plan key, and a caller
 * sets any header it likes. Only a claim that verifies with THIS device's key
 * (`permission_claim_key`, bound to its key id as `aud`, the user, and the
 * consumer that presents it) counts.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { TPermissionClaim } from "@openllmsh/sdk/protocol";
import {
  claimAllowsProviderAccount,
  policyRevNumber,
  verifyPermissionClaim,
} from "@openllmsh/sdk/protocol";
import {
  daemonUserId,
  permissionClaimAudience,
  permissionClaimKey,
} from "./config";
import {
  loopbackClaimFor,
  loopbackClaimIdentity,
} from "./loopback-claim-cache";
import { currentPlanBinding } from "./plan-binding";
import { currentPolicyRevision } from "./plan-cache";

/** How a request reached this device, when it did not arrive on loopback. */
export type TClaimArrival =
  | {
      readonly kind: "tunnel";
      readonly consumer: "browser" | "daemon";
      /** The OPEN's `permission_claim` field, unverified; null when absent. */
      readonly claim: string | null;
    }
  | { readonly kind: "team" };

const arrivalContext = new AsyncLocalStorage<TClaimArrival>();

/**
 * Run `run` as a tunnel (or team) arrival. Only the tunnel server calls this,
 * from the decoded OPEN; a request with no arrival is a loopback request.
 */
export const withClaimArrival = <T>(arrival: TClaimArrival, run: () => T): T =>
  arrivalContext.run(arrival, run);

export type TAccountScope =
  | { readonly scope: "public" }
  | { readonly scope: "account"; readonly claim: TPermissionClaim };

const PUBLIC: TAccountScope = { scope: "public" };

const bearerOf = (req: Request): string | undefined => {
  const header = req.headers.get("authorization");
  const match = header === null ? null : /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1]?.trim() || undefined;
};

const verified = async (
  token: string | null,
  consumer: "browser" | "daemon" | "loopback",
): Promise<TPermissionClaim | null> => {
  const user = daemonUserId();
  const aud = permissionClaimAudience();
  if (token === null || user === null || aud === null) return null;
  return verifyPermissionClaim(permissionClaimKey(), token, {
    user_id: user,
    aud,
    consumer,
  });
};

/**
 * The policy revision a loopback claim was minted under, written as the
 * revision string `policyRevNumber` maps back to the claim's own number, so a
 * cached claim carries a revision the check compares. Null for a claim that
 * does not verify for this device.
 */
export const loopbackClaimRevision = async (
  token: string,
): Promise<string | null> => {
  const claim = await verified(token, "loopback");
  return claim === null
    ? null
    : claim.policy_rev.toString(16).padStart(12, "0");
};

/**
 * The key id of the same-user key whose request another device forwarded here, only from a
 * claim that verified for this device as a daemon consumer on a tunnel OPEN.
 * Null for loopback, browsers, team legs and anything unverified.
 */
export const requestingKeyOf = async (
  req: Request,
): Promise<string | null> => {
  const scope = await accountScopeOf(req);
  return scope.scope === "account" && scope.claim.consumer === "daemon"
    ? scope.claim.key_id
    : null;
};

/**
 * The account scope of `req`: `account` only when a claim valid for this
 * device, user and arrival grants `provider_account.use`; `public` otherwise
 * (no claim, a bad or expired one, a team leg, an unconfigured daemon).
 */
export const accountScopeOf = async (req: Request): Promise<TAccountScope> => {
  const arrival = arrivalContext.getStore();
  if (arrival?.kind === "team") return PUBLIC;
  if (arrival?.kind === "tunnel") {
    const claim = await verified(arrival.claim, arrival.consumer);
    return claim !== null && claimAllowsProviderAccount(claim)
      ? { scope: "account", claim }
      : PUBLIC;
  }
  // Loopback: a walk under a plan uses ONLY that plan's claim (a plan with
  // none means the cloud minted none); off a plan, this caller's cached one.
  const identity = loopbackClaimIdentity(bearerOf(req));
  const binding = currentPlanBinding();
  const token =
    binding !== null
      ? binding.claim
      : (loopbackClaimFor(identity)?.token ?? null);
  const claim = await verified(token, "loopback");
  if (claim === null || !claimAllowsProviderAccount(claim)) return PUBLIC;
  // The claim must be for the policy the plan was signed under (or, off a
  // plan, the revision the daemon last saw for this caller): a narrowed key's
  // old claim is public the moment the new revision is known.
  const rev = binding?.policyRev ?? currentPolicyRevision(identity);
  if (rev !== null && claim.policy_rev !== policyRevNumber(rev)) return PUBLIC;
  return { scope: "account", claim };
};

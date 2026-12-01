/**
 * The loopback permission-claim cache. A claim rides on every signed plan the
 * cloud returns for a loopback caller, but a request served from the plan
 * cache, or a loopback tool call that fetches no plan, still needs the
 * caller's claim. The cache keeps the last claim per caller, keyed by
 * `sha256(callerKey)` (the same identity the plan cache scopes by; a keyless
 * caller is the paired device), so one caller's claim is never read for
 * another and the raw key is never held as a map key.
 *
 * Entries hold an UNVERIFIED token: `accountScopeOf` verifies it (signature,
 * audience, consumer, expiry) on every read. A change of the key's policy
 * revision drops the identity's entry (`plan-cache.observePolicyRevision`),
 * so a narrowed key loses its claim at once. The provider-tool route also
 * refreshes an entry older than `LOOPBACK_CLAIM_FRESH_MS` from the cloud with
 * the caller's own key, so a deleted or narrowed key lags by minutes at most.
 */

import { createHash } from "node:crypto";

/** The paired device's identity for a caller that sent no key of its own. */
export const PAIRED_CLAIM_IDENTITY = "team-device";

/** A cached claim older than this is re-fetched before a tool call uses it. */
export const LOOPBACK_CLAIM_FRESH_MS = 2 * 60_000;

/** Bounded so a stream of distinct keys can't grow the daemon. */
export const LOOPBACK_CLAIM_CACHE_MAX = 256;

type TEntry = {
  readonly token: string;
  /** The signed policy revision the claim was delivered with. */
  readonly policyRev: string | null;
  /** When this daemon stored it: the freshness bound is measured from here. */
  readonly storedAtMs: number;
};

const entries = new Map<string, TEntry>();

/**
 * Bumped by every drop. A refresh that began before a drop must not store its
 * (older) token afterwards: it was minted before the key lost its permission.
 */
let dropEpoch = 0;

/** The current drop epoch; compare before and after an async claim fetch. */
export const loopbackClaimDropEpoch = (): number => dropEpoch;

/** The cache identity of a loopback caller's key. */
export const loopbackClaimIdentity = (callerKey: string | undefined): string =>
  callerKey === undefined || callerKey.length === 0
    ? PAIRED_CLAIM_IDENTITY
    : createHash("sha256").update(callerKey).digest("hex");

/** Remember the claim a verified plan carried for `identity`. */
export const rememberLoopbackClaim = (
  identity: string,
  token: string | null | undefined,
  policyRev: string | null,
): void => {
  if (token === null || token === undefined || token.length === 0) {
    dropEpoch += 1;
    entries.delete(identity);
    return;
  }
  // Re-insert so the newest entry is the last to be evicted.
  entries.delete(identity);
  entries.set(identity, { token, policyRev, storedAtMs: Date.now() });
  while (entries.size > LOOPBACK_CLAIM_CACHE_MAX) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
};

/** The cached (unverified) claim for `identity`, or null. */
export const loopbackClaimFor = (identity: string): TEntry | null =>
  entries.get(identity) ?? null;

/** Forget one caller's claim (its policy revision changed). */
export const dropLoopbackClaim = (identity: string): void => {
  dropEpoch += 1;
  entries.delete(identity);
};

/** Forget every claim: a fresh bootstrap snapshot (new claim key, new plans). */
export const clearLoopbackClaims = (): void => {
  dropEpoch += 1;
  entries.clear();
};

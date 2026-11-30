/**
 * What a verified plan carries beyond its models, for the walk that runs it:
 * the key policy's signed revision (`rev:` line of the plan signature) and the
 * caller's permission claim. The listener runs the walk inside this context so
 * every signature check sees the same revision (like `access-hold-context.ts`
 * does for the hold nonce) and `accountScopeOf` can read the claim without it
 * being plumbed through every walker. AsyncLocalStorage keeps concurrent
 * requests apart.
 */

import { AsyncLocalStorage } from "node:async_hooks";

export type TPlanBinding = {
  /** The signed `policy_rev` of the plan; null when the plan has none. */
  readonly policyRev: string | null;
  /** The plan's `permission_claim` token, unverified; null when absent. */
  readonly claim: string | null;
};

const planBindingContext = new AsyncLocalStorage<TPlanBinding>();

export const withPlanBinding = <T>(binding: TPlanBinding, run: () => T): T =>
  planBindingContext.run(binding, run);

export const currentPlanBinding = (): TPlanBinding | null =>
  planBindingContext.getStore() ?? null;

export const currentPlanRev = (): string | null =>
  planBindingContext.getStore()?.policyRev ?? null;

/**
 * Which same-user key's request another of the user's devices forwarded here
 * (#1146), so the serving peer's usage row can say where the hop came from. The value is the
 * `key_id` of a permission claim that verified for THIS device as a daemon
 * consumer (`requestingKeyOf`), never a header. Scoped with AsyncLocalStorage
 * like the client origin, so stream-completion records keep it and a claim-less
 * walk never inherits another request's.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const requestingKeyContext = new AsyncLocalStorage<string | null>();

/** Run with the verified requesting key (null: no verified claim). */
export const withRequestingKey = <T>(keyId: string | null, run: () => T): T =>
  requestingKeyContext.run(keyId, run);

/** The record field for the current request's requesting key; none outside one. */
export const requestingKeyFieldsForRecord = (): {
  readonly requested_by_key_id?: string;
} => {
  const keyId = requestingKeyContext.getStore() ?? null;
  return keyId === null ? {} : { requested_by_key_id: keyId };
};

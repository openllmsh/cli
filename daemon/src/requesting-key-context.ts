/**
 * Which same-user key's request another of the user's devices forwarded here
 * (#1146), so the serving peer's usage row can say where the hop came from. The value is the
 * `key_id` of a permission claim that verified for THIS device as a daemon
 * consumer (`requestingKeyOf`), never a header. Bound with AsyncLocalStorage
 * like the client origin, so stream-completion records keep it.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const requestingKeyContext = new AsyncLocalStorage<string>();

/** Bind the verified requesting key for the rest of the current request. */
export const bindRequestingKey = (keyId: string): void => {
  requestingKeyContext.enterWith(keyId);
};

/** The record field for the current request's requesting key; none outside one. */
export const requestingKeyFieldsForRecord = (): {
  readonly requested_by_key_id?: string;
} => {
  const keyId = requestingKeyContext.getStore();
  return keyId === undefined ? {} : { requested_by_key_id: keyId };
};

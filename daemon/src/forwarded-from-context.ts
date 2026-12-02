/**
 * Which same-user device forwarded the request being walked (#1146), so the
 * serving peer's usage row can say where the hop came from. The value is the
 * `key_id` of a permission claim that verified for THIS device as a daemon
 * consumer (`forwardedFromKeyOf`), never a header. Bound with AsyncLocalStorage
 * like the client origin, so stream-completion records keep it.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const forwardedFromContext = new AsyncLocalStorage<string>();

/** Bind the verified forwarder for the rest of the current request. */
export const bindForwardedFrom = (keyId: string): void => {
  forwardedFromContext.enterWith(keyId);
};

/** The record field for the current request's forwarder; none outside one. */
export const forwardedFromFieldsForRecord = (): {
  readonly forwarded_from_key_id?: string;
} => {
  const keyId = forwardedFromContext.getStore();
  return keyId === undefined ? {} : { forwarded_from_key_id: keyId };
};

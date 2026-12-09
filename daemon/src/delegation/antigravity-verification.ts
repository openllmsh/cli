/**
 * Google holding the signed-in Antigravity account for verification
 * ("Eligibility check failed … Verify your account to continue", 403
 * VALIDATION_REQUIRED). Every agy call then fails until the user verifies.
 *
 * Any agy run that sees the hold (sign-in, `/usage`, `agy models`, a chat
 * turn) notes it here; any run that gets through clears it. Status turns it
 * into `account_action: "verify_account"`, so the provider page offers a
 * Verify button without the user signing out and in again. The link itself
 * (it carries a Google sign-in continuation token) is never stored here or
 * put in status: Connect fetches a fresh one and shows it through the
 * sign-in prompt, which only the device that pressed it receives.
 *
 * The same runs also learn when the sign-in itself is gone: Google ended or
 * revoked the session while `agy`'s local sign-in (keychain item / token
 * file) is still there, so the metadata check keeps saying "signed in". A run
 * that agy answers with its own "authentication required" notes it here
 * ({@link noteAgySignedOut}); status then reports the provider disconnected
 * and Connect signs in afresh. A run that reaches Google clears it.
 *
 * In memory only: after a restart the next agy run notes it again.
 */

import { requestStatusPush } from "../auth-events";

let held = false;
/** agy says its sign-in no longer authenticates (ended / revoked remotely). */
let lost = false;
/** Run tokens: every agy run takes one before it starts. */
let issued = 0;
/** The newest run whose outcome was noted: an older one finishing later
 *  never overwrites it. */
let lastNoted = 0;
/** Token of the last sign-in change: runs started before it speak for the
 *  old account. */
let resetAt = 0;

/** Take before an agy run starts; pass it with that run's outcome. */
export const beginAgyVerificationRun = (): number => {
  issued += 1;
  return issued;
};

/** The account is held for verification (true) or got through (false), as
 *  seen by the run that took `token`. A run older than the last noted one,
 *  or than the last sign-in change, is stale and ignored. */
export const noteAgyVerification = (required: boolean, token: number): void => {
  if (token <= resetAt || token < lastNoted) return;
  lastNoted = token;
  // Either answer came from Google: the sign-in itself still authenticates.
  if (held === required && !lost) return;
  held = required;
  lost = false;
  requestStatusPush();
};

/** agy refused the run that took `token` with "authentication required":
 *  the local sign-in no longer authenticates. Stale runs are ignored, as in
 *  {@link noteAgyVerification}. */
export const noteAgySignedOut = (token: number): void => {
  if (token <= resetAt || token < lastNoted) return;
  lastNoted = token;
  if (lost && !held) return;
  // No session, so no verification to offer either.
  lost = true;
  held = false;
  requestStatusPush();
};

/** The signed-in account changed (sign-in or sign-out): forget the hold and
 *  every run still in flight. */
export const resetAgyVerification = (): void => {
  resetAt = beginAgyVerificationRun();
  lastNoted = resetAt;
  if (!held && !lost) return;
  held = false;
  lost = false;
  requestStatusPush();
};

export const agyVerificationRequired = (): boolean => held;

/** The local sign-in is still there but agy says it no longer authenticates. */
export const agySessionLost = (): boolean => lost;

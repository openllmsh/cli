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
 * In memory only: after a restart the next agy run notes it again.
 */

import { requestStatusPush } from "../auth-events";

let held = false;

/** The account is held for verification (true) or got through (false). */
export const noteAgyVerification = (required: boolean): void => {
  if (held === required) return;
  held = required;
  requestStatusPush();
};

export const agyVerificationRequired = (): boolean => held;

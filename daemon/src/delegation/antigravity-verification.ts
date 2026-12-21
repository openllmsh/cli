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
 * whose own log shows Google refusing the sign-in (`invalid_grant`,
 * `agySignInRefused`) notes it here ({@link noteAgySignedOut}); status then
 * reports the provider disconnected and Connect signs in afresh. A run that
 * could not reach Google notes nothing: agy's sign-in notice alone looks the
 * same either way. A run that reaches Google clears it; since a
 * disconnected provider is no longer read for usage, status asks for one
 * such run every {@link AGY_LOST_RECHECK_MS} while it is set.
 *
 * Every Antigravity account slot has its own state (its own isolated HOME
 * and sign-in): one account's ended session says nothing about another's.
 *
 * In memory only: after a restart the next agy run notes it again.
 */

import { accountCell } from "../account-scope";
import { requestStatusPush } from "../auth-events";

type TAgyStanding = {
  held: boolean;
  /** agy says its sign-in no longer authenticates (ended / revoked remotely). */
  lost: boolean;
  /** When `lost` was last confirmed by a run, or a re-check was claimed. */
  lostCheckedAtMs: number;
  /** Run tokens: every agy run takes one before it starts. */
  issued: number;
  /** The newest run whose outcome was noted: an older one finishing later
   *  never overwrites it. */
  lastNoted: number;
  /** Token of the last sign-in change: runs started before it speak for the
   *  old account. */
  resetAt: number;
};

/** One per account slot (the ambient account). */
const standingCell = accountCell<TAgyStanding>(() => ({
  held: false,
  lost: false,
  lostCheckedAtMs: 0,
  issued: 0,
  lastNoted: 0,
  resetAt: 0,
}));

/** While the sign-in is marked lost, how often status asks agy again. */
export const AGY_LOST_RECHECK_MS = 10 * 60_000;

/** Take before an agy run starts; pass it with that run's outcome. */
export const beginAgyVerificationRun = (): number => {
  const state = standingCell.get();
  state.issued += 1;
  return state.issued;
};

/** The account is held for verification (true) or got through (false), as
 *  seen by the run that took `token`. A run older than the last noted one,
 *  or than the last sign-in change, is stale and ignored. */
export const noteAgyVerification = (required: boolean, token: number): void => {
  const state = standingCell.get();
  if (token <= state.resetAt || token < state.lastNoted) return;
  state.lastNoted = token;
  // Either answer came from Google: the sign-in itself still authenticates.
  if (state.held === required && !state.lost) return;
  state.held = required;
  state.lost = false;
  requestStatusPush();
};

/** Google refused the stored sign-in on the run that took `token`: the
 *  local sign-in no longer authenticates. Stale runs are ignored, as in
 *  {@link noteAgyVerification}. */
export const noteAgySignedOut = (token: number, nowMs = Date.now()): void => {
  const state = standingCell.get();
  if (token <= state.resetAt || token < state.lastNoted) return;
  state.lastNoted = token;
  state.lostCheckedAtMs = nowMs;
  if (state.lost && !state.held) return;
  // No session, so no verification to offer either.
  state.lost = true;
  state.held = false;
  requestStatusPush();
};

/** The signed-in account changed (sign-in or sign-out): forget the hold and
 *  every run still in flight. */
export const resetAgyVerification = (): void => {
  const state = standingCell.get();
  state.resetAt = beginAgyVerificationRun();
  state.lastNoted = state.resetAt;
  if (!state.held && !state.lost) return;
  state.held = false;
  state.lost = false;
  requestStatusPush();
};

export const agyVerificationRequired = (): boolean => standingCell.get().held;

/** The local sign-in is still there but Google refused it. */
export const agySessionLost = (): boolean => standingCell.get().lost;

/**
 * True at most once per {@link AGY_LOST_RECHECK_MS} while the sign-in is
 * marked lost: the caller then runs one agy check, whose outcome either
 * clears the mark or confirms it. Claims the turn, so overlapping status
 * reads start one check between them.
 */
export const claimAgySessionRecheck = (nowMs = Date.now()): boolean => {
  const state = standingCell.get();
  if (!state.lost) return false;
  if (nowMs - state.lostCheckedAtMs < AGY_LOST_RECHECK_MS) return false;
  state.lostCheckedAtMs = nowMs;
  return true;
};

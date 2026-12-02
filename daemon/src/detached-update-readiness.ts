/**
 * Detached self-update readiness owner (issue #1145 H5).
 *
 * After a replace spawn, the still-running daemon yields the listen port (and
 * the hold-journal lock) so the replacement can bind, then waits — bounded —
 * for loopback `/status` from the NEW pid with a fresh control/presence
 * session. Success → the owner may exit. Failure → kill the replacement,
 * restore listen + journal, and keep serving (`"keep"`).
 */

import {
  processAlive,
  terminateOwnedPidSync,
} from "./child-supervisor/posix";
import type { TDetachedDaemonRecord } from "./detached-daemon";
import { servicePort } from "./env";
import type { TDaemonHealth } from "./health";

/** Upper bound on the post-yield readiness wait. */
export const DETACHED_UPDATE_READY_MS = 45_000;

/** Poll interval while waiting for the replacement `/status`. */
export const DETACHED_UPDATE_READY_POLL_MS = 200;

export type TDetachedUpdateReadyProbe = (
  port: number,
) => Promise<TDaemonHealth | null>;

export type TAwaitDetachedUpdateReadyOpts = {
  readonly replacement: TDetachedDaemonRecord;
  /** Pid that was serving before the replace (this process). */
  readonly previousPid: number;
  /** Control/presence session id of the previous daemon, if any. */
  readonly previousControlSessionId: string | null;
  readonly timeoutMs?: number;
  readonly pollMs?: number;
  readonly port?: number;
  readonly probe?: TDetachedUpdateReadyProbe;
  readonly alive?: (pid: number) => boolean;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
};

export type TDetachedUpdateReadyResult =
  | { readonly ok: true; readonly health: TDaemonHealth }
  | {
      readonly ok: false;
      readonly reason:
        | "exited"
        | "timeout"
        | "pidfile_split"
        | "stale_session"
        | "no_session"
        | "not_admitted";
      readonly detail: string;
    };

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

const defaultProbe = async (port: number): Promise<TDaemonHealth | null> => {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/status`, {
      signal: AbortSignal.timeout(1_500),
    });
    if (!res.ok) return null;
    return (await res.json()) as TDaemonHealth;
  } catch {
    return null;
  }
};

/**
 * True when `/status` is the replacement daemon with a NEW control/presence
 * session — not merely a bind from the previous process.
 */
export const replacementHealthIsReady = (
  health: TDaemonHealth,
  opts: {
    readonly replacementPid: number;
    readonly previousPid: number;
    readonly previousControlSessionId: string | null;
  },
):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        | "stale_session"
        | "no_session"
        | "wrong_pid"
        | "not_admitted";
    } => {
  if (health.pid !== opts.replacementPid) {
    // Still seeing the previous daemon (or a stranger) — not ready.
    return { ok: false, reason: "wrong_pid" };
  }
  if (health.relay_admitted !== true) {
    return { ok: false, reason: "not_admitted" };
  }
  const session = health.control_session_id;
  if (session === null || session.length === 0) {
    return { ok: false, reason: "no_session" };
  }
  if (
    opts.previousControlSessionId !== null &&
    session === opts.previousControlSessionId
  ) {
    return { ok: false, reason: "stale_session" };
  }
  return { ok: true };
};

/**
 * Bounded wait for the replacement to bind loopback and open a new control /
 * presence session. Returns a structured failure so the owner can keep
 * serving and restore the prior listen path.
 */
export const awaitDetachedUpdateReady = async (
  opts: TAwaitDetachedUpdateReadyOpts,
): Promise<TDetachedUpdateReadyResult> => {
  const timeoutMs = opts.timeoutMs ?? DETACHED_UPDATE_READY_MS;
  const pollMs = opts.pollMs ?? DETACHED_UPDATE_READY_POLL_MS;
  const port = opts.port ?? servicePort();
  const probe = opts.probe ?? defaultProbe;
  const alive = opts.alive ?? processAlive;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const deadline = now() + timeoutMs;

  while (now() < deadline) {
    if (!alive(opts.replacement.pid)) {
      return {
        ok: false,
        reason: "exited",
        detail: `replacement pid ${opts.replacement.pid} exited before readiness`,
      };
    }
    const health = await probe(port);
    if (health !== null) {
      const gate = replacementHealthIsReady(health, {
        replacementPid: opts.replacement.pid,
        previousPid: opts.previousPid,
        previousControlSessionId: opts.previousControlSessionId,
      });
      if (gate.ok) return { ok: true, health };
      if (gate.reason === "wrong_pid" && health.pid !== opts.previousPid) {
        return {
          ok: false,
          reason: "pidfile_split",
          detail: `loopback pid ${health.pid} is neither the previous daemon nor replacement ${opts.replacement.pid}`,
        };
      }
    }
    await sleep(pollMs);
  }

  if (!alive(opts.replacement.pid)) {
    return {
      ok: false,
      reason: "exited",
      detail: `replacement pid ${opts.replacement.pid} exited before readiness`,
    };
  }
  return {
    ok: false,
    reason: "timeout",
    detail: `replacement pid ${opts.replacement.pid} did not become ready within ${timeoutMs}ms`,
  };
};

/**
 * Tear down a failed replacement so the previous daemon can restore listen.
 * Best-effort; never throws.
 */
export const terminateFailedReplacement = (
  record: TDetachedDaemonRecord,
  alive: (pid: number) => boolean = processAlive,
): void => {
  try {
    terminateOwnedPidSync(record.pid, () => alive(record.pid), 500, 1_000);
  } catch {
    // best-effort
  }
};

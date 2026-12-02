/**
 * External local liveness policy for managed (Routebox) daemons.
 *
 * Exit-only supervisors (systemd `Restart=`, launchd `KeepAlive`) cannot
 * recycle a process that is still alive but frozen on its event loop. The
 * Routebox boot agent (and any other out-of-loop owner) drives this pure
 * state machine off loopback `/status` probes: grace → restart with
 * exponential backoff + rate limit → visible stuck reason. Cloud/relay
 * outages (loopback healthy, cloud not `ok`) never restart the daemon and
 * never power-cycle the box or close LUKS. A large clock jump (host
 * suspend/resume) resets the miss streak instead of counting a false wedge.
 *
 * Systemd's own `WatchdogSec` (see {@link renderUnitWatchdog}) is the
 * complementary OUTSIDE-the-loop kill for a wedged process that stops
 * notifying; this module decides when an external owner should restart the
 * user unit and when to park with a stuck reason.
 */
import { spawn } from "node:child_process";

/** How often an external owner should probe loopback `/status`. */
export const LIVENESS_PROBE_INTERVAL_MS = 20_000;
/** Consecutive failed probes before a restart is considered. */
export const LIVENESS_MISS_GRACE = 3;
/** First restart delay after a wedge is confirmed. */
export const LIVENESS_RESTART_BASE_MS = 10_000;
/** Ceiling for the doubling restart delay. */
export const LIVENESS_RESTART_MAX_MS = 5 * 60_000;
/** Restarts inside {@link LIVENESS_RESTART_WINDOW_MS} that park as stuck. */
export const LIVENESS_RESTART_LIMIT = 6;
/** Sliding window for the restart rate limit. */
export const LIVENESS_RESTART_WINDOW_MS = 60 * 60_000;
/**
 * A gap between probes at least this large is treated as host suspend/resume
 * (or a debugger pause): miss streak resets, no restart.
 */
export const LIVENESS_CLOCK_JUMP_MS = 5 * 60_000;
/** systemd WatchdogSec — the daemon must WATCHDOG=1 under this interval. */
export const LIVENESS_SYSTEMD_WATCHDOG_SEC = 30;

export type TLivenessSupervisorState = {
  readonly consecutiveMisses: number;
  /** Timestamps of restarts still inside the rate-limit window. */
  readonly restartTimestamps: readonly number[];
  /** When a deferred restart may fire; null when idle. */
  readonly nextRestartAtMs: number | null;
  /** Visible stuck reason after the rate limit trips; null otherwise. */
  readonly stuckReason: string | null;
  readonly lastProbeAtMs: number | null;
  /** Backoff exponent after the last confirmed wedge (0 = base delay). */
  readonly backoffStep: number;
};

export type TLivenessProbeInput = {
  /** Loopback `GET /status` succeeded with a parseable body. */
  readonly loopbackOk: boolean;
  /**
   * `cloud_state` from `/status` when loopbackOk; ignored otherwise. A
   * healthy loopback with a non-`ok` cloud is a relay/cloud outage — never
   * a daemon wedge.
   */
  readonly cloudState: string | null;
  readonly nowMs: number;
};

export type TLivenessAction =
  | { readonly kind: "ok"; readonly state: TLivenessSupervisorState }
  | {
      readonly kind: "wait";
      readonly state: TLivenessSupervisorState;
      readonly delayMs: number;
      readonly reason: string;
    }
  | {
      readonly kind: "restart";
      readonly state: TLivenessSupervisorState;
      readonly reason: string;
    }
  | {
      readonly kind: "stuck";
      readonly state: TLivenessSupervisorState;
      readonly reason: string;
    }
  | {
      readonly kind: "ignore_suspend";
      readonly state: TLivenessSupervisorState;
    };

export const initialLivenessState = (): TLivenessSupervisorState => ({
  consecutiveMisses: 0,
  restartTimestamps: [],
  nextRestartAtMs: null,
  stuckReason: null,
  lastProbeAtMs: null,
  backoffStep: 0,
});

/** Restart delay for a given backoff step (0 → base). Pure. */
export const livenessRestartDelayMs = (backoffStep: number): number => {
  const step = Math.max(0, Math.min(backoffStep, 30));
  return Math.min(
    LIVENESS_RESTART_MAX_MS,
    LIVENESS_RESTART_BASE_MS * 2 ** step,
  );
};

const trimRestarts = (
  stamps: readonly number[],
  nowMs: number,
): number[] =>
  stamps.filter(
    (t) => t <= nowMs && nowMs - t < LIVENESS_RESTART_WINDOW_MS,
  );

/**
 * Advance the supervisor one probe. Pure — no I/O. Callers apply `restart`
 * by recycling only the daemon user unit (never power-cycling / LUKS).
 */
export const advanceLivenessSupervisor = (
  prev: TLivenessSupervisorState,
  probe: TLivenessProbeInput,
): TLivenessAction => {
  // Once stuck, stay stuck until an external clear (manual Restart/Reset).
  if (prev.stuckReason !== null) {
    return {
      kind: "stuck",
      state: { ...prev, lastProbeAtMs: probe.nowMs },
      reason: prev.stuckReason,
    };
  }

  if (
    prev.lastProbeAtMs !== null &&
    probe.nowMs - prev.lastProbeAtMs >= LIVENESS_CLOCK_JUMP_MS
  ) {
    return {
      kind: "ignore_suspend",
      state: {
        ...prev,
        consecutiveMisses: 0,
        nextRestartAtMs: null,
        lastProbeAtMs: probe.nowMs,
      },
    };
  }

  // Healthy loopback: clear misses. A cloud/relay outage is NOT a wedge —
  // wait without restarting so we never thrash the daemon for an upstream
  // outage (and never power-cycle the box).
  if (probe.loopbackOk) {
    const cloud = probe.cloudState;
    if (cloud !== null && cloud !== "ok") {
      return {
        kind: "wait",
        delayMs: LIVENESS_PROBE_INTERVAL_MS,
        reason: `cloud_${cloud}`,
        state: {
          ...prev,
          consecutiveMisses: 0,
          nextRestartAtMs: null,
          backoffStep: 0,
          lastProbeAtMs: probe.nowMs,
          stuckReason: null,
        },
      };
    }
    return {
      kind: "ok",
      state: {
        ...prev,
        consecutiveMisses: 0,
        nextRestartAtMs: null,
        backoffStep: 0,
        lastProbeAtMs: probe.nowMs,
        stuckReason: null,
      },
    };
  }

  const misses = prev.consecutiveMisses + 1;
  const withMiss: TLivenessSupervisorState = {
    ...prev,
    consecutiveMisses: misses,
    lastProbeAtMs: probe.nowMs,
  };

  if (misses < LIVENESS_MISS_GRACE) {
    return {
      kind: "wait",
      delayMs: LIVENESS_PROBE_INTERVAL_MS,
      reason: `loopback_miss_${misses}_of_${LIVENESS_MISS_GRACE}`,
      state: withMiss,
    };
  }

  // Deferred restart still counting down.
  if (
    withMiss.nextRestartAtMs !== null &&
    probe.nowMs < withMiss.nextRestartAtMs
  ) {
    return {
      kind: "wait",
      delayMs: withMiss.nextRestartAtMs - probe.nowMs,
      reason: "restart_backoff",
      state: withMiss,
    };
  }

  const recent = trimRestarts(withMiss.restartTimestamps, probe.nowMs);
  if (recent.length >= LIVENESS_RESTART_LIMIT) {
    const reason = `daemon_unresponsive:restart_limit_${LIVENESS_RESTART_LIMIT}_per_hour`;
    return {
      kind: "stuck",
      reason,
      state: {
        ...withMiss,
        restartTimestamps: recent,
        nextRestartAtMs: null,
        stuckReason: reason,
      },
    };
  }

  const delay = livenessRestartDelayMs(withMiss.backoffStep);
  const stamped = [...recent, probe.nowMs];
  return {
    kind: "restart",
    reason: `loopback_unresponsive:misses_${misses}`,
    state: {
      ...withMiss,
      consecutiveMisses: 0,
      restartTimestamps: stamped,
      nextRestartAtMs: probe.nowMs + delay,
      backoffStep: withMiss.backoffStep + 1,
      stuckReason: null,
    },
  };
};

/**
 * Systemd unit directives for the OUTSIDE-the-loop watchdog. Keeps
 * `Type=simple` (Bun has no unix datagram notify socket) and relies on
 * `systemd-notify WATCHDOG=1` from {@link notifySystemdWatchdog}. A wedged
 * event loop stops notifying → systemd SIGABRTs the MainPID → `Restart=`
 * recycles only the daemon. Detached / launchd units never set
 * `NOTIFY_SOCKET`, so the daemon's notify path no-ops there.
 */
export const renderUnitWatchdog = (): string =>
  `WatchdogSec=${LIVENESS_SYSTEMD_WATCHDOG_SEC}\n` +
  `WatchdogSignal=SIGABRT\n`;

/**
 * Best-effort `systemd-notify`. No-ops when `NOTIFY_SOCKET` is unset
 * (detached / launchd / tests) or the binary is missing. Spawned detached
 * so a hung notify never blocks the daemon event loop — which is the
 * whole point of an *external* watchdog.
 */
export const notifySystemd = (args: readonly string[]): void => {
  if (
    process.env.NOTIFY_SOCKET === undefined ||
    process.env.NOTIFY_SOCKET.length === 0
  ) {
    return;
  }
  try {
    const child = spawn("systemd-notify", args as string[], {
      stdio: "ignore",
      detached: true,
    });
    child.unref?.();
    child.on("error", () => {
      // binary missing — ignore
    });
  } catch {
    // best-effort
  }
};

/** Keepalive tick for `WatchdogSec`. */
export const notifySystemdWatchdog = (): void => {
  notifySystemd(["WATCHDOG=1"]);
};

export type TSystemdWatchdog = { readonly stop: () => void };

/**
 * Periodic WATCHDOG=1 while `NOTIFY_SOCKET` is set. Interval is half of
 * {@link LIVENESS_SYSTEMD_WATCHDOG_SEC} so one missed tick still lands inside
 * the watchdog window. `unref` so it never alone keeps the process alive.
 *
 * NOTE: this timer runs ON the daemon event loop. A fully wedged loop
 * stops firing it, which is exactly how systemd's WatchdogSec detects the
 * wedge from outside. The Routebox watch loop ({@link advanceLivenessSupervisor})
 * is the complementary owner that also probes loopback independently.
 */
export const startSystemdWatchdog = (
  notify: () => void = notifySystemdWatchdog,
  intervalMs: number = (LIVENESS_SYSTEMD_WATCHDOG_SEC * 1000) / 2,
): TSystemdWatchdog => {
  if (
    process.env.NOTIFY_SOCKET === undefined ||
    process.env.NOTIFY_SOCKET.length === 0
  ) {
    return { stop: (): void => undefined };
  }
  // Arm immediately so a slow first interval doesn't trip WatchdogSec.
  notify();
  const timer = setInterval((): void => {
    notify();
  }, intervalMs);
  timer.unref?.();
  return { stop: (): void => clearInterval(timer) };
};

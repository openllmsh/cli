/**
 * Relay control-socket drop bookkeeping for the doctor report (#881): how long
 * each socket stayed up, why it ended, and how often it reconnects. Pure — the
 * control channel feeds it socket events and logs what it returns.
 *
 * partysocket quirk this works around: on a socket error, and on our own
 * `reconnect()`, partysocket fires a SYNTHETIC `close` (code 1000, `wasClean`
 * true) and only then `onerror`. So a close is held as pending and settled by
 * {@link TRelayDropTracker.settleClose} a microtask later, after any error that
 * belongs to it has been noted.
 */
import type {
  TDoctorTransportErrorClass,
  TDoctorTransportTrigger,
} from "@openllmsh/sdk/protocol";

/** Trailing window for `reconnects_last_10m` and the unstable warning. */
export const RELAY_RECONNECT_WINDOW_MS = 10 * 60_000;
/** More reconnects than this inside the window is "relay connection unstable". */
export const RELAY_UNSTABLE_RECONNECTS = 5;
/** `socket_uptime_ms` wire cap (24h); a longer-lived socket reports the cap. */
const MAX_UPTIME_MS = 86_400_000;
/** Bound on remembered reconnect timestamps (the window only needs > N). */
const MAX_RECONNECT_STAMPS = 64;

/** Closed classifier of a socket error's text/code. Never echoes the input. */
export const classifyRelaySocketError = (
  reason: string,
): TDoctorTransportErrorClass => {
  const text = reason.toLowerCase();
  if (/econnreset|connection reset|socket hang up/.test(text))
    return "econnreset";
  if (/econnrefused|connection refused/.test(text)) return "econnrefused";
  if (/enotfound|eai_again|getaddrinfo|dns/.test(text)) return "dns";
  if (/tls|ssl|certificate|cert_|self.signed|handshake/.test(text))
    return "tls";
  if (/etimedout|timeout|timed out/.test(text)) return "etimedout";
  return "other";
};

export type TRelayDrop = {
  /** Only on trigger `close`: on `error` / `heartbeat_silent` partysocket's
   *  close is synthetic (always 1000, clean), so it would mislead. */
  readonly close_code?: number;
  readonly was_clean?: boolean;
  readonly socket_uptime_ms: number;
  readonly reconnects_last_10m: number;
  readonly trigger: TDoctorTransportTrigger;
  readonly error_class?: TDoctorTransportErrorClass;
};

export type TRelayCloseInput = {
  readonly code: number;
  readonly wasClean: boolean;
  /** A `4000 superseded` eviction: its own warning, never a network drop. */
  readonly superseded: boolean;
};

export type TRelayDropTracker = {
  /** A socket opened. Counts a reconnect when the last open one ended in a
   *  drop — not after a clean close, a supersede or our own reconnect. */
  readonly noteOpen: (now: number) => void;
  /** The daemon is about to force a reconnect for missed heartbeat pongs. */
  readonly noteHeartbeatSilent: () => void;
  /** A socket error, classified. Applies to the pending or next close. */
  readonly noteError: (errorClass: TDoctorTransportErrorClass) => void;
  /** A socket closed; held pending until {@link settleClose}. */
  readonly noteClose: (input: TRelayCloseInput, now: number) => void;
  /** Settle the pending close: the drop to report, or null when it was a
   *  clean close, a supersede, or a dial that never opened. */
  readonly settleClose: () => TRelayDrop | null;
  /** Reconnects in the trailing window ending at `now`. */
  readonly reconnectsInWindow: (now: number) => number;
  /** Uptime of the socket open right now, or undefined. */
  readonly currentUptimeMs: (now: number) => number | undefined;
  /** The reconnect count once it passes the threshold — at most once per
   *  window, so a flapping link warns once, not on every reconnect. */
  readonly takeUnstable: (now: number) => number | null;
  readonly reset: () => void;
};

type TPendingClose = TRelayCloseInput & {
  readonly openedAt: number | null;
  readonly now: number;
};

export const createRelayDropTracker = (): TRelayDropTracker => {
  /** The last socket that opened ended in a drop, and none has opened since. */
  let dropped = false;
  let openedAt: number | null = null;
  let reconnectStamps: number[] = [];
  let heartbeatSilent = false;
  let errorClass: TDoctorTransportErrorClass | null = null;
  let pending: TPendingClose | null = null;
  let unstableReportedAt: number | null = null;

  const prune = (now: number): void => {
    reconnectStamps = reconnectStamps.filter(
      (at) => now - at < RELAY_RECONNECT_WINDOW_MS,
    );
  };

  const reconnectsInWindow = (now: number): number => {
    prune(now);
    return reconnectStamps.length;
  };

  const clearTrigger = (): void => {
    heartbeatSilent = false;
    errorClass = null;
  };

  return {
    noteOpen: (now) => {
      if (dropped) {
        reconnectStamps.push(now);
        if (reconnectStamps.length > MAX_RECONNECT_STAMPS) {
          reconnectStamps = reconnectStamps.slice(-MAX_RECONNECT_STAMPS);
        }
      }
      dropped = false;
      openedAt = now;
      // A failed dial's error belongs to that dial, not to this socket.
      clearTrigger();
      pending = null;
    },
    noteHeartbeatSilent: () => {
      heartbeatSilent = true;
    },
    noteError: (cls) => {
      errorClass = cls;
    },
    noteClose: (input, now) => {
      pending = { ...input, openedAt, now };
      openedAt = null;
    },
    settleClose: () => {
      const close = pending;
      pending = null;
      const silent = heartbeatSilent;
      const cls = errorClass;
      clearTrigger();
      if (close === null || close.openedAt === null || close.superseded) {
        return null;
      }
      const trigger: TDoctorTransportTrigger = silent
        ? "heartbeat_silent"
        : cls !== null
          ? "error"
          : "close";
      const cleanCode = close.code === 1000 || close.code === 1001;
      if (trigger === "close" && cleanCode) return null;
      dropped = true;
      return {
        ...(trigger === "close"
          ? { close_code: close.code, was_clean: close.wasClean }
          : {}),
        socket_uptime_ms: Math.min(
          Math.max(0, close.now - close.openedAt),
          MAX_UPTIME_MS,
        ),
        reconnects_last_10m: reconnectsInWindow(close.now),
        trigger,
        ...(cls !== null ? { error_class: cls } : {}),
      };
    },
    reconnectsInWindow,
    currentUptimeMs: (now) =>
      openedAt === null
        ? undefined
        : Math.min(Math.max(0, now - openedAt), MAX_UPTIME_MS),
    takeUnstable: (now) => {
      const count = reconnectsInWindow(now);
      if (count <= RELAY_UNSTABLE_RECONNECTS) return null;
      if (
        unstableReportedAt !== null &&
        now - unstableReportedAt < RELAY_RECONNECT_WINDOW_MS
      ) {
        return null;
      }
      unstableReportedAt = now;
      return count;
    },
    reset: () => {
      dropped = false;
      openedAt = null;
      reconnectStamps = [];
      clearTrigger();
      pending = null;
      unstableReportedAt = null;
    },
  };
};

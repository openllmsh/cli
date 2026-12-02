/**
 * Out-of-loop liveness for a systemd-supervised Linux daemon (#1145).
 *
 * `Restart=` only covers a daemon that exits. One that is alive but wedged
 * (event loop stuck, loopback silent) needs an owner outside its own
 * process. A user timer runs `openllm __liveness-probe` every 20s; after
 * {@link MISS_GRACE} straight loopback misses on an ACTIVE unit it restarts
 * `openllmd.service` — nothing else (never the box, never LUKS) — with
 * backoff and an hourly cap.
 *
 * The daemon installs and refreshes these units itself at boot
 * ({@link ensureLivenessWatch}), so every existing install — Routeboxes
 * included — gets the watcher with its next auto-update; nothing waits on a
 * re-order or Reset.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { serviceEnvFilePath, servicePort, stateDir } from "./env";

export const LIVENESS_UNIT = "openllmd-watch.service";
export const LIVENESS_TIMER = "openllmd-watch.timer";
/** Hidden CLI subcommand the timer runs. */
export const LIVENESS_PROBE_COMMAND = "__liveness-probe";

/** Timer period. */
export const PROBE_INTERVAL_S = 20;
/** Consecutive misses before a restart (~1 min — longer than an update restart). */
export const MISS_GRACE = 3;
const PROBE_TIMEOUT_MS = 3_000;
const RESTART_BASE_MS = 10_000;
const RESTART_MAX_MS = 5 * 60_000;
/** Restarts per {@link RESTART_WINDOW_MS} before the watcher stands down. */
export const RESTART_LIMIT = 6;
const RESTART_WINDOW_MS = 60 * 60_000;
/** A probe gap this large is suspend/resume, not a wedge: start counting over. */
const CLOCK_JUMP_MS = 5 * 60_000;

const unitDir = (): string => join(homedir(), ".config", "systemd", "user");

export const renderLivenessUnits = (
  binPath: string,
): { readonly service: string; readonly timer: string } => ({
  service: `[Unit]
Description=OpenLLM daemon liveness probe

[Service]
Type=oneshot
EnvironmentFile=-${serviceEnvFilePath()}
ExecStart=${binPath} ${LIVENESS_PROBE_COMMAND}
`,
  timer: `[Unit]
Description=OpenLLM daemon liveness probe

[Timer]
OnBootSec=60
OnUnitActiveSec=${PROBE_INTERVAL_S}
AccuracySec=1

[Install]
WantedBy=timers.target
`,
});

const tryRun = (cmd: string, args: readonly string[]): boolean => {
  try {
    execFileSync(cmd, args as string[], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
};

/**
 * Install (or refresh) the watcher next to an existing `openllmd.service`.
 * No-op off Linux or without a daemon unit (detached / launchd installs).
 * Best-effort: never throws into daemon boot.
 */
export const ensureLivenessWatch = (binPath: string): void => {
  if (process.platform !== "linux") return;
  try {
    const dir = unitDir();
    if (!existsSync(join(dir, "openllmd.service"))) return;
    const want = renderLivenessUnits(binPath);
    let changed = false;
    for (const [name, body] of [
      [LIVENESS_UNIT, want.service],
      [LIVENESS_TIMER, want.timer],
    ] as const) {
      const path = join(dir, name);
      const have = existsSync(path) ? readFileSync(path, "utf8") : null;
      if (have !== body) {
        writeFileSync(path, body);
        changed = true;
      }
    }
    if (changed) tryRun("systemctl", ["--user", "daemon-reload"]);
    tryRun("systemctl", ["--user", "enable", "--now", LIVENESS_TIMER]);
  } catch {
    // best-effort
  }
};

/** Disable and delete the watcher (uninstall). */
export const removeLivenessWatch = (): void => {
  if (process.platform !== "linux") return;
  tryRun("systemctl", ["--user", "disable", "--now", LIVENESS_TIMER]);
  for (const name of [LIVENESS_UNIT, LIVENESS_TIMER]) {
    rmSync(join(unitDir(), name), { force: true });
  }
};

export type TLivenessState = {
  readonly misses: number;
  readonly lastProbeAt: number | null;
  /** Restart times inside the rate-limit window. */
  readonly restarts: readonly number[];
};

export type TLivenessStep =
  | { readonly kind: "idle" | "ok" | "miss" | "backoff" | "capped" }
  | { readonly kind: "restart" };

const restartDelayMs = (prior: number): number =>
  Math.min(RESTART_MAX_MS, RESTART_BASE_MS * 2 ** Math.max(0, prior - 1));

/**
 * One probe's decision. Pure. `unitActive` false (stopped on purpose, or
 * systemd already relaunching) means hands off and start counting over.
 */
export const advanceLiveness = (
  prev: TLivenessState,
  probe: {
    readonly unitActive: boolean;
    readonly loopbackOk: boolean;
    readonly now: number;
  },
): { readonly state: TLivenessState; readonly step: TLivenessStep } => {
  const { now } = probe;
  const restarts = prev.restarts.filter((t) => now - t < RESTART_WINDOW_MS);
  const jumped =
    prev.lastProbeAt !== null && now - prev.lastProbeAt >= CLOCK_JUMP_MS;
  const base = { restarts, lastProbeAt: now };
  if (!probe.unitActive) {
    return { state: { ...base, misses: 0 }, step: { kind: "idle" } };
  }
  if (probe.loopbackOk) {
    return { state: { ...base, misses: 0 }, step: { kind: "ok" } };
  }
  const misses = (jumped ? 0 : prev.misses) + 1;
  if (misses < MISS_GRACE) {
    return { state: { ...base, misses }, step: { kind: "miss" } };
  }
  if (restarts.length >= RESTART_LIMIT) {
    return { state: { ...base, misses }, step: { kind: "capped" } };
  }
  const last = restarts.at(-1);
  if (last !== undefined && now - last < restartDelayMs(restarts.length)) {
    return { state: { ...base, misses }, step: { kind: "backoff" } };
  }
  return {
    state: { ...base, misses: 0, restarts: [...restarts, now] },
    step: { kind: "restart" },
  };
};

const statePath = (): string => join(stateDir(), "liveness-watch.json");

const readState = (): TLivenessState => {
  try {
    const raw = JSON.parse(readFileSync(statePath(), "utf8")) as Partial<
      Record<keyof TLivenessState, unknown>
    >;
    return {
      misses: typeof raw.misses === "number" ? raw.misses : 0,
      lastProbeAt: typeof raw.lastProbeAt === "number" ? raw.lastProbeAt : null,
      restarts: Array.isArray(raw.restarts)
        ? raw.restarts.filter((t): t is number => typeof t === "number")
        : [],
    };
  } catch {
    return { misses: 0, lastProbeAt: null, restarts: [] };
  }
};

const unitIsActive = (): boolean => {
  try {
    return (
      execFileSync("systemctl", ["--user", "is-active", "openllmd.service"], {
        encoding: "utf8",
        timeout: 10_000,
      }).trim() === "active"
    );
  } catch {
    return false;
  }
};

const loopbackAnswers = async (): Promise<boolean> => {
  try {
    const res = await fetch(`http://127.0.0.1:${servicePort()}/status`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
};

/** The timer's entry point: one probe, one decision, state persisted. */
export const runLivenessProbe = async (): Promise<TLivenessStep> => {
  const unitActive = unitIsActive();
  const loopbackOk = unitActive && (await loopbackAnswers());
  const { state, step } = advanceLiveness(readState(), {
    unitActive,
    loopbackOk,
    now: Date.now(),
  });
  try {
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(statePath(), JSON.stringify(state));
  } catch {
    // best-effort
  }
  if (step.kind === "restart") {
    process.stderr.write(
      "[openllm] daemon loopback unresponsive; restarting openllmd.service\n",
    );
    tryRun("systemctl", ["--user", "restart", "openllmd.service"]);
  } else if (step.kind === "capped") {
    process.stderr.write(
      `[openllm] daemon still unresponsive after ${RESTART_LIMIT} restarts this hour; standing down\n`,
    );
  }
  return step;
};

/**
 * Out-of-loop liveness for a Routebox's systemd-supervised daemon (#1145).
 * Routebox only — the boxes nobody can log into; other installs remove it.
 *
 * `Restart=` only covers a daemon that exits. One that is alive but wedged
 * needs an owner outside its own process. The decision rests on facts, not
 * timing:
 *
 *  - The daemon, from the first line of `main`, keeps a progress counter in
 *    `liveness.json` — `{pid, phase, seq}` — bumped from its event loop
 *    ({@link startLivenessBeat}). `phase` is `starting` until loopback is
 *    bound, then `serving`; a slow boot still counts up, so starting never
 *    reads as a failure.
 *  - A user timer runs `openllm __liveness-probe`, which compares systemd's
 *    `MainPID` and that counter with what it saw last time. A new pid is a new
 *    process: observe it. The same pid whose `seq` did not move (or that never
 *    wrote one) made no progress. {@link STALL_LIMIT} such observations in a
 *    row restart `openllmd.service` — nothing else, never the box or LUKS.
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
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { safeDiagnosticMessage } from "./doctor-report/message";
import { serviceEnvFilePath, servicePort, stateDir } from "./env";
import { logInfo, logWarn } from "./logger";
import { isRoutebox } from "./routebox";

export const LIVENESS_UNIT = "openllmd-watch.service";
export const LIVENESS_TIMER = "openllmd-watch.timer";
/** Hidden CLI subcommand the timer runs. */
export const LIVENESS_PROBE_COMMAND = "__liveness-probe";

/** Timer period. The daemon beats several times inside one period. */
export const PROBE_INTERVAL_S = 20;
const BEAT_INTERVAL_MS = 5_000;
/** Consecutive no-progress observations of one pid before a restart. */
export const STALL_LIMIT = 3;
/** Restart cap — a bound on a loop, not part of detecting one. */
export const RESTART_LIMIT = 6;
const RESTART_WINDOW_MS = 60 * 60_000;
const RESTART_BASE_MS = 10_000;
const RESTART_MAX_MS = 5 * 60_000;

const unitDir = (): string => join(homedir(), ".config", "systemd", "user");
const beatPath = (): string => join(stateDir(), "liveness.json");
const watchStatePath = (): string => join(stateDir(), "liveness-watch.json");

// ─── Daemon side: the progress counter ───────────────────────────────

export type TLivenessPhase = "starting" | "serving";
export type TLivenessBeat = {
  readonly pid: number;
  readonly phase: TLivenessPhase;
  readonly seq: number;
};

let beatPhase: TLivenessPhase = "starting";
let beatSeq = 0;

const writeBeat = (): void => {
  beatSeq += 1;
  const beat: TLivenessBeat = {
    pid: process.pid,
    phase: beatPhase,
    seq: beatSeq,
  };
  try {
    const path = beatPath();
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(beat));
    renameSync(tmp, path); // atomic: the probe never reads half a beat
  } catch {
    // best-effort; a missing beat only ever delays a restart decision
  }
};

/**
 * A Routebox can't be logged into, so the only record of how the last
 * process ended is the beat file it left behind. Report it once at boot,
 * before this process overwrites it. `elapsed_ms` is how long before this
 * boot that process made its last progress: seconds means it was still alive
 * when it stopped, much longer means it was stalled or the machine was hung.
 */
const DOCTOR_MAX_MS = 86_400_000;
const DOCTOR_MAX_COUNT = 1_000_000;

export const reportPreviousBeat = (now: number): void => {
  const prev = readBeat();
  if (prev === null || prev.pid === process.pid) return;
  let lastBeatAt: number;
  try {
    lastBeatAt = statSync(beatPath()).mtimeMs;
  } catch {
    return;
  }
  // Clamped to the doctor schema's caps (a day; a million), so a box that
  // was down longest still reports "at least this long" instead of dropping
  // the field.
  const timings = {
    elapsed_ms: Math.min(
      DOCTOR_MAX_MS,
      Math.max(0, Math.round(now - lastBeatAt)),
    ),
    repeat_count: Math.min(DOCTOR_MAX_COUNT, prev.seq),
  };
  if (prev.phase === "serving") {
    logInfo(
      "liveness",
      safeDiagnosticMessage`previous daemon last progressed while serving`,
      undefined,
      { timings },
    );
  } else {
    logInfo(
      "liveness",
      safeDiagnosticMessage`previous daemon last progressed while starting`,
      undefined,
      { timings },
    );
  }
};

/**
 * Called first thing in daemon `main`. Beats from the event loop, so a
 * wedged loop stops counting. Linux only (the watcher's platform).
 */
let beating = false;

export const startLivenessBeat = (): void => {
  // Only a Routebox has the watcher that reads the counter.
  if (process.platform !== "linux" || !isRoutebox()) return;
  beating = true;
  try {
    mkdirSync(stateDir(), { recursive: true });
  } catch {
    // best-effort
  }
  reportPreviousBeat(Date.now());
  writeBeat();
  setInterval(writeBeat, BEAT_INTERVAL_MS).unref();
};

/** Loopback is bound: report `serving` from the next beat on. */
export const markLivenessServing = (): void => {
  beatPhase = "serving";
  if (beating) writeBeat();
};

// ─── Watcher side: the decision ──────────────────────────────────────

export type TLivenessState = {
  /** The pid and counter seen last time; null before the first look. */
  readonly pid: number | null;
  readonly seq: number | null;
  readonly stalls: number;
  /** Restart times inside the cap window. */
  readonly restarts: readonly number[];
};

export type TLivenessStep = {
  readonly kind:
    | "idle"
    | "observe"
    | "progress"
    | "answered"
    | "stall"
    | "backoff"
    | "capped"
    | "restart";
};

export const initialLivenessState: TLivenessState = {
  pid: null,
  seq: null,
  stalls: 0,
  restarts: [],
};

const restartDelayMs = (prior: number): number =>
  Math.min(RESTART_MAX_MS, RESTART_BASE_MS * 2 ** Math.max(0, prior - 1));

export type TLivenessSeen = {
  readonly mainPid: number | null;
  readonly beat: TLivenessBeat | null;
  /**
   * Whether loopback answered (any HTTP status). Only consulted when the
   * counter did not move — see {@link needsAnswerCheck}.
   */
  readonly answered: boolean;
  readonly now: number;
};

const counterOf = (
  seen: Pick<TLivenessSeen, "mainPid" | "beat">,
): number | null =>
  seen.beat !== null && seen.beat.pid === seen.mainPid ? seen.beat.seq : null;

/**
 * True when this look would count as no progress, so the probe should ask
 * loopback before deciding. An answer is proof the loop is turning: it
 * covers a counter that cannot be written (disk full, read-only state dir)
 * or was overwritten by a stray second daemon.
 */
export const needsAnswerCheck = (
  prev: TLivenessState,
  seen: Pick<TLivenessSeen, "mainPid" | "beat">,
): boolean => {
  if (seen.mainPid === null || prev.pid !== seen.mainPid) return false;
  const seq = counterOf(seen);
  return seq === null || seq === prev.seq;
};

/**
 * One observation's decision. Pure. `mainPid` null = the unit is not running
 * a process (stopped, or systemd relaunching it): hands off. `beat` is the
 * counter file's content, or null when absent / unreadable.
 */
export const advanceLiveness = (
  prev: TLivenessState,
  seen: TLivenessSeen,
): { readonly state: TLivenessState; readonly step: TLivenessStep } => {
  const restarts = prev.restarts.filter(
    (t) => seen.now - t < RESTART_WINDOW_MS,
  );
  if (seen.mainPid === null) {
    return {
      state: { pid: null, seq: null, stalls: 0, restarts },
      step: { kind: "idle" },
    };
  }
  const seq = counterOf(seen);
  if (prev.pid !== seen.mainPid) {
    // A new process: nothing to compare yet.
    return {
      state: { pid: seen.mainPid, seq, stalls: 0, restarts },
      step: { kind: "observe" },
    };
  }
  if (seq !== null && seq !== prev.seq) {
    return {
      state: { pid: seen.mainPid, seq, stalls: 0, restarts },
      step: { kind: "progress" },
    };
  }
  if (seen.answered) {
    return {
      state: { pid: seen.mainPid, seq, stalls: 0, restarts },
      step: { kind: "answered" },
    };
  }
  const stalls = prev.stalls + 1;
  const held = { pid: seen.mainPid, seq, stalls, restarts };
  if (stalls < STALL_LIMIT) return { state: held, step: { kind: "stall" } };
  if (restarts.length >= RESTART_LIMIT) {
    return { state: held, step: { kind: "capped" } };
  }
  const last = restarts.at(-1);
  if (last !== undefined && seen.now - last < restartDelayMs(restarts.length)) {
    return { state: held, step: { kind: "backoff" } };
  }
  return {
    state: {
      pid: null,
      seq: null,
      stalls: 0,
      restarts: [...restarts, seen.now],
    },
    step: { kind: "restart" },
  };
};

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;

const readBeat = (): TLivenessBeat | null => {
  const raw = readJson(beatPath());
  if (
    !isRecord(raw) ||
    typeof raw.pid !== "number" ||
    typeof raw.seq !== "number" ||
    (raw.phase !== "starting" && raw.phase !== "serving")
  ) {
    return null;
  }
  return { pid: raw.pid, seq: raw.seq, phase: raw.phase };
};

const readWatchState = (): TLivenessState => {
  const raw = readJson(watchStatePath());
  if (!isRecord(raw)) return initialLivenessState;
  return {
    pid: typeof raw.pid === "number" ? raw.pid : null,
    seq: typeof raw.seq === "number" ? raw.seq : null,
    stalls: typeof raw.stalls === "number" ? raw.stalls : 0,
    restarts: Array.isArray(raw.restarts)
      ? raw.restarts.filter((t): t is number => typeof t === "number")
      : [],
  };
};

/** systemd's MainPID for the daemon unit while it runs; null otherwise. */
const unitMainPid = (): number | null => {
  try {
    const out = execFileSync(
      "systemctl",
      [
        "--user",
        "show",
        "-p",
        "ActiveState",
        "-p",
        "MainPID",
        "openllmd.service",
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    if (!/^ActiveState=active$/m.test(out)) return null;
    const pid = Number(/^MainPID=(\d+)$/m.exec(out)?.[1] ?? 0);
    return pid > 0 ? pid : null;
  } catch {
    return null;
  }
};

/** Did the daemon answer on loopback at all? Any HTTP status counts. */
const loopbackAnswers = async (): Promise<boolean> => {
  try {
    const res = await fetch(`http://127.0.0.1:${servicePort()}/status`, {
      signal: AbortSignal.timeout(3_000),
    });
    await res.body?.cancel();
    return true;
  } catch {
    return false;
  }
};

const tryRun = (cmd: string, args: readonly string[]): boolean => {
  try {
    execFileSync(cmd, args as string[], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
};

/** The timer's entry point: one observation, one decision, state persisted. */
export const runLivenessProbe = async (): Promise<TLivenessStep> => {
  const prev = readWatchState();
  const beat = readBeat();
  const mainPid = unitMainPid();
  const answered = needsAnswerCheck(prev, { mainPid, beat })
    ? await loopbackAnswers()
    : false;
  const { state, step } = advanceLiveness(prev, {
    mainPid,
    beat,
    answered,
    now: Date.now(),
  });
  try {
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(watchStatePath(), JSON.stringify(state));
  } catch {
    // best-effort
  }
  // Logged through the daemon's own log, which the doctor upload ships once
  // the (new) daemon is up: stderr alone is unreadable on a Routebox.
  const timings = { repeat_count: state.restarts.length };
  if (step.kind === "restart") {
    process.stderr.write(
      `[openllm] daemon made no progress (${beat?.phase ?? "no beat"}); restarting openllmd.service\n`,
    );
    logWarn(
      "liveness",
      safeDiagnosticMessage`liveness watcher restarted a stalled daemon`,
      undefined,
      { timings },
    );
    tryRun("systemctl", ["--user", "restart", "openllmd.service"]);
  } else if (step.kind === "capped") {
    process.stderr.write(
      `[openllm] daemon still stuck after ${RESTART_LIMIT} restarts this hour; standing down\n`,
    );
    logWarn(
      "liveness",
      safeDiagnosticMessage`liveness watcher hit its restart cap`,
      undefined,
      { timings },
    );
  }
  return step;
};

// ─── Units ───────────────────────────────────────────────────────────

export const renderLivenessUnits = (
  binPath: string,
): { readonly service: string; readonly timer: string } => ({
  service: `[Unit]
Description=OpenLLM daemon liveness probe

# A removed install must not fail here every period.
ConditionPathExists=${binPath}

[Service]
Type=oneshot
EnvironmentFile=-${serviceEnvFilePath()}
ExecStart=${binPath} ${LIVENESS_PROBE_COMMAND}
`,
  timer: `[Unit]
Description=OpenLLM daemon liveness probe

[Timer]
OnActiveSec=10
OnUnitActiveSec=${PROBE_INTERVAL_S}
AccuracySec=1

[Install]
WantedBy=timers.target
`,
});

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

/** Pause the watcher with the daemon (`openllm stop`); the next boot re-enables it. */
export const pauseLivenessWatch = (): void => {
  if (process.platform !== "linux") return;
  tryRun("systemctl", ["--user", "disable", "--now", LIVENESS_TIMER]);
};

/** Disable and delete the watcher (uninstall). */
export const removeLivenessWatch = (): void => {
  if (process.platform !== "linux") return;
  const units = [LIVENESS_UNIT, LIVENESS_TIMER].map((n) => join(unitDir(), n));
  if (units.some((u) => existsSync(u))) {
    tryRun("systemctl", ["--user", "disable", "--now", LIVENESS_TIMER]);
    for (const u of units) rmSync(u, { force: true });
    tryRun("systemctl", ["--user", "daemon-reload"]);
  }
  for (const f of [beatPath(), watchStatePath()]) rmSync(f, { force: true });
};

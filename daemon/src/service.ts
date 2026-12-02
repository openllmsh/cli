/**
 * Service lifecycle — `openllmd start | stop | status | restart`.
 *
 * The daemon supervises ITSELF: registering, starting, stopping, and querying
 * its own background service (a macOS launch agent / a Linux systemd --user
 * unit). The install script (`packages/registry/setup/daemon/install.sh`) downloads the
 * binary, puts it on PATH, and then delegates to `openllmd start` — so the same
 * code path the installer uses is the one a user runs by hand.
 *
 * - `start`  — register + enable + (re)start in FULL self-restore mode: launchd
 *              `KeepAlive`+`RunAtLoad`, systemd `Restart=always` + boot start +
 *              linger. Survives crash, logout, and reboot. Idempotent.
 * - `stop`   — stop AND disable all self-restore: launchd `bootout`+`disable`
 *              (persistent override so login won't relaunch it), systemd
 *              `disable --now`. Stays down until the next explicit `start`.
 * - `status` — service registration/run state + listening check.
 * - `restart`— stop then start.
 *
 * The service runs `process.execPath` — the compiled binary that invoked
 * `start`. Running `start` from a source checkout (`bun src/main.ts start`,
 * reported as `0.0.0-dev`) would register `bun` as the service, so it's
 * refused; install + run the compiled binary (`bun run daemon:dist` then
 * `bun run daemon:dist:install`).
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { TUpdateLease } from "../../src/update-lease";
import { describeUpdateLease, readUpdateLease } from "../../src/update-lease";
import { setAutoUpdate } from "./auto-update-pref";
import type { TCredentialGateResult } from "./credential-gate";
import { hasCredentialProof, requireServiceApiKey } from "./credential-gate";
import {
  formatDetachedSupervisor,
  holdJournalSurvivorPid,
  readLiveDetachedDaemon,
  startDetachedDaemon,
  stopDetachedDaemon,
  systemdUserBusAvailable,
  writeDetachedPidfile,
} from "./detached-daemon";
import {
  awaitDetachedUpdateReady,
  terminateFailedReplacement,
} from "./detached-update-readiness";
import {
  daemonEnv,
  daemonStderrLogFilePath,
  daemonStdoutLogFilePath,
  hasExplicitServicePortOverride,
  logFilePath,
  serviceEnvFilePath,
  servicePort,
  stateDir,
  writeEnvFileVars,
} from "./env";
import { hardenMacBinary } from "./harden-binary";
import type { TDaemonHealth } from "./health";
import {
  acquireHoldJournalLock,
  releaseHoldJournalLock,
  waitForHoldJournalRelease,
} from "./hold-outbox";
import { hasRecordedIdentityConflict } from "./identity-state";
import { restoreListenPort, yieldListenPort } from "./listen-server";
import { renderUnitWatchdog } from "./liveness-supervisor";
import { isRoutebox } from "./routebox";
import { DAEMON_VERSION } from "./version";

/**
 * Error when an always-on install (Routebox, or an explicit boot-persistent
 * start) would fall back to a detached daemon. Detached mode does not
 * survive reboot; managed boxes must never acknowledge online on it.
 * Exported for tests.
 */
export const formatBootPersistentRequiredError = (): string =>
  "boot-persistent systemd user unit is required; detached mode is not always-on";

/** How the daemon is being kept alive — reported by `status`. */
export type TSupervisorKind = "launchd" | "systemd" | "detached" | "none";

/**
 * Human `supervisor:` line for status. Pure — exported for tests.
 * Launchd/systemd keep their detailed render as a suffix (`kind · detail`)
 * so crash-loop info stays visible; detached names its pid.
 */
export const formatSupervisorKind = (
  kind: TSupervisorKind,
  pid: number | null,
  detail?: string,
): string => {
  if (kind === "detached") {
    return pid !== null ? formatDetachedSupervisor(pid) : "detached";
  }
  if (detail !== undefined && detail.length > 0) {
    return `${kind} · ${detail}`;
  }
  return kind;
};

const LABEL = "sh.openllm.daemon";
const isMac = process.platform === "darwin";

/** launchd plist path for the user daemon service. */
const plistPath = (): string =>
  join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
/** systemd user unit directory for the daemon service. */
const unitDir = (): string => join(homedir(), ".config", "systemd", "user");
/** systemd user unit file path for the daemon service. */
const unitPath = (): string => join(unitDir(), "openllmd.service");

/** The installer-owned single binary — both CLI and daemon (`openllm daemon`). */
const managedBinPath = (): string => join(stateDir(), "bin", "openllm");
/** The pre-merge daemon name, kept as a symlink to `openllm`. */
const legacyBinPath = (): string => join(stateDir(), "bin", "openllmd");

/** What the service execs: the managed binary when installed (so a run via the
 *  legacy `openllmd` symlink still registers the canonical path), else the
 *  running compiled binary. */
const serviceBinPath = (): string =>
  existsSync(managedBinPath()) ? managedBinPath() : process.execPath;

/** Whether two paths name the same file (device + inode), following symlinks.
 *  Compares identity, not path strings — `/tmp` vs `/private/tmp`, a symlinked
 *  state dir, or a relative `execPath` must not change the answer. */
const sameFile = (a: string, b: string): boolean => {
  try {
    const x = statSync(a);
    const y = statSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
};

/**
 * Converge a pre-merge install onto the single binary. Called on every
 * compiled boot; idempotent and best-effort (a failure leaves the old layout,
 * which still works through the `openllmd` name).
 *
 *  - An old daemon self-updates by renaming the new bytes over `bin/openllmd`
 *    (a regular file) and restarting into them. When `bin/openllmd` IS the
 *    file this process is running (same inode), move it over `bin/openllm` —
 *    the running process keeps its inode — and leave `openllmd` as a symlink
 *    so old units, scripts and CLIs keep working. Any other regular
 *    `openllmd` (a pre-merge daemon this process is not) is left untouched:
 *    nothing is ever deleted here.
 *  - A registered unit that execs our bare `openllmd` is rewritten to
 *    `openllm daemon`. No reload or restart: this process IS the new code, and
 *    launchd/systemd read the file on the next (re)start (systemd gets a
 *    `daemon-reload` so it does not warn about the stale unit).
 */
export const migrateLegacyInstall = (
  opts: {
    readonly execPath?: string;
    readonly compiled?: boolean;
    readonly unitFile?: string;
  } = {},
): void => {
  if (!(opts.compiled ?? DAEMON_VERSION !== "0.0.0-dev")) return;
  const execPath = opts.execPath ?? process.execPath;
  const legacy = legacyBinPath();
  const managed = managedBinPath();
  try {
    if (
      existsSync(legacy) &&
      !lstatSync(legacy).isSymbolicLink() &&
      sameFile(legacy, execPath)
    ) {
      // rename() is atomic: `openllm` flips from the old CLI to the merged
      // binary in one step, and `openllmd` is gone only until the symlink below.
      renameSync(legacy, managed);
      symlinkSync("openllm", legacy);
    }
  } catch {
    // best-effort — the legacy name keeps working as a regular file too
  }
  if (!existsSync(managed)) return;
  try {
    const unit = opts.unitFile ?? (isMac ? plistPath() : unitPath());
    if (!existsSync(unit)) return;
    const current = readFileSync(unit, "utf8");
    // Only a unit that execs OUR legacy binary is ours to rewrite. The unit
    // path comes from the real home directory while the binary path comes from
    // the state dir, so a run with a custom state dir must never repoint the
    // user's real service at it.
    if (!current.includes(legacy)) return;
    if (isMac) {
      if (!current.includes("<string>daemon</string>"))
        writeFileSync(unit, renderPlist(managed));
    } else if (!/^ExecStart=.* daemon$/m.test(current)) {
      writeFileSync(unit, renderUnit(managed));
      if (opts.unitFile === undefined)
        tryRun("systemctl", ["--user", "daemon-reload"]);
    }
  } catch {
    // best-effort
  }
};

/** Current numeric user id as a string. */
const uid = (): number => (process.getuid ? process.getuid() : 0);
/** macOS launchctl GUI domain for this user. */
const guiDomain = (): string => `gui/${uid()}`;
/** macOS launchctl GUI target for this user. */
const guiTarget = (): string => `${guiDomain()}/${LABEL}`;

/** Run a command, swallowing failure; returns whether it exited 0. */
const tryRun = (cmd: string, args: readonly string[]): boolean => {
  try {
    execFileSync(cmd, args as string[], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** Run a command and capture stdout (empty string on failure). The 5s timeout
 *  keeps a hung supervisor (e.g. a wedged systemctl) from hanging the CLI. */
const capture = (cmd: string, args: readonly string[]): string => {
  try {
    return execFileSync(cmd, args as string[], {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf-8",
      timeout: 5000,
    });
  } catch {
    return "";
  }
};

/**
 * Ensure the env file carries the cloud origin + port the service reads at boot.
 * Written when absent so a standalone `openllmd start` works without the
 * installer; also (re)written when `OPENLLM_CLOUD_ORIGIN` or
 * `OPENLLM_DAEMON_PORT` is set explicitly, so `OPENLLM_CLOUD_ORIGIN=… openllmd
 * start` (or `…PORT=…`) re-points an existing install. Upserts only these two
 * keys — the paired `OPENLLM_API_KEY` and minted `OPENLLM_DEVICE_ID` lines in
 * the same file are preserved.
 */
const writeEnvFileIfNeeded = (): void => {
  // Either var set explicitly re-points an existing install — otherwise
  // `OPENLLM_DAEMON_PORT=9000 openllmd start` would report :9000 while the
  // persisted env file (what the service actually boots with) kept the old one.
  // The port half uses `hasExplicitServicePortOverride()` rather than a bare
  // `process.env` presence check: earlier code in the same command (e.g.
  // `requireServiceApiKey` -> `daemonEnv()`) may already have loaded
  // `.dev.env` and written its own port into `process.env.OPENLLM_DAEMON_PORT`,
  // which must never be mistaken for a genuine caller override of the
  // installed (prod) service's port.
  const explicitOverride =
    process.env.OPENLLM_CLOUD_ORIGIN !== undefined ||
    hasExplicitServicePortOverride();
  // Seed the PROD `.env` the installed service actually boots from — NEVER the
  // dev-resolved `.dev.env`, even under `OPENLLM_DAEMON_DEV=1` (installing is a
  // production action; see `serviceEnvFilePath`).
  const target = serviceEnvFilePath();
  if (existsSync(target) && !explicitOverride) return;
  const env = daemonEnv();
  writeEnvFileVars(
    {
      OPENLLM_CLOUD_ORIGIN: env.cloudOrigin,
      OPENLLM_DAEMON_PORT: String(servicePort()),
    },
    target,
  );
};

/**
 * The daemon's service-captured log files — the stdout/stderr the OS
 * supervisor (launchd/systemd) redirects, distinct from the app's own
 * structured `openllm.log`. Single source of truth, consumed by `renderPlist`,
 * `renderUnit`, and `serviceStatus` so the capture policy is ONE value, not
 * per-renderer copies that drift (the bug: macOS captured an err.log, Linux
 * didn't).
 */
export const serviceLogPaths = (): { out: string; err: string } => ({
  out: daemonStdoutLogFilePath(),
  err: daemonStderrLogFilePath(),
});

/**
 * Major version from `systemctl --version` (first line: `systemd 249 (…)`).
 * Returns 0 when systemctl is absent/unparseable so callers fall back to
 * journald rather than emitting a directive an older systemd rejects at unit
 * load.
 */
const systemdMajor = (): number => {
  const m = capture("systemctl", ["--version"]).match(/\bsystemd\s+(\d+)/);
  return m === null ? 0 : Number.parseInt(m[1], 10);
};

/** Raw env override is relative — `stateDir()` would ignore it and fall back
 *  to `~/.openllm`, which is absolute, so the unit must not emit `append:`. */
const hasRelativeStateDirOverride = (): boolean => {
  const override = process.env.OPENLLM_DAEMON_STATE_DIR;
  return override !== undefined && override.length > 0 && !isAbsolute(override);
};

/**
 * Service-log directives for the systemd unit. Always tags journald with a
 * greppable identity; ADDITIONALLY mirrors stdout/stderr to files — parity with
 * the macOS launch agent's `StandardOut/ErrorPath`, so Linux finally writes an
 * `openllm.err.log` capturing crash/OOM/native output the app logger can't
 * reach — when systemd supports `append:` (≥240) and the paths are absolute (an
 * `OPENLLM_DAEMON_STATE_DIR` override could be relative). Otherwise stays
 * journald-only — never `file:`, which truncates the log on every (re)start.
 * `append:` needs the parent dir to exist at exec time (see `startLinux`).
 *
 * Takes the systemd major (from `systemdMajor()`) so the version gate is
 * injectable — exported for the same reason `renderUnitHardening` is: so a test
 * can assert both branches without a real systemd.
 */
export const renderUnitLogging = (systemdMajorVersion: number): string => {
  const { out, err } = serviceLogPaths();
  let s = "SyslogIdentifier=openllmd\n";
  if (
    systemdMajorVersion >= 240 &&
    !hasRelativeStateDirOverride() &&
    isAbsolute(out) &&
    isAbsolute(err)
  ) {
    s += `StandardOutput=append:${out}\n`;
    s += `StandardError=append:${err}\n`;
  }
  return s;
};

/**
 * launchd must retain its default process-group cleanup when the daemon exits;
 * durable session hosts deliberately run detached, while disposable children
 * remain in the daemon's group. Exported so service-rendering tests can guard
 * against accidentally adding `AbandonProcessGroup=true`.
 */
export const plistUsesLaunchdProcessGroupCleanup = (plist: string): boolean =>
  !/<key>AbandonProcessGroup<\/key>\s*<true\s*\/>/.test(plist);

/** Render the launchd plist body for the daemon service. */
export const renderPlist = (binPath: string): string => {
  const { out, err } = serviceLogPaths();
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${binPath}</string><string>daemon</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>OPENLLM_DAEMON_ENV_FILE</key><string>${serviceEnvFilePath()}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <!-- Minimum seconds between respawns ("cap on retry" — backoff floor). launchd
       has no exponential ramp or start-limit, so a higher floor is the only
       native throttle on a crash loop; the hard ceiling is boot-guard.ts. -->
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${out}</string>
  <key>StandardErrorPath</key><string>${err}</string>
</dict>
</plist>
`;
  if (!plistUsesLaunchdProcessGroupCleanup(plist)) {
    throw new Error("LaunchAgent must not abandon the daemon process group");
  }
  return plist;
};

/**
 * OS-sandbox half of the unit — intentionally EMPTY.
 *
 * The daemon registers a `systemctl --user` unit (it installs without root).
 * In an unprivileged unit, every seccomp/prctl directive — `SystemCallFilter=`,
 * `SystemCallArchitectures=`, `RestrictAddressFamilies=`, `RestrictNamespaces=`,
 * `LockPersonality=`, `RestrictRealtime=` — IMPLIES `NoNewPrivileges=yes`
 * (systemd.exec(5)), and no_new_privs is inherited by every descendant. The
 * daemon's device-session PTYs are the user's real shell, so that flag broke
 * `sudo` inside them ("The \"no new privileges\" flag is set"). Capability and
 * mount directives were already impossible here (`218/CAPABILITIES`).
 *
 * So the unit carries no hardening at all. FS confinement stays Landlock's job
 * (`sandbox/landlock.ts`), applied PER CHILD through the `--sandbox-exec` shim
 * — the PTY path is deliberately unwrapped, so it keeps full privilege
 * escalation. Never add a directive that implies NoNewPrivileges back here.
 */
export const renderUnitHardening = (): string => "";

/**
 * Restart policy for the systemd unit — exponential backoff with a hard ceiling
 * ("cap on retry"). Takes the systemd major (from `systemdMajor()`) so the
 * version gate is injectable for tests (like `renderUnitLogging`).
 *
 * Always `Restart=always` (recover from clean exit, crash, OOM, signal — only an
 * explicit `systemctl --user stop` keeps it down). On systemd ≥254 the respawn
 * interval RAMPS from `RestartSec` to `RestartMaxDelaySec` over `RestartSteps`
 * rather than hammering at a fixed 2s — so a persistent boot failure backs off
 * to a 30s cadence instead of pegging the CPU. Older systemd lacks `RestartSteps`
 * (it would reject the unit), so it falls back to a fixed, slightly slower 5s.
 */
export const renderUnitRestart = (systemdMajorVersion: number): string => {
  if (systemdMajorVersion >= 254) {
    return "Restart=always\nRestartSec=2\nRestartSteps=8\nRestartMaxDelaySec=30\n";
  }
  return "Restart=always\nRestartSec=5\n";
};

/** Render the systemd user unit body for the daemon service. */
export const renderUnit = (binPath: string): string => `[Unit]
Description=OpenLLM local daemon
After=network-online.target
Wants=network-online.target
# Start-limit cap ("cap on retry"). The daemon is meant to run forever, so the
# bound is generous — but NOT infinite: a persistent boot failure (port
# permanently in use, a bad binary) used to crash-loop forever with the limiter
# disabled, flooding the log + burning CPU. With backoff (RestartSteps below) a
# real loop runs at ~30s/boot, so 20 starts in 5 min only triggers after minutes
# of genuine thrashing → systemd parks the unit "failed" and stops. The app-side
# crash-loop guard (boot-guard.ts) is the cross-platform backstop (+ the only one
# on macOS). Recover from a parked unit with \`openllm daemon restart\`.
StartLimitIntervalSec=300
StartLimitBurst=20

[Service]
EnvironmentFile=${serviceEnvFilePath()}
ExecStart=${binPath} daemon
${renderUnitRestart(systemdMajor())}${renderUnitWatchdog()}${renderUnitLogging(systemdMajor())}${renderUnitHardening()}
[Install]
WantedBy=default.target
`;

/**
 * `launchctl bootout` is ASYNCHRONOUS — it requests teardown and returns while
 * launchd is still killing the old process and unregistering the label. A
 * `bootstrap` issued in that window fails ("service already bootstrapped" —
 * swallowed by tryRun), the legacy `load` fallback silently no-ops, and the
 * follow-up `kickstart -k` lands on a half-torn-down label: the net effect was
 * a reinstall that left the OLD binary running (or nothing running) until the
 * user manually ran `openllmd restart` after the race had settled. Poll the
 * label until launchd reports it gone (bounded) so the re-bootstrap below is
 * deterministic. Returns whether teardown completed — a caller must NOT
 * bootstrap on `false` (it would re-enter the same race).
 */
const waitForBootout = (target: string, timeoutMs = 10_000): boolean => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // `launchctl print` exits non-zero once the label is fully unregistered.
    // (A broken launchctl also captures empty — acceptable: the bootstrap
    // that follows would then fail loudly and throw.)
    if (capture("launchctl", ["print", target]).length === 0) return true;
    execFileSync("sleep", ["0.2"], { stdio: "ignore" });
  }
  return false;
};

/** Install and enable the LaunchAgent so the daemon self-restores on macOS. */
const startMac = (binPath: string): void => {
  const plist = plistPath();
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(plist, renderPlist(binPath));
  const domain = guiDomain();
  const target = guiTarget();
  // Modern launchd lifecycle (domain-target). The legacy `launchctl load`
  // silently no-ops in common states — notably when a prior `stop` left the
  // label in a DISABLED override — so KeepAlive/RunAtLoad never take effect and
  // the daemon "won't stay running". `enable` clears that override; `bootstrap`
  // loads it (fall back to `load` on older macOS); `kickstart -k` (re)starts it.
  if (tryRun("launchctl", ["bootout", target]) && !waitForBootout(target)) {
    // Teardown never completed — bootstrapping now would land on the
    // half-registered label (the exact race this guard exists to close).
    throw new Error(
      `launchd did not finish tearing down ${LABEL} within 10s — run 'openllm restart' to retry`,
    );
  }
  tryRun("launchctl", ["enable", target]);
  if (
    !tryRun("launchctl", ["bootstrap", domain, plist]) &&
    !tryRun("launchctl", ["load", plist])
  ) {
    throw new Error(`failed to load launch agent ${LABEL} (${plist})`);
  }
  tryRun("launchctl", ["kickstart", "-k", target]);
};

/**
 * Detached daemon still alive after a stop attempt — either the pidfile
 * identity or the hold-journal flock winner (pid 0 when the flock is held
 * but the holder pid is unreadable). Exported for tests.
 */
export type TDetachedSurvivor =
  | { readonly kind: "pidfile"; readonly pid: number }
  | { readonly kind: "journal"; readonly pid: number };

/** Read a surviving detached daemon after {@link stopDetachedDaemon}. */
export const readDetachedSurvivor = (): TDetachedSurvivor | null => {
  const survivor = readLiveDetachedDaemon();
  if (survivor !== null) return { kind: "pidfile", pid: survivor.pid };
  const journalPid = holdJournalSurvivorPid();
  if (journalPid !== null) return { kind: "journal", pid: journalPid };
  return null;
};

/**
 * Error text when enabling systemd would contend with a surviving detached
 * daemon. Same voice as {@link serviceStop}/{@link serviceUninstall}.
 * Exported for tests.
 */
export const formatDetachedSurvivorStartError = (
  survivor: TDetachedSurvivor,
): string => {
  const who =
    survivor.pid > 0 ? `pid ${String(survivor.pid)}` : "holding the state dir";
  return `detached daemon ${who} is still running; stop it and re-run start`;
};

/**
 * Linux start: prefer a systemd --user unit when the user bus is reachable;
 * otherwise spawn a detached daemon (no linger note — it will not restart at
 * boot). Returns which supervisor took the process.
 *
 * Routebox (and any start that sets `OPENLLM_REQUIRE_BOOT_PERSISTENT=1`)
 * refuses the detached fallback: managed always-on must not acknowledge
 * online without a boot-persistent supervisor.
 */
const startLinux = (binPath: string): "systemd" | "detached" => {
  mkdirSync(stateDir(), { recursive: true });
  const requireBootPersistent =
    isRoutebox() || process.env.OPENLLM_REQUIRE_BOOT_PERSISTENT === "1";
  if (!systemdUserBusAvailable()) {
    // Best-effort: tear down a leftover unit that would fight for the port
    // even when the bus probe failed closed for us (ignore failure).
    tryRun("systemctl", ["--user", "disable", "--now", "openllmd.service"]);
    rmSync(unitPath(), { force: true });
    tryRun("systemctl", ["--user", "daemon-reload"]);
    if (requireBootPersistent) {
      throw new Error(formatBootPersistentRequiredError());
    }
    // Reuse a live detached daemon — do not spawn a second copy.
    startDetachedDaemon(binPath);
    return "detached";
  }
  // A leftover detached daemon would fight the supervised unit for the port.
  stopDetachedDaemon();
  // stopDetachedDaemon can leave a survivor (PID-reuse gate, unverified
  // identity). Enabling systemd over it would contend for the listen port —
  // fail clearly, same as stop/uninstall, instead of starting a second copy.
  const survivor = readDetachedSurvivor();
  if (survivor !== null) {
    throw new Error(formatDetachedSurvivorStartError(survivor));
  }
  mkdirSync(unitDir(), { recursive: true });
  // systemd opens the `append:` log targets (renderUnitLogging) at exec time —
  // the state dir must exist first or the unit fails to start.
  writeFileSync(unitPath(), renderUnit(binPath));
  // Keep the user manager (and the daemon) alive across logout + at boot —
  // critical on headless servers where logind would otherwise reap it when the
  // SSH session ends. Self-linger usually needs no root (polkit); fall back to
  // sudo, then a hint. Skipped on the detached path (no boot restore).
  const user =
    capture("id", ["-un"]).trim() || homedir().split("/").pop() || "";
  if (
    user.length > 0 &&
    !tryRun("loginctl", ["enable-linger", user]) &&
    !tryRun("sudo", ["-n", "loginctl", "enable-linger", user])
  ) {
    if (requireBootPersistent) {
      throw new Error(formatBootPersistentRequiredError());
    }
    process.stdout.write(
      `Note: run 'sudo loginctl enable-linger ${user}' so the daemon survives logout + reboot.\n`,
    );
  }
  tryRun("systemctl", ["--user", "daemon-reload"]);
  if (!tryRun("systemctl", ["--user", "enable", "--now", "openllmd.service"])) {
    // Bus looked reachable but enable still failed — fall back rather than
    // leave the user with nothing (agent hosts often hit this). Disable,
    // drop the unit, and reload so status does not report a loaded-but-
    // inactive systemd supervisor while the real daemon is detached.
    tryRun("systemctl", ["--user", "disable", "--now", "openllmd.service"]);
    rmSync(unitPath(), { force: true });
    tryRun("systemctl", ["--user", "daemon-reload"]);
    if (requireBootPersistent) {
      throw new Error(formatBootPersistentRequiredError());
    }
    startDetachedDaemon(binPath);
    return "detached";
  }
  // Restart so a re-run with changed config takes effect (enable --now no-ops
  // when already running).
  tryRun("systemctl", ["--user", "restart", "openllmd.service"]);
  return "systemd";
};

/** Stop the macOS launchd-managed daemon service. */
const stopMac = (): void => {
  const target = guiTarget();
  tryRun("launchctl", ["bootout", target]);
  // Persistent disable override so a login/boot won't relaunch it — this is the
  // "disable all self-restore" half. Cleared by the next `start`'s `enable`.
  tryRun("launchctl", ["disable", target]);
};

/** Disable the user unit and reap any detached pidfile on Linux. */
const stopLinux = (): void => {
  // Always attempt `disable --now` (ignore failure): a bus that looked gone
  // at probe time may still accept the stop, and a leftover unit would
  // respawn against a detached daemon. Then reap any detached pidfile.
  tryRun("systemctl", ["--user", "disable", "--now", "openllmd.service"]);
  stopDetachedDaemon();
};

// ─── Supervisor state (real, not a boolean) ──────────────────────────
// `is-active`/`state = running` answers "does the supervisor have a process",
// NOT "is the daemon actually serving". A daemon crash-looping on its listener
// bind (e.g. port in use) flickers through `active`/`running` between respawns
// and reports "running" — the bug this replaces. We now surface the supervisor's
// REAL state (systemd sub-state + restart count + last exit; launchd pid + last
// exit) and pair it with a live `/status` probe (see `serviceStatus`) so a crash
// loop reads as `activating (auto-restart) · N restarts` + `health: NOT
// responding` instead of a falsely reassuring "running".

/** Parse `key=value` lines (systemctl show output) into a record. */
export const parseKeyValues = (out: string): Record<string, string> => {
  const rec: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) rec[line.slice(0, eq)] = line.slice(eq + 1).trim();
  }
  return rec;
};

/** Render a systemd `show` record into a human supervisor line. Pure. */
export const renderSystemdSupervisor = (f: Record<string, string>): string => {
  const active = f.ActiveState ?? "unknown";
  const sub = f.SubState ?? "";
  const parts = [sub && sub !== active ? `${active} (${sub})` : active];
  const n = Number.parseInt(f.NRestarts ?? "", 10);
  if (Number.isFinite(n) && n > 0) parts.push(`${n} restarts`);
  const exit = Number.parseInt(f.ExecMainStatus ?? "", 10);
  if (Number.isFinite(exit) && exit !== 0) parts.push(`last exit ${exit}`);
  return parts.join(" · ");
};

/** Parse the fields we need from `launchctl print` output. */
export const parseLaunchctlPrint = (
  out: string,
): { running: boolean; pid: number | null; lastExitCode: number | null } => {
  const pidMatch = out.match(/\bpid = (\d+)/);
  const exitMatch = out.match(/last exit code = (\d+)/); // `(none)` → no match
  return {
    running: /state = running/.test(out) || pidMatch !== null,
    pid: pidMatch ? Number.parseInt(pidMatch[1], 10) : null,
    lastExitCode: exitMatch ? Number.parseInt(exitMatch[1], 10) : null,
  };
};

/** Render parsed launchd fields into a human supervisor line. Pure. */
export const renderLaunchdSupervisor = (s: {
  running: boolean;
  pid: number | null;
  lastExitCode: number | null;
}): string => {
  if (s.running) return s.pid !== null ? `running (pid ${s.pid})` : "running";
  const exit =
    s.lastExitCode !== null && s.lastExitCode !== 0
      ? ` · last exit ${s.lastExitCode}`
      : "";
  return `not running${exit}`;
};

export type TSupervisorInfo = {
  readonly kind: TSupervisorKind;
  readonly pid: number | null;
  /** Status `supervisor:` value — `launchd · <detail>` / `systemd · <detail>` / `detached (pid N)` / `none`. */
  readonly state: string;
};

/** Capture the daemon supervisor once for callers that need both state and PID. */
export const supervisorInfo = (): TSupervisorInfo => {
  // Prefer a live detached pidfile first: an enable-failure fallback may leave
  // a loaded unit on disk while the real daemon is detached — status must
  // name the process that is actually serving.
  const detached = readLiveDetachedDaemon();
  if (detached !== null) {
    return {
      kind: "detached",
      state: formatSupervisorKind("detached", detached.pid),
      pid: detached.pid,
    };
  }
  if (isMac) {
    // `launchctl print` exits non-zero (empty capture) when the label isn't
    // bootstrapped at all.
    const out = capture("launchctl", ["print", guiTarget()]);
    if (out.length > 0) {
      const parsed = parseLaunchctlPrint(out);
      return {
        kind: "launchd",
        state: formatSupervisorKind(
          "launchd",
          parsed.pid,
          renderLaunchdSupervisor(parsed),
        ),
        pid: parsed.pid,
      };
    }
  } else if (systemdUserBusAvailable()) {
    const out = capture("systemctl", [
      "--user",
      "show",
      "-p",
      "LoadState,ActiveState,SubState,NRestarts,ExecMainStatus,Result,MainPID",
      "openllmd.service",
    ]);
    const fields = parseKeyValues(out);
    // A loaded unit (even inactive) means systemd owns this install.
    if (out.length > 0 && fields.LoadState === "loaded") {
      const pid = Number.parseInt(fields.MainPID ?? "", 10);
      return {
        kind: "systemd",
        state: formatSupervisorKind(
          "systemd",
          Number.isFinite(pid) && pid > 0 ? pid : null,
          renderSystemdSupervisor(fields),
        ),
        pid: Number.isFinite(pid) && pid > 0 ? pid : null,
      };
    }
  }
  return { kind: "none", state: formatSupervisorKind("none", null), pid: null };
};

/** Human-readable supervisor kind/state string for status output. */
export const supervisorState = (): string => supervisorInfo().state;

/**
 * The RUNNING daemon's PID as reported by the service supervisor — launchd on
 * macOS, systemd `MainPID` on Linux, or the detached pidfile — or null when no
 * daemon is live. Callers running as a SEPARATE process (e.g. `openllm doctor`)
 * must use this, never `process.pid`, to inspect the daemon's own process tree.
 */
export const supervisorPid = (): number | null => supervisorInfo().pid;

/**
 * Probe the running daemon's read-only `/status` (see `health.ts`/`main.ts`).
 * A successful fetch is the authoritative "actually serving" signal — and the
 * only source of the LIVE sandbox posture (the CLI never ran the sandbox). Short
 * timeout so a hung daemon can't hang the CLI; null on any failure.
 */
const probeHealth = async (port: number): Promise<TDaemonHealth | null> => {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/status`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok ? ((await res.json()) as TDaemonHealth) : null;
  } catch {
    return null;
  }
};

/**
 * Register + start the service in full self-restore mode. Idempotent. Refuses
 * to register a from-source run (would point the service at `bun`).
 */
const rejectSourceServiceRegistration = (): never => {
  process.stderr.write(
    "refusing to register a service from a source run.\n" +
      "Build + install the compiled binary first: bun run daemon:dist && bun run daemon:dist:install\n",
  );
  process.exit(2);
};

/**
 * Register and start the supervised daemon once the credential gate has proof;
 * no-ops (returns false) when the account is not yet ready.
 */
const startServiceAfterCredentialGate = (
  gate: TCredentialGateResult,
): boolean => {
  if (!hasCredentialProof(gate)) return false;
  if (DAEMON_VERSION === "0.0.0-dev") rejectSourceServiceRegistration();
  const binPath = serviceBinPath();
  writeEnvFileIfNeeded();
  // An explicit OPENLLM_DAEMON_AUTO_UPDATE at registration is persisted to
  // the env file BEFORE the service first boots — so a `daemon:dist` install that
  // sets it `0` can't be clobbered by a self-update on the daemon's first tick.
  // Mirrors how writeEnvFileIfNeeded persists an explicit cloud-origin/port.
  const autoUpdateEnv = process.env.OPENLLM_DAEMON_AUTO_UPDATE;
  if (autoUpdateEnv !== undefined) {
    setAutoUpdate(autoUpdateEnv !== "0" && autoUpdateEnv !== "false");
  }
  hardenMacBinary(binPath); // arm64 SIGKILLs an unsigned binary launchd spawns
  const listen = `http://127.0.0.1:${servicePort()}`;
  if (isMac) {
    startMac(binPath);
    process.stdout.write(
      `openllm v${DAEMON_VERSION} started in self-restore mode (listening on ${listen}).\n`,
    );
    return true;
  }
  const detachedBefore = readLiveDetachedDaemon();
  let mode: "systemd" | "detached";
  try {
    mode = startLinux(binPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[openllm] ${detail}\n`);
    return false;
  }
  if (mode === "detached") {
    const live = readLiveDetachedDaemon();
    const pid = live?.pid;
    const reused =
      detachedBefore !== null &&
      live !== null &&
      detachedBefore.pid === live.pid;
    const pidNote = pid !== undefined ? `pid ${pid}; ` : "";
    process.stdout.write(
      reused
        ? // Reused process may still be bound to its prior listen address —
          // do not claim the newly configured one.
          `openllm v${DAEMON_VERSION} already running detached${
            pid !== undefined ? ` (pid ${pid})` : ""
          }.\n` + "It is not supervised and will not restart at boot.\n"
        : `openllm v${DAEMON_VERSION} started detached (${pidNote}listening on ${listen}).\n` +
            "It is not supervised and will not restart at boot.\n",
    );
  } else {
    process.stdout.write(
      `openllm v${DAEMON_VERSION} started in self-restore mode (listening on ${listen}).\n`,
    );
  }
  return true;
};

/** Start the platform service (launchd/systemd) for the daemon. */
export const serviceStart = (): boolean => {
  // Refuse a from-source run BEFORE the credential gate can prompt for or
  // persist a key: a dev run is rejected either way, so it must never solicit
  // credentials just to exit(2). Mirrors serviceRestart, which runs the same
  // guard ahead of stopping a healthy service.
  if (DAEMON_VERSION === "0.0.0-dev") rejectSourceServiceRegistration();
  const gate = requireServiceApiKey("human", serviceEnvFilePath());
  if (!gate.ok) {
    process.stderr.write(gate.message);
    return false;
  }
  return startServiceAfterCredentialGate(gate);
};

export type TAwaitDaemonExitDeps = {
  /** Pid the stop just signalled (launchd's), or null. */
  readonly stoppedPid: number | null;
  /** Pid holding the hold-journal flock now, or null when free. */
  readonly journalHolder?: () => number | null;
  /** Blocks until the hold-journal flock is released. */
  readonly waitForRelease?: () => void;
};

/**
 * Wait for the daemon the stop just signalled to actually exit. Event-driven,
 * no deadline: it blocks on the hold-journal flock, which the kernel releases
 * the moment that process dies — after its drain, however slow the machine,
 * or launchd's own SIGKILL. Anything else holding the state dir is left to
 * the survivor checks. Returns whether it waited.
 */
export const awaitDaemonExit = (deps: TAwaitDaemonExitDeps): boolean => {
  if (deps.stoppedPid === null) return false;
  const holder = (deps.journalHolder ?? holdJournalSurvivorPid)();
  // 0: the flock is held but its pid is unreadable. Right after a bootout
  // that is the daemon just signalled; any other holder is left to the
  // survivor checks.
  if (holder !== deps.stoppedPid && holder !== 0) return false;
  (deps.waitForRelease ?? waitForHoldJournalRelease)();
  return true;
};

/**
 * Stop the service and disable all self-restore. Idempotent.
 * @returns false when a detached daemon survived the stop.
 */
/** launchd's pid for the daemon label, read directly (not detached-first). */
const launchdDaemonPid = (): number | null => {
  const out = capture("launchctl", ["print", guiTarget()]);
  return out.length > 0 ? parseLaunchctlPrint(out).pid : null;
};

/**
 * Stop the platform service and wait for the daemon it signalled to exit.
 * `launchctl bootout` returns while the daemon is still draining, holding the
 * hold-journal lock; judging survivors at once read that exiting daemon as
 * one, failed every `openllm daemon restart` (the installer's, so the app's
 * Update) and left the service booted out and disabled until a manual start.
 * The update lease stays in its `restart` phase meanwhile, so status reads
 * "restarting".
 */
const stopPlatformService = (): void => {
  if (!isMac) {
    stopLinux();
    return;
  }
  const launchdPid = launchdDaemonPid();
  stopMac();
  // Mac path has no detached fallback today, but clear a stale pidfile anyway.
  stopDetachedDaemon();
  awaitDaemonExit({ stoppedPid: launchdPid });
};

export const serviceStop = (): boolean => {
  stopPlatformService();
  const survivor = readLiveDetachedDaemon();
  if (survivor !== null) {
    process.stderr.write(
      `[openllm] detached daemon pid ${survivor.pid} is still running after stop` +
        ` — if stop refused to signal it, run: kill ${survivor.pid}\n`,
    );
    return false;
  }
  // Concurrent start can leave a flock winner serving with no pidfile — the
  // hold-journal lock is the remaining identity of that process.
  const journalPid = holdJournalSurvivorPid();
  if (journalPid !== null) {
    const pidPart =
      journalPid > 0 ? ` pid ${String(journalPid)}` : " holding the state dir";
    process.stderr.write(
      `[openllm] detached daemon${pidPart} is still running after stop` +
        (journalPid > 0
          ? ` — if stop refused to signal it, run: kill ${String(journalPid)}\n`
          : "\n"),
    );
    return false;
  }
  process.stdout.write("openllm stopped; self-restore disabled.\n");
  return true;
};

/**
 * Stop then start — picks up a changed binary/config. Credential onboarding runs
 * first, so a failed/cancelled restart leaves an existing service untouched.
 */
export const serviceRestart = (): boolean => {
  const gate = requireServiceApiKey("human", serviceEnvFilePath());
  if (!gate.ok) {
    process.stderr.write(gate.message);
    return false;
  }
  // Keep the credential/persistence gate ahead of stop: cancelling or failing
  // onboarding must leave a currently healthy service running. The source-build
  // guard must also run before stop, otherwise a rejected dev restart could
  // disable a healthy production service.
  if (DAEMON_VERSION === "0.0.0-dev") rejectSourceServiceRegistration();
  if (!serviceStop()) return false;
  return startServiceAfterCredentialGate(gate);
};

export type TKickstartSupervisedDaemonDeps = {
  /**
   * Command runner used instead of the real `launchctl` spawn. Tests MUST pass
   * this on darwin so a suite never kickstarts the developer's installed
   * daemon label.
   */
  readonly run?: (cmd: string, args: readonly string[]) => boolean;
};

/**
 * Re-launch the supervised daemon immediately on macOS via
 * `launchctl kickstart -k`, bypassing launchd's `ThrottleInterval` (that floor
 * only applies to KeepAlive respawns after a natural exit — the ~10s macOS
 * self-update gap in `docs/audit/2026-10-20-deploy-zero-downtime.md`).
 *
 * Does NOT touch the crash-loop floor: `ThrottleInterval` stays in the plist,
 * and `boot-guard.ts` remains the hard ceiling. Returns whether kickstart was
 * invoked successfully. Linux returns false — callers should `process.exit` and
 * let systemd's `RestartSec` (2s) relaunch, OR call {@link restartForUpdate}
 * which also respawns a detached daemon.
 */
export const kickstartSupervisedDaemon = (
  deps: TKickstartSupervisedDaemonDeps = {},
): boolean => {
  if (!isMac) return false;
  const run = deps.run ?? tryRun;
  return run("launchctl", ["kickstart", "-k", guiTarget()]);
};

/**
 * Restart path used by the binary updater after a swap. macOS kickstarts
 * launchd; a detached Linux daemon is respawned in place with a bounded
 * readiness owner (issue #1145 H5); a systemd unit returns false so the
 * caller can exit and let `RestartSec` relaunch.
 */
/**
 * Outcome of {@link restartForUpdate}. `"keep"` means the replacement failed
 * and the caller must NOT exit — otherwise boolean true/false both mean the
 * caller should exit (kickstarted / respawned, or systemd RestartSec).
 */
export type TRestartForUpdateResult = boolean | "keep";

export type TRestartForUpdateDeps = TKickstartSupervisedDaemonDeps & {
  /**
   * Previous control/presence session id (for readiness). Defaults to the
   * live control-channel session when available.
   */
  readonly previousControlSessionId?: string | null;
  /** Override the detached readiness wait (tests). */
  readonly awaitReady?: typeof awaitDetachedUpdateReady;
  /** Override listen yield (tests). */
  readonly yieldListen?: () => boolean;
  /** Override listen restore (tests). */
  readonly restoreListen?: () => unknown;
  /** Override hold-journal yield (tests). */
  readonly releaseJournal?: () => boolean;
  /** Override hold-journal re-acquire (tests). */
  readonly acquireJournal?: () => () => void;
};

/**
 * Detached self-update: yield listen + hold journal, spawn the replacement
 * (skipping detached-start.lock — replace path), wait for loopback + a NEW
 * control/presence session, then return true so the caller exits. On any
 * failure, kill the replacement, restore listen + journal + pidfile, and
 * return `"keep"`.
 */
const spawnDetachedReplacementWithReadiness = async (
  deps: TRestartForUpdateDeps,
): Promise<TRestartForUpdateResult> => {
  const previous = readLiveDetachedDaemon();
  const previousPid = previous?.pid ?? process.pid;
  let previousSession = deps.previousControlSessionId ?? null;
  if (previousSession === null && deps.previousControlSessionId === undefined) {
    try {
      const { controlSessionId } = await import("./control-channel");
      previousSession = controlSessionId();
    } catch {
      previousSession = null;
    }
  }

  const yieldListen = deps.yieldListen ?? yieldListenPort;
  const restoreListen = deps.restoreListen ?? restoreListenPort;
  const releaseJournal = deps.releaseJournal ?? releaseHoldJournalLock;
  const acquireJournal = deps.acquireJournal ?? acquireHoldJournalLock;
  const awaitReady = deps.awaitReady ?? awaitDetachedUpdateReady;

  // Yield listen BEFORE spawn so the replacement can bind immediately.
  const yieldedListen = yieldListen();
  const yieldedJournal = releaseJournal();
  let replacement;
  try {
    replacement = startDetachedDaemon(serviceBinPath(), {
      replace: true,
      portYielded: true,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `[openllm] detached self-update spawn failed; keeping current daemon (${detail})\n`,
    );
    if (yieldedListen) {
      try {
        restoreListen();
      } catch (restoreError) {
        process.stderr.write(
          `[openllm] failed to restore listen after spawn failure (${restoreError instanceof Error ? restoreError.message : String(restoreError)})\n`,
        );
      }
    }
    if (yieldedJournal) {
      try {
        acquireJournal();
      } catch {
        // best-effort
      }
    }
    if (previous !== null) {
      try {
        writeDetachedPidfile(previous);
      } catch {
        // best-effort
      }
    }
    return "keep";
  }

  const ready = await awaitReady({
    replacement,
    previousPid,
    previousControlSessionId: previousSession,
  });
  if (ready.ok) return true;

  process.stderr.write(
    `[openllm] detached self-update readiness failed (${ready.reason}: ${ready.detail}); keeping current daemon\n`,
  );
  terminateFailedReplacement(replacement);
  if (previous !== null) {
    try {
      writeDetachedPidfile(previous);
    } catch {
      // best-effort
    }
  }
  if (yieldedListen) {
    try {
      restoreListen();
    } catch (restoreError) {
      process.stderr.write(
        `[openllm] failed to restore listen after readiness failure (${restoreError instanceof Error ? restoreError.message : String(restoreError)})\n`,
      );
    }
  }
  if (yieldedJournal) {
    try {
      acquireJournal();
    } catch {
      // best-effort
    }
  }
  return "keep";
};

export const restartForUpdate = async (
  deps: TRestartForUpdateDeps = {},
): Promise<TRestartForUpdateResult> => {
  if (isMac) return kickstartSupervisedDaemon(deps);
  const info = supervisorInfo();
  if (info.kind === "detached" || readLiveDetachedDaemon() !== null) {
    // This process IS the live detached daemon (or its pidfile still points at
    // one). Own replacement readiness; return "keep" on failure so this process
    // stays up.
    return spawnDetachedReplacementWithReadiness(deps);
  }
  // Pidfile missing (e.g. cleared by a transient `ps` failure before the
  // null-read fix) but this process is still the serving daemon on the
  // no-systemd path — `restartForUpdate` only runs from the live daemon
  // during a binary swap, so kind "none" means we must respawn ourselves.
  // A unit file means systemd owns this install (e.g. the bus is briefly
  // unreachable): let `Restart=` relaunch it rather than racing a detached copy.
  if (info.kind === "none" && !existsSync(unitPath())) {
    return spawnDetachedReplacementWithReadiness(deps);
  }
  return false;
};

/**
 * Stop the service AND remove its registration entirely (full uninstall) —
 * stronger than `stop`, which only disables self-restore but leaves the launch
 * agent / systemd unit file on disk. Stops the running daemon + any self-restore
 * first (so nothing relaunches mid-removal), then deletes the plist / unit file
 * and reloads the user manager on Linux. Returns the path it removed, or null if
 * no registration was present. Best-effort + idempotent. Used by
 * `openllmd uninstall`.
 */
export type TServiceUninstallResult = {
  /** Registration path removed, or null when none was present. */
  readonly removedPath: string | null;
  /**
   * Detached daemon still running after the stop attempt — pidfile identity, or
   * the hold-journal holder when the pidfile was cleared under a live flock
   * winner (0 when the flock is held but the holder pid is unreadable).
   */
  readonly survivorPid: number | null;
  /**
   * Detached daemon pid that was live before the stop and is gone after —
   * so uninstall can say "stopped the daemon (detached, pid N)" instead of
   * "no registration found" when there was never a launchd/systemd unit.
   */
  readonly stoppedDetachedPid: number | null;
};

export const serviceUninstall = (): TServiceUninstallResult => {
  // Snapshot a live detached daemon before stop so uninstall messaging can
  // distinguish "stopped a detached daemon" from "nothing was running".
  const detachedBefore = readLiveDetachedDaemon();
  // 1. Stop + disable self-restore so nothing respawns while we tear down.
  stopPlatformService();
  // Always reap a detached daemon (Linux fallback, or a stale pidfile on macOS).
  stopDetachedDaemon();
  // Keep the record of a daemon that survived the stop, so it can still be
  // found and stopped; a stale pidfile is cleared by readLiveDetachedDaemon.
  const survivor = readLiveDetachedDaemon();
  const journalSurvivor = survivor === null ? holdJournalSurvivorPid() : null;
  const survivorPid = survivor?.pid ?? journalSurvivor;
  if (survivorPid !== null) {
    const who =
      survivorPid > 0 ? `pid ${String(survivorPid)}` : "holding the state dir";
    process.stderr.write(
      `[openllm] detached daemon ${who} is still running; stop it and re-run uninstall\n`,
    );
  }
  // 2. Remove the registration file itself.
  const path = isMac ? plistPath() : unitPath();
  const existed = existsSync(path);
  rmSync(path, { force: true });
  // Linux: always attempt daemon-reload (ignore failure) so a removed unit
  // cannot linger in the user manager's in-memory view.
  if (!isMac && existed) {
    tryRun("systemctl", ["--user", "daemon-reload"]);
  }
  const stoppedDetachedPid =
    detachedBefore !== null && survivorPid === null ? detachedBefore.pid : null;
  return {
    removedPath: existed ? path : null,
    survivorPid,
    stoppedDetachedPid,
  };
};

export type TStatusFields = {
  readonly version: string;
  readonly supervisor: string;
  readonly health: TDaemonHealth | null;
  readonly identityConflictStopped?: boolean;
  /**
   * The update replacing the binary right now, whoever runs it (the daemon's
   * auto-update, the desktop app, the CLI, an installer) — the same update
   * lease every updater takes and every surface reads. Read from the lease
   * file, so it shows while the daemon is down mid-restart too.
   */
  readonly update?: TUpdateLease | null;
  readonly port: number;
  readonly binary: string;
  readonly stateDir: string;
  readonly logFile: string;
  readonly stdoutLog: string;
  readonly stderrLog: string;
};

/** Pad a status row label to the status table width. */
const padStatusLabel = (label: string, width: number): string => {
  const spaces = Math.max(1, width - label.length);
  return `  ${label}: ${" ".repeat(spaces)}`;
};

/**
 * Format the daemon status block in one place so it can be tested independently.
 * Keep labels aligned so the values scan quickly and the output can evolve safely.
 */
export const formatStatus = (fields: TStatusFields): string => {
  const update = fields.update ?? fields.health?.update ?? null;
  const unknown =
    update !== null
      ? "unknown (daemon not responding — updating)"
      : "unknown (daemon not responding)";
  const rows: ReadonlyArray<{
    readonly label: string;
    readonly value: string;
  }> = [
    {
      label: "running",
      value: fields.health !== null ? `v${fields.health.version}` : unknown,
    },
    ...(fields.health === null && fields.identityConflictStopped === true
      ? [
          {
            label: "stopped",
            value: "identity conflict — this key is now used by another device",
          },
        ]
      : []),
    ...(update !== null
      ? [{ label: "updating", value: describeUpdateLease(update) }]
      : []),
    {
      label: "installed",
      value: `v${fields.health?.installed_version ?? fields.version}`,
    },
    {
      label: "supervisor",
      value: fields.supervisor,
    },
    {
      label: "health",
      value:
        fields.health !== null
          ? `serving on 127.0.0.1:${fields.port}`
          : `NOT responding on 127.0.0.1:${fields.port}`,
    },
    {
      label: "sandbox",
      value: fields.health !== null ? fields.health.sandbox : unknown,
    },
    {
      label: "cloud",
      value: fields.health !== null ? fields.health.cloud_state : unknown,
    },
    {
      label: "cloud origin",
      value: fields.health !== null ? fields.health.cloud_origin : unknown,
    },
    {
      label: "port",
      value: String(fields.port),
    },
    {
      label: "binary",
      value: fields.binary,
    },
    {
      label: "state dir",
      value: fields.stateDir,
    },
    {
      label: "logs",
      value: fields.logFile,
    },
    {
      label: "stdout",
      value: fields.stdoutLog,
    },
    {
      label: "stderr",
      value: fields.stderrLog,
    },
  ];
  const width = Math.max(...rows.map((row) => row.label.length)) + 1;
  // The header is the RUNNING daemon's version (its live /status). The file on
  // disk can be newer: a swap whose daemon code is unchanged does not restart
  // the daemon, so say so instead of reporting the file as if it were running.
  const running = fields.health?.version;
  const installed = fields.health?.installed_version ?? fields.version;
  const header =
    running === undefined
      ? update !== null
        ? `openllm v${fields.version} (installed; updating — daemon not responding yet)`
        : `openllm v${fields.version} (installed; daemon not responding)`
      : running === installed
        ? `openllm v${running}`
        : `openllm v${running} running · v${installed} installed (daemon code unchanged — applies on next restart)`;
  return [
    header,
    ...rows.map((row) => `${padStatusLabel(row.label, width)}${row.value}`),
    "",
  ].join("\n");
};

/**
 * Print the daemon's RUN state. Two independent signals:
 *   - supervisor: `launchd · <detail>` / `systemd · <detail>` / `detached (pid N)` / `none` — which
 *                 mechanism (if any) owns the process;
 *   - health:     a live `/status` probe — the authoritative "actually serving"
 *                 signal, and the source of the live sandbox + cloud state.
 * Async because of the health probe.
 */
export const serviceStatus = async (): Promise<void> => {
  const port = servicePort();
  const supervisor = supervisorState();
  const health = await probeHealth(port);
  const logs = serviceLogPaths();
  const { apiKey, cloudOrigin } = daemonEnv();
  process.stdout.write(
    formatStatus({
      version: DAEMON_VERSION,
      supervisor,
      health,
      identityConflictStopped: hasRecordedIdentityConflict(apiKey, cloudOrigin),
      update: readUpdateLease(serviceBinPath()) ?? health?.update ?? null,
      port,
      binary: process.execPath,
      stateDir: stateDir(),
      logFile: logFilePath(),
      stdoutLog: logs.out,
      stderrLog: logs.err,
    }),
  );
};

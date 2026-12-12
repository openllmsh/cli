/**
 * `openllmd uninstall` — remove the OpenLLM DAEMON from this machine. It owns
 * only the daemon's own teardown; the CLI owns its own (`openllm uninstall`),
 * which delegates here first and then removes the CLI surface. So this leaves
 * CLI-owned state (the client ledgers, the `openllm` binary, run dir) in place.
 *
 * Order matters — we STOP the self-restoring service FIRST (so launchd /
 * systemd can't relaunch the daemon mid-teardown), then delete daemon state:
 *
 *   1. confirm (destructive + irreversible — daemon credentials are deleted)
 *   2. stop + unregister the background service (launch agent / systemd unit)
 *   3. remove shell completion (rc line + fish file)
 *   4. remove the `openllmd` PATH symlink (only if it's ours)
 *   5. delete DAEMON state under `~/.openllm` — the `openllmd` binary, paired
 *      API key, encryption keypair, sessions, logs — while PRESERVING CLI-owned
 *      entries (see `CLI_OWNED_ENTRIES`). OPTIONALLY also preserve
 *      `~/.openllm/cli` (the subscription logins) so a later reinstall reuses
 *      them instead of re-authenticating.
 *
 * The running process keeps executing from its already-loaded binary even
 * after its file is unlinked (the inode survives until exit), so deleting the
 * state dir from within is safe; we exit at the end.
 */
import {
  existsSync,
  lstatSync,
  readdirSync,
  readlinkSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { postRecord } from "./cloud-client";
import { uninstallCompletion } from "./completion";
import {
  holdJournalSurvivorPid,
  readLiveDetachedDaemon,
} from "./detached-daemon";
import { stateDir } from "./env";
import { drainHoldOutbox, pendingHoldRecords } from "./hold-outbox";
import type { TServiceUninstallResult } from "./service";
import { serviceUninstall } from "./service";
import {
  classifySessionChildSurvivor,
  countLiveSessionHostsIn,
  formatSessionChildSurvivorBlock,
  listSurvivingSessionChildrenIn,
  stopLiveSessionHostsIn,
} from "./session-host-stop";

/** Write a line to uninstall stdout. */
const out = (s: string): void => {
  process.stdout.write(s);
};

/**
 * One-line summary of the service/daemon stop step. Exported for tests —
 * "no registration found" only when nothing was registered AND no detached
 * daemon was stopped.
 */
export const formatServiceUninstallLine = (
  result: Pick<TServiceUninstallResult, "removedPath" | "stoppedDetachedPid">,
): string => {
  if (result.removedPath !== null) {
    return `  ✓ stopped + unregistered the service (${result.removedPath})\n`;
  }
  if (result.stoppedDetachedPid !== null) {
    return `  ✓ stopped the daemon (detached, pid ${String(result.stoppedDetachedPid)})\n`;
  }
  return "  ✓ service stopped (no registration found)\n";
};

/**
 * One-line summary of session-host teardown. `liveBefore` is the count
 * snapshotted before the daemon was stopped (hosts may exit with it);
 * `stopped` is how many `stopLiveSessionHosts` itself signalled.
 */
/**
 * Session hosts an older top-level `openllm uninstall --yes` stopped before
 * delegating here (`OPENLLM_UNINSTALL_HOSTS_STOPPED`). Current CLI always
 * passes 0 and stops any remainder after this half succeeds; the env is kept
 * so a pre-stop CLI's count still shows on this half's line.
 */
export const hostsStoppedByCli = (
  env: Readonly<Record<string, string | undefined>>,
): number => {
  const n = Number.parseInt(env.OPENLLM_UNINSTALL_HOSTS_STOPPED ?? "", 10);
  return Number.isInteger(n) && n > 0 ? n : 0;
};

export const formatSessionHostsUninstallLine = (
  liveBefore: number,
  stopped: number,
): string => {
  const ended = Math.max(liveBefore, stopped);
  if (ended <= 0) return "  ✓ session hosts (none running)\n";
  const noun = ended === 1 ? "host" : "hosts";
  if (stopped > 0) {
    return `  ✓ stopped ${String(ended)} session ${noun}\n`;
  }
  return `  ✓ ended ${String(ended)} session ${noun} (with the daemon)\n`;
};

/** The `openllmd` binary the installers drop under the state dir. */
const binPath = (): string => join(stateDir(), "bin", "openllmd");

/**
 * The subscription logins live under `~/.openllm/cli/<provider>/home` (see
 * `cli-paths.ts`) — each vendor CLI's authenticated home. Preserving this
 * subtree across an uninstall lets a later reinstall reuse those logins instead
 * of re-authenticating.
 */
export const loginsDir = (): string => join(stateDir(), "cli");

/** True when there is at least one subscription login worth keeping. */
const hasLogins = (): boolean => {
  try {
    return existsSync(loginsDir()) && readdirSync(loginsDir()).length > 0;
  } catch {
    return false;
  }
};

/**
 * The daemon's OWN top-level state under `~/.openllm` — the exact set
 * `openllmd uninstall` removes. Self-contained: the daemon knows only its own
 * files and never enumerates the CLI's, so it can never wipe CLI-owned state
 * (the `clients/` ledgers, `bin/openllm`, `run/`, …). `cli/` (subscription
 * logins) is handled separately so it can be preserved. The daemon binary
 * `bin/openllmd` lives in the shared `bin/` and is removed on its own below.
 */
const DAEMON_STATE_ENTRIES: readonly string[] = [
  ".env", // paired API key + origin
  "state.json", // daemon runtime state (update cooldowns, boot history)
  "identity-conflict.json", // last identity-conflict stop
  "x25519-priv", // the daemon's encryption private key
  "sessions", // remote PTY + durable session-host state
  "debug", // debug artifacts
  "daemon.pid", // detached (no-systemd) daemon pidfile
  "openllm.log",
  "openllm.out.log",
  "openllm.err.log",
  "openllm.dev.log",
  // Legacy names (pre-rename) — still delete on uninstall if present.
  "openllmd.log",
  "openllmd.out.log",
  "openllmd.err.log",
  "openllmd.dev.log",
  "openllmd.diagnostics.jsonl",
  "openllm.diagnostics.jsonl",
];

/**
 * Stop every live durable session host under `~/.openllm/sessions` before the
 * directory is removed. Uses the shared unpinned session-host reader (not the
 * child-supervisor LC_ALL=C/TZ=UTC pin) so hosts from a prior release are
 * still recognized. Prefers ctl.sock when present + pid alive. Exported for tests.
 */
export const stopLiveSessionHosts = async (): Promise<number> =>
  stopLiveSessionHostsIn(join(stateDir(), "sessions"));

/**
 * Remove the daemon's own state, leaving every CLI-owned entry untouched. When
 * `keepLogins`, `~/.openllm/cli` is preserved too. Returns a one-line summary
 * for the caller to print. Exported for tests.
 */
export const pruneState = (keepLogins: boolean): string => {
  const dir = stateDir();
  if (!existsSync(dir)) return `state dir already gone (${dir})`;
  // The daemon binary is the daemon's, even though `bin/` is shared.
  rmSync(join(dir, "bin", "openllmd"), { force: true });
  for (const entry of DAEMON_STATE_ENTRIES) {
    rmSync(join(dir, entry), { recursive: true, force: true });
  }
  if (!keepLogins) rmSync(loginsDir(), { recursive: true, force: true });
  return keepLogins
    ? `removed daemon state, kept your subscription logins (${loginsDir()})`
    : `removed daemon state (${dir})`;
};

/**
 * Remove an `openllmd` PATH symlink ONLY when it's one we own — a symlink
 * resolving to OUR `bin/openllmd`. A real binary, or a link to a different
 * install, is left untouched (we never delete an unrelated `openllmd`). The
 * installers try `/usr/local/bin` then `~/.local/bin`, so check both.
 */
const removeOwnedLinks = (): string[] => {
  const removed: string[] = [];
  const ours = binPath();
  for (const dir of ["/usr/local/bin", join(homedir(), ".local", "bin")]) {
    const link = join(dir, "openllmd");
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(link);
    } catch {
      continue; // nothing there
    }
    if (!stat.isSymbolicLink()) continue; // a real file — not ours, leave it
    let target: string;
    try {
      target = resolve(dir, readlinkSync(link));
    } catch {
      continue;
    }
    if (target !== ours) continue; // points elsewhere — not ours
    try {
      unlinkSync(link);
      removed.push(link);
    } catch {
      // best-effort — a non-writable dir shouldn't abort the uninstall
    }
  }
  return removed;
};

/** The destructive-action gate. When CLI logins are `keepable`, the copy notes
 *  they can be preserved (the follow-up question decides) rather than claiming
 *  every credential is deleted. */
const confirmPrompt = (keepable: boolean): string =>
  `⚠️  This will remove the OpenLLM daemon from this machine:

  • stop and UNREGISTER the background service (launch agent / systemd unit),
    so it no longer self-restores on login or reboot
  • DELETE local state under ${stateDir()} — the paired API key and the
    daemon's encryption keypair${
      keepable ? "" : ", and your stored subscription CREDENTIALS"
    }
  • remove the openllmd binary, its PATH symlink, and shell completion
${
  keepable
    ? `\nYou'll then be asked whether to KEEP your subscription logins\n(${loginsDir()}) so a future reinstall can reuse them.\n`
    : ""
}
This is IRREVERSIBLE. You'll need to reinstall${
    keepable ? "" : " and reconnect your\nsubscriptions"
  } to use the daemon again.

Type 'yes' to continue: `;

/** The subscription-logins keep/remove question, shown after the uninstall is
 *  confirmed. Defaults to KEEP (an empty answer keeps them). */
const keepLoginsPrompt = (): string =>
  `Keep your subscription logins under\n${loginsDir()}\nso a future reinstall can reuse them (skip re-authenticating)? [Y/n] `;

/** True when the user passed an explicit non-interactive confirm flag. */
const hasYesFlag = (args: readonly string[]): boolean =>
  args.includes("--yes") || args.includes("-y");

/**
 * Confirm the destructive action. With `--yes`/`-y`, skip the prompt. In an
 * interactive shell, require the user to type `yes`. In a NON-interactive shell
 * without `--yes`, refuse (rather than read a misleading empty line) and tell
 * them how to proceed.
 */
const confirm = (args: readonly string[], keepable: boolean): boolean => {
  if (hasYesFlag(args)) return true;
  if (process.stdin.isTTY !== true) {
    process.stderr.write(
      "openllmd uninstall is destructive and needs confirmation.\n" +
        "Re-run in an interactive shell, or pass --yes to skip the prompt:\n" +
        "  openllmd uninstall --yes\n",
    );
    return false;
  }
  // Require the exact word the prompt asks for — no bare `y` shorthand for an
  // irreversible, credential-deleting action (the explicit -y/--yes flag is the
  // intentional non-interactive shorthand).
  const answer = (prompt(confirmPrompt(keepable)) ?? "").trim().toLowerCase();
  return answer === "yes";
};

/**
 * Decide whether to preserve `~/.openllm/cli`. `--keep-logins` /
 * `--remove-logins` settle it non-interactively; `--yes`/`-y` (explicit "don't
 * prompt me") defaults to a full clean; otherwise a TTY is asked, defaulting to
 * KEEP. Only called when there are subscription logins worth keeping.
 */
const keepLoginsDecision = (args: readonly string[]): boolean => {
  if (args.includes("--keep-logins")) return true;
  if (args.includes("--remove-logins")) return false;
  if (hasYesFlag(args)) return false;
  if (process.stdin.isTTY !== true) return false;
  const answer = (prompt(keepLoginsPrompt()) ?? "").trim().toLowerCase();
  return answer === "" || answer === "y" || answer === "yes";
};

/**
 * Run `openllmd uninstall`. Exits the process (0 on completion, 1 on abort).
 */
export const runUninstall = async (args: readonly string[]): Promise<never> => {
  const keepable = hasLogins();
  if (!confirm(args, keepable)) {
    out("\nAborted — nothing was removed.\n");
    process.exit(1);
  }
  const keepLogins = keepable && keepLoginsDecision(args);

  out("\nRemoving the OpenLLM daemon…\n");

  // Snapshot live session hosts BEFORE stopping the daemon — durable hosts
  // normally survive, but a process-group stop / prior CLI `--yes` pass can
  // leave the post-stop scan empty while hosts did end for this uninstall.
  const sessionsRoot = join(stateDir(), "sessions");
  const liveHostsBefore = countLiveSessionHostsIn(sessionsRoot);

  // 1. Stop + unregister the service (kills self-restore + detached daemon).
  const removedService = serviceUninstall();
  out(formatServiceUninstallLine(removedService));

  // 1b. Stop durable session hosts before their registry directory is removed.
  const stoppedHosts = await stopLiveSessionHosts();
  out(
    formatSessionHostsUninstallLine(
      liveHostsBefore,
      stoppedHosts + hostsStoppedByCli(process.env),
    ),
  );

  // Never claim success / delete state while an OpenLLM process is still live.
  // Deleting daemon.pid while a detached daemon survives is what left bots with
  // orphan processes after `openllm uninstall --yes --remove-logins`.
  if (removedService.survivorPid !== null) {
    const who =
      removedService.survivorPid > 0
        ? `pid ${String(removedService.survivorPid)}`
        : "holding the state dir";
    out(
      `\nUninstall stopped — detached daemon ${who} is still running.\n` +
        "Stop it (or kill that process) and re-run uninstall.\n",
    );
    process.exit(1);
  }
  const leftover = readLiveDetachedDaemon();
  if (leftover !== null) {
    out(
      `\nUninstall stopped — detached daemon pid ${leftover.pid} is still running.\n` +
        "Stop it (or kill that process) and re-run uninstall.\n",
    );
    process.exit(1);
  }
  const journalLeftover = holdJournalSurvivorPid();
  if (journalLeftover !== null) {
    const who =
      journalLeftover > 0
        ? `pid ${String(journalLeftover)}`
        : "holding the state dir";
    out(
      `\nUninstall stopped — detached daemon ${who} is still running.\n` +
        "Stop it (or kill that process) and re-run uninstall.\n",
    );
    process.exit(1);
  }
  const sessionChildren = listSurvivingSessionChildrenIn(
    join(stateDir(), "sessions"),
  );
  for (const survivingChild of sessionChildren) {
    const kind = classifySessionChildSurvivor(survivingChild);
    if (kind === "unverified-foreign") {
      // Pid may be recycled into an unrelated process — warn, never kill-hint,
      // and do not fail uninstall solely on an unverified uncorroborated leader.
      out(
        `\nNote — a session process may still be running (pid ${String(survivingChild.childPid)}, unverified); continuing uninstall.\n`,
      );
      continue;
    }
    out(formatSessionChildSurvivorBlock(survivingChild, kind));
    process.exit(1);
  }

  // 2. Shell completion.
  const completion = uninstallCompletion();
  out(
    completion.length > 0
      ? `  ✓ removed shell completion (${completion.join(", ")})\n`
      : "  ✓ shell completion (none found)\n",
  );

  // 3. PATH symlink (only if it's ours).
  const links = removeOwnedLinks();
  out(
    links.length > 0
      ? `  ✓ removed PATH symlink (${links.join(", ")})\n`
      : "  ✓ PATH symlink (none owned by us)\n",
  );

  // 4. Deliver queued hold and team-hop records first (bounded). A hold that
  //    stays undelivered is charged in full by the cloud's hold sweep.
  if (pendingHoldRecords() > 0) {
    await drainHoldOutbox(postRecord).catch(() => undefined);
    const left = pendingHoldRecords();
    out(
      left === 0
        ? "  ✓ delivered pending usage records\n"
        : `  ! ${left} usage record(s) could not be delivered\n`,
    );
  }

  // 5. Daemon state — binary, API key, keypair, sessions, logs — while leaving
  //    CLI-owned entries in place. When the user opted to keep them, the
  //    subscription logins under `~/.openllm/cli` also survive.
  out(`  ✓ ${pruneState(keepLogins)}\n`);

  if (keepLogins) {
    out(
      `\nOpenLLM daemon removed. Your subscription logins were kept at\n${loginsDir()}\nso a reinstall can reuse them.\n`,
    );
  } else {
    out("\nOpenLLM daemon removed.\n");
  }
  // When `openllm uninstall` delegated here it removes the CLI surface next and
  // prints the authoritative summary, so don't nudge toward it redundantly.
  if (process.env.OPENLLM_UNINSTALL_DELEGATED !== "1") {
    out(
      "The openllm CLI is left installed — run `openllm uninstall` to remove everything.\n",
    );
  }
  process.exit(0);
};

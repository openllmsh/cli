/**
 * Antigravity through the official `agy` CLI: whether it is signed in, its
 * quota and its models — all from documented `agy` surfaces, never by reading
 * its token or calling Google's endpoints ourselves.
 *
 *   signed in  — metadata only: the isolated keychain lists a `gemini` item
 *                (macOS; readiness-gated so nothing can prompt) or `agy`'s own
 *                token file exists (its file store). Never spawns `agy`.
 *   usage      — `agy -p "/usage" --output-format json`: print mode answers
 *                read-only slash commands without a model call (agy changelog).
 *   models     — `agy models`: one `id<TAB>name` row per model.
 *   refused    — a failed run whose own log (`--log-file`, in the run's
 *                scratch dir) shows Google refusing the stored sign-in.
 *
 * Every spawn runs under the isolated HOME with the keychain gate `present`
 * and the daemon sandbox wrap, like inference (`antigravity-headless.ts`).
 */

import { rmSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TProviderUsageSnapshot } from "@openllmsh/sdk/protocol";
import { logError } from "../logger";
import { antigravitySpawnEnv } from "../native-runtime/antigravity-env";
import { sandboxSpawnArgs } from "../sandbox/exec";
import { unwrapAntigravityCliSpawn } from "../sandbox/policy";
import { daemonTempDir } from "../sandbox/working-set";
import { parseAgyVerifyUrl } from "./antigravity-cli-login";
import type { TAntigravityQuota } from "./antigravity-usage";
import {
  ANTIGRAVITY_PLANS_URL,
  antigravityQuotaSnapshot,
  summaryQuota,
} from "./antigravity-usage";
import {
  beginAgyVerificationRun,
  noteAgySignedOut,
  noteAgyVerification,
} from "./antigravity-verification";
import type { TStoreRead } from "./util";
import {
  ensureKeychainReady,
  ensureNoBrowserShimDir,
  findKeychainServices,
  observeKeychainReady,
} from "./util";

/** The keychain service `agy` saves its sign-in under. */
export const AGY_KEYCHAIN_SERVICE = "gemini";

/** `agy`'s file-store token (used when the keychain is unavailable). */
export const agyTokenFilePath = (home: string): string =>
  join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");

export type TAgyKeychain = {
  readonly observe: (home: string) => Promise<TStoreRead<void>>;
  readonly ensure: (home: string) => Promise<TStoreRead<void>>;
  readonly services: (
    home: string,
    prefix: string,
  ) => Promise<TStoreRead<ReadonlyArray<string>>>;
};

const defaultKeychain: TAgyKeychain = {
  observe: (home) => observeKeychainReady(home),
  ensure: (home) => ensureKeychainReady(home),
  services: (home, prefix) => findKeychainServices(home, prefix),
};

/**
 * Is `agy` signed in under `home`? Metadata only and never spawns. The
 * keychain is only listed when the passive readiness check reports it
 * unlocked, so a locked keychain can never raise a dialog.
 */
export const agyCliSignedIn = async (
  home: string,
  keychain: TAgyKeychain = defaultKeychain,
): Promise<boolean> => {
  try {
    const file = statSync(agyTokenFilePath(home));
    if (file.isFile() && file.size > 0) return true;
  } catch {
    // no file store
  }
  if ((await keychain.observe(home)).kind !== "present") return false;
  const services = await keychain.services(home, AGY_KEYCHAIN_SERVICE);
  return (
    services.kind === "present" && services.value.includes(AGY_KEYCHAIN_SERVICE)
  );
};

// ─── One-shot agy commands ─────────────────────────────────────────────────

export type TAgyRun = (args: {
  readonly argv: ReadonlyArray<string>;
  readonly env: Record<string, string>;
  readonly cwd: string;
  readonly timeoutMs: number;
}) => Promise<{ readonly code: number | null; readonly stdout: string }>;

/**
 * Print mode's notice that it is starting an interactive sign-in: agy writes
 * "Authentication required. Please visit the URL to log in" to stderr and
 * waits (60 s and more) for a sign-in nobody can give it here. It does so
 * whenever its silent sign-in fails — Google refused the stored sign-in, OR
 * Google could not be reached to refresh it, OR agy could not read it at all
 * (agy 1.5.24 – 1.6.1). So the notice only stops the wait early; whether the
 * sign-in itself was refused is read off the run's log
 * ({@link agySignInRefused}).
 *
 * Anchored to the whole sentence: the bare phrase can appear in anything
 * else agy prints (an MCP server's own sign-in, say).
 */
const AGY_AUTH_REQUIRED_RE =
  /Authentication required\. Please visit the URL to log in/;

/** How much of stderr's end is carried over, for a marker split across
 *  chunks: longer than the marker sentence. */
const AGY_STDERR_TAIL_CHARS = 256;

const defaultRun: TAgyRun = async (args) => {
  const proc = Bun.spawn([...args.argv], {
    cwd: args.cwd,
    env: args.env,
    stdin: "ignore",
    stdout: "pipe",
    // Native stderr is not a safe diagnostic channel (may carry secrets, and
    // here Google's sign-in link): it is only tested against the fixed
    // sign-in notice below — never returned, stored or logged.
    stderr: "pipe",
  });
  const stream = proc.stdout as ReadableStream<Uint8Array>;
  const errReader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
  // At the deadline, or once agy waits for a sign-in that cannot happen
  // here: SIGKILL (agy can ignore SIGTERM), cancel the stdout read, and stop
  // waiting shortly after — a child it left behind may hold the pipe open
  // even after agy itself exits. The deadline stays armed until BOTH the
  // exit and the read are done.
  let stop: () => void = () => {};
  const stopped = new Promise<"stopped">((resolve) => {
    let once = false;
    stop = (): void => {
      if (once) return;
      once = true;
      try {
        proc.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      void stream.cancel().catch(() => {});
      setTimeout(() => resolve("stopped"), AGY_KILL_DRAIN_MS).unref?.();
    };
  });
  const timer = setTimeout(() => stop(), args.timeoutMs);
  // Drained to its end either way, so a chatty agy never blocks on the pipe.
  void (async (): Promise<void> => {
    const decoder = new TextDecoder();
    let tail = "";
    let seen = false;
    for (;;) {
      const { done, value } = await errReader.read();
      if (done) return;
      if (seen) continue;
      // Match before cutting: one chunk can hold the notice and then far
      // more text than the tail keeps (Google's sign-in link follows it).
      const text = tail + decoder.decode(value, { stream: true });
      if (AGY_AUTH_REQUIRED_RE.test(text)) {
        seen = true;
        stop();
      }
      tail = text.slice(-AGY_STDERR_TAIL_CHARS);
    }
  })().catch(() => {});
  const read = (async (): Promise<{
    readonly code: number | null;
    readonly stdout: string;
  }> => {
    const stdout = await new Response(stream).text();
    return { code: await proc.exited, stdout };
  })();
  try {
    const result = await Promise.race([read, stopped]);
    return result === "stopped" ? { code: null, stdout: "" } : result;
  } catch {
    // A read cancelled by the stop: a run that did not answer.
    return { code: null, stdout: "" };
  } finally {
    clearTimeout(timer);
    // A child agy left behind can hold stderr open after a normal exit too.
    void errReader.cancel().catch(() => {});
  }
};

/**
 * Google refusing the stored sign-in, in agy's log of one run (agy 1.6.1,
 * observed 2026-12-21; 1.5.30 logs the same refresh lines):
 *
 *   keyringAuth: saved token invalid: oauth2: "invalid_grant" "Bad Request"
 *     — the expired access token's refresh was refused at Google's token
 *       endpoint (print mode then shows the sign-in notice);
 *   Print mode: eligibility check failed: Eligibility check failed: Post
 *   "…loadCodeAssist": oauth2: "invalid_grant" "Bad Request"
 *   oauthTransport: token refresh after HTTP 401 failed: oauth2: "invalid_grant" …
 *     — the same refusal met by an access token not yet expired.
 *
 * `invalid_grant` is Google's own answer that the grant is gone (revoked,
 * expired, password changed). Nothing else counts: a refresh that could not
 * reach Google logs "token refresh failed due to network error" /
 * "token validation failed due to network error (token may still be valid)",
 * a sign-in agy could not read logs no stored token at all, and a Google
 * error that is not `invalid_grant` says nothing about the grant — each is a
 * plain failure, and the sign-in stands. Anchored to the sign-in's own log
 * lines: another part of agy (an MCP server's OAuth, say) can log an
 * `invalid_grant` of its own, which is not this.
 */
const AGY_SIGN_IN_REFUSED_RE =
  /(?:keyringAuth: saved token invalid|Print mode: eligibility check failed|oauthTransport: token refresh after HTTP 401 failed): [^\n]*"invalid_grant"/;

/** Did Google refuse the stored sign-in, as agy logged one run? */
export const agySignInRefused = (log: string): boolean =>
  AGY_SIGN_IN_REFUSED_RE.test(log);

/** The run's own log, inside its scratch dir (removed with it). */
const AGY_RUN_LOG = "agy.log";

/** At most this much of a run's log is read: agy logs its sign-in within
 *  the first few hundred lines. A refusal further in is not seen, which only
 *  leaves the sign-in standing. */
const AGY_RUN_LOG_READ_BYTES = 1024 * 1024;

/** agy's log can carry account details (email, project): it is only tested
 *  against {@link AGY_SIGN_IN_REFUSED_RE} — never returned, stored or logged. */
const agyRunRefused = async (logPath: string): Promise<boolean> => {
  try {
    const log = await Bun.file(logPath).slice(0, AGY_RUN_LOG_READ_BYTES).text();
    return agySignInRefused(log);
  } catch {
    // No log (agy never started, or could not write it): nothing refused.
    return false;
  }
};

/** After a kill (deadline or sign-in notice), how long stdout may take to
 *  close. */
const AGY_KILL_DRAIN_MS = 1_000;

export type TAgyCliDeps = {
  readonly bin: string;
  /** Isolated run env (`cliEnv("antigravity")`). */
  readonly env: Record<string, string>;
  readonly keychain?: TAgyKeychain;
  readonly run?: TAgyRun;
  readonly wrapArgv?: (argv: string[]) => string[];
  readonly timeoutMs?: number;
};

const AGY_COMMAND_TIMEOUT_MS = 30_000;

type TRunOutcome =
  | { readonly kind: "ok"; readonly stdout: string }
  | {
      readonly kind: "unavailable";
      readonly reason: string;
      /** What agy printed before failing (its error may say why). */
      readonly stdout?: string;
    }
  /** Google refused the stored sign-in ({@link agySignInRefused}). */
  | { readonly kind: "signed_out" };

const runAgy = async (
  deps: TAgyCliDeps,
  args: ReadonlyArray<string>,
): Promise<TRunOutcome> => {
  const home = deps.env.HOME;
  if (home === undefined || home.length === 0 || home === homedir()) {
    return { kind: "unavailable", reason: "no isolated HOME" };
  }
  const ready = await (deps.keychain ?? defaultKeychain).ensure(home);
  if (ready.kind !== "present") {
    return { kind: "unavailable", reason: "isolated keychain not ready" };
  }
  const wrap =
    deps.wrapArgv ??
    ((argv: string[]): string[] =>
      sandboxSpawnArgs(argv, { probe: unwrapAntigravityCliSpawn() }));
  let cwd: string;
  try {
    cwd = await mkdtemp(join(daemonTempDir(), "agy-cmd-"));
  } catch {
    // Every failure here is "unavailable", never a rejection.
    return { kind: "unavailable", reason: "scratch dir unavailable" };
  }
  try {
    const env = antigravitySpawnEnv(deps.env);
    // An agy whose silent sign-in fails starts an interactive one, which
    // must not open a tab in this machine's browser.
    const shimDir = await ensureNoBrowserShimDir();
    if (shimDir !== null) {
      env.PATH = `${shimDir}:${env.PATH ?? process.env.PATH ?? ""}`;
    }
    const logPath = join(cwd, AGY_RUN_LOG);
    const result = await (deps.run ?? defaultRun)({
      // A global flag, so it goes before the command (`agy models` takes
      // no flags of its own).
      argv: wrap([deps.bin, "--log-file", logPath, ...args]),
      env,
      cwd,
      timeoutMs: deps.timeoutMs ?? AGY_COMMAND_TIMEOUT_MS,
    });
    if (result.code === 0) return { kind: "ok", stdout: result.stdout };
    // Only Google's own refusal, as agy logged this run, ends the sign-in;
    // every other failure (Google unreachable included) is a plain one.
    if (await agyRunRefused(logPath)) return { kind: "signed_out" };
    return {
      kind: "unavailable",
      reason: `agy exited ${result.code ?? "?"}`,
      stdout: result.stdout,
    };
  } catch {
    // A runner that throws (spawn failure, timeout) is "unavailable" like
    // every other failure here — never a rejected usage / models read.
    return { kind: "unavailable", reason: "agy command failed" };
  } finally {
    // A cleanup failure never replaces the command's own outcome.
    await rm(cwd, { recursive: true, force: true }).catch((error: unknown) =>
      logError("antigravity-cli", error),
    );
  }
};

// ─── Usage ─────────────────────────────────────────────────────────────────

/**
 * `agy -p "/usage" --output-format json` → windows plus allowance families.
 * Its buckets carry the same fields as Google's quota summary, so the shared
 * mapping keeps the window labels and meter ids identical to the token-based
 * reader's.
 */
export const agyUsageQuota = (stdout: string): TAntigravityQuota | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const result = parsed as {
    readonly status?: unknown;
    readonly command?: {
      readonly name?: unknown;
      readonly data?: {
        readonly groups?: ReadonlyArray<{
          readonly name?: unknown;
          readonly buckets?: ReadonlyArray<{
            readonly id?: unknown;
            readonly name?: unknown;
            readonly window?: unknown;
            readonly remaining_fraction?: unknown;
            readonly reset_time?: unknown;
          }>;
        }>;
      };
    };
  } | null;
  if (result?.status !== "SUCCESS" || result.command?.name !== "usage") {
    return null;
  }
  // Shape checked at runtime: anything unexpected is "unavailable", never
  // a throw out of the usage read.
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null;
  const groups = result.command.data?.groups ?? [];
  if (!Array.isArray(groups)) return null;
  const mapped = [];
  for (const group of groups as ReadonlyArray<unknown>) {
    if (!isObject(group)) return null;
    const buckets = group.buckets ?? [];
    if (!Array.isArray(buckets)) return null;
    const out = [];
    for (const bucket of buckets as ReadonlyArray<unknown>) {
      if (!isObject(bucket)) return null;
      out.push({
        bucketId: bucket.id,
        displayName: bucket.name,
        window: bucket.window,
        remainingFraction: bucket.remaining_fraction,
        resetTime: bucket.reset_time,
        disabled: bucket.disabled,
      });
    }
    mapped.push({ displayName: group.name, buckets: out });
  }
  return summaryQuota({ groups: mapped });
};

/**
 * Google's verification link when agy's output is its eligibility error
 * (print mode: `{"status":"ERROR","error":"Eligibility check failed: …
 * <link>"}`; `agy models`: the same text). Null otherwise.
 */
export const agyVerifyUrlOf = (stdout: string): string | null => {
  let text = stdout;
  try {
    const parsed = JSON.parse(stdout) as { readonly error?: unknown } | null;
    if (typeof parsed?.error === "string") text = parsed.error;
  } catch {
    // Not JSON: read the text as printed.
  }
  return parseAgyVerifyUrl(text)?.url ?? null;
};

export type TAgyEligibility =
  | { readonly kind: "eligible"; readonly stdout: string }
  | { readonly kind: "verify"; readonly url: string }
  /** Google refused the stored sign-in (ended or revoked): the only answer
   *  that lets Connect replace it. */
  | { readonly kind: "signed_out" }
  /** Nothing either way — Google unreachable included: the sign-in stands. */
  | { readonly kind: "unknown" };

/**
 * One `agy -p "/usage"` run, read for the account's standing: it reaches
 * the same quota backend Google gates on verification. Every outcome is
 * noted for status (`antigravity-verification.ts`), except one that says
 * nothing either way.
 */
export const readAgyEligibility = async (
  deps: TAgyCliDeps,
): Promise<TAgyEligibility> => {
  const token = beginAgyVerificationRun();
  const out = await runAgy(deps, ["-p", "/usage", "--output-format", "json"]);
  if (out.kind === "ok") {
    noteAgyVerification(false, token);
    return { kind: "eligible", stdout: out.stdout };
  }
  if (out.kind === "signed_out") {
    noteAgySignedOut(token);
    return { kind: "signed_out" };
  }
  const url = agyVerifyUrlOf(out.stdout ?? "");
  if (url === null) return { kind: "unknown" };
  noteAgyVerification(true, token);
  return { kind: "verify", url };
};

/** The usage snapshot while Google holds the account for verification. */
export const AGY_VERIFY_USAGE_REASON =
  "Google needs you to verify this account before Antigravity works. Use Verify account to continue.";

export const readAgyUsage = async (
  deps: TAgyCliDeps,
): Promise<TProviderUsageSnapshot> => {
  const standing = await readAgyEligibility(deps);
  if (standing.kind === "verify") {
    return {
      kind: "unavailable",
      reason: AGY_VERIFY_USAGE_REASON,
      link: ANTIGRAVITY_PLANS_URL,
    };
  }
  // Google refused the sign-in: the wire code, so the row says to sign in
  // again rather than "could not be refreshed"; status reports the provider
  // disconnected. A refresh that could not reach Google is the plain failure
  // below.
  if (standing.kind === "signed_out") {
    return {
      kind: "unavailable",
      reason: "authorization_failed",
      link: ANTIGRAVITY_PLANS_URL,
    };
  }
  const quota =
    standing.kind === "eligible" ? agyUsageQuota(standing.stdout) : null;
  if (quota === null) {
    return {
      kind: "unavailable",
      reason: "Antigravity limits unavailable.",
      link: ANTIGRAVITY_PLANS_URL,
    };
  }
  return antigravityQuotaSnapshot(quota.windows, quota.families);
};

// ─── Models ────────────────────────────────────────────────────────────────

export type TAgyModelRow = {
  readonly value: string;
  readonly name: string | null;
};

/** `agy models` → rows (`id<TAB>display name`); the progress line and any
 *  other noise are ignored. */
export const agyModelRows = (stdout: string): ReadonlyArray<TAgyModelRow> =>
  stdout.split("\n").flatMap((line) => {
    const [id, name] = line.split("\t");
    const value = id?.trim() ?? "";
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(value) || name === undefined) {
      return [];
    }
    const display = name.trim();
    return [{ value, name: display.length > 0 ? display : null }];
  });

export const readAgyModels = async (
  deps: TAgyCliDeps,
): Promise<ReadonlyArray<TAgyModelRow> | null> => {
  const token = beginAgyVerificationRun();
  const out = await runAgy(deps, ["models"]);
  if (out.kind === "signed_out") {
    noteAgySignedOut(token);
    return null;
  }
  if (out.kind !== "ok") {
    if (agyVerifyUrlOf(out.stdout ?? "") !== null) {
      noteAgyVerification(true, token);
    }
    return null;
  }
  const rows = agyModelRows(out.stdout);
  return rows.length > 0 ? rows : null;
};

// ─── Sign-out ──────────────────────────────────────────────────────────────

/** The account name `agy` saves its keychain item under. */
export const AGY_KEYCHAIN_ACCOUNT = "antigravity";

export type TSecurityRun = (args: {
  readonly argv: ReadonlyArray<string>;
  readonly home: string;
}) => Promise<number | null>;

const defaultSecurityRun: TSecurityRun = async ({ argv, home }) => {
  const proc = Bun.spawn([...argv], {
    env: { ...process.env, HOME: home },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  return proc.exited;
};

/**
 * Remove `agy`'s sign-in from the daemon's OWN isolated stores: its token
 * file, and (macOS) the `gemini`/`antigravity` item in the isolated keychain
 * named by explicit path — never the user's login keychain. Gated on the
 * keychain being ready so nothing can prompt. `agy`'s interactive `/logout`
 * is not used: its screen first runs a first-run wizard whose Terms /
 * data-use consent page the daemon must not answer. Like ACP's logout this
 * clears the local sign-in; it does not revoke the grant at Google.
 *
 * Off macOS the token file is the whole store: every `agy` spawn env sets
 * `DBUS_SESSION_BUS_ADDRESS=disabled:` and drops the keyring sockets
 * (`antigravitySpawnEnv`), so `agy` cannot reach a desktop keyring.
 */
export const removeAgySignIn = async (
  home: string,
  deps: {
    readonly keychain?: TAgyKeychain;
    readonly security?: TSecurityRun;
    readonly platform?: NodeJS.Platform;
  } = {},
): Promise<boolean> => {
  const keychain = deps.keychain ?? defaultKeychain;
  rmSync(agyTokenFilePath(home), { force: true });
  if ((deps.platform ?? process.platform) === "darwin") {
    if ((await keychain.ensure(home)).kind !== "present") return false;
    const code = await (deps.security ?? defaultSecurityRun)({
      argv: [
        "/usr/bin/security",
        "delete-generic-password",
        "-s",
        AGY_KEYCHAIN_SERVICE,
        "-a",
        AGY_KEYCHAIN_ACCOUNT,
        join(home, "Library", "Keychains", "login.keychain-db"),
      ],
      home,
    });
    // 0 = deleted, 44 = no such item: both leave it signed out.
    if (code !== 0 && code !== 44) return false;
  }
  return !(await agyCliSignedIn(home, keychain));
};

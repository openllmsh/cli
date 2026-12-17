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
 *
 * Every spawn runs under the isolated HOME with the keychain gate `present`
 * and the daemon sandbox wrap, like inference (`antigravity-headless.ts`).
 */

import { rmSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  TProviderUsageSnapshot,
  TProviderUsageWindow,
} from "@openllmsh/sdk/protocol";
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
}) => Promise<{
  readonly code: number | null;
  readonly stdout: string;
  /** agy asked for a sign-in instead of answering ({@link AGY_AUTH_REQUIRED_RE}). */
  readonly authRequired?: boolean;
}>;

/**
 * `agy`'s own words for "this sign-in does not authenticate". Print mode
 * with a sign-in Google ended or revoked does not fail: it writes
 * "Authentication required. Please visit the URL to log in" to stderr and
 * waits (60 s and more) for an interactive sign-in nobody can give it, then
 * answers `{"status":"ERROR","error":"authentication failed or timed out"}`
 * (agy 1.5.24 – 1.5.27). Other commands refuse with "Error: authentication
 * required. Run 'agy' to log in".
 *
 * Anchored to those whole sentences: the bare phrase can appear in anything
 * else agy logs (an MCP server's own sign-in, say), which is not this.
 */
export const AGY_AUTH_REQUIRED_RE =
  /Authentication required\. Please visit the URL to log in|Error: authentication required\. Run /;

/** Print mode's `error` once its wait for a sign-in ran out. */
const AGY_AUTH_ERROR_RE =
  /^(?:authentication failed or timed out|authentication required\b)/i;

/** How much of stderr's end is carried over, for a marker split across
 *  chunks: longer than either marker sentence. */
const AGY_STDERR_TAIL_CHARS = 256;

const defaultRun: TAgyRun = async (args) => {
  const proc = Bun.spawn([...args.argv], {
    cwd: args.cwd,
    env: args.env,
    stdin: "ignore",
    stdout: "pipe",
    // Native stderr is not a safe diagnostic channel (may carry secrets, and
    // here Google's sign-in link): it is only tested against the fixed
    // sign-in marker below — never returned, stored or logged.
    stderr: "pipe",
  });
  let authRequired = false;
  let noteAuthRequired: () => void = () => {};
  const authSeen = new Promise<"auth">((resolve) => {
    noteAuthRequired = (): void => {
      authRequired = true;
      // agy is waiting for a sign-in that cannot happen here: stop it now
      // instead of holding the read until the deadline.
      try {
        proc.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      void stream.cancel().catch(() => {});
      setTimeout(() => resolve("auth"), AGY_KILL_DRAIN_MS).unref?.();
    };
  });
  // Drained to its end either way, so a chatty agy never blocks on the pipe.
  void (async (): Promise<void> => {
    const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let tail = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (authRequired) continue;
      // Match before cutting: one chunk can hold the marker and then far more
      // text than the tail keeps (Google's sign-in link follows it).
      const text = tail + decoder.decode(value, { stream: true });
      if (AGY_AUTH_REQUIRED_RE.test(text)) noteAuthRequired();
      tail = text.slice(-AGY_STDERR_TAIL_CHARS);
    }
  })().catch(() => {});
  // At the deadline: SIGKILL (agy can ignore SIGTERM), cancel the stdout
  // read, and stop waiting shortly after — a child it left behind may hold
  // the pipe open even after agy itself exits. The deadline stays armed
  // until BOTH the exit and the read are done.
  const stream = proc.stdout as ReadableStream<Uint8Array>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      void stream.cancel().catch(() => {});
      setTimeout(() => resolve("timeout"), AGY_KILL_DRAIN_MS).unref?.();
    }, args.timeoutMs);
  });
  const read = (async (): Promise<{
    readonly code: number | null;
    readonly stdout: string;
  }> => {
    const stdout = await new Response(stream).text();
    return { code: await proc.exited, stdout };
  })();
  try {
    const result = await Promise.race([read, deadline, authSeen]);
    const finished = result === "timeout" || result === "auth" ? null : result;
    // A run that finished successfully stands, whatever it logged on stderr.
    if (finished?.code === 0) return finished;
    if (authRequired) return { code: null, stdout: "", authRequired: true };
    return finished ?? { code: null, stdout: "" };
  } catch {
    // A read cancelled by the deadline (a timed-out command) or by the
    // sign-in marker.
    return {
      code: null,
      stdout: "",
      ...(authRequired ? { authRequired } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
};

/** After a deadline kill, how long stdout may take to close. */
const AGY_KILL_DRAIN_MS = 1_000;

export type TAgyCliDeps = {
  readonly bin: string;
  /** Isolated run env (`cliEnv("antigravity")`). */
  readonly env: Record<string, string>;
  readonly keychain?: TAgyKeychain;
  readonly run?: TAgyRun;
  readonly wrapArgv?: (argv: string[]) => string[];
  readonly timeoutMs?: number;
  /** Prepended to the child's PATH (the no-browser shims: an agy that asks
   *  for a sign-in would otherwise open a tab on this machine). */
  readonly pathPrefix?: string;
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
  /** agy asked for a sign-in: the local one no longer authenticates. */
  | { readonly kind: "signed_out" };

/** agy's print-mode answer is its own "no sign-in" error. */
const agyAuthRequiredOf = (stdout: string): boolean => {
  try {
    const parsed = JSON.parse(stdout) as {
      readonly status?: unknown;
      readonly error?: unknown;
    } | null;
    return (
      parsed?.status === "ERROR" &&
      typeof parsed.error === "string" &&
      AGY_AUTH_ERROR_RE.test(parsed.error.trim())
    );
  } catch {
    return false;
  }
};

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
    if (deps.pathPrefix !== undefined) {
      env.PATH = `${deps.pathPrefix}:${env.PATH ?? process.env.PATH ?? ""}`;
    }
    const result = await (deps.run ?? defaultRun)({
      argv: wrap([deps.bin, ...args]),
      env,
      cwd,
      timeoutMs: deps.timeoutMs ?? AGY_COMMAND_TIMEOUT_MS,
    });
    if (result.code === 0) return { kind: "ok", stdout: result.stdout };
    return result.authRequired === true || agyAuthRequiredOf(result.stdout)
      ? { kind: "signed_out" }
      : {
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
  /** agy asked for a sign-in: Google ended or revoked the session. */
  | { readonly kind: "signed_out" }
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
  // The wire code, so the row says to sign in again rather than "could not
  // be refreshed"; status reports the provider disconnected.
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

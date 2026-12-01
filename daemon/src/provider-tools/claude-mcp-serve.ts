/**
 * One long-lived `claude mcp serve` child per Claude account (the Claude tool
 * host's transport, issue #1120 §4 / step 6).
 *
 * Why this process: Artifact and RemoteTrigger exist only inside the Claude
 * Code CLI, and `mcp serve` exposes them with no model turn. The Artifact gate
 * returns `sdk_default_off` for the `mcp` entrypoint unless
 * `CLAUDE_CODE_ARTIFACT=1` (verified with `tools/list`, Claude Code 2.1.332,
 * live 2026-11-30), so the child gets that switch and nothing else new.
 *
 * Spawn rules (all enforced here, pinned by tests):
 * - env is `cleanNativeSpawnEnv(cliEnv("claude_code", index))` plus
 *   `CLAUDE_CODE_ARTIFACT=1`, with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`
 *   deleted (Artifact publishing is network traffic that variable would cut;
 *   `cleanNativeSpawnEnv` copies `process.env`, so it must be removed after);
 * - argv goes through `sandboxSpawnArgs` with `probe: unwrapKeychainSpawn(
 *   "claude_code")`: the isolated login is keychain-backed, and a spawn
 *   outside the daemon's keychain wrapper risks a keychain prompt;
 * - cwd is the private artifact root under `daemonTempDir()` (the sandbox
 *   grants no `/tmp`), never the user's project: the page file a publish hands
 *   the tool lives under it, so the CLI never needs approval to read it;
 * - `CLAUDE_CODE_ARTIFACT_AUTO_OPEN=0`: a remote call never opens a browser on
 *   this machine;
 * - the child is reaped after an idle period and respawned on demand, and is
 *   never reaped while a call is in flight.
 */

import { join } from "node:path";
import { awaitSharedWork } from "../await-signal";
import type { TReapOutcome, TSupervisedChild } from "../child-supervisor";
import { superviseSpawn } from "../child-supervisor";
import { cliBin, cliEnv } from "../cli-paths";
import { logWarn, safeDiagnosticMessage } from "../logger";
import { cleanNativeSpawnEnv } from "../native-runtime/types";
import { sandboxSpawnArgs } from "../sandbox/exec";
import { unwrapKeychainSpawn } from "../sandbox/policy";
import { daemonTempDir } from "../sandbox/working-set/base";
import { artifactRoot } from "./artifact-adapter";

/** The idle period after which the child is reaped (respawned on demand). */
export const CLAUDE_MCP_SERVE_IDLE_MS = 5 * 60_000;

/** The undocumented switch that turns the Artifact tools on for `mcp serve`. */
export const CLAUDE_ARTIFACT_ENV = "CLAUDE_CODE_ARTIFACT";

/** `0` keeps a publish from opening a browser tab on this machine. */
export const CLAUDE_ARTIFACT_AUTO_OPEN_ENV = "CLAUDE_CODE_ARTIFACT_AUTO_OPEN";

/** Never set on this child: it would cut the Artifact publish's network. */
export const CLAUDE_DISABLE_TRAFFIC_ENV =
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC";

/** The env for the `mcp serve` child of account `index`. */
export const claudeMcpServeEnv = (index: number): Record<string, string> => {
  const env = cleanNativeSpawnEnv(cliEnv("claude_code", index));
  env[CLAUDE_ARTIFACT_ENV] = "1";
  env[CLAUDE_ARTIFACT_AUTO_OPEN_ENV] = "0";
  delete env[CLAUDE_DISABLE_TRAFFIC_ENV];
  return env;
};

/** The private working directory of the child: the artifact root. */
export const claudeToolCwd = (): string => {
  try {
    return artifactRoot();
  } catch {
    // The spawn reports the failure.
    return join(daemonTempDir(), "artifact");
  }
};

/** `[bin, "mcp", "serve"]` through the sandbox, unwrapped for the keychain. */
export const claudeMcpServeArgv = (bin: string): string[] =>
  sandboxSpawnArgs([bin, "mcp", "serve"], {
    probe: unwrapKeychainSpawn("claude_code"),
  });

type TPending = {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
};

/**
 * How long a call the client aborted may stay unanswered before its child is
 * retired: a child that honours `notifications/cancelled` may never reply, and
 * its call's resources would otherwise outlive the call for as long as traffic
 * keeps the session from going idle. Matches the handler's slot grace.
 */
export const CLAUDE_MCP_SERVE_ABANDONED_RETIRE_MS = 60_000;

/** The longest single line the child may write before it is retired. */
export const CLAUDE_MCP_SERVE_MAX_LINE_BYTES = 32 * 1024 * 1024;

/** The session's own deadline for `initialize` + `tools/list`. */
export const CLAUDE_MCP_SERVE_HANDSHAKE_MS = 60_000;

export type TMcpRequestOptions = {
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  /**
   * A `tools/call` the caller gave up on while the child may still be running
   * it: `finished` settles once the child answers that request id, or the
   * child is stopped. Lets a caller hold what the call uses (a capacity slot,
   * a temp dir) until then.
   */
  readonly onAbandoned?: (finished: Promise<void>) => void;
};

const spawnClaudeMcpServe = (bin: string, index: number): TSupervisedChild => {
  const env = claudeMcpServeEnv(index);
  return superviseSpawn(claudeMcpServeArgv(bin), {
    kind: "mcp-helper",
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    cwd: claudeToolCwd(),
    env,
  });
};

/** A JSON-RPC session with one `claude mcp serve` child. */
export class ClaudeMcpServeSession {
  private child: TSupervisedChild | null = null;
  private ready: Promise<void> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, TPending>();
  /** Calls given up on, by request id, with the child that runs them: settled
   *  on that child's answer, or once that child is confirmed gone. */
  private readonly abandonedCalls = new Map<
    number,
    { readonly settle: () => void; readonly owner: TSupervisedChild | null }
  >();
  private inflight = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private tools: ReadonlyArray<Record<string, unknown>> = [];
  private toolsAt = 0;
  /** Aborts the session-owned handshake when the child is stopped. */
  private sessionAbort = new AbortController();

  constructor(
    private readonly index: number,
    private readonly binPath: string,
    private readonly idleMs: number = CLAUDE_MCP_SERVE_IDLE_MS,
    private readonly spawn: (
      bin: string,
      index: number,
    ) => TSupervisedChild = spawnClaudeMcpServe,
    private readonly abandonedRetireMs: number = CLAUDE_MCP_SERVE_ABANDONED_RETIRE_MS,
  ) {}

  /** True while a child is running (test and diagnostics seam). */
  get running(): boolean {
    return this.child !== null;
  }

  private armIdle(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.child === null || this.inflight > 0) return;
    this.idleTimer = setTimeout(() => {
      // Never reap mid-call.
      if (this.inflight === 0) void this.stop();
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  /** Terminate the child; the next call respawns it. */
  async stop(): Promise<void> {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const child = this.child;
    this.child = null;
    this.ready = null;
    this.sessionAbort.abort();
    this.sessionAbort = new AbortController();
    // Callers are rejected at once, but what an abandoned call holds (a slot,
    // a temp dir the child may still read) is released only once the child is
    // confirmed gone: never while termination is merely under way.
    this.failPending(new Error("claude mcp serve stopped"));
    await this.retire(child);
  }

  /**
   * Terminate `child` and release what its abandoned calls hold only once it
   * is confirmed gone (an unconfirmed reap waits for the supervisor's release).
   * A replacement child's abandoned calls are never touched.
   */
  private async retire(child: TSupervisedChild | null): Promise<void> {
    if (child !== null) {
      const outcome = await child
        .terminate()
        .catch((): TReapOutcome => "reap_unconfirmed");
      if (outcome === "reap_unconfirmed") {
        await child.whenReleased.catch(() => {});
      }
    }
    for (const [id, entry] of this.abandonedCalls) {
      if (entry.owner !== child) continue;
      this.abandonedCalls.delete(id);
      entry.settle();
    }
  }

  private failPending(error: Error): void {
    for (const [, entry] of this.pending) entry.reject(error);
    this.pending.clear();
  }

  private send(message: Record<string, unknown>): void {
    const stdin = this.child?.subprocess.stdin as
      | { write: (s: string) => unknown; flush?: () => unknown }
      | undefined;
    if (stdin === undefined) throw new Error("claude mcp serve not running");
    stdin.write(`${JSON.stringify(message)}\n`);
    stdin.flush?.();
  }

  private async pump(
    child: TSupervisedChild,
    stdout: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const decoder = new TextDecoder();
    const reader = stdout.getReader();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const newline = buffer.indexOf("\n");
          if (newline < 0) break;
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line.length === 0) continue;
          try {
            this.route(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // Non-JSON noise on stdout: skip.
          }
        }
        // A line that never ends is a runaway child, not a result: retire it
        // rather than buffer without bound.
        if (buffer.length > CLAUDE_MCP_SERVE_MAX_LINE_BYTES) {
          if (this.child === child) void this.stop();
          return;
        }
      }
    } catch {
      // A broken stdout is the child going away: handled below.
    } finally {
      // The child went away: fail what was in flight and respawn on demand.
      if (this.child === child) {
        this.child = null;
        this.ready = null;
        // What an abandoned call holds is released only once the child is
        // confirmed gone, as in `stop()`.
        this.failPending(new Error("claude mcp serve exited"));
        void this.retire(child);
      }
    }
  }

  private route(message: Record<string, unknown>): void {
    const id = message.id;
    if (typeof id !== "number" || message.method !== undefined) return;
    const abandoned = this.abandonedCalls.get(id);
    if (abandoned !== undefined) {
      this.abandonedCalls.delete(id);
      abandoned.settle();
      return;
    }
    const entry = this.pending.get(id);
    if (entry === undefined) return;
    this.pending.delete(id);
    const error = message.error as { message?: unknown } | null | undefined;
    if (error !== undefined && error !== null) {
      entry.reject(
        new Error(
          typeof error.message === "string" ? error.message : "mcp error",
        ),
      );
      return;
    }
    entry.resolve(message.result);
  }

  private rpc(
    method: string,
    params: unknown,
    options: TMcpRequestOptions,
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const { signal } = options;
      const fail = (reason: string): void => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        // Tell the server the caller gave up; the child stays up.
        try {
          this.send({
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: id, reason },
          });
        } catch {
          // child gone
        }
        if (method === "tools/call" && options.onAbandoned !== undefined) {
          options.onAbandoned(
            new Promise<void>((settled) => {
              this.abandonedCalls.set(id, {
                settle: settled,
                owner: this.child,
              });
            }),
          );
          // A call still unanswered after the bound retires its child (a
          // timeout recycles it below at once); the resources it held are
          // released when that child is confirmed stopped.
          if (reason !== "timed out") {
            const owner = this.child;
            const retire = setTimeout(() => {
              if (this.abandonedCalls.has(id) && this.child === owner) {
                void this.stop();
              }
            }, this.abandonedRetireMs);
            retire.unref?.();
          }
        }
        reject(new Error(`claude mcp serve ${method} ${reason}`));
        // A call that outlived its deadline may be wedged for good: recycle
        // the child so the next call respawns instead of queueing behind it.
        if (method === "tools/call" && reason === "timed out") {
          void this.stop();
        }
      };
      const onAbort = (): void => {
        // A deadline signal (handler's AbortSignal.timeout) is a timeout, not
        // a client abort: it must recycle a wedged child too.
        const reason: unknown = signal.reason;
        const isTimeout =
          reason instanceof Error && reason.name === "TimeoutError";
        fail(isTimeout ? "timed out" : "aborted");
      };
      const timer = setTimeout(() => fail("timed out"), options.timeoutMs);
      if (signal.aborted) {
        clearTimeout(timer);
        reject(new Error(`claude mcp serve ${method} aborted`));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** Spawn and handshake once per child. */
  private ensure(): Promise<void> {
    if (this.ready !== null) return this.ready;
    // The handshake belongs to the SESSION, not to whichever caller started
    // it: its own deadline, aborted only when the child is stopped.
    const handshake: TMcpRequestOptions = {
      timeoutMs: CLAUDE_MCP_SERVE_HANDSHAKE_MS,
      signal: this.sessionAbort.signal,
    };
    const child = this.spawn(this.binPath, this.index);
    this.child = child;
    void this.pump(
      child,
      child.subprocess.stdout as ReadableStream<Uint8Array>,
    ).catch(() => {});
    const ready = (async (): Promise<void> => {
      await this.rpc(
        "initialize",
        {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "openllmd", version: "1" },
        },
        handshake,
      );
      this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      const listed = (await this.rpc("tools/list", {}, handshake)) as {
        tools?: unknown;
      };
      this.setTools(listed);
    })();
    this.ready = ready;
    ready.catch((error: unknown) => {
      logWarn(
        "provider-tools",
        safeDiagnosticMessage`claude mcp serve did not start`,
        { error: error instanceof Error ? error.message : String(error) },
      );
      if (this.ready === ready) {
        void this.stop();
      }
    });
    return ready;
  }

  /** Run `body` with the child up and the idle clock paused. */
  private async withChild<T>(
    options: TMcpRequestOptions,
    body: () => Promise<T>,
  ): Promise<T> {
    this.inflight += 1;
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    try {
      // Each caller waits for the shared handshake under ITS OWN signal and
      // deadline; one caller giving up never stops the child for the others.
      await awaitSharedWork(this.ensure(), options, "claude mcp serve start");
      return await body();
    } finally {
      this.inflight -= 1;
      this.armIdle();
    }
  }

  /**
   * Re-run `tools/list` on the running child. The list is read once at the
   * handshake, but a tool can appear later (org policy loads late), so a call
   * naming a known tool that is not listed re-lists once before refusing. A
   * caller that polls passes `minAgeMs`: a list younger than that is reused.
   */
  async refreshTools(
    options: TMcpRequestOptions,
    minAgeMs = 0,
  ): Promise<ReadonlyArray<Record<string, unknown>>> {
    return this.withChild(options, async () => {
      if (Date.now() - this.toolsAt < minAgeMs) return this.tools;
      const owner = this.child;
      const listed = (await this.rpc("tools/list", {}, options)) as {
        tools?: unknown;
      };
      // A child retired meanwhile keeps nothing from the old listing.
      if (this.child === owner) this.setTools(listed);
      return this.tools;
    });
  }

  private setTools(listed: { tools?: unknown }): void {
    this.tools = Array.isArray(listed.tools)
      ? listed.tools.filter(
          (t): t is Record<string, unknown> =>
            typeof t === "object" && t !== null,
        )
      : [];
    this.toolsAt = Date.now();
  }

  /** The tools this child lists (Artifact only when the switch took). */
  async listTools(
    options: TMcpRequestOptions,
  ): Promise<ReadonlyArray<Record<string, unknown>>> {
    return this.withChild(options, async () => this.tools);
  }

  /** `tools/call`: the MCP `CallToolResult` as the child returned it. */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: TMcpRequestOptions,
  ): Promise<unknown> {
    return this.withChild(options, () =>
      this.rpc("tools/call", { name, arguments: args }, options),
    );
  }
}

/**
 * One session per Claude account index (the roster index is device-local),
 * bound to the account hash it was started for: when a different account takes
 * the slot, the old child (started under the previous login) is retired and a
 * fresh one is made, so a call pinned to the new account never reaches it.
 */
const sessions = new Map<
  number,
  { readonly hash: string | null; readonly session: ClaudeMcpServeSession }
>();

export const claudeMcpServeSession = (
  index: number,
  hash: string | null,
): ClaudeMcpServeSession => {
  const existing = sessions.get(index);
  if (existing !== undefined && existing.hash === hash) return existing.session;
  if (existing !== undefined) void existing.session.stop();
  const created = new ClaudeMcpServeSession(index, cliBin("claude_code"));
  sessions.set(index, { hash, session: created });
  return created;
};

/** Stop every session (daemon shutdown, tests). */
export const stopClaudeMcpServeSessions = async (): Promise<void> => {
  const all = [...sessions.values()].map((entry) => entry.session);
  sessions.clear();
  await Promise.all(all.map((s) => s.stop()));
};

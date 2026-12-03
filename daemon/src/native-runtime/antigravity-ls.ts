/**
 * Antigravity turns sent through `agy acp`'s own language server, so caller
 * tool results reach the model whole.
 *
 * Every `agy acp` worker runs agy's language server (ConnectRPC JSON on a
 * loopback port, no auth). Its `SendUserCascadeMessage` takes a per-message
 * `CascadeConfig`, which can lift both limits that cut a tool result before
 * the model sees it: the MCP output decorator (10,240 bytes) and the
 * per-step serializer (16,384 tokens). An ACP `session/prompt` can't set
 * either. The turn still streams back over ACP (`session/update`) exactly as
 * a prompt's would. Only the send and the turn's end move here.
 *
 * Measured on agy 1.5.23, Gemini 4 Hydrogen (low), with a 200 KB MCP result
 * carrying 50 random codes: `session/prompt` 0/50; this send 50/50, 10 of 10
 * runs.
 *
 * Facts this relies on (all observed live, none documented):
 * - The ACP session id IS the cascade id.
 * - Each process logs, under its HOME, `acp-front-<ts>-<pid>.log` ("started
 *   worker N (pid P)", "session <id> served by worker N") and
 *   `acp-worker-<ts>-<P>.log` ("Language server listening on random port at
 *   <port> for HTTP"). Only the worker that serves the session has its MCP
 *   servers: the spare worker answers too, but without the caller's tools.
 * - The config is per message (not sticky), so every turn sends it again.
 * - The send needs the model as its enum (`requestedModel`), else it fails
 *   "plan model not specified" (after recording an error step).
 * - `blocking: true` returns when the turn is over, held tool calls
 *   included; `session/cancel` still stops it.
 *
 * Anything missing (no log line, the port refusing, a model the server
 * doesn't list) means the caller sends `session/prompt` instead.
 */

import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from "node:fs";
import { join } from "node:path";

/** Kill switch: `OPENLLM_AGY_LS_SEND=0` sends every turn as `session/prompt`. */
export const antigravityLsSendEnabled = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean => env.OPENLLM_AGY_LS_SEND !== "0";

/** agy's per-process logs under the account slot's HOME. */
export const agyLogDir = (home: string): string =>
  join(home, ".gemini", "antigravity-cli", "log");

const SERVICE = "exa.language_server_pb.LanguageServerService";

/** Far above any tool result a client sends (the limits are clamps, not
 *  allocations). */
const LS_MAX_TOKENS = 1_000_000;
const LS_MAX_OUTPUT_BYTES = 8_000_000;
/** The model lookup is local and answers in milliseconds. */
const LS_LOOKUP_TIMEOUT_MS = 3_000;

/** The per-message config: both result limits lifted, and the model. */
export const antigravityLsConfig = (
  modelEnum: string,
): Record<string, unknown> => ({
  trajectoryConversionConfig: {
    maxTokensPerStep: LS_MAX_TOKENS,
    maxTokensPerUserInputStep: LS_MAX_TOKENS,
  },
  plannerConfig: {
    requestedModel: { model: modelEnum },
    // No agy built-in tools (write_file, run_command, …): the caller's tools
    // are the only ones. ACP's `enabledTools: []` is ignored by `agy acp`, so
    // without this the model reaches for agy's own file edit (which the turn
    // must then stop) instead of the client's Write. MCP tools are
    // unaffected (measured live: built-in edit gone, MCP call intact).
    declarativeMixinConfig: { tools: [] },
    toolConfig: {
      mcp: { maxOutputBytes: LS_MAX_OUTPUT_BYTES },
      toolOutput: { maxOutputBytes: LS_MAX_OUTPUT_BYTES },
    },
  },
});

type TFetch = (input: string, init: RequestInit) => Promise<Response>;

export type TAgyLanguageServer = {
  readonly port: number;
  readonly fetch: TFetch;
};

const call = async (
  ls: TAgyLanguageServer,
  method: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<Response> =>
  ls.fetch(`http://127.0.0.1:${ls.port}/${SERVICE}/${method}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "connect-protocol-version": "1",
    },
    body: JSON.stringify(body),
    ...(signal !== undefined ? { signal } : {}),
    // A held tool call can keep a turn open for minutes with no response
    // headers; Bun's default fetch timeout must not end it.
    timeout: false,
  } as RequestInit);

const escapeRegExp = (s: string): string =>
  s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Read at most the head of a log, checked and read through one descriptor:
 * a regular file (never blocks on a FIFO) written at or after `sinceMs`.
 * "" otherwise.
 */
const readHead = (path: string, sinceMs: number, bytes = 64 * 1024): string => {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.mtimeMs < sinceMs) return "";
    const buf = Buffer.alloc(Math.min(bytes, st.size));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

/**
 * The HTTP port of the worker serving `sessionId`, from agy's logs under
 * `home` (front logs written at or after `sinceMs`), or null. Pure file
 * reads; the caller checks the port answers.
 */
export const agyLanguageServerPort = (
  home: string,
  sessionId: string,
  sinceMs: number,
): number | null =>
  agyLanguageServerWorker(home, sessionId, sinceMs)?.port ?? null;

/**
 * The worker serving `sessionId`: its language server's HTTP port and, when
 * agy logged pinning the session's model, that model's enum (a stem such as
 * `gemini-4-hydrogen` runs agy's default level, which only agy's log names).
 */
export const agyLanguageServerWorker = (
  home: string,
  sessionId: string,
  sinceMs: number,
): { readonly port: number; readonly modelEnum: string | null } | null => {
  const dir = agyLogDir(home);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  // Newest first (a hint only: each log is re-checked when read).
  const mtime = (name: string): number => {
    try {
      return statSync(join(dir, name)).mtimeMs;
    } catch {
      return 0;
    }
  };
  const fronts = names
    .filter((n) => n.startsWith("acp-front-") && n.endsWith(".log"))
    .map((n) => ({ n, t: mtime(n) }))
    .filter((f) => f.t >= sinceMs)
    .sort((a, b) => b.t - a.t);
  const served = new RegExp(
    `session ${escapeRegExp(sessionId)} served by worker (\\d+)`,
    "g",
  );
  for (const { n } of fronts) {
    const text = readHead(join(dir, n), sinceMs, 4 * 1024 * 1024);
    const worker = [...text.matchAll(served)].at(-1)?.[1];
    if (worker === undefined) continue;
    const pid = text.match(
      new RegExp(`started worker ${worker} \\(pid (\\d+)\\)`),
    )?.[1];
    if (pid === undefined) return null;
    const log = names.find(
      (w) => w.startsWith("acp-worker-") && w.endsWith(`-${pid}.log`),
    );
    if (log === undefined) return null;
    const workerText = readHead(join(dir, log), sinceMs, 16 * 1024 * 1024);
    const port = workerText.match(
      /listening on random port at (\d+) for HTTP$/m,
    )?.[1];
    if (port === undefined) return null;
    const switched = new RegExp(
      `Switching model in session ${escapeRegExp(sessionId)} to: .*\\(enum: ([A-Z0-9_]+)\\)`,
      "g",
    );
    const modelEnum = [...workerText.matchAll(switched)].at(-1)?.[1] ?? null;
    return { port: Number(port), modelEnum };
  }
  return null;
};

/** The enum agy's language server knows `modelId` by (`gemini-4-hydrogen-low`
 *  → `MODEL_PLACEHOLDER_M527`), or null. */
export const agyLanguageServerModel = async (
  ls: TAgyLanguageServer,
  modelId: string,
): Promise<string | null> => {
  // A server that accepts but never answers must not hold up the turn.
  const res = await call(
    ls,
    "GetCascadeModelConfigData",
    {},
    AbortSignal.timeout(LS_LOOKUP_TIMEOUT_MS),
  );
  if (!res.ok) return null;
  const body = (await res.json()) as {
    readonly clientModelConfigs?: ReadonlyArray<{
      readonly modelId?: unknown;
      readonly modelOrAlias?: { readonly model?: unknown };
    }>;
  };
  const model = body.clientModelConfigs?.find((c) => c.modelId === modelId)
    ?.modelOrAlias?.model;
  return typeof model === "string" && model.length > 0 ? model : null;
};

/**
 * The language server for `sessionId` with its model enum, ready for
 * {@link sendAgyLanguageServerTurn}, or null (send `session/prompt`).
 * A few short retries cover agy writing the log line just after
 * `session/new` answers.
 */
export const resolveAgyLanguageServer = async (params: {
  readonly home: string;
  readonly sessionId: string;
  readonly sinceMs: number;
  readonly modelId: string;
  readonly fetch?: TFetch;
  readonly retries?: number;
}): Promise<{
  readonly ls: TAgyLanguageServer;
  readonly model: string;
} | null> => {
  const fetchImpl: TFetch =
    params.fetch ?? ((input, init) => fetch(input, init));
  const tries = params.retries ?? 5;
  for (let i = 0; i < tries; i++) {
    const worker = agyLanguageServerWorker(
      params.home,
      params.sessionId,
      params.sinceMs,
    );
    if (worker !== null) {
      const ls = { port: worker.port, fetch: fetchImpl };
      // The model agy itself logged for the session wins: it is exactly
      // what the session runs, stem or not.
      if (worker.modelEnum !== null) return { ls, model: worker.modelEnum };
      try {
        const model = await agyLanguageServerModel(ls, params.modelId);
        return model === null ? null : { ls, model };
      } catch {
        return null;
      }
    }
    await Bun.sleep(50);
  }
  return null;
};

/** The send never reached a turn (network, or refused before running):
 *  the caller may still send the same turn as `session/prompt`. */
export class AgyLanguageServerUnsent extends Error {}

const count = (v: unknown): number => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : 0;
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
};

type TStep = {
  readonly type?: unknown;
  readonly status?: unknown;
  readonly metadata?: { readonly modelUsage?: Record<string, unknown> };
};

/**
 * The turn's outcome in `session/prompt`'s result shape, from the steps
 * after its last user input: `cancelled` when a step was cancelled, else
 * `end_turn` (an upstream failure is an error step, which the caller reads
 * from agy's own log as it does for `session/prompt`). Usage is the sum over
 * the turn's model calls; agy's `inputTokens` includes cache reads, the ACP
 * shape excludes them.
 */
/** agy's step type for an MCP tool call (caller tools are its only tools). */
const MCP_TOOL_STEP = "CORTEX_STEP_TYPE_GENERIC";

export const agyLanguageServerOutcome = (
  steps: ReadonlyArray<TStep>,
): {
  readonly stopReason: "end_turn" | "cancelled";
  readonly usage?: Record<string, number>;
} => {
  let start = 0;
  steps.forEach((s, i) => {
    if (s.type === "CORTEX_STEP_TYPE_USER_INPUT") start = i + 1;
  });
  const turn = steps.slice(start);
  const cancelled = turn.some(
    (s) => s.status === "CORTEX_STEP_STATUS_CANCELED",
  );
  // A parked turn spans tool rounds, each already reported when its calls
  // were handed off: only the model calls after the last tool step (the
  // round this request answers) are this request's usage.
  let round = 0;
  turn.forEach((s, i) => {
    if (s.type === MCP_TOOL_STEP) round = i + 1;
  });
  let input = 0;
  let cached = 0;
  let output = 0;
  for (const s of turn.slice(round)) {
    const u = s.metadata?.modelUsage;
    if (u === undefined) continue;
    input += count(u.inputTokens);
    cached += count(u.cacheReadTokens);
    output += count(u.outputTokens);
  }
  const stopReason = cancelled ? "cancelled" : "end_turn";
  return input + output === 0
    ? { stopReason }
    : {
        stopReason,
        usage: {
          inputTokens: Math.max(0, input - cached),
          cachedReadTokens: cached,
          outputTokens: output,
        },
      };
};

/**
 * Send one turn and resolve when agy ends it, with `session/prompt`'s result
 * shape (`stopReason`, `usage`). Rejects with {@link AgyLanguageServerUnsent}
 * when nothing ran; any other rejection is a failed turn.
 */
export const sendAgyLanguageServerTurn = async (params: {
  readonly ls: TAgyLanguageServer;
  readonly sessionId: string;
  readonly model: string;
  readonly text: string;
  readonly timeoutMs: number;
  /** Steps the session already had (they're skipped when reading this
   *  turn's: a long session's history, big tool results included, is never
   *  fetched again). */
  readonly stepOffset: number;
  /** Told the session's step count after the turn, for the next offset. */
  readonly onSteps?: (count: number) => void;
}): Promise<unknown> => {
  const { ls, sessionId } = params;
  const signal = AbortSignal.timeout(params.timeoutMs);
  let res: Response;
  try {
    res = await call(
      ls,
      "SendUserCascadeMessage",
      {
        cascadeId: sessionId,
        items: [{ text: params.text }],
        blocking: true,
        cascadeConfig: antigravityLsConfig(params.model),
      },
      signal,
    );
  } catch (error) {
    if (signal.aborted) throw new Error("antigravity turn timed out");
    const message = error instanceof Error ? error.message : String(error);
    // Only a refused connection provably never reached agy. A connection
    // dropped later may have started the turn: resending it could run it
    // twice, so that is a failed turn.
    // Node's code, and Bun's name for the same refusal.
    const code = (error as { readonly code?: unknown } | null)?.code;
    if (code === "ECONNREFUSED" || code === "ConnectionRefused") {
      throw new AgyLanguageServerUnsent(message);
    }
    throw new Error(`antigravity language server send failed: ${message}`);
  }
  if (!res.ok) {
    // Connect errors are JSON `{code, message}`; only the code is kept.
    const code = await res
      .json()
      .then((b: { readonly code?: unknown }) =>
        typeof b?.code === "string" ? b.code : "unknown",
      )
      .catch(() => "unknown");
    throw new AgyLanguageServerUnsent(
      `language server send failed (${res.status} ${code})`,
    );
  }
  await res.body?.cancel().catch(() => undefined);
  try {
    // The turn is over: a stalled read must not hold its ending.
    const stepsRes = await call(
      ls,
      "GetCascadeTrajectorySteps",
      { cascadeId: sessionId, stepOffset: params.stepOffset },
      AbortSignal.timeout(LS_LOOKUP_TIMEOUT_MS),
    );
    if (!stepsRes.ok) return { stopReason: "end_turn" };
    const body = (await stepsRes.json()) as {
      readonly steps?: ReadonlyArray<TStep>;
    };
    const steps = body.steps ?? [];
    params.onSteps?.(params.stepOffset + steps.length);
    return agyLanguageServerOutcome(steps);
  } catch {
    return { stopReason: "end_turn" };
  }
};

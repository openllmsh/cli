/**
 * The daemon's provider-tool handler (issue #1120 §4, step 6): the one
 * implementation behind both arrivals, the tunnel (`tunnel-server.ts`, a
 * `provider_tool_call` / `provider_tools_list` OPEN) and loopback
 * (`/v1/provider-tools/*` in `main.ts`).
 *
 * It decides nothing about the key: the cloud did, and the permission claim
 * (`accountScopeOf`) is the proof. A request with no valid account claim is
 * refused `tool_not_allowed`. Then: strict body, a known host, the account
 * (by hash; absent is the current one), the catalog deny list
 * (`tool_denied`, even for a tool named directly), a slot of the provider-tool
 * capacity, and the call itself, answered as SSE with a `: keepalive` every
 * 15 s and exactly one `result` or `error` event.
 */

import type {
  TProviderToolAccount,
  TProviderToolCallErrorEvent,
  TProviderToolCallResult,
  TProviderToolDescriptor,
  TProviderToolErrorCode,
  TProviderToolHost,
  TProviderToolProvider,
} from "@openllmsh/sdk/protocol";
import {
  isProviderToolDenied,
  PROVIDER_TOOL_CALL_MAX_BYTES,
  PROVIDER_TOOL_DAEMON_CEILING_MS,
  PROVIDER_TOOL_KEEPALIVE_MS,
  PROVIDER_TOOL_RESULT_MAX_BYTES,
  PROVIDER_TOOL_SSE_KEEPALIVE,
  ProviderToolCallRequest,
  ProviderToolsListRequest,
  providerToolErrorStatus,
} from "@openllmsh/sdk/protocol";
import { Schema as S } from "effect";
import { readRoster } from "../account-roster";
import type { TCliProvider } from "../cli-paths";
import { DEFAULT_ACCOUNT_INDEX } from "../cli-paths";
import { logWarn, safeDiagnosticMessage } from "../logger";
import { accountScopeOf } from "../permission-claim";
import { beginProviderToolCall } from "./capacity";
import { providerToolHost } from "./host-registry";
import { ProviderToolUnavailableError } from "./unavailable-error";

/** The internal header the tunnel sets from the OPEN's `provider_account`. */
export const PROVIDER_ACCOUNT_REQUEST_HEADER = "x-openllm-provider-account";

const CLI_PROVIDER: Readonly<Record<TProviderToolProvider, TCliProvider>> = {
  claude: "claude_code",
  codex: "chatgpt",
};

const decodeCall = S.decodeUnknownResult(ProviderToolCallRequest);
const decodeList = S.decodeUnknownResult(ProviderToolsListRequest);
const STRICT = { onExcessProperty: "error" } as const;

export type TProviderToolsDeps = {
  readonly hostFor: (
    provider: TProviderToolProvider,
  ) => TProviderToolHost | null;
  readonly isAccountScope: (req: Request) => Promise<boolean>;
  readonly keepaliveMs: number;
  readonly ceilingMs: number;
  readonly listingTtlMs: number;
  /** How long an abandoned, uncancellable vendor call keeps its slot. */
  readonly abandonedGraceMs: number;
};

const defaultDeps: TProviderToolsDeps = {
  hostFor: providerToolHost,
  isAccountScope: async (req) =>
    (await accountScopeOf(req)).scope === "account",
  keepaliveMs: PROVIDER_TOOL_KEEPALIVE_MS,
  ceilingMs: PROVIDER_TOOL_DAEMON_CEILING_MS,
  listingTtlMs: 10 * 60_000,
  abandonedGraceMs: 60_000,
};

const errorResponse = (
  code: TProviderToolErrorCode,
  message: string,
): Response =>
  new Response(JSON.stringify({ error: { message, type: code } }), {
    status: providerToolErrorStatus(code),
    headers: { "content-type": "application/json" },
  });

const encoder = new TextEncoder();

const sseEvent = (event: "result" | "error", data: unknown): Uint8Array =>
  encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

/**
 * The device-local SIGNED-IN account for `hash` (absent: the current one), or
 * null when this device has none such.
 */
export const resolveProviderAccount = (
  provider: TProviderToolProvider,
  hash: string | undefined,
): TProviderToolAccount | null => {
  const roster = readRoster(CLI_PROVIDER[provider]);
  if (hash === undefined) {
    const index = roster.pinned_index ?? DEFAULT_ACCOUNT_INDEX;
    const row = roster.accounts.find((a) => a.index === index);
    // The roster always lists account 0; only one with a recorded identity
    // (`account_hash`) is signed in here. Otherwise the call goes elsewhere.
    const rowHash = row?.account_hash ?? null;
    if (rowHash !== null) return { index, hash: rowHash };
    // The default slot is not signed in: with no account named, the one
    // signed-in account here is the only sensible pick. Several, or none,
    // is a miss the origin fails over (`account_not_found`, before dispatch).
    const signedIn = roster.accounts.filter((a) => a.account_hash != null);
    const only = signedIn.length === 1 ? signedIn[0] : undefined;
    return only?.account_hash == null
      ? null
      : { index: only.index, hash: only.account_hash };
  }
  const row = roster.accounts.find((a) => a.account_hash === hash);
  return row === undefined ? null : { index: row.index, hash };
};

/** Every signed-in account's hash on this device (what `account` pins). */
export const signedInAccountHashes = (
  provider: TProviderToolProvider,
): string[] =>
  readRoster(CLI_PROVIDER[provider]).accounts.flatMap((a) =>
    a.account_hash == null ? [] : [a.account_hash],
  );

/** Read the body up to `max` bytes; null when larger. */
export const boundedText = async (
  req: Request,
  max: number,
): Promise<string | null> => {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) return null;
  if (req.body === null) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
};

type TListingEntry = {
  readonly at: number;
  readonly tools: ReadonlyArray<TProviderToolDescriptor>;
};
const listingCache = new Map<string, TListingEntry>();

/** Drop every cached tool listing (daemon shutdown). */
export const clearProviderToolListingCache = (): void => {
  listingCache.clear();
};

const listingKey = async (
  host: TProviderToolHost,
  account: TProviderToolAccount,
): Promise<string> =>
  `${host.provider}:${account.hash}:${(await host.cliVersion?.(account)) ?? ""}`;

const handleList = async (
  req: Request,
  deps: TProviderToolsDeps,
): Promise<Response> => {
  const text = await boundedText(req, PROVIDER_TOOL_CALL_MAX_BYTES);
  if (text === null)
    return errorResponse("provider_tool_unavailable", "Too large.");
  let json: unknown;
  try {
    json = text.length === 0 ? {} : JSON.parse(text);
  } catch {
    return errorResponse("provider_tool_unavailable", "The body is not JSON.");
  }
  const parsed = decodeList(json, STRICT);
  if (parsed._tag !== "Success" || parsed.success.provider === undefined) {
    return errorResponse(
      "provider_tool_unavailable",
      "Expected { provider, account? } and nothing else.",
    );
  }
  const { provider } = parsed.success;
  const host = deps.hostFor(provider);
  if (host === null) {
    return errorResponse("provider_tool_unavailable", "No tool host here.");
  }
  const account = resolveProviderAccount(
    provider,
    parsed.success.account ??
      req.headers.get(PROVIDER_ACCOUNT_REQUEST_HEADER) ??
      undefined,
  );
  if (account === null) {
    return errorResponse(
      "account_not_found",
      "That account is not signed in here.",
    );
  }
  const timeout = AbortSignal.timeout(deps.ceilingMs);
  const signal = AbortSignal.any([req.signal, timeout]);
  try {
    const key = await listingKey(host, account);
    const cached = listingCache.get(key);
    let tools: ReadonlyArray<TProviderToolDescriptor>;
    if (cached !== undefined && Date.now() - cached.at < deps.listingTtlMs) {
      tools = cached.tools;
    } else {
      // Raced against the ceiling: a host that ignores the signal must not
      // hold the listing open forever.
      const listed = await new Promise<ReadonlyArray<TProviderToolDescriptor>>(
        (resolve, reject) => {
          // The cache-key lookup may already have outlived the ceiling: an
          // abort that happened before the listener is added never fires it.
          if (signal.aborted) {
            reject(new Error("The listing was aborted."));
            return;
          }
          signal.addEventListener(
            "abort",
            () => reject(new Error("The listing was aborted.")),
            { once: true },
          );
          // `.then`, never `resolve(promise)`: that would lock this promise to
          // the host's and the abort above could no longer settle it.
          Promise.resolve()
            .then(() =>
              host.list(account, { signal, timeoutMs: deps.ceilingMs }),
            )
            .then(resolve, reject);
        },
      );
      tools = listed.filter((t) => !isProviderToolDenied(provider, t.name));
      // An empty listing is a miss (the switch not taking, a transient
      // failure), never remembered for the TTL. Neither is a Claude listing
      // without Artifact: org policy can load after the child started, and a
      // 10-minute memory of its absence would hide the tool once it appears.
      const transient =
        provider === "claude" && !tools.some((t) => t.name === "Artifact");
      if (tools.length > 0 && !transient) {
        listingCache.set(key, { at: Date.now(), tools });
      }
    }
    const accounts = signedInAccountHashes(provider);
    return new Response(
      JSON.stringify({
        provider,
        status: "ok",
        tools,
        accounts,
        account: account.hash,
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  } catch (error) {
    logWarn(
      "provider-tools",
      safeDiagnosticMessage`provider tool listing failed`,
      {
        provider,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    if (timeout.aborted) {
      return errorResponse(
        "provider_tool_timeout",
        "The listing did not finish in time.",
      );
    }
    return errorResponse(
      "provider_tool_unavailable",
      error instanceof ProviderToolUnavailableError
        ? error.message
        : "The listing failed.",
    );
  }
};

const handleCall = async (
  req: Request,
  deps: TProviderToolsDeps,
): Promise<Response> => {
  const text = await boundedText(req, PROVIDER_TOOL_CALL_MAX_BYTES);
  if (text === null) {
    return errorResponse(
      "provider_tool_unavailable",
      "The call is larger than 2 MiB.",
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return errorResponse("provider_tool_unavailable", "The body is not JSON.");
  }
  const parsed = decodeCall(json, STRICT);
  if (parsed._tag !== "Success") {
    return errorResponse(
      "provider_tool_unavailable",
      "Expected { provider, tool, arguments, account? } and nothing else.",
    );
  }
  const call = parsed.success;
  // The deny list binds a tool named directly, not only a listed one.
  if (isProviderToolDenied(call.provider, call.tool)) {
    return errorResponse("tool_denied", "This tool is never offered remotely.");
  }
  const host = deps.hostFor(call.provider);
  if (host === null) {
    return errorResponse("provider_tool_unavailable", "No tool host here.");
  }
  const account = resolveProviderAccount(
    call.provider,
    call.account ??
      req.headers.get(PROVIDER_ACCOUNT_REQUEST_HEADER) ??
      undefined,
  );
  if (account === null) {
    return errorResponse(
      "account_not_found",
      "That account is not signed in here.",
    );
  }
  const refusal = host.preflight?.(call.tool, call.arguments) ?? null;
  if (refusal !== null) {
    return new Response(
      JSON.stringify({
        error: { message: refusal.message, type: "invalid_request_error" },
      }),
      {
        status: refusal.status,
        headers: { "content-type": "application/json" },
      },
    );
  }
  // Already gone: an `abort` listener never fires for a signal that is
  // aborted before it is added, so no slot is taken and no host call starts.
  if (req.signal.aborted) {
    return new Response(null, { status: 499 });
  }
  const release = beginProviderToolCall();
  if (release === null) {
    return errorResponse(
      "provider_tool_busy",
      "Too many provider tool calls are running.",
    );
  }
  const timeout = AbortSignal.timeout(deps.ceilingMs);
  // Ours to abort: the host call is stopped BEFORE its capacity slot is freed,
  // so a cancelled stream never leaves a running tool behind a free slot.
  const hostAbort = new AbortController();
  const signal = AbortSignal.any([req.signal, timeout, hostAbort.signal]);
  let timer: ReturnType<typeof setInterval> | null = null;
  // Work a vendor could not cancel keeps the slot until it ends, for at most
  // `ABANDONED_CALL_GRACE_MS` (the call is not ours to wait on forever).
  const abandoned: Promise<void>[] = [];
  const stop = (): void => {
    if (timer !== null) clearInterval(timer);
    timer = null;
    hostAbort.abort();
    // The host registers abandoned work from its own abort listener, which
    // runs after this one in the same dispatch: decide on the next microtask.
    queueMicrotask(() => {
      if (abandoned.length === 0) {
        release();
        return;
      }
      const grace = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, deps.abandonedGraceMs);
        timer.unref?.();
      });
      void Promise.race([Promise.all(abandoned), grace]).then(release);
    });
  };
  const timeoutEvent: TProviderToolCallErrorEvent = {
    code: "provider_tool_timeout",
    message: "The provider tool did not finish in time.",
  };
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      let closed = false;
      const finish = (chunk: Uint8Array | null): void => {
        if (closed) return;
        closed = true;
        stop();
        try {
          if (chunk !== null) controller.enqueue(chunk);
          controller.close();
        } catch {
          // The consumer already went away.
        }
      };
      controller.enqueue(encoder.encode(PROVIDER_TOOL_SSE_KEEPALIVE));
      timer = setInterval(() => {
        if (!closed)
          controller.enqueue(encoder.encode(PROVIDER_TOOL_SSE_KEEPALIVE));
      }, deps.keepaliveMs);
      // A host that throws before returning a promise is a failed call too:
      // it must answer an error event and free the slot, not strand both.
      new Promise<TProviderToolCallResult>((resolve) => {
        resolve(
          host.call(account, call.tool, call.arguments, {
            signal,
            timeoutMs: deps.ceilingMs,
            holdSlot: (finished) => abandoned.push(finished),
          }),
        );
      })
        .then((result: TProviderToolCallResult) => {
          const chunk = sseEvent("result", result);
          finish(
            chunk.byteLength > PROVIDER_TOOL_RESULT_MAX_BYTES
              ? sseEvent("error", {
                  code: "provider_tool_unavailable",
                  message: "The tool's result is larger than 16 MiB.",
                } satisfies TProviderToolCallErrorEvent)
              : chunk,
          );
        })
        .catch((error: unknown) => {
          const event: TProviderToolCallErrorEvent = timeout.aborted
            ? timeoutEvent
            : {
                code: "provider_tool_unavailable",
                message:
                  error instanceof ProviderToolUnavailableError
                    ? error.message
                    : "The provider tool failed.",
              };
          if (!signal.aborted || timeout.aborted) {
            logWarn(
              "provider-tools",
              safeDiagnosticMessage`provider tool call failed`,
              {
                provider: call.provider,
                error: error instanceof Error ? error.message : String(error),
              },
            );
          }
          finish(sseEvent("error", event));
        });
      // Exactly one result or error: a timeout answers with its error event,
      // only the client going away ends the stream silently.
      signal.addEventListener(
        "abort",
        () => finish(timeout.aborted ? sseEvent("error", timeoutEvent) : null),
        { once: true },
      );
    },
    cancel: () => stop(),
  });
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    },
  });
};

/**
 * Serve `POST /v1/provider-tools/{list,call}` for an already-arrived request.
 * The claim decides access: nothing here reads a header a caller can set.
 */
export const handleProviderToolsRequest = async (
  req: Request,
  deps: TProviderToolsDeps = defaultDeps,
): Promise<Response> => {
  const path = new URL(req.url).pathname;
  if (req.method !== "POST") {
    return errorResponse("provider_tool_unavailable", "POST only.");
  }
  if (!(await deps.isAccountScope(req))) {
    return errorResponse(
      "tool_not_allowed",
      "This request carries no provider-account permission.",
    );
  }
  if (path === "/v1/provider-tools/list") return handleList(req, deps);
  if (path === "/v1/provider-tools/call") return handleCall(req, deps);
  return errorResponse(
    "provider_tool_unavailable",
    "Unknown provider-tool path.",
  );
};

export const withProviderToolsDeps = (
  overrides: Partial<TProviderToolsDeps>,
): TProviderToolsDeps => ({ ...defaultDeps, ...overrides });

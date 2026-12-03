/**
 * Native-runtime serve adapter — the walker-facing entry. Decides whether a
 * subscription hop is native-eligible, runs the provider's bridge, and
 * re-encodes the canonical chunk stream onto the client's wire with exactly
 * the walker's own streaming/JSON/metering behavior, so a native-served
 * response is indistinguishable from a manual-served one downstream
 * (dashboard rows included — token counts ride the same recorder).
 *
 * The native path is PRIMARY for `claude_code` / `chatgpt`; the walker's
 * MANUAL transport is the FALLBACK. Returns a `Response` on commit, or
 * `{ declined }` for any pre-commit condition (ineligible request — tools the
 * native path can't serve, images, structured output — or a bridge decline).
 * A decline falls through to the manual transport on the SAME hop; the walker
 * only advances the plan if the manual transport ALSO fails pre-stream.
 * Post-commit the response is final (commit-on-first-byte).
 */

import { randomUUID } from "node:crypto";
import type {
  TBridgeVariant,
  TChatCompletionChunk,
  TChatCompletionRequest,
  TCooldownReason,
  TExecutionSelection,
  TToolKind,
  TToolScope,
} from "@openllmsh/sdk/protocol";
import {
  formatActiveExecutionToken,
  PUBLIC_TOOL_SCOPES,
} from "@openllmsh/sdk/protocol";
import type { TAttemptOutcome } from "@openllmsh/sdk/wire/lib/attempt-outcome";
import { accumulateChunksToResponse } from "@openllmsh/sdk/wire/lib/streaming/accumulate";
import { partialUsageFrom } from "@openllmsh/sdk/wire/lib/streaming/upstream-error";
import { clientWireOf } from "@openllmsh/sdk/wire/providers/upstream-request";
import { cliBin, cliEnv } from "../cli-paths";
import {
  deliverChunkStream,
  deliverJsonResponse,
  isClientHangUp,
} from "../client-encode";
import { lookupCatalogEntry, planSigningKey } from "../config";
import { errorJson } from "../cors";
import {
  beginAgyVerificationRun,
  noteAgyVerification,
} from "../delegation/antigravity-verification";
import { daemonApiKeyId } from "../env";
import type { TExecutionIdentity } from "../execution-identity";
import {
  CLAUDE_TOOL_PASSTHROUGH_SCOPE,
  cursorExecutionIdentity,
  executionIdentityKey,
  museExecutionIdentity,
  nativeTextExecutionIdentity,
  nativeToolExecutionIdentity,
} from "../execution-identity";
import {
  describeExecutionSelectionRefusal,
  providerSupportsCaptureFor,
  resolveExecutionSelection,
} from "../execution-registry";
import {
  logDebug,
  logError,
  logInfo,
  logWarn,
  safeDiagnosticMessage,
} from "../logger";
import {
  nativeServedKindsOf,
  nativeSessionModelKey,
} from "../variant-adapters";
import { advertisedToolSchema } from "./advertised-tool-schema";
import type { TAntigravityNativeParams } from "./antigravity-acp";
import {
  antigravityConversations,
  runAntigravityNative,
} from "./antigravity-acp";
import { AGY_VERIFICATION_REASON } from "./antigravity-common";
import {
  antigravityConversationPlan,
  antigravityToolImagesOf,
} from "./antigravity-conversation";
import { antigravityPinnedId } from "./antigravity-effort";
import type { TAntigravityHeadlessParams } from "./antigravity-headless";
import {
  antigravityHeadlessEpoch,
  resolveAntigravityCli,
  runAntigravityHeadless,
} from "./antigravity-headless";
import type { TResolveHost } from "./antigravity-request";
import {
  agyAcpImageRefusal,
  agyImageView,
  hasAgyImages,
  inlineRemoteImages,
} from "./antigravity-request";
import { agyFileReadsConfined } from "./antigravity-seatbelt";
import { bridgeRequestCaptureReadiness } from "./bridge-request-capture-readiness";
import { runClaudeNative } from "./claude-native";
import { runClaudeSdkFacade } from "./claude-sdk-facade";
import { runClaudeSdkFacadeCapture } from "./claude-sdk-facade-capture";
import type {
  TClaudeToolCaptureBuilder,
  TClaudeToolCaptureHistoryFeed,
} from "./claude-tool-capture";
import type { TToolContinuationIdentity } from "./claude-tool-continuation";
import {
  clientToolsOf,
  hasClientTools,
  tryServeNativeToolTurn,
} from "./claude-tool-serve";
import { runCodexNative } from "./codex-app-server";
import { runCursorNative, runCursorNativeCapture } from "./cursor-acp";
import type { TCursorTransactionSender } from "./cursor-capture";
import { cursorRequestOf, jsonInstruction } from "./cursor-request";
import { runMuseNativeCapture } from "./muse-capture";
import { museRequestOf } from "./muse-request";
import { runMuseNative } from "./muse-runtime";
import type { TCapturedDispatchSender } from "./request-capture";
import { historyTurnsFromCanonicalMessages } from "./request-capture-history";
import {
  captureAwareTextBuilderPlan,
  deriveConversation,
  NativeSessionStore,
  nextPrefixHash,
  renderSeed,
} from "./session-store";
import type {
  TNativeRunResult,
  TNativeRuntimeProvider,
  TNativeTokens,
} from "./types";
import {
  isNativeRuntimeProvider,
  nativeRequestOf,
  TOOL_CHOICE_BEST_EFFORT_NOTE,
  tokensFromResponse,
  unsupportedNativeControl,
  ZERO_TOKENS,
} from "./types";

// Native bridges can synthesize missing usage sides as zero, so usage is unknown.
const nativeAttempt: TAttemptOutcome = {
  sent: true,
  usage: null,
  definiteProviderError: false,
};

/** Production capture sender — forward the vendor envelope unchanged once. */
const defaultCaptureSender: TCapturedDispatchSender = async (
  request,
  _envelope,
  signal,
): Promise<Response> => fetch(request, { signal });

export type TNativeServeCaptureToolOverrides = {
  /** Hermetic Claude tool-capture builder (fixture). Production omits → SDK. */
  readonly claudeBuilder?: TClaudeToolCaptureBuilder;
  /** Production default is `sdk_session_resume` (synthetic JSONL + resume). */
  readonly claudeHistoryFeed?: TClaudeToolCaptureHistoryFeed;
  readonly captureSender?: TCapturedDispatchSender;
  readonly codexFetchImpl?: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>;
  /** Production omits → live inject_items stays unproven. */
  readonly codexStructuredInjectProven?: boolean;
};

export type TNativeServeOverrides = {
  readonly bin?: string;
  readonly env?: Record<string, string>;
  /** The `agy` CLI (headless AND `agy acp`). Tests that pass overrides never
   *  resolve a host `agy`: they set this, or get "not installed". */
  readonly headlessBin?: string | null;
  /** Injected `agy acp` gates (sign-in / keychain, settings, sandbox probe);
   *  omitted, the real ones run. */
  readonly acpHooks?: Pick<
    TAntigravityNativeParams,
    | "signedIn"
    | "ensureKeychain"
    | "ensureSettings"
    | "probe"
    | "precommitMs"
    | "idleMs"
    | "warmIdleTtlMs"
  >;
  /** Where image attachments are stored (default `agyAttachmentsDir()`). */
  readonly attachmentsDir?: string;
  /** Whether `agy`'s reads are kernel-confined, gating image input
   *  (default `agyFileReadsConfined()`). */
  readonly imageReadsConfined?: boolean;
  /** Fetch used to inline linked images for Antigravity (tests). */
  readonly fetchImage?: typeof fetch;
  /** Host resolution for linked images (tests; never real DNS there). */
  readonly resolveImageHost?: TResolveHost;
  /** Injected headless spawn gates (keychain, argv, confinement wrap);
   *  omitted, the real ones run. */
  readonly headlessHooks?: Pick<
    TAntigravityHeadlessParams,
    "ensureKeychain" | "wrapArgv" | "argv" | "spare" | "initTimeoutMs"
  >;
  readonly captureTool?: TNativeServeCaptureToolOverrides;
  /** Hermetic `sdk-facade-capture` sender (production omits → real fetch
   *  once), mirroring `captureTool.captureSender`'s role for the tool
   *  capture path but for `serveClaudeSdkFacadeHop`. */
  readonly claudeSdkFacadeCaptureSender?: TCapturedDispatchSender;
  /** Hermetic Cursor capture sender (production omits → real fetch once). */
  readonly cursorCaptureSender?: TCursorTransactionSender;
  /** Hermetic Cursor ACP runner injected into {@link runCursorNativeCapture}. */
  readonly cursorCaptureRunAcp?: Parameters<
    typeof runCursorNativeCapture
  >[0]["runAcp"];
  /**
   * Capture destination override (e.g. a loopback upstream). Omitted → {@link runCursorNativeCapture}'s own
   * strict default (official Cursor hosts only).
   */
  readonly cursorCaptureDestinationPolicy?: Parameters<
    typeof runCursorNativeCapture
  >[0]["destinationPolicy"];
};

/**
 * One conversation→session map PER EXECUTION IDENTITY (provider + variant +
 * capture — see `../execution-identity.ts`), not merely per provider.
 * Lazily created on first use. Today only one variant is dispatched per
 * provider (the sole registration each provider declares in
 * `../execution-registry.ts`), so this produces exactly the same
 * store-per-provider partitioning as the previous `Record`; the split is by
 * IDENTITY (not bare provider) so a future sibling variant for the SAME
 * provider — Claude's planned `sdk-facade` alongside `stream-json`, or the
 * held-SDK `agent-sdk` tool engine alongside either — can never resume
 * another variant's native session state
 * (09-implementation-plan.md §7, phase 3 exit gate: "sibling variant state
 * cannot collide"). `cursor`/`muse` never lease a store in v1 (both run COLD
 * sessions — see their serve functions below; `runCursorNative` and
 * `runMuseNative` never yield a resumable id), so those entries are simply
 * never created, matching the previous always-empty stub entries.
 */
const storesByExecutionIdentity = new Map<string, NativeSessionStore>();

const storeFor = (identity: TExecutionIdentity): NativeSessionStore => {
  const key = executionIdentityKey(identity);
  let store = storesByExecutionIdentity.get(key);
  if (store === undefined) {
    store = new NativeSessionStore();
    storesByExecutionIdentity.set(key, store);
  }
  return store;
};

/** Test/introspection: the session store for one execution identity — lazily
 *  created, matching production lookup exactly (see `storeFor` above). */
export const nativeSessionStoreFor = (
  identity: TExecutionIdentity,
): NativeSessionStore => storeFor(identity);

const toolContinuationEpoch = randomUUID();
const localContinuationSecret = randomUUID();

const toolContinuationIdentity = (): TToolContinuationIdentity => {
  const ownerDaemonKey = daemonApiKeyId() ?? "unpaired";
  return {
    // The bootstrap signing secret is scoped per user. The key id distinguishes
    // devices/keys within that account without putting a user id on the wire.
    subject: ownerDaemonKey,
    ownerDaemonKey,
    ownerDaemonEpoch: toolContinuationEpoch,
    secret: planSigningKey() ?? localContinuationSecret,
    // The only production owner of this token family — the non-captured held
    // Agent SDK tool-passthrough engine (see `../execution-identity.ts`).
    // Threading it explicitly (rather than relying on the module's implicit
    // default) means a future sibling scope for this same call site is a
    // one-line change here, not a silent default drift.
    executionScope: CLAUDE_TOOL_PASSTHROUGH_SCOPE,
  };
};

/**
 * Resume-correlation counters, per provider. INSTRUMENTATION ONLY — nothing
 * branches on these.
 *
 * The session key is derived from a hash of the conversation prefix
 * (`deriveConversation`), not from a vendor session id, so any client-side
 * history edit, compaction, or model switch MISSES and falls back to
 * `renderSeed` — which flattens the whole transcript into a fresh cold
 * session. That fallback is the expensive path (full history re-sent, no
 * vendor-side session memory), and we currently have no visibility into how
 * often it fires. These counters answer that before we invest in a
 * persistent-session redesign.
 *
 * Bridge-capture forces cold + seed (`captureAwareTextBuilderPlan`) because
 * the builder never saw the true assistant reply — warm resume would be wrong.
 *
 *   - `firstTurn`  — no prior assistant turn; a fresh session is CORRECT.
 *   - `resumeHit`  — prior history AND the prefix matched → delta-only feed.
 *   - `resumeMiss` — non-capture prior history but NO match → cold start.
 *   - `captureCold` — prior history intentionally re-seeded for capture.
 *
 * The ratio that matters is `resumeMiss / (resumeHit + resumeMiss)`;
 * `firstTurn` and `captureCold` are excluded: neither is a correlation failure.
 */
type TResumeStats = {
  firstTurn: number;
  resumeHit: number;
  resumeMiss: number;
  captureCold: number;
};

const resumeStats: Record<TNativeRuntimeProvider, TResumeStats> = {
  claude_code: { firstTurn: 0, resumeHit: 0, resumeMiss: 0, captureCold: 0 },
  chatgpt: { firstTurn: 0, resumeHit: 0, resumeMiss: 0, captureCold: 0 },
  cursor: { firstTurn: 0, resumeHit: 0, resumeMiss: 0, captureCold: 0 },
  muse: { firstTurn: 0, resumeHit: 0, resumeMiss: 0, captureCold: 0 },
  antigravity: { firstTurn: 0, resumeHit: 0, resumeMiss: 0, captureCold: 0 },
};

/** Snapshot the resume-correlation counters (introspection / tests). */
export const nativeResumeStats = (): Record<
  TNativeRuntimeProvider,
  TResumeStats
> => ({
  claude_code: { ...resumeStats.claude_code },
  chatgpt: { ...resumeStats.chatgpt },
  cursor: { ...resumeStats.cursor },
  muse: { ...resumeStats.muse },
  antigravity: { ...resumeStats.antigravity },
});

/**
 * Record one correlation outcome and log it. A MISS logs at `warn` with the
 * transcript size being re-sent (the cost of the fallback); all other outcomes log
 * at `debug` so steady-state traffic stays quiet.
 */
const recordResumeOutcome = (
  provider: TNativeRuntimeProvider,
  variant: TBridgeVariant,
  outcome: keyof TResumeStats,
  turnCount: number,
  seedChars: number,
): void => {
  const s = resumeStats[provider];
  s[outcome]++;
  const meta = {
    provider,
    // The resolved execution identity's variant — instrumentation only
    // (see `../execution-identity.ts`); today always the provider's sole
    // registered text variant, carried through so a future sibling variant
    // is visible in these logs instead of silently folding into `provider`.
    variant,
    outcome,
    turnCount,
    firstTurn: s.firstTurn,
    resumeHit: s.resumeHit,
    resumeMiss: s.resumeMiss,
    captureCold: s.captureCold,
  };
  if (outcome === "resumeMiss") {
    logWarn(
      "native-runtime",
      safeDiagnosticMessage`Resume miss; prior history did not correlate; re-seeding a fresh session.`,
      { ...meta, seedChars },
    );
    return;
  }
  logDebug("native-runtime", `resume ${outcome}`, meta);
};

/**
 * A native serve either COMMITS (a `Response` — the vendor runtime produced
 * output) or DECLINES with a reason. A decline means the request is outside the
 * native path's scope (tools/images/structured-output, or a pre-commit
 * failure); the walker then falls back to the MANUAL transport on the SAME hop
 * (`UPSTREAM_WIRE`) so no workflow is blocked.
 */
export type TNativeServeOutcome =
  | Response
  | {
      readonly declined: string;
      readonly cooldownReason?: TCooldownReason;
      readonly recoverAtMs?: number;
      readonly captureOwnership?: "none" | "accepted" | "uncertain";
    };

/**
 * Resolve this hop's concrete selection (configured or default) against the
 * registry, folding in the one request-shape gate this baseline defines
 * (Claude `stream-json` + caller tools). Callers use the result like this:
 *
 *   - `null` — no selection (direct callers only; the walker always passes
 *     one): the provider's plain native path without capture.
 *   - `{ ok: true, captureActive, variant }` — the explicit selection was
 *     accepted; use ITS `capture` flag.
 *     `claude_code` now declares TWO variants (`stream-json`, `sdk-facade` —
 *     `../execution-registry.ts`), so callers MUST branch on `variant`
 *     rather than assume "the one variant this function is already about
 *     to dispatch through" (true for chatgpt/cursor/muse, no longer true for
 *     claude_code since phase 6 registered `sdk-facade` alongside
 *     `stream-json`).
 *   - `{ ok: false, declined }` — a typed refusal (unsupported variant,
 *     unsupported request shape, or capture not supported). Decline this
 *     hop pre-dispatch; never substitute a different variant/provider for
 *     an explicit choice the admin made (09-implementation-plan.md §4.1).
 *
 * A bare GLOBAL preference (`activeExecutionSelection()`, applied uniformly
 * to every subscription hop via `walker.ts`: `overrides[hop.provider] ??
 * requestedExecutionSelection`) carries the SAME concrete meaning for every
 * provider as an explicit PER-PROVIDER override
 * (`executionSelectionOverrides[hop.provider]`) — 09-implementation-plan.md
 * §4.2: "A bare global method keeps the same concrete meaning for every
 * provider; it is not a category that expands into different integrations."
 * A provider that does not register the globally-selected variant (e.g. a
 * GLOBAL `sdk-facade` preference reaching a `muse`/`cursor`/`chatgpt` hop,
 * `sdk-facade` being claude_code-only) is therefore refused pre-dispatch
 * exactly like an unambiguous per-provider override would be — §4.2 requires
 * the admin to either override that provider explicitly or accept the
 * refusal, never a silent, unrequested fall-through to another variant. There is no scope-dependent softening here: every refusal kind
 * (`unsupported_execution_variant`, `capture_not_supported`,
 * `unsupported_execution_shape`) is a hard pre-dispatch decline regardless
 * of whether the selection came from the global preference or a per-
 * provider override.
 */
const resolveExplicitDispatch = (
  provider: string,
  executionSelection: TExecutionSelection | null | undefined,
  requestShape: { readonly hasClientTools: boolean },
):
  | null
  | {
      readonly ok: true;
      readonly captureActive: boolean;
      readonly variant: TBridgeVariant;
    }
  | { readonly ok: false; readonly declined: string } => {
  if (executionSelection === null || executionSelection === undefined) {
    return null;
  }
  const resolution = resolveExecutionSelection(
    provider,
    executionSelection,
    undefined,
    requestShape,
  );
  // `resolveExecutionSelection` itself returns `null` only for a `null`
  // `requested` (excluded just above), so this is unreachable — narrows the
  // type for the checks below without a non-null assertion.
  if (resolution === null) return null;
  if (!resolution.ok) {
    const declined = describeExecutionSelectionRefusal(resolution.refusal);
    logExecutionSelectionResolution(provider, executionSelection, {
      effective: "refused",
      refusalKind: resolution.refusal.kind,
    });
    return { ok: false, declined };
  }
  // The registry's `providerSupportsCaptureFor` is a STATIC declaration
  // (this provider's binding is capture-eligible AT ALL); the readiness
  // table below is the dynamic kill switch. A selection must not bypass it —
  // if a provider's readiness ever flips to `ready: false`, an explicit
  // `<variant>-capture` selection refuses rather than silently forcing
  // capture on anyway.
  if (
    resolution.selection.kind === "bridge" &&
    resolution.selection.capture &&
    !bridgeRequestCaptureReadiness(provider as TNativeRuntimeProvider).ready
  ) {
    logExecutionSelectionResolution(provider, executionSelection, {
      effective: "refused",
      refusalKind: "capture_not_ready",
    });
    return {
      ok: false,
      declined: `${provider} bridge-capture is not ready: ${bridgeRequestCaptureReadiness(provider as TNativeRuntimeProvider).reason}`,
    };
  }
  if (resolution.selection.kind === "handrolled") {
    // The walker reconciles both bootstrap projections in resolveHopExecution:
    // handrolled stays outside native dispatch, or becomes a policy-eligible
    // vendor default for a bridge-only caller/provider. Reject an unreconciled
    // handrolled selection here rather than silently choose a different method.
    logExecutionSelectionResolution(provider, executionSelection, {
      effective: "refused",
      refusalKind: "handrolled_unreachable",
    });
    return {
      ok: false,
      declined:
        "explicit selection resolved to handrolled; native runtime does not serve handrolled dispatch",
    };
  }
  logExecutionSelectionResolution(provider, executionSelection, {
    effective: "accepted",
    variant: resolution.selection.variant,
    capture: resolution.selection.capture,
  });
  return {
    ok: true,
    captureActive: resolution.selection.capture,
    variant: resolution.selection.variant,
  };
};

/**
 * Shared admin/log diagnostic for EVERY explicit new-vocabulary selection
 * this hop resolves — requested token versus effective outcome (accepted
 * variant+capture, or a typed refusal kind), per
 * 09-implementation-plan.md §8.3 ("Add admin/log diagnostics for requested
 * versus effective selection and refusal reason"). ONE call site
 * (`resolveExplicitDispatch` above) covers all four migrated providers, so
 * this never duplicates per provider. Privacy-safe: provider/variant/
 * capture/outcome tags only — never the request body, prompt, or
 * credentials. Concrete provider defaults log here too.
 *
 * Every explicit selection resolves to exactly one of these two outcomes —
 * there is no scope-dependent third "ignored" outcome (09-implementation-
 * plan.md §4.2: a global preference carries the same concrete meaning as a
 * per-provider override, so an unsupported pairing is refused either way).
 */
const logExecutionSelectionResolution = (
  provider: string,
  requested: TExecutionSelection,
  effective:
    | { readonly effective: "refused"; readonly refusalKind: string }
    | {
        readonly effective: "accepted";
        readonly variant: TBridgeVariant;
        readonly capture: boolean;
      },
): void => {
  logDebug("native-runtime", "execution selection resolved", {
    provider,
    requested: formatActiveExecutionToken(requested),
    ...effective,
  });
};

const declinedOutcome = (
  declined: string,
  cooldownReason?: TCooldownReason,
  captureOwnership?: "none" | "accepted" | "uncertain",
  recoverAtMs?: number,
): {
  readonly declined: string;
  readonly cooldownReason?: TCooldownReason;
  readonly recoverAtMs?: number;
  readonly captureOwnership?: "none" | "accepted" | "uncertain";
} => ({
  declined,
  ...(cooldownReason !== undefined ? { cooldownReason } : {}),
  ...(recoverAtMs !== undefined ? { recoverAtMs } : {}),
  ...(captureOwnership !== undefined && captureOwnership !== "none"
    ? { captureOwnership }
    : {}),
});

export type TNativeServeParams = {
  readonly provider: string;
  readonly providerModelId: string;
  readonly surface: "chat_completions" | "messages" | "responses";
  readonly rawBody: unknown;
  readonly canonical: TChatCompletionRequest;
  readonly wantsStream: boolean;
  /** Opaque continuation capability echoed by a client after a tool pause. */
  readonly continuationToken?: string | null;
  /**
   * The walker's concrete provider selection (override, global preference or
   * registry default). Validated through resolveExecutionSelection: it either
   * declines pre-dispatch or selects its own variant/capture path.
   * `null`/omitted (direct callers only) = the provider's plain native path
   * without capture.
   */
  readonly executionSelection?: TExecutionSelection | null;
  /**
   * The hosted tool kinds this hop serves: the walker's shared per-hop tool
   * decision, intersected with what the request declares. Omitted (direct
   * callers only) = derived from the request's own declaration, so a runtime
   * never serves a kind nobody declared.
   */
  readonly servedKinds?: ReadonlyArray<TToolKind>;
  /**
   * The scopes this hop runs under: the walker's, from the verified signed
   * claim (`accountScopeOf`), public on a team hop. The serving account's own
   * features are on only when they include `account`. Omitted (direct callers,
   * a missing claim) = public.
   */
  readonly scopes?: ReadonlySet<TToolScope>;
  /** Catalog-gated client-output repair, resolved by the walker. */
  readonly stripSubagentIsolation: boolean;
  readonly signal: AbortSignal;
  /** Report the hop's token counts + outcome to the cloud (walker's `report`):
   *  "success" with accumulated tokens, or "error" with the last usage observed
   *  before a committed stream failed (zero only when no usage was emitted). */
  readonly record: (
    tokens: TNativeTokens,
    status: "success" | "error",
    attempt?: TAttemptOutcome,
  ) => void;
};

/**
 * Try to serve one subscription hop through its native runtime. `bin`/`env`
 * are injectable for tests (fixture runtimes); production callers omit them
 * and get the daemon's isolated CLI paths.
 */
const textOf = (
  resp: Awaited<ReturnType<typeof accumulateChunksToResponse>>,
): string => {
  const content = resp.choices[0]?.message.content;
  return typeof content === "string" ? content : "";
};

/** The hosted kinds this hop serves: the walker's verdict, else what the
 *  request itself declares and the provider's native runtime can run. */
const servedKindsOf = (params: TNativeServeParams): ReadonlyArray<TToolKind> =>
  params.servedKinds ??
  nativeServedKindsOf(params.provider, params.surface, params.rawBody);

/** The scopes this hop runs under; a missing set is public. */
const scopesOf = (params: TNativeServeParams): ReadonlySet<TToolScope> =>
  params.scopes ?? PUBLIC_TOOL_SCOPES;

/**
 * Bootstrap-projected effective input budget for this hop. Older daemons
 * that only read `input_token_limit` still get the pin; native Codex applies
 * the same number via `thread/start.config.model_context_window`.
 */
const catalogModelContextWindow = (
  provider: string,
  providerModelId: string,
): number | null =>
  lookupCatalogEntry(`${provider}/${providerModelId}`)?.input_token_limit ??
  null;

export const tryServeNativeRuntime = async (
  params: TNativeServeParams,
  overrides?: TNativeServeOverrides,
): Promise<TNativeServeOutcome> => {
  if (!isNativeRuntimeProvider(params.provider)) {
    return { declined: `${params.provider} has no native runtime` };
  }
  // Which hosted tool kinds a route can run is decided once, by the walker's
  // shared per-hop tool decision (a hop that cannot run a declared kind
  // declines to a later hop or strips it before this runtime is reached), so
  // no variant carries a decline of its own here.
  // Requests with client-defined tools use the native runtime's ordinary
  // tool passthrough when supported. Search-shaped function tools are not
  // special-cased or executed by the daemon.
  // cursor is BRIDGE-ONLY (no manual transport to decline to), so its serve
  // path accepts the widest request surface the ACP runtime can represent:
  // tools (loopback MCP), images (ACP image blocks), and structured output
  // (prompt-embedded instruction + local JSON extraction). It skips the
  // generic control gate below — declining response_format/tool_choice there
  // would fail the hop outright instead of routing slower.
  if (params.provider === "cursor") {
    // cursor accepts the wide surface (tools/images/response_format/tool_choice/
    // sampling), but `n>1` (multiple choices) and `logprobs` are STRUCTURALLY
    // unrepresentable over ACP — the agent yields one message with no
    // token-logprob channel. Decline explicitly rather than silently serving a
    // single un-scored choice against a request that asked for more.
    const cursorUnrepresentable =
      (typeof params.canonical.n === "number" && params.canonical.n > 1) ||
      params.canonical.logprobs === true;
    if (cursorUnrepresentable) {
      return {
        declined:
          "cursor ACP can't honor n>1 or logprobs (single un-scored message per turn)",
      };
    }
    return serveCursorHop(params, overrides);
  }
  if (params.provider === "antigravity") {
    // antigravity runs on `agy`: `agy acp` by default, the headless CLI only
    // when `antigravity:stream-json` selects it (never as a fallback).
    // It has no channel for sampling / structured-output controls: decline
    // rather than silently serving at the agent's defaults.
    if (
      (typeof params.canonical.n === "number" && params.canonical.n > 1) ||
      params.canonical.logprobs === true
    ) {
      return {
        declined:
          "antigravity can't honor n>1 or logprobs (single un-scored message per turn)",
      };
    }
    const unsupported = unsupportedNativeControl(params.canonical);
    if (unsupported !== null) {
      return { declined: `antigravity can't honor ${unsupported}` };
    }
    return serveAntigravityHop(params, overrides);
  }
  if (params.provider === "muse") {
    // muse is BRIDGE-ONLY. Decline controls the native runtime cannot honor
    // rather than silently serving defaults; unsupported request shapes are
    // rejected by `museRequestOf` before any spawn.
    const museUnrepresentable =
      (typeof params.canonical.n === "number" && params.canonical.n > 1) ||
      params.canonical.logprobs === true;
    if (museUnrepresentable) {
      return {
        declined:
          "muse runtime can't honor n>1 or logprobs (single un-scored message per turn)",
      };
    }
    const unsupported = unsupportedNativeControl(params.canonical);
    if (unsupported !== null) {
      return { declined: `muse runtime can't honor ${unsupported}` };
    }
    return serveMuseHop(params, overrides);
  }
  // Generation controls the native runtimes can't honor (non-default
  // temperature/top_p/penalties, stop, seed, n, logprobs, logit_bias,
  // response_format, forced tool_choice) → decline rather than silently serving
  // at the runtime's defaults. The walker decides whether a handrolled transport
  // is available for this hop. Guards BOTH the tool and text paths. (max_tokens
  // is a documented carve-out — see `unsupportedNativeControl`.)
  // TODO(docs/audit/2026-08-30-claude-code-bridge-failures.md §4 B2): route
  // bridge-only temperature requests through an approved temperature-honoring
  // transport rather than rejecting this native capability gap.
  //
  // Resolve the concrete selection ONCE, ahead of the tool/text branch.
  // The walker supplies either an explicit variant or the provider default.
  // `null` (direct callers only) keeps the plain native path. Resolved before
  // the control gate: the Claude facade serves tool_choice best-effort.
  const explicitDispatch = resolveExplicitDispatch(
    params.provider,
    params.executionSelection,
    { hasClientTools: hasClientTools(params.canonical) },
  );
  const isClaudeFacade =
    params.provider === "claude_code" &&
    explicitDispatch !== null &&
    explicitDispatch.ok &&
    explicitDispatch.variant === "sdk-facade";
  const unsupported = unsupportedNativeControl(params.canonical, {
    toolChoiceBestEffort: isClaudeFacade,
  });
  if (unsupported !== null) {
    return { declined: `native runtime can't honor ${unsupported}` };
  }
  if (explicitDispatch !== null && !explicitDispatch.ok) {
    return { declined: explicitDispatch.declined };
  }
  if (
    isClaudeFacade &&
    params.canonical.tool_choice !== undefined &&
    params.canonical.tool_choice !== "auto"
  ) {
    logInfo("native-runtime", TOOL_CHOICE_BEST_EFFORT_NOTE, {
      model: params.providerModelId,
      toolChoice:
        typeof params.canonical.tool_choice === "string"
          ? params.canonical.tool_choice
          : "function",
    });
  }
  // `sdk-facade`/`sdk-facade-capture` (phase 6, H1-H4): a SELF-CONTAINED,
  // stateless completion facade — full canonical history replay every turn,
  // no `--resume`, no session-store lease (see `claude-sdk-facade.ts`'s
  // module doc). It handles BOTH tool-bearing and plain-text requests
  // itself, so it branches BEFORE the `hasClientTools`/`nativeRequestOf`
  // split below, which is `stream-json`/`agent-sdk`-specific. Only reached
  // for a concrete `sdk-facade` selection, either explicit or the registry's
  // caller-policy default.
  if (
    params.provider === "claude_code" &&
    explicitDispatch !== null &&
    explicitDispatch.ok &&
    explicitDispatch.variant === "sdk-facade"
  ) {
    return serveClaudeSdkFacadeHop(
      params,
      overrides,
      explicitDispatch.captureActive,
    );
  }
  // Tool-bearing requests: when a `-capture` selection is accepted (registry
  // + readiness), use capture (inert schemas / refused item/tool/call)
  // — NEVER the ordinary held SDK / app-server execution path. Otherwise keep
  // today's completion tool-passthrough. A pre-send capture decline may still
  // fall through to handrolled on the same hop when `resolveHopExecution` lists
  // it; accepted/uncertain terminates the walk (walker-enforced).
  if (hasClientTools(params.canonical)) {
    const toolProvider: "claude_code" | "chatgpt" | null =
      params.provider === "chatgpt"
        ? "chatgpt"
        : params.provider === "claude_code"
          ? "claude_code"
          : null;
    const activateToolCapture =
      explicitDispatch !== null && explicitDispatch.captureActive;
    if (toolProvider !== null && activateToolCapture) {
      return serveCapturedToolTurn(params, overrides, toolProvider);
    }
    return tryServeNativeToolTurn({
      provider: params.provider,
      providerModelId: params.providerModelId,
      surface: params.surface,
      canonical: params.canonical,
      wantsStream: params.wantsStream,
      stripSubagentIsolation: params.stripSubagentIsolation,
      bin: overrides?.bin ?? cliBin(params.provider),
      env: overrides?.env ?? cliEnv(params.provider),
      record: params.record,
      continuationToken: params.continuationToken ?? null,
      continuationIdentity: toolContinuationIdentity(),
      servedKinds: servedKindsOf(params),
      scopes: scopesOf(params),
    });
  }
  const req = nativeRequestOf(params.canonical);
  if (req === null) {
    // Tool-bearing requests were handled above; this is a non-tool request the
    // native text path still can't represent (image parts, structured output,
    // a tool-role message) — the manual transport serves it.
    return {
      declined:
        "native runtime serves text + tool conversations; images and structured output fall to the manual transport",
    };
  }

  // Text path is Claude/Codex only (cursor/muse returned above).
  const textProvider: "claude_code" | "chatgpt" =
    params.provider === "chatgpt" ? "chatgpt" : "claude_code";
  const captureActive =
    explicitDispatch !== null && explicitDispatch.captureActive;
  // Normalized identity for THIS hop's engine (see `../execution-identity.ts`)
  // — partitions the session store so a future sibling text variant for the
  // same provider can never resume this variant's native session state.
  const executionIdentity = nativeTextExecutionIdentity(
    textProvider,
    captureActive,
  );
  // Correlate to a persisted session and compute the delta turn to feed.
  const store = storeFor(executionIdentity);
  const servedKinds = servedKindsOf(params);
  // The stored session is filed under the served set too: a thread keeps the
  // tool setup it started with, so a turn serving a different set never
  // resumes it (it starts afresh with the full history), restart included.
  const sessionModelKey = nativeSessionModelKey(
    params.provider,
    params.providerModelId,
    servedKinds,
    scopesOf(params),
  );
  const { prefixHash, deltaText, hasPrior } = deriveConversation(
    sessionModelKey,
    req.systemText,
    req.turns,
  );
  if (deltaText.length === 0) {
    return { declined: "no user turn to answer" };
  }
  const lease = await store.lease(prefixHash);
  const resumeId = lease.sessionId; // null → fresh session
  // Capture builders never saw true assistant output — force cold + seed.
  // Today's non-capture path still resumes: delta-only feed on hit, seed on miss.
  const feed = captureAwareTextBuilderPlan({
    captureActive,
    resumeId,
    hasPrior,
    deltaText,
    systemText: req.systemText,
    turns: req.turns,
  });
  const userText = feed.userText;
  const systemText = feed.systemText;
  const builderResumeId = feed.builderResumeId;
  // Intentional capture reseeding is not a failed session correlation and must
  // not inflate the resume-miss ratio or emit a misleading MISS warning.
  recordResumeOutcome(
    textProvider,
    executionIdentity.variant,
    builderResumeId !== null
      ? "resumeHit"
      : hasPrior
        ? captureActive
          ? "captureCold"
          : "resumeMiss"
        : "firstTurn",
    req.turns.length,
    builderResumeId === null && hasPrior ? userText.length : 0,
  );

  const bin = overrides?.bin ?? cliBin(textProvider);
  const env = overrides?.env ?? cliEnv(textProvider);
  // Capture activates only when the hop selected `bridge-capture` AND readiness
  // admits the provider. Serve does not inject a capture sender here
  // (production uses real fetch to the captured external URL). Hermetic suites
  // inject `requestCapture.sender` on the runner.
  if (captureActive) {
    logDebug("native-runtime", "bridge request capture active", {
      provider: textProvider,
      readiness: bridgeRequestCaptureReadiness(textProvider).mode,
      coldBuilder: true,
      // Cross-reference against the phase-1/2 capability authority
      // (`../execution-registry.ts`) so a capture activation is always
      // visible against BOTH the readiness table and the
      // registry's independent capability declaration — see
      // 09-implementation-plan.md §8.3 ("Add admin/log diagnostics for
      // requested versus effective selection"). For this text engine the
      // two are expected to always agree (`stream-json`/`app-server` are
      // both registered AND capture-eligible); a `false` here would be a
      // real, actionable divergence worth investigating before phase 5
      // migrates this dispatch onto the registry.
      executionIdentity: executionIdentityKey(executionIdentity),
      registryDeclaresCapture: providerSupportsCaptureFor(
        textProvider,
        executionIdentity.variant,
      ),
    });
  }
  let run: TNativeRunResult;
  try {
    run =
      textProvider === "claude_code"
        ? await runClaudeNative({
            bin,
            env,
            providerModelId: params.providerModelId,
            systemText,
            userText,
            resumeSessionId: builderResumeId,
            signal: params.signal,
            ...(captureActive ? { requestCapture: {} } : {}),
          })
        : await runCodexNative({
            bin,
            env,
            providerModelId: params.providerModelId,
            systemText,
            userText,
            resumeThreadId: builderResumeId,
            reasoningEffort: params.canonical.reasoning_effort ?? null,
            serviceTier: params.canonical.service_tier,
            modelContextWindow: catalogModelContextWindow(
              params.provider,
              params.providerModelId,
            ),
            servedKinds,
            scopes: scopesOf(params),
            signal: params.signal,
            bridgeCapture: captureActive,
          });
  } catch (error) {
    lease.abandon();
    return {
      declined: error instanceof Error ? error.message : String(error),
    };
  }
  if (run.kind === "declined") {
    lease.abandon();
    return declinedOutcome(
      run.reason,
      run.cooldownReason,
      run.captureOwnership,
    );
  }

  const committed = run;
  // After the response is accumulated, record tokens AND advance the session:
  // re-key under `hash(inbound turns + assistant response)` so the NEXT
  // request resumes it. Capture must not publish a resume handle — the builder
  // never incorporated the true assistant reply into vendor session state.
  const settle = (
    resp: Awaited<ReturnType<typeof accumulateChunksToResponse>>,
  ): void => {
    params.record(tokensFromResponse(resp), "success", {
      ...nativeAttempt,
      usage: committed.attemptUsage?.() ?? null,
    });
    lease.commit(
      nextPrefixHash(sessionModelKey, req.systemText, req.turns, textOf(resp)),
      feed.publishResumeSession ? committed.sessionId() : null,
    );
  };
  const fail = (err: unknown): void => {
    if (params.signal.aborted || isClientHangUp(err)) {
      lease.abandon();
      return;
    }
    const usage = partialUsageFrom(err);
    params.record(
      usage === null ? ZERO_TOKENS : tokensFromResponse({ usage }),
      "error",
      { ...nativeAttempt, usage: committed.attemptUsage?.() ?? null },
    );
    lease.abandon();
  };

  const clientWire = clientWireOf(params.surface);

  // ── Streaming client: the shared delivery tail (walker parity) ──────
  if (params.wantsStream) {
    return deliverChunkStream(committed.chunks, {
      surface: params.surface,
      clientWire,
      providerModelId: params.providerModelId,
      onResponse: settle,
      onError: fail,
      stripSubagentIsolation: params.stripSubagentIsolation,
      toolKinds: servedKindsOf(params),
    });
  }

  // ── JSON client: accumulate → record + advance session → re-encode ──
  let canonical: Awaited<ReturnType<typeof accumulateChunksToResponse>>;
  try {
    canonical = await accumulateChunksToResponse(
      committed.chunks,
      params.providerModelId,
    );
  } catch (err) {
    fail(err);
    const reason =
      partialUsageFrom(err) === null
        ? "native runtime stream ended before output"
        : "native runtime stream failed after output began";
    // Capture already dispatched upstream — surface as a capture-owned decline
    // so the walker cannot handroll/fleet/advance to another provider.
    if (captureActive) {
      return declinedOutcome(reason, undefined, "accepted");
    }
    return errorJson(502, reason);
  }
  settle(canonical);
  return deliverJsonResponse(
    canonical,
    params.surface,
    clientWire,
    undefined,
    params.stripSubagentIsolation,
  );
};

/**
 * `claude_code` `sdk-facade`/`sdk-facade-capture` hop (phase 6, H1-H4) — only
 * reached for an EXPLICIT `sdk-facade` selection (see `tryServeNativeRuntime`
 * above). Unlike the `stream-json`/`agent-sdk` split above, this ONE runner
 * serves BOTH tool-bearing and plain-text requests, and has no session-store
 * lease to advance: `claude-sdk-facade.ts` replays the client's full
 * canonical history every turn instead of resuming a vendor session
 * (00-requirements.md req. 5 — no new conversation identifier; the client's
 * own message history already IS the correlation), so `settle` below only
 * records tokens.
 */
const serveClaudeSdkFacadeHop = async (
  params: TNativeServeParams,
  overrides: TNativeServeOverrides | undefined,
  captureActive: boolean,
): Promise<TNativeServeOutcome> => {
  const bin = overrides?.bin ?? cliBin("claude_code");
  const env = overrides?.env ?? cliEnv("claude_code");

  logDebug("native-runtime", "sdk-facade hop active", {
    captureActive,
    hasClientTools: hasClientTools(params.canonical),
  });

  let run: TNativeRunResult;
  try {
    run = captureActive
      ? await runClaudeSdkFacadeCapture({
          bin,
          env,
          providerModelId: params.providerModelId,
          canonical: params.canonical,
          signal: params.signal,
          captureSender:
            overrides?.claudeSdkFacadeCaptureSender ?? defaultCaptureSender,
        })
      : await runClaudeSdkFacade({
          bin,
          env,
          providerModelId: params.providerModelId,
          canonical: params.canonical,
          signal: params.signal,
        });
  } catch (error) {
    return {
      declined: error instanceof Error ? error.message : String(error),
    };
  }
  if (run.kind === "declined") {
    return declinedOutcome(
      run.reason,
      run.cooldownReason,
      run.captureOwnership,
    );
  }

  const committed = run;
  const settle = (
    resp: Awaited<ReturnType<typeof accumulateChunksToResponse>>,
  ): void => {
    params.record(tokensFromResponse(resp), "success", nativeAttempt);
  };
  const fail = (err: unknown): void => {
    if (params.signal.aborted || isClientHangUp(err)) return;
    const usage = partialUsageFrom(err);
    params.record(
      usage === null ? ZERO_TOKENS : tokensFromResponse({ usage }),
      "error",
      nativeAttempt,
    );
  };

  const clientWire = clientWireOf(params.surface);
  if (params.wantsStream) {
    return deliverChunkStream(committed.chunks, {
      surface: params.surface,
      clientWire,
      providerModelId: params.providerModelId,
      onResponse: settle,
      onError: fail,
      stripSubagentIsolation: params.stripSubagentIsolation,
      toolKinds: servedKindsOf(params),
    });
  }

  let canonical: Awaited<ReturnType<typeof accumulateChunksToResponse>>;
  try {
    canonical = await accumulateChunksToResponse(
      committed.chunks,
      params.providerModelId,
    );
  } catch (err) {
    fail(err);
    const reason =
      partialUsageFrom(err) === null
        ? "sdk-facade stream ended before output"
        : "sdk-facade stream failed after output began";
    if (captureActive) {
      return declinedOutcome(reason, undefined, "accepted");
    }
    return errorJson(502, reason);
  }
  settle(canonical);
  return deliverJsonResponse(
    canonical,
    params.surface,
    clientWire,
    undefined,
    params.stripSubagentIsolation,
  );
};

/**
 * Tool-bearing bridge-capture route for Claude/Codex. Caller tools are
 * registered so schemas appear in the vendor envelope; MCP / item/tool/call
 * execution is NOT the capture boundary. True response stays daemon-owned.
 * Capture never falls back to {@link tryServeNativeToolTurn} inside this hop.
 */
const serveCapturedToolTurn = async (
  params: TNativeServeParams,
  overrides: TNativeServeOverrides | undefined,
  provider: "claude_code" | "chatgpt",
): Promise<TNativeServeOutcome> => {
  const decomposed = historyTurnsFromCanonicalMessages(
    params.canonical.messages,
  );
  if (decomposed === null) {
    return {
      declined:
        "bridge-capture tool turn: conversation shape unsupported (non-text parts or missing user delta)",
    };
  }
  if (
    decomposed.deltaText.length === 0 &&
    decomposed.deltaKind !== "tool_results"
  ) {
    return { declined: "no user turn to answer" };
  }

  const tools = clientToolsOf(params.canonical);
  const bin = overrides?.bin ?? cliBin(provider);
  const env = overrides?.env ?? cliEnv(provider);
  const captureTool = overrides?.captureTool;
  const captureSender = captureTool?.captureSender ?? defaultCaptureSender;

  // Tool-bearing capture runs through the held Agent SDK / app-server engine
  // (`agent-sdk` for claude_code, `app-server` for chatgpt) — NOT the text
  // path's `stream-json` — see `nativeToolExecutionIdentity`'s doc comment.
  // For claude_code this deliberately logs `registryDeclaresCapture: false`:
  // `agent-sdk` has no `<variant>-capture` form in the approved public
  // vocabulary (@openllmsh/sdk/protocol's `BRIDGE_VARIANTS_WITH_CAPTURE_FORM`),
  // so the NEW registry correctly refuses it, even while today's LEGACY
  // `bridge-capture` selector still attaches capture to that exact engine
  // (09-implementation-plan.md §8.2, "Old Claude `bridge` cannot represent
  // explicit `stream-json` across tool-bearing requests"). That is an
  // expected, documented divergence — not a bug this log should chase.
  const toolExecutionIdentity = nativeToolExecutionIdentity(provider, true);
  logDebug("native-runtime", "bridge request capture tool turn active", {
    provider,
    readiness: bridgeRequestCaptureReadiness(provider).mode,
    toolCount: tools.length,
    hasPrior: decomposed.hasPrior,
    executionIdentity: executionIdentityKey(toolExecutionIdentity),
    registryDeclaresCapture: providerSupportsCaptureFor(
      provider,
      toolExecutionIdentity.variant,
    ),
  });

  let run: TNativeRunResult;
  try {
    if (provider === "claude_code") {
      const { runClaudeToolCapture } = await import("./claude-tool-capture");
      const result = await runClaudeToolCapture({
        bin,
        env,
        providerModelId: params.providerModelId,
        systemText: decomposed.systemText,
        tools,
        historyTurns: decomposed.historyTurns,
        deltaText: decomposed.deltaText,
        hasPrior: decomposed.hasPrior,
        signal: params.signal,
        captureSender,
        // Production: synthetic on-disk session JSONL + SDK `resume` (proven by
        // local loopback probe). Hermetic suites may still inject fixture_messages.
        historyFeed: captureTool?.claudeHistoryFeed ?? "sdk_session_resume",
        ...(captureTool?.claudeBuilder !== undefined
          ? { builder: captureTool.claudeBuilder }
          : {}),
        canonical: params.canonical,
      });
      run = result.run;
    } else {
      const { runCodexCapturedToolTurn } = await import(
        "./codex-capture-tools"
      );
      run = await runCodexCapturedToolTurn({
        bin,
        env,
        providerModelId: params.providerModelId,
        systemText: decomposed.systemText,
        userText: decomposed.deltaText,
        // Capture never warm-resumes — history is reconstructed or refused.
        resumeThreadId: null,
        tools,
        historyTurns: decomposed.historyTurns,
        reasoningEffort: params.canonical.reasoning_effort ?? null,
        serviceTier: params.canonical.service_tier,
        modelContextWindow: catalogModelContextWindow(
          params.provider,
          params.providerModelId,
        ),
        servedKinds: servedKindsOf(params),
        scopes: scopesOf(params),
        signal: params.signal,
        ...(captureTool?.codexFetchImpl !== undefined
          ? { fetchImpl: captureTool.codexFetchImpl }
          : {}),
        ...(captureTool?.codexStructuredInjectProven !== undefined
          ? {
              structuredInjectProven: captureTool.codexStructuredInjectProven,
            }
          : {}),
      });
    }
  } catch (error) {
    return {
      declined: error instanceof Error ? error.message : String(error),
    };
  }

  if (run.kind === "declined") {
    return declinedOutcome(
      run.reason,
      run.cooldownReason,
      run.captureOwnership,
    );
  }

  // Capture tool turns never publish a resume handle — builder never saw the
  // true assistant/tool exchange.
  const settle = (
    resp: Awaited<ReturnType<typeof accumulateChunksToResponse>>,
  ): void => {
    params.record(tokensFromResponse(resp), "success", nativeAttempt);
  };
  const fail = (err: unknown): void => {
    if (params.signal.aborted || isClientHangUp(err)) return;
    const usage = partialUsageFrom(err);
    params.record(
      usage === null ? ZERO_TOKENS : tokensFromResponse({ usage }),
      "error",
      nativeAttempt,
    );
  };
  const clientWire = clientWireOf(params.surface);
  if (params.wantsStream) {
    return deliverChunkStream(run.chunks, {
      surface: params.surface,
      clientWire,
      providerModelId: params.providerModelId,
      onResponse: settle,
      onError: fail,
      stripSubagentIsolation: params.stripSubagentIsolation,
      toolKinds: servedKindsOf(params),
    });
  }
  let canonical: Awaited<ReturnType<typeof accumulateChunksToResponse>>;
  try {
    canonical = await accumulateChunksToResponse(
      run.chunks,
      params.providerModelId,
    );
  } catch (err) {
    fail(err);
    const reason =
      partialUsageFrom(err) === null
        ? "native runtime stream ended before output"
        : "native runtime stream failed after output began";
    return declinedOutcome(reason, undefined, "accepted");
  }
  settle(canonical);
  return deliverJsonResponse(
    canonical,
    params.surface,
    clientWire,
    undefined,
    params.stripSubagentIsolation,
  );
};

/**
 * The cursor serve path — bridge-only, so it accepts tools/images/structured
 * output instead of declining them (there is no manual transport behind it).
 * One COLD ACP session per request: `cursorRequestOf` flattens the full
 * conversation (including assistant tool_calls + tool results) into one
 * prompt. When `bridge-capture` is selected and readiness admits cursor, the
 * official {@link runCursorNativeCapture} builder collects RunSSE+BidiAppend
 * and daemon-dispatches exact RPCs once (HTTP/2 duplex fail-closed post-accept).
 */
const serveCursorHop = async (
  params: TNativeServeParams,
  overrides?: TNativeServeOverrides,
): Promise<TNativeServeOutcome> => {
  // cursor's ACP shape refusal (`n>1`/`logprobs`) already ran in the caller;
  // `hasClientTools` is irrelevant to cursor's ONE registered variant (`acp`
  // accepts tools over its native loopback MCP), so the shared shape gate in
  // `resolveExecutionSelection` never fires for it — passed through anyway
  // for a uniform call shape across all four migrated providers.
  const explicitDispatch = resolveExplicitDispatch(
    "cursor",
    params.executionSelection,
    { hasClientTools: hasClientTools(params.canonical) },
  );
  if (explicitDispatch !== null && !explicitDispatch.ok) {
    return { declined: explicitDispatch.declined };
  }
  const captureActive =
    explicitDispatch !== null && explicitDispatch.captureActive;
  if (captureActive) {
    logDebug("native-runtime", "bridge request capture active", {
      provider: "cursor",
      readiness: bridgeRequestCaptureReadiness("cursor").mode,
      coldBuilder: true,
      executionIdentity: executionIdentityKey(cursorExecutionIdentity(true)),
      registryDeclaresCapture: providerSupportsCaptureFor("cursor", "acp"),
    });
  }
  const req = cursorRequestOf(params.canonical);
  if (req.promptText.length === 0 && req.images.length === 0) {
    return { declined: "no user turn to answer" };
  }
  const bridgeParams = {
    bin: overrides?.bin ?? cliBin("cursor"),
    env: overrides?.env ?? cliEnv("cursor"),
    providerModelId: params.providerModelId,
    systemText: req.systemText,
    userText: req.promptText,
    images: req.images,
    tools: req.tools,
    jsonInstructionText:
      req.jsonMode !== null
        ? jsonInstruction(req.jsonMode, req.jsonSchema)
        : null,
    signal: params.signal,
  };
  const run = captureActive
    ? await runCursorNativeCapture({
        ...bridgeParams,
        ...(overrides?.cursorCaptureSender !== undefined
          ? { sender: overrides.cursorCaptureSender }
          : {}),
        ...(overrides?.cursorCaptureRunAcp !== undefined
          ? { runAcp: overrides.cursorCaptureRunAcp }
          : {}),
        ...(overrides?.cursorCaptureDestinationPolicy !== undefined
          ? { destinationPolicy: overrides.cursorCaptureDestinationPolicy }
          : {}),
      })
    : await runCursorNative(bridgeParams);
  if (run.kind === "declined") {
    return declinedOutcome(
      run.reason,
      run.cooldownReason,
      run.captureOwnership,
    );
  }

  const settle = (
    resp: Awaited<ReturnType<typeof accumulateChunksToResponse>>,
  ): void => {
    params.record(tokensFromResponse(resp), "success", nativeAttempt);
  };
  const fail = (err: unknown): void => {
    if (params.signal.aborted || isClientHangUp(err)) return;
    const usage = partialUsageFrom(err);
    params.record(
      usage === null ? ZERO_TOKENS : tokensFromResponse({ usage }),
      "error",
      nativeAttempt,
    );
  };
  const clientWire = clientWireOf(params.surface);
  if (params.wantsStream) {
    return deliverChunkStream(run.chunks, {
      surface: params.surface,
      clientWire,
      providerModelId: params.providerModelId,
      onResponse: settle,
      onError: fail,
      stripSubagentIsolation: params.stripSubagentIsolation,
      toolKinds: servedKindsOf(params),
    });
  }
  let canonical: Awaited<ReturnType<typeof accumulateChunksToResponse>>;
  try {
    canonical = await accumulateChunksToResponse(
      run.chunks,
      params.providerModelId,
    );
  } catch (err) {
    fail(err);
    const reason =
      partialUsageFrom(err) === null
        ? "native runtime stream ended before output"
        : "native runtime stream failed after output began";
    if (captureActive) return declinedOutcome(reason, undefined, "accepted");
    return errorJson(502, reason);
  }
  settle(canonical);
  return deliverJsonResponse(
    canonical,
    params.surface,
    clientWire,
    undefined,
    params.stripSubagentIsolation,
  );
};

/** Antigravity headless conversations (prefix hash → `agy` conversation id). */
const antigravityHeadlessSessions = new NativeSessionStore();

/** Which `agy` transport serves a request — chosen by its content. */
type TAntigravityRoute =
  | { readonly kind: "declined"; readonly reason: string }
  /** The main method: an ACP session (continued, or fresh with the full
   *  transcript), the caller's tools and images. */
  | { readonly kind: "acp"; readonly req: ReturnType<typeof cursorRequestOf> }
  /** The `stream-json` method (headless CLI, explicitly selected): text and
   *  image turns on the conversation's own `agy` session. */
  | {
      readonly kind: "cli";
      readonly text: NonNullable<ReturnType<typeof nativeRequestOf>>;
      readonly attachments: ReadonlySet<string>;
    };

/**
 * Every Antigravity turn is served over `agy acp`, like the other
 * subscription providers: the caller's tools (browser chat or any client) load
 * through the daemon's loopback MCP server, and images ride ACP image blocks.
 * The headless CLI is the `stream-json` method, used only when selected
 * (`ACTIVE_SUB_METHOD`): `agy`'s print mode never loads an MCP server
 * (1.5.14), so it can't carry tools — a tool request is refused for it before
 * dispatch, and a shape it has no text view for declines rather than
 * switching methods.
 */
const routeAntigravity = (
  params: TNativeServeParams,
  variant: TBridgeVariant,
  overrides: TNativeServeOverrides | undefined,
): TAntigravityRoute => {
  const req = cursorRequestOf(params.canonical, {
    frameHistory: true,
    toolErrorSchema: advertisedToolSchema,
  });
  if (req.promptText.length === 0 && req.images.length === 0) {
    return { kind: "declined", reason: "no user turn to answer" };
  }
  if (variant !== "stream-json") {
    const refused = agyAcpImageRefusal(params.canonical);
    return refused === null
      ? { kind: "acp", req }
      : { kind: "declined", reason: refused };
  }
  // `tool_choice: "auto"` with no tools is the default, not a tool request.
  // Structured output was already declined by the native-control gate.
  const { tool_choice: toolChoice, ...withoutChoice } = params.canonical;
  // Decline before any image bytes are written to disk.
  if (
    hasAgyImages(params.canonical) &&
    !(overrides?.imageReadsConfined ?? agyFileReadsConfined())
  ) {
    return {
      kind: "declined",
      reason: "antigravity: image input needs agy's file reads confined",
    };
  }
  const view = agyImageView(
    toolChoice === "auto" ? withoutChoice : params.canonical,
    overrides?.attachmentsDir,
  );
  if (view.kind === "declined") return view;
  const text = nativeRequestOf(view.canonical);
  if (text === null) {
    return {
      kind: "declined",
      reason: "antigravity stream-json has no text view of this request",
    };
  }
  return { kind: "cli", text, attachments: view.paths };
};

/** Deliver a committed `agy` run (stream or JSON); `onSettle` / `onFail`
 *  close the turn's bookkeeping. */
const deliverAntigravityRun = async (
  params: TNativeServeParams,
  chunks: ReadableStream<TChatCompletionChunk>,
  onSettle: (
    resp: Awaited<ReturnType<typeof accumulateChunksToResponse>>,
  ) => void,
  onFail: (err: unknown) => void,
): Promise<TNativeServeOutcome> => {
  const settle = (
    resp: Awaited<ReturnType<typeof accumulateChunksToResponse>>,
  ): void => {
    params.record(tokensFromResponse(resp), "success", nativeAttempt);
    onSettle(resp);
  };
  const fail = (err: unknown): void => {
    onFail(err);
    if (params.signal.aborted || isClientHangUp(err)) return;
    const usage = partialUsageFrom(err);
    params.record(
      usage === null ? ZERO_TOKENS : tokensFromResponse({ usage }),
      "error",
      nativeAttempt,
    );
  };
  const clientWire = clientWireOf(params.surface);
  if (params.wantsStream) {
    return deliverChunkStream(chunks, {
      surface: params.surface,
      clientWire,
      providerModelId: params.providerModelId,
      onResponse: settle,
      onError: fail,
      stripSubagentIsolation: params.stripSubagentIsolation,
      toolKinds: servedKindsOf(params),
    });
  }
  let canonical: Awaited<ReturnType<typeof accumulateChunksToResponse>>;
  try {
    canonical = await accumulateChunksToResponse(
      chunks,
      params.providerModelId,
    );
  } catch (err) {
    fail(err);
    return errorJson(
      502,
      partialUsageFrom(err) === null
        ? "native runtime stream ended before output"
        : "native runtime stream failed after output began",
    );
  }
  settle(canonical);
  return deliverJsonResponse(
    canonical,
    params.surface,
    clientWire,
    undefined,
    params.stripSubagentIsolation,
  );
};

/** The headless CLI turn on its conversation's `agy` session. */
const serveAntigravityCli = async (
  params: TNativeServeParams,
  overrides: TNativeServeOverrides | undefined,
  agyBin: string,
  env: Record<string, string>,
  route: Extract<TAntigravityRoute, { kind: "cli" }>,
  pin: TAntigravityPin,
): Promise<TNativeServeOutcome> => {
  const { text } = route;
  // Conversations belong to one account slot: its isolated HOME is part of
  // the identity, so another slot never continues this one's `agy` session.
  // The account epoch too: a sign-in or logout in the same slot starts a new
  // one, so nothing continues (or commits into) the previous account's.
  const epoch = antigravityHeadlessEpoch();
  const keyFor = (generation: number): string =>
    `${pin.keyModel}\u0000${env.HOME ?? ""}\u0000${generation}`;
  const conversationKey = keyFor(epoch);
  /** The generation the process that served this turn started under (a
   *  change during setup starts it under the new one). */
  let servedEpoch: number | null = null;
  /** The prompt reached `agy`: a later decline (precommit timeout) must not
   *  restore the conversation, or a retry would send the same turn twice. */
  let promptSent = false;
  // Correlated by content like the Claude/Codex native paths: a known
  // conversation continues with only the new turn; an unknown one with
  // history is seeded.
  const conversation = deriveConversation(
    conversationKey,
    text.systemText,
    text.turns,
  );
  // A first turn has nothing to resume and no prefix worth serialising on
  // (any two first turns with the same system text share one): it takes a
  // private lease and still publishes its conversation for the follow-up.
  const lease = await antigravityHeadlessSessions.lease(
    conversation.hasPrior
      ? conversation.prefixHash
      : `first:${crypto.randomUUID()}`,
  );
  // The transcript ends at the last assistant turn: every user turn after it
  // is already in the delta, so it must not repeat there.
  const lastAssistant = text.turns.findLastIndex((t) => t.role === "assistant");
  const seed = conversation.hasPrior
    ? renderSeed(
        [
          ...text.turns.slice(0, lastAssistant + 1),
          text.turns[text.turns.length - 1],
        ].filter((t) => t !== undefined),
        conversation.deltaText,
      )
    : conversation.deltaText;
  // A follow-up that found no conversation is seeded onto a fresh one: its
  // prompt cache is cold, so say so (#1053).
  if (conversation.hasPrior && lease.sessionId === null) {
    logInfo("antigravity-headless", "follow-up has no conversation; seeding");
  }
  // A setup error (keychain, spawn) still releases the lease (`null`).
  const run = await runAntigravityHeadless({
    bin: agyBin,
    env,
    providerModelId: pin.id,
    systemText: text.systemText,
    userText: lease.sessionId !== null ? conversation.deltaText : seed,
    seedText: seed,
    conversationId: lease.sessionId,
    epoch,
    onServingEpoch: (served): void => {
      servedEpoch = served;
    },
    onPromptSent: (): void => {
      promptSent = true;
    },
    attachments: route.attachments,
    hasTools: false,
    signal: params.signal,
    ...(overrides?.headlessHooks ?? {}),
  }).catch((error: unknown): null => {
    logError("native-runtime", error);
    return null;
  });
  if (run === null || run.kind === "declined") {
    if (promptSent) lease.commit(conversationKey, null);
    else lease.abandon();
    return run === null
      ? declinedOutcome("antigravity: agy CLI unavailable: setup failed")
      : declinedOutcome(run.reason, run.cooldownReason);
  }
  return deliverAntigravityRun(
    params,
    run.chunks,
    (resp) => {
      // The next request carries these turns + this reply before its own new
      // turn, so it lands on the same `agy` conversation — published under
      // the generation that served it, and dropped when the account changed
      // again before this settled.
      if (servedEpoch !== null && servedEpoch === antigravityHeadlessEpoch()) {
        lease.commit(
          nextPrefixHash(
            keyFor(servedEpoch),
            text.systemText,
            text.turns,
            textOf(resp),
          ),
          run.sessionId(),
        );
      } else {
        lease.commit(conversationKey, null);
      }
    },
    // Committed: `agy` may already hold this turn, so a retry must not
    // resume the same conversation and send it twice. Drop the entry (the
    // retry starts a fresh, seeded conversation).
    () => lease.commit(conversationKey, null),
  );
};

/** What a hop pins on `agy`: the exact id, the effort it was resolved from,
 *  and the model part of the conversation key. */
type TAntigravityPin = {
  readonly id: string;
  /** The request's effort, for resolving an id the catalog gave no levels for. */
  readonly effort: string | null;
  readonly keyModel: string;
};

/**
 * The catalog card is one model family; `agy` serves it per thinking effort.
 * The pinned id comes from the request's effort (the user's floor already
 * applied) clamped to the card's served levels. A card with no levels is an
 * id `agy` serves verbatim. With no card at all, the ACP runner resolves the
 * id from `agy`'s own list, so the effort is part of the conversation key
 * either way: changing it never keeps the old pin.
 */
const antigravityPinOf = (params: TNativeServeParams): TAntigravityPin => {
  const stem = params.providerModelId;
  const effort = params.canonical.reasoning_effort ?? null;
  const entry = lookupCatalogEntry(`antigravity/${stem}`);
  // Only a card the catalog marks as served per effort gets a suffix; every
  // other reasoning card still offers effort settings but is pinned verbatim.
  const levels = entry?.served_efforts;
  const id = antigravityPinnedId(stem, effort, levels);
  return {
    id,
    effort,
    keyModel: entry === null && effort !== null ? `${stem}@${effort}` : id,
  };
};

/**
 * Antigravity serve path. `agy` is the single source of truth for sign-in,
 * and the transport is the hop's selected METHOD, never a failure:
 *   - `acp` (default): every turn on `agy acp`, with the caller's tools and
 *     images (see `routeAntigravity`); a conversation continues its own
 *     persistent session and sends only the new turn;
 *   - `stream-json` (`antigravity:stream-json`): text and image turns on the
 *     headless `agy` CLI (streams as generated). Each image is stored once under the hash of its bytes
 *     (`antigravity-attachments.ts`) and replaced in the prompt by a stable
 *     `[image: <path>]` line, which `agy` opens with its own `read_file`; the
 *     same image always renders the same text, so the conversation and
 *     Google's prompt cache hold across turns. Only where `agy`'s reads are
 *     kernel-confined (`antigravity-seatbelt.ts`: Seatbelt on macOS,
 *     Landlock on Linux) to nothing in `$HOME` or the state dir but its slot,
 *     its binary and the `agy` temp root; elsewhere image turns decline.
 *     Client tools are refused for it, and shapes with no CLI text view
 *     decline.
 * A decline (including an unanticipated failure) declines the hop and the
 * walker moves on; there is no fallback between the two. A sign-in miss is
 * an `auth` cooldown.
 */
const serveAntigravityHop = async (
  incoming: TNativeServeParams,
  overrides?: TNativeServeOverrides,
): Promise<TNativeServeOutcome> => {
  const explicitDispatch = resolveExplicitDispatch(
    "antigravity",
    incoming.executionSelection,
    { hasClientTools: hasClientTools(incoming.canonical) },
  );
  if (explicitDispatch !== null && !explicitDispatch.ok) {
    return { declined: explicitDispatch.declined };
  }
  // `agy` only takes image bytes: a linked image (browser chat sends its
  // upload's https link) is fetched and inlined first; everything below
  // serves the inlined request.
  const canonical = await inlineRemoteImages(
    incoming.canonical,
    overrides?.fetchImage,
    overrides?.resolveImageHost,
  );
  const params =
    canonical === incoming.canonical ? incoming : { ...incoming, canonical };
  const route = routeAntigravity(
    params,
    explicitDispatch?.variant ?? "acp",
    overrides,
  );
  if (route.kind === "declined") return { declined: route.reason };
  const pin = antigravityPinOf(params);
  const env = overrides?.env ?? cliEnv("antigravity");
  const agyBin =
    overrides === undefined
      ? resolveAntigravityCli()
      : overrides.headlessBin === undefined
        ? (overrides.bin ?? null)
        : overrides.headlessBin;
  if (agyBin === null) {
    return { declined: "antigravity: agy CLI not installed" };
  }
  if (route.kind === "cli") {
    return serveAntigravityCli(params, overrides, agyBin, env, route, pin);
  }
  const epoch = antigravityHeadlessEpoch();
  // The conversation continues its own ACP session with only the new turn
  // (`antigravity-conversation.ts`); a history with no match starts a fresh,
  // seeded one. The lease serialises requests of the same conversation.
  const plan = antigravityConversationPlan(params.canonical, {
    model: pin.keyModel,
    home: env.HOME ?? "",
    epoch,
    tools: route.req.tools,
    toolImages: antigravityToolImagesOf(params.surface, params.rawBody),
  });
  const lease = await antigravityConversations.lease(
    plan.continueKey ?? `first:${crypto.randomUUID()}`,
  );
  const verificationToken = beginAgyVerificationRun();
  const run = await runAntigravityNative({
    bin: agyBin,
    env,
    signInEpoch: epoch,
    currentSignInEpoch: antigravityHeadlessEpoch,
    providerModelId: pin.id,
    effort: pin.effort,
    systemText: route.req.systemText,
    userText: route.req.promptText,
    images: route.req.images,
    tools: route.req.tools,
    signal: params.signal,
    conversation: { lease, delta: plan.delta, nextKey: plan.nextKey },
    ...(overrides?.acpHooks ?? {}),
  }).catch((error: unknown): null => {
    logError("native-runtime", error);
    return null;
  });
  if (run === null || run.kind === "declined") {
    // Idempotent: a run that already settled the lease keeps its outcome.
    lease.abandon();
    // Google holding the account: the provider page offers Verify account.
    if (run?.reason === AGY_VERIFICATION_REASON) {
      noteAgyVerification(true, verificationToken);
    }
    return run === null
      ? declinedOutcome("antigravity: agy ACP unavailable: setup failed")
      : declinedOutcome(
          run.reason,
          run.cooldownReason,
          undefined,
          run.recoverAtMs,
        );
  }
  return deliverAntigravityRun(
    params,
    run.chunks,
    () => {},
    () => {},
  );
};

/**
 * Muse serve path — cold SDK/MSP session per request, or bridge-capture via
 * settings.endpoint_transport (loopback capture → one daemon-owned upstream
 * dispatch → Responses SSE decode). Unsupported shapes fail closed via
 * `museRequestOf`.
 */
const serveMuseHop = async (
  params: TNativeServeParams,
  overrides?: TNativeServeOverrides,
): Promise<TNativeServeOutcome> => {
  // Muse's ONE registered variant (`msp`) is caller-tool-capable and native
  // hosted-search-owning regardless — the shared shape gate never fires for
  // it; passed through for a uniform call shape (see `serveCursorHop`).
  const explicitDispatch = resolveExplicitDispatch(
    "muse",
    params.executionSelection,
    { hasClientTools: hasClientTools(params.canonical) },
  );
  if (explicitDispatch !== null && !explicitDispatch.ok) {
    return { declined: explicitDispatch.declined };
  }
  const captureActive =
    explicitDispatch !== null && explicitDispatch.captureActive;
  if (captureActive) {
    logDebug("native-runtime", "bridge request capture active", {
      provider: "muse",
      readiness: bridgeRequestCaptureReadiness("muse").mode,
      coldBuilder: true,
      executionIdentity: executionIdentityKey(museExecutionIdentity(true)),
      registryDeclaresCapture: providerSupportsCaptureFor("muse", "msp"),
    });
  }

  // Hosted search, its approval and the suppression of the caller's own
  // `web_search` all follow the SAME served-kind verdict.
  const servedKinds = servedKindsOf(params);
  const req = museRequestOf(params.canonical, servedKinds);
  if (!req.ok) {
    return { declined: req.reason };
  }
  let run: TNativeRunResult;
  try {
    const bridgeParams = {
      bin: overrides?.bin ?? cliBin("muse"),
      env: overrides?.env ?? cliEnv("muse"),
      providerModelId: params.providerModelId,
      parts: req.parts,
      promptText: req.promptText,
      tools: req.tools,
      servedKinds,
      scopes: scopesOf(params),
      signal: params.signal,
    };
    run = captureActive
      ? await runMuseNativeCapture(bridgeParams)
      : await runMuseNative(bridgeParams);
  } catch (error) {
    return { declined: error instanceof Error ? error.message : String(error) };
  }
  if (run.kind === "declined") {
    return declinedOutcome(
      run.reason,
      run.cooldownReason,
      run.captureOwnership,
    );
  }

  const settle = (
    resp: Awaited<ReturnType<typeof accumulateChunksToResponse>>,
  ): void => {
    params.record(tokensFromResponse(resp), "success", nativeAttempt);
  };
  const fail = (err: unknown): void => {
    if (params.signal.aborted || isClientHangUp(err)) return;
    const usage = partialUsageFrom(err);
    params.record(
      usage === null ? ZERO_TOKENS : tokensFromResponse({ usage }),
      "error",
      nativeAttempt,
    );
  };
  const clientWire = clientWireOf(params.surface);
  if (params.wantsStream) {
    return deliverChunkStream(run.chunks, {
      surface: params.surface,
      clientWire,
      providerModelId: params.providerModelId,
      onResponse: settle,
      onError: fail,
      stripSubagentIsolation: params.stripSubagentIsolation,
      toolKinds: servedKindsOf(params),
    });
  }
  let canonical: Awaited<ReturnType<typeof accumulateChunksToResponse>>;
  try {
    canonical = await accumulateChunksToResponse(
      run.chunks,
      params.providerModelId,
    );
  } catch (err) {
    fail(err);
    const reason =
      partialUsageFrom(err) === null
        ? "native runtime stream ended before output"
        : "native runtime stream failed after output began";
    // Capture already dispatched upstream (see runMuseNativeCapture /
    // requireCaptureTerminalFinishReason) — surface as a capture-owned
    // decline so the walker cannot handroll/fleet/advance to another
    // provider for this hop. Matches the Claude/Codex capture routes above.
    if (captureActive) {
      return declinedOutcome(reason, undefined, "accepted");
    }
    return errorJson(502, reason);
  }
  settle(canonical);
  return deliverJsonResponse(
    canonical,
    params.surface,
    clientWire,
    undefined,
    params.stripSubagentIsolation,
  );
};

export {
  bridgeRequestCaptureReadiness,
  bridgeRequestCaptureReadinessTable,
} from "./bridge-request-capture-readiness";
export type { TChatCompletionChunk };
/** Re-exported for the walker + tests. */
export { isNativeRuntimeProvider, nativeRequestOf };

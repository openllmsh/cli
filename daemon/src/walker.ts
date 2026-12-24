/**
 * The coreless §3.3 walker — a thin executor of the cloud-resolved plan.
 *
 * The cloud is the only brain: it resolves the alias + cooldowns and hands
 * the daemon the concrete ordered chain as a signed plan (`/api/daemon/plan`). This
 * walker walks that list in order — making ZERO routing decisions:
 *
 *   for hop in plan (in order):
 *     - subscription hop  → inject the local CLI credential, call the
 *                           vendor upstream
 *     - API-key hop       → forward inbound to the cloud, pinned to the hop
 *                           (the cloud decrypts the BYOK credential + runs)
 *     - PRE-STREAM candidate failure → next hop (unless client aborted)
 *     - committed (response received, ok) → stream straight to the client
 *
 * Coreless: imports `@openllmsh/sdk/wire` + `@openllmsh/sdk/protocol` + local modules
 * only — NEVER `@openllm/core`. The pure provider wire transforms
 * (request/response/streaming for anthropic + chatgpt, the canonical
 * message adapters, and the SSE decode/encode primitives) all live in
 * `@openllmsh/sdk/wire`; the walker wires them into a tiny per-hop mini-runner.
 *
 * Serves all three subscription providers + cross-wire:
 *   - claude_code (Anthropic upstream): passthrough for an Anthropic-wire
 *     client; toAnthropicRequest + response re-encode for an OpenAI client.
 *   - chatgpt (Codex/Responses upstream): always transform via
 *     toChatGptRequest, decode Responses events → canonical → client wire.
 *   - kimi_code (OpenAI-compatible upstream): passthrough for an OpenAI
 *     client; canonical re-encode for an Anthropic client.
 * API-key hops are forwarded to the cloud. See
 * docs/proposals/coreless-daemon-passthrough.md §3.3 + §9(a).
 *
 * This is the daemon's ONLY data path (no `@openllm/core`, no flag, no
 * fallback). It reports TOKEN COUNTS only — accurate for both streaming
 * (accumulated off a tee'd canonical-chunk stream) and non-streaming — and
 * the cloud computes cost from them (single pricing source of truth, so no
 * pricing table is shipped to the box).
 */

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  TAnthropicResponse,
  TChatCompletionChunk,
  TChatCompletionResponse,
  TCooldownReason,
  TDaemonRecordRequest,
  TFleetDeclineCause,
  TFleetOutcome,
  TModelCaps,
  TModelSettings,
  TProviderToolRecord,
  TRequestStatus,
  TToolArrival,
  TToolHitKind,
  TToolScope,
  TVariantAdapter,
} from "@openllmsh/sdk/protocol";
import {
  AnthropicResponse,
  ChatCompletionChunk,
  cooldownPolicyFor,
  daemonPlanSigningPayload,
  decideHopTools,
  FLEET_DECLINE_HEADER,
  FLEET_MODEL_HEADER,
  FLEET_PROVIDER_HEADER,
  isFleetDeclineCause,
  isLocalKeyProviderSlug,
  isolateThenEnable,
  kindsWithBrings,
  mergeToolCapabilities,
  OPENLLM_CHAIN_HEADER,
  PUBLIC_TOOL_SCOPES,
  resolveDefaultModelCaps,
  resolveModelSettings,
  SERVED_BY_DEVICE_HEADER,
  STRIPPED_TOOLS_HEADER,
  SUBSCRIPTION_NOT_SIGNED_IN_ERROR_CODE,
  servesToolKind,
  TOOL_SESSION_HEADER,
  TOOL_UNSUPPORTED_CODE,
  TUNNELED_REQUEST_HEADER,
  TUNNELED_REQUEST_VALUE,
} from "@openllmsh/sdk/protocol";
import type { TCompactionSurface } from "@openllmsh/sdk/wire/features/compaction/compact-request";
import { compactRequestToFit } from "@openllmsh/sdk/wire/features/compaction/compact-request";
import {
  contextOverflowRequiredTokens,
  nextLargerContextModel,
} from "@openllmsh/sdk/wire/features/context-demote";
import type { TContextOverflowStrategy } from "@openllmsh/sdk/wire/features/context-overflow-strategy";
import {
  resolveContextOverflowStrategy,
  shouldDemoteOnContextOverflow,
  shouldSkipHopForSize,
} from "@openllmsh/sdk/wire/features/context-overflow-strategy";
import {
  compactionTargetFromOverflow,
  forcedCompactionTarget,
  MAX_LAST_RESORT_COMPACTION_ROUNDS,
  shouldSkipHopForContext,
} from "@openllmsh/sdk/wire/features/context-skip";
import type { TAffinityMemory } from "@openllmsh/sdk/wire/features/conversation-affinity";
import {
  affinitySlot,
  conversationAffinityKey,
  createAffinityMemory,
  preferRemembered,
} from "@openllmsh/sdk/wire/features/conversation-affinity";
import { applyOutputTokenBackfill } from "@openllmsh/sdk/wire/features/max-tokens-backfill";
import { applyModelSettings } from "@openllmsh/sdk/wire/features/model-settings";
import {
  GATE_STALE_CAP_MS,
  quotaGateDecision,
} from "@openllmsh/sdk/wire/features/quota-gate";
import type { TAttemptOutcome } from "@openllmsh/sdk/wire/lib/attempt-outcome";
import {
  classifyAttemptOutcome,
  isReadableProviderBody,
} from "@openllmsh/sdk/wire/lib/attempt-outcome";
import type { TCountTokensCapabilityMemory } from "@openllmsh/sdk/wire/lib/canonical/count-tokens-capability";
import {
  countTokensEndpointIdentity,
  countTokensUnsupportedFromUpstream,
  isCountTokensUnsupported,
  rememberCountTokensUnsupported,
} from "@openllmsh/sdk/wire/lib/canonical/count-tokens-capability";
import type { TTokenEncoding } from "@openllmsh/sdk/wire/lib/canonical/encoding-select";
import {
  DEFAULT_ENCODING,
  encodingForSurface,
  getTokenCounter,
} from "@openllmsh/sdk/wire/lib/canonical/encoding-select";
import {
  estimateAnthropicInputTokens,
  estimateBodyTokens,
  estimateBodyTokensExact,
} from "@openllmsh/sdk/wire/lib/canonical/token-estimate";
import {
  isEncryptedContentError,
  responsesBodyHasEncryptedContent,
  stripResponsesEncryptedContent,
} from "@openllmsh/sdk/wire/lib/encrypted-content";
import {
  CONTEXT_OVERFLOW_BODY,
  classifyHopError,
} from "@openllmsh/sdk/wire/lib/error-class";
import {
  bodySnippet,
  errorEnvelopeFrom,
} from "@openllmsh/sdk/wire/lib/error-envelope";
import { originatorHeadersFrom } from "@openllmsh/sdk/wire/lib/forwarded-headers";
import {
  isCanonicalRefusal,
  isRefusalChunk,
} from "@openllmsh/sdk/wire/lib/refusal";
import { accumulateChunksToResponse } from "@openllmsh/sdk/wire/lib/streaming/accumulate";
import {
  isMeaningfulChunk,
  peekFirstChunk,
} from "@openllmsh/sdk/wire/lib/streaming/peek";
import { decodeProviderEventStream } from "@openllmsh/sdk/wire/lib/streaming/provider-decode";
import { responseToChunkStream } from "@openllmsh/sdk/wire/lib/streaming/response-stream";
import { withFrameAlignedHeartbeat } from "@openllmsh/sdk/wire/lib/streaming/sse";
import {
  partialUsageFrom,
  streamFailureCause,
  UpstreamStreamError,
  upstreamErrorFrom,
} from "@openllmsh/sdk/wire/lib/streaming/upstream-error";
import {
  isThinkingSignatureError,
  messagesBodyHasAnyThinking,
  messagesBodyHasStrippableThinking,
  sanitizeAnthropicReplay,
  stripAllThinkingAndDisable,
  stripMessagesThinkingBlocks,
} from "@openllmsh/sdk/wire/lib/thinking-signature";
import {
  decodeToolKinds,
  toolWireOfSurface,
} from "@openllmsh/sdk/wire/lib/tool-kinds/decode";
import {
  capabilityKindsOf,
  forceStoreOff,
  strippableToolKinds,
  stripToolKinds,
} from "@openllmsh/sdk/wire/lib/tool-kinds/strip";
import type { TToolKindDecoding } from "@openllmsh/sdk/wire/lib/tool-kinds/types";
import {
  normalizeSchemaRefs,
  stripSchemaKeywords,
} from "@openllmsh/sdk/wire/lib/tool-schema";
import { createUsageObserver } from "@openllmsh/sdk/wire/lib/usage-observer";
import { buildAnthropicToolNameMap } from "@openllmsh/sdk/wire/providers/anthropic/request";
import { fromAnthropicResponse } from "@openllmsh/sdk/wire/providers/anthropic/response";
import { decodeAnthropicEventStream } from "@openllmsh/sdk/wire/providers/anthropic/streaming";
import { buildChatGptToolNameMap } from "@openllmsh/sdk/wire/providers/chatgpt/request";
import type { TChatGptStreamEvent } from "@openllmsh/sdk/wire/providers/chatgpt/streaming";
import {
  chatGptEventToChunk,
  isChatGptResponsesTerminalEvent,
  newChatGptStreamState,
} from "@openllmsh/sdk/wire/providers/chatgpt/streaming";
// The SINGLE (clientWire × upstreamWire) request recipe — shared with the
// cloud runner so the two can't drift (this fork caused two regressions). See
// `docs/proposals/unified-upstream-request-builder.md`.
import {
  buildUpstreamRequest,
  canonicalFromInbound,
  clientWireOf,
} from "@openllmsh/sdk/wire/providers/upstream-request";
import { Schema } from "effect";
import {
  beginHeldAttempt,
  clampHoldOutputLimit,
  currentHoldNonce,
  currentHoldOutputLimit,
  holdFieldsForRecord,
} from "./access-hold-context";
import { accountIndexes } from "./account-models";
import { AccountKeyedMap } from "./account-scope";
import { requestStatusPush } from "./auth-events";
import type { TCacheProbe } from "./cache-probe";
import {
  cacheProbeEnabled,
  cacheProbeOutcome,
  cacheProbePrefixHash,
  cacheProbeWrap,
} from "./cache-probe";
import { DEFAULT_ACCOUNT_INDEX } from "./cli-paths";
import {
  deliverChunkStream,
  deliverJsonResponse,
  heartbeatOptionsFor,
  isClientHangUp,
  sseResponseForClient,
} from "./client-encode";
import { fetchPermissionClaim } from "./cloud-client";
import {
  activeExecutionSelection,
  activeExecutionSelectionOverrides,
  bootstrapAppliedAtMs,
  contextOverflowStrategy as bootstrapContextOverflowStrategy,
  catalogCapsDefaults,
  fleetSubscriptionServersFor,
  lookupCatalogEntry,
  modelSettingsOverrides,
  planSigningKey,
  refreshBootstrap,
} from "./config";
import { errorJson } from "./cors";
import { getDelegate, isOAuthSlug } from "./delegation";
import type { TRefreshErrorClass } from "./delegation/refresh";
import { authReasonCodeForRefreshError } from "./delegation/refresh";
import type { TProviderDelegate } from "./delegation/types";
import { stateDir } from "./env";
import { forwardToCloud } from "./forward";
import {
  allAccountsCoolingDown,
  clearHopCooldown,
  isHopCoolingDown,
  markHopCooldown,
  peekHopCooldown,
  TRANSIENT_COOLDOWN_REASONS,
} from "./hop-cooldown";
import {
  currentHopOutputLimits,
  hopOutputLimitOf,
  lowerToHopOutputLimit,
} from "./hop-output-limits";
import { serveLocalKeyHop } from "./local-keys";
import { isLocalServerSlug, serveLocalHop } from "./local-servers";
import { logWarn, safeDiagnosticMessage } from "./logger";
import { maybeReportModels } from "./model-report";
import {
  isNativeRuntimeProvider,
  tryServeNativeRuntime,
} from "./native-runtime/serve";
import type { TNativeTokens } from "./native-runtime/types";
import { tokensFromResponse, ZERO_TOKENS } from "./native-runtime/types";
import { runWithAccount } from "./op-context";
import type { TAccountScope } from "./permission-claim";
import { accountScopeOf, requestingKeyOf } from "./permission-claim";
import { currentPlanRev } from "./plan-binding";
import { clearPlanCache } from "./plan-cache";
import { recordAttempt } from "./record-attempt";
import { withRequestingKey } from "./requesting-key-context";
import { isClaudeCodeOriginator, resolveHopExecution } from "./sub-method";
import type { TLocalSubscriptionAuth } from "./subscription-accounts";
import {
  ensureLocalSubscription,
  healUsageForActiveAccount,
  noteAccountFailure,
  planSubscriptionAccounts,
  unverifiedAsUnknown,
  usageForActiveAccount,
} from "./subscription-accounts";
import { observeTeamResponseStream } from "./team-leg-body";
import { isTeamHop, tryDirectTeamLeg } from "./team-leg-client";
import { currentTeamGrantFieldsOf } from "./team-request-context";
import { observeToolAccess, toolScopesOf } from "./tool-access-observe";
import type { TTunnelToPeer } from "./tunnel-client";
import {
  isPreDispatchTunnelError,
  PreDispatchTunnelError,
  tunnelToPeer,
} from "./tunnel-client";
import {
  healUsage,
  sampleUsageAfterRequest,
  usageCredentialStale,
} from "./usage-cache";
import { variantAdapterFor } from "./variant-adapters";

export const noteWalkerStreamTerminal = (opts: {
  readonly aborted: boolean;
  readonly hang: boolean;
}): void => {
  if (opts.aborted) return;
  logWarn(
    "walker",
    opts.hang
      ? safeDiagnosticMessage`The stream stopped making progress.`
      : safeDiagnosticMessage`The stream ended in an unexpected failure.`,
  );
};

// Upstream WIRE per subscription provider — structural (which adapter to run),
// the one constant that stays in the walker. The upstream URL is no longer
// hardcoded here: it's resolved per hop from the delegate's auth config
// (`credentialForUpstream().url`), captured from the real CLI request. See
// `packages/cli/daemon/src/delegation/auth-config.ts`.
// The MANUAL upstream-HTTP transport. `claude_code` + `chatgpt` are served by
// the native-runtime path FIRST (`isNativeRuntimeProvider`); the manual entries
// here are the FALLBACK the walker uses when native declines (tools/images/
// structured-output/native gaps), so no workflow is blocked. Auth + refresh
// still flow through the CLIs — the manual path reads the credential via the
// delegate's `credentialForUpstream` (isolated CLI store + CLI-driven refresh),
// exactly like kimi_code + grok.
export type TUpstreamWire = "anthropic" | "chatgpt" | "openai";
const UPSTREAM_WIRE: Readonly<Record<string, TUpstreamWire>> = {
  // Claude Pro/Max via the isolated Claude Code OAuth bearer + the
  // `anthropic-beta: oauth-2025-04-20` header on the Anthropic Messages wire.
  claude_code: "anthropic",
  // ChatGPT/Codex subscription via the Codex Responses wire
  // (`/backend-api/codex/responses`) with the Codex identity preamble.
  chatgpt: "chatgpt",
  // Kimi's managed "Kimi For Coding" subscription speaks the OpenAI wire
  // (`/coding/v1/chat/completions`) — exactly what the official `kimi-code-cli`
  // sends. So we delegate over the openai wire with the CLI's genuine identity
  // (URL + headers from the delegate's `credentialForUpstream`, captured from
  // the real `kimi -p ping` request). See `kimi-code.ts`.
  kimi_code: "openai",
  // xAI Grok ("Grok Build") serves its models via the OpenAI Responses API
  // (both report `api_backend: "responses"`) at the CLI chat proxy
  // (`cli-chat-proxy.grok.com/v1/responses`, captured per-hop from the
  // delegate's auth config) — same wire as codex, so we delegate over the
  // chatgpt (Responses) adapter with the CLI's genuine bearer. It does NOT get
  // the Codex preamble (see `wantsCodexPreamble`).
  grok: "chatgpt",
};

// The Codex system preamble ("You are Codex…") is a Codex IDENTITY the ChatGPT
// backend requires — but WRONG for other providers that merely share the
// Responses wire (xAI Grok). Injected only for the real `chatgpt` provider on
// the manual FALLBACK path.
const wantsCodexPreamble = (provider: string): boolean =>
  provider === "chatgpt";

// The chatgpt Responses API emits freeform JSON events (no strict schema);
// discrimination happens inside `chatGptEventToChunk`. Mirrors the core
// spec's `Schema.Record(string, unknown)` validator.
const ChatGptStreamEventSchema: Schema.Schema<TChatGptStreamEvent> =
  Schema.Record(Schema.String, Schema.Unknown);

export type TWalkArgs = {
  readonly req: Request;
  /**
   * The scopes this walk runs under (public, plus account on a verified signed
   * claim). Set by `runWalker` from the claim, never from a caller: a value a
   * caller passes in is overwritten. Missing = public.
   */
  readonly toolScopes?: ReadonlySet<TToolScope>;
  /**
   * The tool kinds of the raw body, decoded ONCE per request by `runWalker`
   * and handed down; a caller's value is overwritten.
   */
  readonly toolDecoding?: TToolKindDecoding;
  readonly callerKey?: string;
  /** Fetch for local walker hops; omitted → the global fetch. */
  readonly fetchImpl?: typeof fetch;
  readonly surface: "chat_completions" | "messages" | "responses";
  readonly endpoint: string;
  /** The parsed inbound JSON body (Anthropic- or OpenAI-shaped per surface). */
  readonly rawBody: unknown;
  /** The raw inbound bytes — forwarded verbatim to the cloud for API-key hops. */
  readonly rawBytes: ArrayBuffer;
  /** The signed plan (comma-separated model ids) from `/api/daemon/plan`, or null. */
  readonly planParam: string | null;
  /** Concrete upstream `provider_model_id`s parallel to the plan, so the
   *  daemon serves catalog-free. Null when the cloud sent none. */
  readonly pmidsParam: string | null;
  /** The deployment that signed the plan; the daemon forwards API-key hops
   *  + records usage back here. Null → pinned origin. */
  readonly originParam: string | null;
  /** Signed plan policy; null falls back to the bootstrap/default hop setting. */
  readonly contextOverflowStrategy?: TContextOverflowStrategy | null;
  /** The HMAC of the signed payload (plan+pmids+origin+strategy), or null. */
  readonly sigParam: string | null;
  readonly startedAt: number;
  /**
   * Wall-clock pause before a same-hop retry when the upstream gives no
   * usable `Retry-After`. Defaults to {@link DEFAULT_HOP_RETRY_DELAY_MS}.
   */
  readonly hopRetryDelayMs?: number;
  /**
   * Which hop/account last served each conversation. Defaults to the
   * daemon-wide memory; a caller with its own lifetime passes its own.
   */
  readonly affinity?: TAffinityMemory;
  /**
   * Cap applied to a parsed `Retry-After` delay before a same-hop retry.
   * Defaults to {@link DEFAULT_HOP_RETRY_AFTER_CAP_MS}.
   */
  readonly hopRetryAfterCapMs?: number;
  /**
   * Optional native-runtime serve. Production omits this and uses
   * {@link tryServeNativeRuntime}; callers may inject an alternate
   * implementation (tests, specialised hosts).
   */
  readonly tryServeNativeRuntime?: typeof tryServeNativeRuntime;
  /**
   * Optional fleet-tunnel transport. Production omits this and uses the
   * live RTC→mux ladder inside {@link tunnelToPeer}.
   */
  readonly tunnelToPeer?: TTunnelToPeer;
  /**
   * Fired when a subscription hop's NEW/changed `auth` cooldown triggers an
   * immediate status push (so observers can count / react without a
   * module counter).
   */
  readonly onAuthCooldownStatusPush?: () => void;
  /** Upstreams known to lack count_tokens. Defaults to the process memory. */
  readonly countTokensCapability?: TCountTokensCapabilityMemory;
};

type THop = {
  readonly modelId: string;
  readonly provider: string;
  readonly providerModelId: string;
  /**
   * Catalog capabilities for this hop. Always present: `[]` when the
   * daemon catalog has no row (or an older cloud omitted the field) —
   * unknown, never treated as known-non-vision. Not part of the signed
   * plan payload; resolved locally from the bootstrap catalog.
   */
  readonly capabilities: ReadonlyArray<string>;
  /** Catalog-declared final outbound-body constraints, resolved locally. */
  readonly caps?: TModelCaps;
  readonly modelSettings?: TModelSettings;
  /** Catalog-gated client-output repair, resolved locally from bootstrap. */
  readonly stripSubagentIsolation: boolean;
};

/** Parse a `provider/model,provider/model` plan into ordered model ids.
 *  Also used for the parallel pmids list (same comma encoding). */
export const parsePlan = (planParam: string | null): ReadonlyArray<string> =>
  planParam === null
    ? []
    : planParam
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

/**
 * Resolve a plan model id to its `{ provider, providerModelId }`. Precedence:
 * (1) the concrete `providerModelId` the cloud pushed in the plan's pmids — the
 * catalog-free path; (2) the cloud-pulled catalog; (3) splitting the
 * `provider/model` pair (dev / older plans). Only the provider prefix is
 * ever derived locally; the upstream id is authoritative from the cloud.
 */
export const resolveHop = (modelId: string, providerModelId?: string): THop => {
  const slash = modelId.indexOf("/");
  const provider = slash > 0 ? modelId.slice(0, slash) : modelId;
  const entry = lookupCatalogEntry(modelId);
  const capabilities = entry?.capabilities ?? [];
  const modelSettings = resolveModelSettings(
    entry?.settings,
    modelSettingsOverrides()[modelId],
  );
  // A card always wins. With no row, fall back to the catalog-owned
  // family defaults using the SAME shared matcher the cloud runs, so an
  // un-catalogued id resolves identically on both paths.
  const caps =
    entry?.caps ??
    resolveDefaultModelCaps(
      catalogCapsDefaults(),
      provider,
      providerModelId ?? modelId.slice(slash + 1),
    );
  const stripSubagentIsolation = entry?.strip_subagent_isolation === true;
  if (providerModelId !== undefined && providerModelId.length > 0) {
    return {
      modelId,
      provider,
      providerModelId,
      capabilities,
      ...(caps !== undefined ? { caps } : {}),
      ...(Object.keys(modelSettings).length > 0 ? { modelSettings } : {}),
      stripSubagentIsolation,
    };
  }
  if (entry !== null) {
    return {
      modelId,
      provider: entry.provider,
      providerModelId: entry.provider_model_id,
      capabilities,
      ...(caps !== undefined ? { caps } : {}),
      ...(Object.keys(modelSettings).length > 0 ? { modelSettings } : {}),
      stripSubagentIsolation,
    };
  }
  return slash > 0
    ? {
        modelId,
        provider,
        providerModelId: modelId.slice(slash + 1),
        capabilities,
        caps,
        stripSubagentIsolation,
      }
    : {
        modelId,
        provider: modelId,
        providerModelId: modelId,
        capabilities,
        caps,
        stripSubagentIsolation,
      };
};

/**
 * Verify a cloud-signed plan against the per-user key handed over at
 * bootstrap (coreless proposal §9). Timing-safe. A missing/short/mismatched
 * signature fails closed.
 */
export const verifyPlanSignature = (
  plan: string,
  sig: string | null,
  key: string,
): boolean => {
  if (sig === null || sig.length === 0) return false;
  const expected = createHmac("sha256", key).update(plan).digest("hex");
  if (expected.length !== sig.length) return false;
  try {
    return timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
  } catch {
    return false;
  }
};

/**
 * Verify a signed `(plan, pmids, origin)` tuple against the bootstrap
 * signing key — the ONE check shared by the walker's 403 gate, the
 * listener's plan-cache admission, and the compact passthrough's
 * model-pin trust. True in unsigned dev mode (no key configured).
 * `holdNonce` defaults to the request's cap hold (`access-hold-context.ts`),
 * so every walker verifies a capped key's one-hop plan without plumbing it.
 */
export const planSignatureOk = (
  planParam: string | null,
  pmidsParam: string | null,
  originParam: string | null,
  contextOverflowStrategy: TContextOverflowStrategy | null,
  sigParam: string | null,
  holdNonce?: string | null,
  maxOutputTokens?: number | null,
  hopOutputLimits?: ReadonlyArray<number | null> | null,
  policyRev?: string | null,
): boolean => {
  const sigKey = planSigningKey();
  return (
    sigKey === null ||
    verifyPlanSignature(
      daemonPlanSigningPayload(
        planParam ?? "",
        pmidsParam ?? "",
        originParam ?? "",
        contextOverflowStrategy,
        holdNonce === undefined ? currentHoldNonce() : holdNonce,
        maxOutputTokens === undefined
          ? currentHoldOutputLimit()
          : maxOutputTokens,
        hopOutputLimits === undefined
          ? currentHopOutputLimits()
          : hopOutputLimits,
        policyRev === undefined ? currentPlanRev() : policyRev,
      ),
      sigParam,
      sigKey,
    )
  );
};

/**
 * Can the walker serve this whole plan coreless? Every subscription hop
 * must be one of the three the walker knows an upstream for; API-key hops
 * are always walkable (forwarded to the cloud). DECLINE the whole plan up
 * front for an unknown subscription provider — so we never half-attempt a
 * chain and then bail. (All wire combinations of the three known providers
 * are supported now — passthrough where client-wire == upstream-wire,
 * transform-and-re-encode otherwise.)
 */
export const canWalkPlan = (hops: ReadonlyArray<THop>): boolean => {
  for (const hop of hops) {
    if (isLocalServerSlug(hop.provider)) continue; // local OpenAI-wire passthrough
    if (isLocalKeyProviderSlug(hop.provider)) continue; // device-held vendor key
    if (!isOAuthSlug(hop.provider)) continue; // API-key → forwardable
    if (isNativeRuntimeProvider(hop.provider)) continue; // native runtime path (incl. bridge-only cursor)
    if (UPSTREAM_WIRE[hop.provider] === undefined) return false;
  }
  return true;
};

/** Default pause before a same-hop retry when no usable `Retry-After` is present. */
export const DEFAULT_HOP_RETRY_DELAY_MS = 1_000;
/** Cap applied to a parsed `Retry-After` delay before a same-hop retry. */
export const DEFAULT_HOP_RETRY_AFTER_CAP_MS = 10_000;

/** Bounded delay from an upstream response's `Retry-After` (seconds or
 * HTTP-date), falling back to the hop-retry delay. */
const retryAfterDelayMs = (
  resp: Response,
  hopRetryDelayMs: number,
  hopRetryAfterCapMs: number,
): number => {
  const raw = resp.headers.get("retry-after");
  if (raw !== null) {
    const secs = Number(raw);
    if (!Number.isNaN(secs)) {
      return Math.max(0, Math.min(secs * 1000, hopRetryAfterCapMs));
    }
    const at = Date.parse(raw);
    if (!Number.isNaN(at)) {
      return Math.max(0, Math.min(at - Date.now(), hopRetryAfterCapMs));
    }
  }
  return hopRetryDelayMs;
};

/**
 * Absolute recover time from an upstream response's `Retry-After` (seconds or
 * HTTP-date) — the authoritative "provably doomed until" floor threaded into
 * the hop cooldown. Unlike {@link retryAfterDelayMs} this is NOT capped: a
 * vendor that says "retry in 60s" must not be truncated to 10s, or the doom
 * oracle would let a recovery pass re-dial a hop the vendor already refused.
 * Returns `undefined` when the header is absent or unparseable.
 */
const retryAfterRecoverAtMs = (
  resp: Response,
  now: number = Date.now(),
): number | undefined => {
  const raw = resp.headers.get("retry-after");
  if (raw === null) return undefined;
  const secs = Number(raw);
  if (!Number.isNaN(secs)) return now + Math.max(0, secs * 1000);
  const at = Date.parse(raw);
  if (!Number.isNaN(at)) return at;
  return undefined;
};

/** Resolve after `ms` — or immediately once the client disconnects. */
const abortableDelay = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

/** POST one built request upstream. Routing retries belong to the walker loop. */
type TTransportFailure = { readonly reason: string };

// Fetch's message frequently embeds the upstream URL (and potentially an API
// token). Keep only a conventional errno-like code, else its short error name.
const transportFailureFrom = (err: unknown): TTransportFailure => {
  const record =
    err !== null && typeof err === "object"
      ? (err as { readonly cause?: unknown; readonly name?: unknown })
      : null;
  const cause = record?.cause;
  const causeRecord =
    cause !== null && typeof cause === "object"
      ? (cause as { readonly code?: unknown })
      : null;
  const code = causeRecord?.code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/.test(code)) {
    return { reason: `network error: ${code}` };
  }
  const name = record?.name;
  return typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]{1,63}$/.test(name)
    ? { reason: `network error: ${name}` }
    : { reason: "network error" };
};

export const postUpstream = async (
  url: string,
  init: RequestInit,
  onTransportFailure?: (failure: TTransportFailure) => void,
): Promise<Response | null> => {
  // A request cancelled before we dial never reached the provider: not a send.
  if (init.signal?.aborted === true) return null;
  beginHeldAttempt();
  try {
    return await fetch(url, init);
  } catch (err) {
    onTransportFailure?.(transportFailureFrom(err));
    return null;
  }
};

/**
 * POST an upstream body, plus ONE same-hop retry that STRIPS replayed
 * model-bound reasoning state when the upstream rejects it pre-stream.
 *
 * Two wire-gated recoveries (both pre-stream 400 only; one retry; no chain
 * advance — the caller still owns walk-on-failure):
 *
 * 1. **Responses (`chatgpt` wire, + grok):** strip `reasoning.encrypted_content`
 *    the hop can't decrypt (audit 2026-07-14-codex-upstream-wire §F2).
 * 2. **Anthropic (`anthropic` wire, claude_code):** see
 *    {@link postAnthropicWithThinkingRecovery} — OpenLLM-minted thinking is
 *    dropped up front; Anthropic-signed blocks another model rejects go
 *    through a staged reactive strip (issue #420).
 *
 * Non-matching wires / statuses / bodies fall straight through to
 * {@link postUpstream}. Exported for the daemon-level strip-retry unit test.
 */
export const postWithReplayStripRetry = async (
  url: string,
  headers: Record<string, string>,
  inputBody: unknown,
  wire: TUpstreamWire,
  signal: AbortSignal,
  onTransportFailure?: (failure: TTransportFailure) => void,
  attempt?: { readonly model: string; readonly provider: string },
): Promise<Response | null> => {
  const accountFirst = (raw: string): void => {
    if (attempt === undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const usage = jsonUsage(parsed);
    holdFieldsForRecord(
      { ...attempt, status: "error", ...usage.tokens },
      jsonAttempt(parsed, wire, true),
    );
  };
  const send = (b: unknown): Promise<Response | null> =>
    postUpstream(
      url,
      { method: "POST", headers, body: JSON.stringify(b), signal },
      onTransportFailure,
    );
  if (wire === "anthropic") {
    return postAnthropicWithThinkingRecovery(inputBody, send, accountFirst);
  }
  const body = inputBody;
  const first = await send(body);
  // Anything other than a pre-stream 400 → nothing to recover from.
  if (first === null || first.ok || first.status !== 400) {
    return first;
  }

  // ── Responses: undecryptable reasoning.encrypted_content ────────────────
  // `chatgpt` is the only encrypted-content-bearing upstream wire (grok maps
  // to it in UPSTREAM_WIRE).
  if (wire === "chatgpt" && responsesBodyHasEncryptedContent(body)) {
    // Peek via `clone()` so the caller can still read `first` if this is not
    // a decrypt failure.
    const raw = await first
      .clone()
      .text()
      .catch(() => "");
    if (isEncryptedContentError(raw)) {
      accountFirst(raw);
      return send(stripResponsesEncryptedContent(body));
    }
    return first;
  }

  return first;
};

/** Response header set when this request ran with extended thinking turned
 *  off because replayed thinking couldn't be verified by the hop model. */
export const THINKING_DOWNGRADED_HEADER = "x-openllm-thinking-downgraded";

const markThinkingDowngraded = (
  resp: Response | null,
  reason: "foreign_provider" | "signature_rejected",
): Response | null => {
  // A failed request is reported as that failure; the downgrade only means
  // something on a response the client actually receives.
  if (resp === null || !resp.ok) return resp;
  logWarn("walker", "Extended thinking turned off for this request.", {
    reason,
  });
  const headers = new Headers(resp.headers);
  headers.set(THINKING_DOWNGRADED_HEADER, reason);
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers,
  });
};

/**
 * Anthropic-wire send with thinking-signature recovery, cheapest first:
 *
 * 0. **Proactive (certain, free):** thinking an OpenLLM adapter minted
 *    (Muse / Codex / Grok turns) is dropped before sending — Anthropic can
 *    never verify it. Thinking goes off only when the active tool-use turn
 *    itself is foreign ({@link sanitizeAnthropicReplay}).
 * 1. **Reactive, historical strip:** an Anthropic-signed block from another
 *    model/account is rejected → strip historical thinking, keep this turn's.
 * 2. **Reactive, last resort:** still rejected (the active turn's own block)
 *    → strip all thinking and turn it off for this request (litellm's
 *    recovery). Always marked with {@link THINKING_DOWNGRADED_HEADER}.
 */
const postAnthropicWithThinkingRecovery = async (
  inputBody: unknown,
  send: (b: unknown) => Promise<Response | null>,
  accountFailed: (raw: string) => void,
): Promise<Response | null> => {
  const sanitized = sanitizeAnthropicReplay(inputBody);
  const body = sanitized.body;
  const first = await send(body);
  const finish = (resp: Response | null): Response | null =>
    sanitized.thinkingDisabled
      ? markThinkingDowngraded(resp, "foreign_provider")
      : resp;
  if (first === null || sanitized.thinkingDisabled) return finish(first);
  if (!messagesBodyHasAnyThinking(body)) return first;

  const signatureFailure = async (r: Response): Promise<string | null> => {
    if (r.status !== 400) return null;
    const raw = await r
      .clone()
      .text()
      .catch(() => "");
    return isThinkingSignatureError(raw) ? raw : null;
  };
  const raw = await signatureFailure(first);
  if (raw === null) return first;
  accountFailed(raw);
  if (messagesBodyHasStrippableThinking(body)) {
    const second = await send(stripMessagesThinkingBlocks(body));
    if (second === null) return second;
    const raw2 = await signatureFailure(second);
    if (raw2 === null) return second;
    accountFailed(raw2);
  }
  return markThinkingDowngraded(
    await send(stripAllThinkingAndDisable(body)),
    "signature_rejected",
  );
};

/** Map the daemon's upstream wire to the classifier's provider format
 *  (chatgpt + kimi both speak the OpenAI error-envelope shape). */
const hopFormat = (wire: TUpstreamWire): "openai" | "anthropic" =>
  wire === "anthropic" ? "anthropic" : "openai";

/** Classify a raw upstream error response: best-effort envelope parse, then
 *  the shared cloud/daemon policy. The single call point for every
 *  daemon-served hop — subscription (wire-derived format) and cloud-forward
 *  ("openai": forwarded responses are normalized to the shared envelope). */
const classifyRawResponse = (
  status: number,
  raw: string,
  providerFormat: "openai" | "anthropic",
  aborted: boolean,
  provider?: string,
): ReturnType<typeof classifyHopError> =>
  classifyHopError({
    status,
    envelope: errorEnvelopeFrom(raw),
    providerFormat,
    aborted,
    provider,
  });

/** Shared pre-commit candidate decision used for every daemon-served hop. */
export const classifyPrecommitResponse = (
  status: number,
  raw: string,
  wire: TUpstreamWire,
  aborted: boolean,
  provider?: string,
): ReturnType<typeof classifyHopError> =>
  classifyRawResponse(status, raw, hopFormat(wire), aborted, provider);

export const statusFor = (httpStatus: number): TRequestStatus =>
  httpStatus < 400
    ? "success"
    : httpStatus === 429
      ? "rate_limited"
      : httpStatus === 408
        ? "timeout"
        : "error";

/** Strip hop-by-hop headers so the body re-streams cleanly to the client. */
export const passthroughHeaders = (resp: Response): Headers => {
  const headers = new Headers(resp.headers);
  for (const h of [
    "content-length",
    "content-encoding",
    "transfer-encoding",
    "connection",
  ]) {
    headers.delete(h);
  }
  return headers;
};

const jsonAttempt = (
  raw: unknown,
  wire: TUpstreamWire,
  definiteProviderError = false,
): TAttemptOutcome => {
  const observer = createUsageObserver(hopFormat(wire), "json");
  observer.observe(raw);
  return { sent: true, usage: observer.usage(), definiteProviderError };
};

const jsonUsage = (
  raw: unknown,
): {
  readonly tokens: typeof ZERO_TOKENS;
} => {
  const value =
    raw !== null && typeof raw === "object" && "usage" in raw
      ? raw.usage
      : undefined;
  const usage =
    value !== null && typeof value === "object"
      ? (value as Record<string, unknown>)
      : undefined;
  const input = usage?.input_tokens ?? usage?.prompt_tokens;
  const output = usage?.output_tokens ?? usage?.completion_tokens;
  return {
    tokens: {
      ...ZERO_TOKENS,
      tokens_in: typeof input === "number" ? input : 0,
      tokens_out: typeof output === "number" ? output : 0,
    },
  };
};

export const report = (
  row: TDaemonRecordRequest,
  origin: string | null,
  accountHash: string | undefined,
  attempt: TAttemptOutcome,
): void => {
  const recordedRow = recordAttempt(
    {
      ...row,
      ...(row.account_hash === undefined && accountHash !== undefined
        ? { account_hash: accountHash }
        : {}),
    },
    origin,
    attempt,
  );
  if (recordedRow.status !== "success" || !isOAuthSlug(recordedRow.provider)) {
    return;
  }
  const delegate = getDelegate(recordedRow.provider);
  // The dispatch just used a live token, so a usage state left by an expired
  // one is now curable by a plain stored-token read — clear it right away
  // rather than leaving the dashboard on "access token expired".
  if (delegate !== null) {
    void healUsage(
      recordedRow.provider,
      () => delegate.usage(),
      recordedRow.account_hash,
    )?.catch(() => {});
  }
  if (recordedRow.tokens_in + recordedRow.tokens_out <= 0) return;
  if (delegate !== null) {
    sampleUsageAfterRequest(
      recordedRow.provider,
      () => delegate.usage(),
      recordedRow.account_hash,
    );
  }
  // Fire-and-forget automatic catalog refresh for the hop that actually
  // used tokens. Never delays the response stream; skipped/failed stays
  // quiet; does not walk the fleet or failed hops.
  void maybeReportModels(Date.now(), recordedRow.provider, "auto").catch(
    () => {},
  );
};

const decodeAnthropicResponse = Schema.decodeUnknownSync(AnthropicResponse);

// The (clientWire × upstreamWire) request recipe — body + headers — lives in
// `@openllmsh/sdk/wire/providers/upstream-request` (buildUpstreamRequest /
// buildUpstreamHeaders / buildUpstreamBody / canonicalToUpstreamBody /
// canonicalFromInbound / clientWireOf). The walker is a thin caller; it never
// re-derives the recipe (that fork caused two regressions).

export type { TPeekedChunks } from "@openllmsh/sdk/wire/lib/streaming/peek";
// The pre-commit first-event peek is a SHARED wire primitive (one
// implementation for the daemon walker and the cloud dispatch chain, like
// the context ladder — see `@openllmsh/sdk/wire/lib/streaming/peek`).
// Re-exported here so the walker's callers/tests keep one import surface.
export {
  isMeaningfulChunk,
  peekFirstChunk,
} from "@openllmsh/sdk/wire/lib/streaming/peek";

type TDebugStreamReason = "end" | "error" | "aborted";

const formatCodexDebugFrame = (frame: string): string =>
  frame.replace(/\r/g, "").replace(/\n/g, "\\n");

type TSseFrameBoundary = {
  readonly index: number;
  readonly length: number;
};

const nextSseFrameBoundary = (buffer: string): TSseFrameBoundary | null => {
  const lf = buffer.indexOf("\n\n");
  const crlf = buffer.indexOf("\r\n\r\n");
  if (lf === -1 && crlf === -1) return null;
  if (lf === -1 || (crlf !== -1 && crlf < lf)) {
    return { index: crlf, length: 4 };
  }
  return { index: lf, length: 2 };
};

const codexSseDebugPath = (streamStartedMs: number): string => {
  const stamp = new Date(streamStartedMs).toISOString().replace(/[:.]/g, "-");
  const suffix = randomUUID().replace(/-/g, "").slice(0, 8);
  return join(stateDir(), "debug", `codex-sse-${stamp}-${suffix}.log`);
};

const writeDebugLine = (filePath: string, line: string): Promise<void> =>
  appendFile(filePath, line, { encoding: "utf8", mode: 0o600 });

const debugCodexStream = async (
  source: ReadableStream<Uint8Array>,
  streamStartMs: number,
  filePath: string,
): Promise<void> => {
  const reader = source.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let outputReady = false;
  let writes = Promise.resolve();

  const enqueueLine = (line: string): void => {
    // Keep draining the tee branch while file I/O is pending. The queue is
    // debug-only, bounded by the response size, and cannot backpressure decode.
    writes = writes
      .then(() => writeDebugLine(filePath, line))
      .catch(() => undefined);
  };

  const enqueueFrame = (frame: string): void => {
    enqueueLine(
      `${Date.now() - streamStartMs} ${new Date().toISOString()} | ${formatCodexDebugFrame(frame)}\n`,
    );
  };

  const enqueueEnd = (
    reason: TDebugStreamReason,
    message: string | null,
  ): void => {
    const detail = message === null ? "" : `: ${message}`;
    enqueueLine(
      `--- STREAM ENDED (reason=${reason}${detail}) ms=${Date.now() - streamStartMs} ---\n`,
    );
  };

  try {
    await mkdir(join(stateDir(), "debug"), { recursive: true });
    outputReady = true;
    const parts: string[] = [];
    const joinParts = (): string =>
      parts.length <= 1 ? (parts[0] ?? "") : parts.join("");
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        const tail = decoder.decode();
        if (tail.length > 0) parts.push(tail);
        buffer += joinParts();
        parts.length = 0;
        if (buffer.length > 0) enqueueFrame(buffer);
        enqueueEnd("end", null);
        await writes;
        return;
      }
      const piece = decoder.decode(value, { stream: true });
      if (piece.length > 0) parts.push(piece);
      // Hold rope parts until a line terminator could complete an SSE frame.
      if (parts.length > 1 && !piece.includes("\n") && !piece.includes("\r")) {
        continue;
      }
      buffer += joinParts();
      parts.length = 0;
      for (;;) {
        const boundary = nextSseFrameBoundary(buffer);
        if (boundary === null) break;
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary.length);
        enqueueFrame(frame);
      }
    }
  } catch (error) {
    const message =
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : String(error);
    const isAbort =
      message.includes("Abort") ||
      message.includes("aborted") ||
      error instanceof DOMException;
    if (outputReady) {
      enqueueEnd(isAbort ? "aborted" : "error", message);
      await writes;
    }
    await reader.cancel("codex SSE debug capture ended").catch(() => undefined);
  }
};

const tapCodexSseStream = (
  body: ReadableStream<Uint8Array>,
  streamStartMs: number,
): ReadableStream<Uint8Array> => {
  const [toDecode, toDebug] = body.tee();
  const filePath = codexSseDebugPath(streamStartMs);
  // Drain the observer branch independently so it cannot stall the decoder.
  void debugCodexStream(toDebug, streamStartMs, filePath);
  return toDecode;
};

/** Decode an upstream SSE stream into canonical chunks, per upstream wire. */
export const decodeUpstreamStream = (
  wire: TUpstreamWire,
  body: ReadableStream<Uint8Array>,
  providerModelId: string,
  toolNameMap?: ReadonlyMap<string, string>,
  onEvent?: (event: unknown) => void,
): ReadableStream<TChatCompletionChunk> => {
  const options = {
    providerModelId,
    ...(toolNameMap !== undefined && toolNameMap.size > 0
      ? { toolNameMap }
      : {}),
  };
  if (wire === "anthropic") {
    return decodeAnthropicEventStream(body, options, onEvent);
  }
  if (wire === "chatgpt") {
    return decodeProviderEventStream(
      body,
      {
        eventSchema: ChatGptStreamEventSchema,
        onEvent,
        initialState: newChatGptStreamState,
        eventToChunk: chatGptEventToChunk,
        isTerminalEvent: isChatGptResponsesTerminalEvent,
      },
      options,
    );
  }
  // openai/kimi: the upstream chunk IS the canonical chunk.
  return decodeProviderEventStream(
    body,
    {
      eventSchema: ChatCompletionChunk,
      onEvent,
      initialState: () => ({}),
      eventToChunk: (event: TChatCompletionChunk) => event,
    },
    options,
  );
};

/** Decode an upstream non-streaming JSON body into a canonical response. */
const decodeUpstreamJson = (
  wire: TUpstreamWire,
  json: unknown,
  providerModelId: string,
  toolNameMap?: ReadonlyMap<string, string>,
): TChatCompletionResponse => {
  if (wire === "anthropic") {
    const anthropic: TAnthropicResponse = decodeAnthropicResponse(json);
    return fromAnthropicResponse(anthropic, {
      providerModelId,
      ...(toolNameMap !== undefined && toolNameMap.size > 0
        ? { toolNameMap }
        : {}),
    });
  }
  // chatgpt Responses + openai/kimi: already ChatCompletion-shaped (mirror
  // the core chatgpt spec's inline `fromBody`, which only pins the model).
  return { ...(json as TChatCompletionResponse), model: providerModelId };
};

// The daemon's per-hop token row (`TNativeTokens`) + its mapper + zero value
// are shared with the native path (`./native-runtime/types`) so the manual and
// native transports report identically. `tokens_in` is the canonical
// prompt-token total and INCLUDES the two cache fields; the cloud prices the
// split at the cache rates rather than the input rate.

/**
 * Build the BASE upstream headers for a hop: the ORIGINATOR's own headers
 * (denylist passthrough — `originatorHeadersFrom`), then the credential-intrinsic
 * headers + the subscription bearer layered on top. The wire-derived headers
 * (anthropic-version / anthropic-beta / content-type) are layered last by
 * `buildUpstreamRequest`/`buildUpstreamHeaders`. So a genuine vendor-CLI request
 * reaches the vendor with ITS real identity; the daemon swaps in the bearer
 * (+ the user's own account id where required) and never overrides an identity
 * the originator already presents. The delegate receives the inbound headers so
 * it can BACKFILL a vendor-CLI identity the originator lacks — chatgpt does this
 * for models the Codex backend gates on `originator: codex_cli_rs` (see its
 * `credentialForUpstream`). Returns "retry" when no usable local credential is
 * available, so the walker falls through.
 */
export const coolHopAfterStaleRefresh = (
  hop: { readonly provider: string; readonly modelId: string },
  errorClass: TRefreshErrorClass,
  walkSessionKey?: string,
): void => {
  const authReasonCode = authReasonCodeForRefreshError(errorClass);
  const changed = markHopCooldown(
    hop.provider,
    hop.modelId,
    "auth",
    walkSessionKey,
    undefined,
    Date.now(),
    authReasonCode,
  );
  if (changed && isOAuthSlug(hop.provider)) {
    getDelegate(hop.provider)?.invalidateStatusObservation?.();
    requestStatusPush();
  }
};

export const acquireUpstream = async (
  provider: string,
  args: TWalkArgs,
  hop?: { readonly provider: string; readonly modelId: string },
  walkSessionKey?: string,
): Promise<
  | { headers: Record<string, string>; url: string; accountHash: string | null }
  | "retry"
> => {
  const delegate = getDelegate(provider);
  if (delegate === null) return "retry";
  try {
    const cred = await delegate.credentialForUpstream(args.req.headers);
    if (cred.stale_refresh !== undefined) {
      if (hop !== undefined) {
        coolHopAfterStaleRefresh(hop, cred.stale_refresh, walkSessionKey);
      }
      return "retry";
    }
    return {
      headers: {
        ...originatorHeadersFrom(args.req.headers),
        ...cred.headers,
        authorization: `Bearer ${cred.access_token}`,
      },
      url: cred.url,
      // Rides onto the recorded row so the cloud attributes this hop's
      // cost to the right vendor-account meter series.
      accountHash: cred.account_hash ?? null,
    };
  } catch {
    return "retry";
  }
};

/** The client's inbound `anthropic-beta` (messages surface only) — merged into
 *  the upstream beta by `buildUpstreamHeaders`. */
const inboundBetaOf = (args: TWalkArgs): string | null =>
  args.surface === "messages" ? args.req.headers.get("anthropic-beta") : null;

/**
 * Apply a transform to every tool's `parameters` schema in a built upstream
 * body, leaving tools without a `parameters` (and non-array `tools`) untouched.
 * Shared by the keyword-strip + ref-normalization compat branches so the two
 * can't drift.
 *
 * BOTH tool shapes are handled, because the daemon's upstream wires disagree:
 *   - Responses wire (grok, chatgpt) — FLAT `{type,name,parameters}`;
 *   - chat-completions wire (kimi_code) — NESTED
 *     `{type:"function", function:{name,parameters}}`.
 * Only matching the flat shape forwarded Kimi's tools verbatim, which Moonshot
 * 400s ("tools.function.parameters is not a valid moonshot flavored json
 * schema … references must start with #/$defs/").
 */
const mapOneToolParameters = (
  tool: unknown,
  transform: (params: unknown) => unknown,
): unknown => {
  if (tool === null || typeof tool !== "object") return tool;
  const rec = tool as Record<string, unknown>;
  if ("parameters" in rec) {
    return { ...rec, parameters: transform(rec.parameters) };
  }
  const fn = rec.function;
  if (fn !== null && typeof fn === "object" && "parameters" in fn) {
    const fnRec = fn as Record<string, unknown>;
    return {
      ...rec,
      function: { ...fnRec, parameters: transform(fnRec.parameters) },
    };
  }
  return tool;
};

const mapToolParameters = (
  out: Record<string, unknown>,
  transform: (params: unknown) => unknown,
): Record<string, unknown> => {
  if (!Array.isArray(out.tools)) return out;
  return {
    ...out,
    tools: out.tools.map((tool) => mapOneToolParameters(tool, transform)),
  };
};

/**
 * Whether reading this delegate's LIVE row could change this body at all.
 *
 * Reading it is not free: `getObservedModelCaps` resolves against the
 * vendor's `/v1/models`, which on a cold or expired cache is a network round
 * trip with a 10s timeout — and a failed fetch is not negatively cached, so a
 * vendor outage makes every request pay it again. The boolean hook this
 * replaced was consulted only when the body carried the one param it could
 * remove; calling its successor unconditionally put that cost on requests no
 * denial could possibly affect.
 *
 * The predicate is GENERIC — it asks the delegate which params its rows can
 * deny (`observedDeniedParamCandidates`) and never names one itself, so the
 * fact stays owned by the delegate and a wider candidate set simply widens
 * the demand. It is a skip condition only: when the lookup DOES run, every
 * `deniedParams` entry the observation returns is still applied, candidate or
 * not. A delegate that declares no candidates is always consulted (unknown =
 * ask), which preserves today's behaviour for anything but grok.
 */
const observationCouldApply = (
  delegate: TProviderDelegate,
  body: Record<string, unknown>,
): boolean => {
  const candidates = delegate.observedDeniedParamCandidates;
  if (candidates === undefined) return true;
  return candidates.some((param) => body[param] !== undefined);
};

/**
 * Delegate-owned per-model request compat, applied to the BUILT upstream body
 * (grok today; a no-op for delegates that declare neither knob — audit
 * 2026-07-14 §F2/§F7):
 *   - parameters the delegate OBSERVES as denied on the vendor's live model
 *     list are dropped (`getObservedModelCaps` → `deniedParams`; grok's rows
 *     deny `reasoning` when they advertise no configurable effort, and
 *     `null` = nothing observed leaves the request untouched) — the shared
 *     wire builder can't know this, only the delegate sees `/v1/models`.
 *     The observation is in the catalog's own `ModelCaps` vocabulary, so a
 *     live fact and an authored one are the same kind of thing (see
 *     `mergeObservedModelCaps`), and it may only ever NARROW;
 *   - tool-schema keywords the endpoint rejects stripped recursively from
 *     every tool's `parameters`.
 * The delegate rides in as a parameter (callers pass `getDelegate(...)`) so
 * the offline suite can exercise the policy with a stub.
 */
export const applyDelegateModelCompat = async (
  delegate: TProviderDelegate | null,
  providerModelId: string,
  body: unknown,
): Promise<unknown> => {
  if (delegate === null || body === null || typeof body !== "object") {
    return body;
  }
  let out = body as Record<string, unknown>;
  if (
    delegate.getObservedModelCaps !== undefined &&
    observationCouldApply(delegate, out)
  ) {
    // Read per request, exactly where the boolean hook used to be read:
    // same phase, same (cached) fetch, no bootstrap round-trip — a live
    // vendor fact must not wait on the next catalog refresh. `null` =
    // nothing observed, which leaves the body untouched.
    const observed = await delegate
      .getObservedModelCaps(providerModelId)
      .catch((): null => null);
    for (const param of observed?.deniedParams ?? []) {
      if (out[param] === undefined) continue;
      const { [param]: _dropped, ...rest } = out;
      out = rest;
    }
  }
  const keywords = delegate.unsupportedToolSchemaKeywords;
  if (keywords !== undefined && keywords.length > 0) {
    out = mapToolParameters(out, (params) =>
      stripSchemaKeywords(params, keywords),
    );
  }
  // Ref normalization runs AFTER keyword stripping so both transforms compose on
  // one hop that opts into both (Kimi: refs only, today). See §3.2.
  if (delegate.normalizesToolSchemaRefs === true) {
    out = mapToolParameters(out, (params) => normalizeSchemaRefs(params));
  }
  return out;
};

/** A body served by this device's own hop with a requested `store: true` dropped. */
const storeOmittedBody = (rawBody: unknown, wantsStore: boolean): unknown =>
  wantsStore ? forceStoreOff(rawBody, { omit: true }).body : rawBody;

const sanitizeErrorLine = (err: unknown, max: number): string => {
  const raw =
    err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const line = raw.split("\n", 1)[0] ?? "";
  return line.length > max ? `${line.slice(0, max)}…` : line;
};

const upstreamErrorLine = (err: UpstreamStreamError): string => {
  const { type, message } = upstreamErrorFrom(err);
  return message.startsWith(type) ? message : `${type}: ${message}`;
};

/**
 * The one-line, credential-safe reason a stream failed — the vendor's terminal
 * error (with its own `upstreamType` code) when there is one, else the thrown
 * transport failure. This is what BOTH the client envelope and the recorded
 * `public.requests` row must carry: an upstream failure is unguessable, so a
 * row without it is not debuggable.
 */
const streamFailureDetail = (err: unknown): string => {
  const cause = streamFailureCause(err);
  return cause instanceof UpstreamStreamError
    ? sanitizeErrorLine(upstreamErrorLine(cause), 300)
    : sanitizeErrorLine(cause, 300);
};

const streamFailureTokens = (err: unknown): TNativeTokens => {
  const usage = partialUsageFrom(err);
  return usage === null ? ZERO_TOKENS : tokensFromResponse({ usage });
};

export type THopRetry = {
  readonly kind: "retry";
  readonly reason: string;
  readonly status?: number;
  readonly bodySnippet?: string;
  readonly cooldownReason?: TCooldownReason;
  /** Original upstream error retained when a later forced retry must fail back. */
  readonly upstreamResponse?: Response;
  /** Absolute vendor `Retry-After` recover time — the authoritative doom floor. */
  readonly recoverAtMs?: number;
};

export type THopServeOutcome = Response | THopRetry;

export type THopTrailEntry = {
  readonly modelId: string;
  readonly provider: string;
  readonly reason: string;
  readonly status?: number;
};

export const hopRetry = (
  reason: string,
  detail?: {
    readonly status?: number;
    readonly bodySnippet?: string;
    readonly cooldownReason?: TCooldownReason;
    readonly upstreamResponse?: Response;
    readonly recoverAtMs?: number;
  },
): THopRetry => ({
  kind: "retry",
  reason,
  ...(detail?.status !== undefined ? { status: detail.status } : {}),
  ...(detail?.bodySnippet !== undefined && detail.bodySnippet.length > 0
    ? { bodySnippet: detail.bodySnippet }
    : {}),
  ...(detail?.cooldownReason !== undefined
    ? { cooldownReason: detail.cooldownReason }
    : {}),
  ...(detail?.upstreamResponse !== undefined
    ? { upstreamResponse: detail.upstreamResponse }
    : {}),
  ...(detail?.recoverAtMs !== undefined
    ? { recoverAtMs: detail.recoverAtMs }
    : {}),
});

export const isHopRetry = (v: THopServeOutcome): v is THopRetry =>
  typeof v === "object" &&
  v !== null &&
  "kind" in v &&
  (v as { kind: unknown }).kind === "retry";

/** Short single-line snippet from upstream body for trail/UI (max chars).
 *  Re-export of the shared sdk/wire helper so call sites stay stable. */
export const hopBodySnippet = bodySnippet;

export const formatHopFailuresHeader = (
  trail: ReadonlyArray<THopTrailEntry>,
): string =>
  trail
    .map((e) => {
      // Keep the sanitized reason detail even when a status is present — a
      // bare `model:403` loses the "usage limit" / "context window" context
      // that makes the trail diagnosable.
      const tag = e.reason
        .replace(/[\r\n;,]+/g, " ")
        .trim()
        .slice(0, 48);
      const label = tag.length > 0 ? tag : "failed";
      return e.status !== undefined
        ? `${e.modelId}:${e.status}:${label}`
        : `${e.modelId}:${label}`;
    })
    .join(";");

/** The handrolled transport's upstream wire for `provider`, or `undefined`
 *  when the provider has no manual (handrolled) transport at all (cursor,
 *  muse). A read-only lookup over the same `UPSTREAM_WIRE` table
 *  `serveSubscriptionHop` uses — never a second, duplicated map — so a
 *  benchmark or diagnostic caller can determine handrolled-eligibility
 *  without re-deriving the provider→wire mapping. */
export const upstreamWireFor = (provider: string): TUpstreamWire | undefined =>
  UPSTREAM_WIRE[provider];

/**
 * The walker's manual (handrolled) upstream-HTTP transport for one
 * subscription hop — exported ONLY as a benchmark/diagnostic seam (see
 * `scripts/bridge-capture-benchmark/`). Production call sites remain
 * `serveSubscriptionHop`'s own internal calls above; this export changes no
 * behavior, it just lets an external, read-only caller reuse the exact same
 * `acquireUpstream` → `buildUpstreamRequest` → streaming/cleanup pipeline
 * production handrolled dispatch already runs, rather than reimplementing
 * headers/credential-acquisition/body-adaptation in a parallel script.
 */
export const serveSubscription = async (
  hop: THop,
  wire: TUpstreamWire,
  args: TWalkArgs,
  finalHop: boolean,
  onQuotaExhausted?: (provider: string, accountHash: string | null) => void,
  walkSessionKey?: string,
): Promise<THopServeOutcome> => {
  const acquired = await acquireUpstream(
    hop.provider,
    args,
    hop,
    walkSessionKey,
  );
  if (acquired === "retry") return hopRetry("no usable credential");
  const { headers: baseHeaders, url, accountHash } = acquired;

  const clientWantsStream =
    (args.rawBody as { stream?: unknown } | null)?.stream === true;
  // ONE shared recipe — body + headers — for the (clientWire × upstreamWire)
  // pairing (the cloud runner calls the same builder). Capabilities come
  // from the bootstrap catalog via `resolveHop` — never injected by hand.
  const built = buildUpstreamRequest({
    surface: args.surface,
    upstreamWire: wire,
    rawBody: args.rawBody,
    provider: hop.provider,
    providerModelId: hop.providerModelId,
    stream: clientWantsStream,
    baseHeaders,
    inboundBeta: inboundBetaOf(args),
    isOAuth: wire === "anthropic",
    codexInstructions: wantsCodexPreamble(hop.provider),
    caps: hop.caps,
    modelSettings: hop.modelSettings,
    capabilities: hop.capabilities,
  });
  const headers = built.headers;
  // Build from the same canonical request that `buildUpstreamRequest` encoded.
  // Empty maps stay absent from decoder state, preserving the normal path.
  const canonicalForToolNames = canonicalFromInbound(
    args.surface,
    args.rawBody,
  );
  const toolNameMap =
    wire === "chatgpt"
      ? buildChatGptToolNameMap(canonicalForToolNames)
      : wire === "anthropic"
        ? buildAnthropicToolNameMap(canonicalForToolNames)
        : undefined;
  let body = await applyDelegateModelCompat(
    getDelegate(hop.provider),
    hop.providerModelId,
    lowerToHopOutputLimit(
      hop.modelId,
      applyOutputTokenBackfill(built.body, {
        hopModelId: hop.modelId,
        rawBody: args.rawBody,
        getOutputTokenLimit: (modelId) =>
          lookupCatalogEntry(modelId)?.output_token_limit ?? null,
        wire,
        codexInstructions: wantsCodexPreamble(hop.provider),
      }),
    ),
  );
  // Provider-native search: the client DECLARED the Anthropic
  // `web_search_*` server tool — an explicit platform-executes-search
  // contract (Claude Code's WebSearch). A bare `web_search`-NAMED function
  // tool never triggers a provider-native branch.
  //
  //   - chatgpt: Codex's OpenAI Responses `web_search` tool executes hosted
  //     search within ONE request. The bridge enables this capability through
  //     `thread/start.config`; handrolled hops must inject the native tool
  //     themselves or leak an unexecutable client `web_search` function.
  //   - grok: xAI's Responses proxy runs web + X search fully server-side
  //     within ONE request. Swap the canonicalised `web_search` function
  //     tool for the native `web_search`/`x_search` tools (one search owner
  //     per turn); the chatgpt stream decoder re-emits the executed
  //     searches as canonical `provider_tool_calls` → blocks + usage.
  //   - kimi_code: Moonshot's builtin `$web_search` also executes
  //     server-side, but its protocol pauses for a verbatim ARGUMENT ECHO
  //     per search — served by `serveMultiRoundHop` below (a protocol
  //     echo, not gateway agency: nothing is extracted, executed, or
  //     synthesized on this box).
  // What declares search is the shared decoder's `web_search` kind: only the
  // typed server tool on any client wire (Anthropic `web_search_*`, Chat
  // `web_search_options`), never a caller's own function of that name. A
  // Responses body carries its typed tool to the upstream verbatim, so there
  // is nothing to translate for it.
  const requestDecoding =
    args.toolDecoding ??
    decodeToolKinds(toolWireOfSurface(args.surface), args.rawBody);
  const declaredSearch =
    args.surface !== "responses" &&
    requestDecoding.kinds.includes("web_search");
  // The variant adapter translates the served kind into this vendor's own
  // switch (a tools-array entry for the handrolled variants); a multi-round
  // adapter (Kimi's argument echo) is driven by the shared round loop.
  const adapter = variantAdapterFor(hop.provider, "handrolled");
  // The tool kinds this route serves out of what the request declared, plus the
  // kinds it bundles: a stream predicts its dropped provider tool records
  // (`x-openllm-dropped-tool-records`) from them.
  const recordToolKinds =
    adapter === undefined
      ? []
      : kindsWithBrings(
          adapter.kinds,
          requestDecoding.kinds.filter((kind) =>
            servesToolKind(
              adapter.kinds,
              kind,
              toolWireOfSurface(args.surface),
            ),
          ),
        );
  if (declaredSearch && adapter !== undefined) {
    const enabled = isolateThenEnable(
      adapter,
      { form: "body", body },
      args.toolScopes ?? PUBLIC_TOOL_SCOPES,
      ["web_search"],
    );
    if (enabled.form === "body") body = enabled.body;
    if (adapter.continue !== undefined) {
      return serveMultiRoundHop(
        hop,
        args,
        finalHop,
        { url, headers, accountHash },
        body,
        adapter,
        wire,
      );
    }
  }
  const transport = { failure: null as TTransportFailure | null };
  // §4.1 cache-race probe (opt-in): only the Anthropic wire races a prompt
  // cache prefix; other wires have no cache-write concept to correlate.
  const cacheProbe: TCacheProbe | null =
    cacheProbeEnabled() && wire === "anthropic"
      ? (() => {
          const prefixHash = cacheProbePrefixHash(body);
          return prefixHash === null
            ? null
            : {
                prefixHash,
                model: hop.modelId,
                providerModelId: hop.providerModelId,
                accountHash,
                lastInFlight: 0,
              };
        })()
      : null;
  const dispatch = (): Promise<Response | null> =>
    postWithReplayStripRetry(
      url,
      headers,
      body,
      wire,
      args.req.signal,
      (failure) => {
        transport.failure = failure;
      },
      { model: hop.modelId, provider: hop.provider },
    );
  const resp =
    cacheProbe !== null
      ? await cacheProbeWrap(cacheProbe, dispatch)
      : await dispatch();
  if (resp === null) {
    // An inbound cancellation aborts the fetch by design. It is terminal but
    // not an upstream failure, so it must neither walk nor write a cooldown row.
    if (args.req.signal.aborted)
      return errorJson(499, "client aborted request");
    return hopRetry(transport.failure?.reason ?? "network error", {
      cooldownReason: "network",
    });
  }
  if (!resp.ok) {
    let readable = true;
    const raw = await resp.text().catch(() => {
      readable = false;
      return "";
    });
    let errorJsonBody: unknown;
    try {
      errorJsonBody = JSON.parse(raw);
    } catch {
      errorJsonBody = undefined;
    }
    const errorUsage = jsonUsage(errorJsonBody);
    const classifiedError = classifyAttemptOutcome(
      true,
      resp.status,
      readable && isReadableProviderBody(raw),
      null,
    );
    const bodySnippet = hopBodySnippet(raw);
    // No output has been committed yet. A different configured candidate may
    // accept the same canonical request regardless of this provider's status
    // code or envelope shape, so use the shared cloud/daemon policy.
    const cls = classifyPrecommitResponse(
      resp.status,
      raw,
      wire,
      args.req.signal.aborted,
      hop.provider,
    );
    if (cls.kind === "transient" && !args.req.signal.aborted) {
      // Capture the vendor's Retry-After as an ABSOLUTE recover floor (the
      // generic doom oracle). Never shortens the 180s policy TTL — it's an
      // ADDITIONAL fact a recovery pass consults before bypassing a transient
      // cooldown.
      const recoverAtMs = retryAfterRecoverAtMs(resp);
      holdFieldsForRecord(
        {
          model: hop.modelId,
          provider: hop.provider,
          status: "error",
          ...errorUsage.tokens,
        },
        jsonAttempt(errorJsonBody, wire, classifiedError.definiteProviderError),
      );
      return hopRetry(
        `HTTP ${resp.status}: ${bodySnippet || "upstream rejected"}`,
        {
          status: resp.status,
          bodySnippet,
          cooldownReason: cls.reason,
          upstreamResponse: new Response(raw.length > 0 ? raw : null, {
            status: resp.status,
            headers: passthroughHeaders(resp),
          }),
          ...(recoverAtMs !== undefined ? { recoverAtMs } : {}),
        },
      );
    }
    // The final hop has nowhere to walk (or the caller aborted): surface the
    // upstream response verbatim, including status and Retry-After. Still
    // record a zero-token error row so Overview's debug table shows it.
    if (cls.kind === "transient" && cls.reason === "quota_exhausted") {
      onQuotaExhausted?.(hop.provider, accountHash);
    }
    report(
      {
        model: hop.modelId,
        provider: hop.provider,
        status: statusFor(resp.status),
        ...errorUsage.tokens,
        latency_ms: Date.now() - args.startedAt,
        endpoint: args.endpoint,
        error: `HTTP ${resp.status}: ${bodySnippet || "upstream rejected"}`,
        cooldown_reason:
          cls.kind === "transient" ? cls.reason : "upstream_rejection",
        ...(accountHash !== null ? { account_hash: accountHash } : {}),
      },
      args.originParam,
      undefined,
      jsonAttempt(errorJsonBody, wire, classifiedError.definiteProviderError),
    );
    // Final-hop failure still cools the model — bust the plan cache so the
    // next request re-resolves instead of replaying this leader.
    clearPlanCache();
    return new Response(raw.length > 0 ? raw : null, {
      status: resp.status,
      headers: passthroughHeaders(resp),
    });
  }

  if (!resp.body) {
    return hopRetry("empty response body");
  }

  // Committed. Re-encode the response to the client's wire + record a
  // metadata row. Cost is NOT computed here — the cloud recomputes it from
  // these token counts (single pricing source of truth, no local table).
  const clientWire = clientWireOf(args.surface);
  // `responses` clients always need a Responses re-encode (never raw upstream
  // bytes), so they never take the verbatim passthrough.
  const passthrough =
    wire === clientWire &&
    args.surface !== "responses" &&
    !hop.stripSubagentIsolation;
  // What the UPSTREAM produced, decided deterministically (not sniffed):
  // chatgpt's Codex/Responses endpoint ALWAYS streams (`toChatGptRequest`
  // forces `stream: true`); anthropic + kimi propagate the request's stream
  // flag, which buildUpstreamBody set from the client's. So upstream is SSE
  // iff chatgpt, or the client asked to stream.
  const upstreamStreams = wire === "chatgpt" || clientWantsStream;
  // NOTE: `latency_ms` is deliberately NOT part of `baseRow`. A streaming hop
  // commits within milliseconds and then runs for minutes, so a latency
  // stamped here would describe time-to-first-byte and mislabel every stream
  // (a real 342s stream recorded 2066ms). Each report stamps it when the row
  // is actually written — i.e. when the stream ends.
  const baseRow = {
    model: hop.modelId,
    provider: hop.provider,
    status: statusFor(resp.status),
    endpoint: args.endpoint,
    ...(accountHash !== null ? { account_hash: accountHash } : {}),
  } satisfies Partial<TDaemonRecordRequest>;
  const elapsed = (): number => Date.now() - args.startedAt;
  const upstreamBody =
    wire === "chatgpt" && process.env.OPENLLM_DEBUG_CODEX_SSE === "1"
      ? tapCodexSseStream(resp.body, Date.now())
      : resp.body;
  const streamObserver = createUsageObserver(hopFormat(wire), "sse");
  const streamAttempt = (): TAttemptOutcome => ({
    sent: true,
    usage: streamObserver.usage(),
    definiteProviderError: false,
  });
  const recordTokens = (u: TNativeTokens, attempt: TAttemptOutcome): void => {
    if (cacheProbe !== null) cacheProbeOutcome(cacheProbe, u);
    report(
      {
        ...baseRow,
        latency_ms: elapsed(),
        ...u,
      },
      args.originParam,
      undefined,
      attempt,
    );
  };
  /**
   * A committed stream that died mid-flight. The hop returned 200, so
   * `baseRow.status` is "success" — it MUST be overridden here, else a severed
   * stream is recorded as a healthy turn (indistinguishable from success, with
   * only the zero token count as a hint). The client has already received a
   * 200 and partial bytes; this row is the only record that it broke.
   *
   * A CLIENT abort is excluded: `args.req.signal.aborted` or
   * {@link isClientHangUp} (the marker `cancelTee` stamps on body cancel).
   * A plain upstream AbortError is still a provider failure and IS recorded.
   */
  const recordStreamFailure = (err: unknown): void => {
    if (args.req.signal.aborted) return;
    if (isClientHangUp(err)) return;
    noteWalkerStreamTerminal({ aborted: false, hang: false });
    report(
      {
        ...baseRow,
        status: "error",
        ...streamFailureTokens(err),
        latency_ms: elapsed(),
        error: `upstream stream failed after output began: ${streamFailureDetail(err)}`,
      },
      args.originParam,
      undefined,
      streamAttempt(),
    );
  };

  // Shared terminal handling for a FIRST-event in-stream rejection caught
  // by the pre-commit peek (streaming passthrough, streaming cross-wire,
  // and the JSON drain): a non-final hop WALKS — nothing was generated,
  // so the walk cannot double-spend; the final hop surfaces a 502
  // recorded as an ERROR row.
  const peekedError = (error: unknown): THopServeOutcome => {
    const detail = streamFailureDetail(error);
    const cls = classifyRawResponse(
      502,
      detail,
      hopFormat(wire),
      args.req.signal.aborted,
      hop.provider,
    );
    const upstreamResponse = errorJson(
      502,
      `upstream stream ended before producing output: ${detail}`,
    );
    if (!finalHop && !args.req.signal.aborted) {
      // Preserve the terminal response this pre-output error would have
      // produced on the final hop, so a forced-context epilogue that also
      // fails surfaces IT (the authentic upstream failure) instead of the
      // generic all-hops-failed 502 — mirroring the non-final HTTP
      // pre-commit branch above. Critically, classify the body before
      // returning: HTTP 200 stream failures can still be context overflow.
      return hopRetry(detail, {
        status: 502,
        bodySnippet: detail,
        ...(cls.kind === "transient" ? { cooldownReason: cls.reason } : {}),
        upstreamResponse,
      });
    }
    if (args.req.signal.aborted) {
      // Client hung up before the first output byte (deliberate Ctrl-C).
      // Terminal but NOT an upstream fault: writing an error row here would
      // cool the provider on the cloud (daemon-record maps a bare `error`
      // status to `upstream_rejection`). Skip the row and return 499 — the
      // same rule the pre-commit 499, `recordStreamFailure`, and
      // `refusalWalks` already apply for an aborted request.
      return errorJson(499, "client aborted request");
    }
    if (cls.kind === "transient" && cls.reason === "context_overflow") {
      report(
        {
          ...baseRow,
          status: "error",
          ...ZERO_TOKENS,
          latency_ms: elapsed(),
          error: `upstream stream ended before producing output: ${detail}`,
        },
        args.originParam,
        undefined,
        { sent: true, usage: null, definiteProviderError: false },
      );
      return hopRetry(detail, {
        status: 502,
        bodySnippet: detail,
        cooldownReason: cls.reason,
        upstreamResponse,
      });
    }
    report(
      {
        ...baseRow,
        status: "error",
        ...ZERO_TOKENS,
        latency_ms: elapsed(),
        error: `upstream stream ended before producing output: ${detail}`,
      },
      args.originParam,
      undefined,
      { sent: true, usage: null, definiteProviderError: false },
    );
    return errorJson(
      502,
      `upstream stream ended before producing output: ${detail}`,
    );
  };

  // A STRUCTURED refusal (Anthropic policy/safety block, content filter)
  // that preceded ANY output is not proof another candidate will refuse
  // the same canonical request — so a non-final, non-aborted hop WALKS
  // (nothing was generated; no double-spend), exactly like the pre-output
  // stream-error path. It is request-semantic, NOT a provider-health
  // fault, so it never marks a cooldown. The FINAL hop has nowhere to
  // walk: it surfaces the authentic provider refusal (returns false, so
  // the caller commits the buffered stream / decoded response as-is).
  const refusalWalks = (): boolean => !finalHop && !args.req.signal.aborted;

  // ── Client wants a live stream ──────────────────────────────────────
  // First-class path: stream chunk-by-chunk, re-encoding to the client's
  // wire as bytes arrive. (upstreamStreams is always true here — chatgpt
  // always streams; anthropic/kimi stream because the client asked.)
  if (clientWantsStream) {
    // Keep the (localhost) client connection warm while the upstream is
    // quiet during a long reasoning / tool run — the same "chat stopped
    // while it was actually doing something" symptom the cloud guards. The
    // daemon does NOT add `withStreamDeadline`: that exists only to beat
    // Vercel's `maxDuration` guillotine (a cloud-only concept), and a daemon
    // crash can't emit a terminator regardless. Frame-aligned so a beat is
    // never spliced inside a half-sent SSE event.
    const heartbeat = (
      bytes: ReadableStream<Uint8Array>,
    ): ReadableStream<Uint8Array> =>
      withFrameAlignedHeartbeat(bytes, heartbeatOptionsFor(args.surface));
    // Meter token usage off a tee'd canonical branch (never blocks the
    // client; accurate counts come from the final chunk's usage).
    const meter = (chunks: ReadableStream<TChatCompletionChunk>): void => {
      void accumulateChunksToResponse(chunks, hop.providerModelId)
        .then((r) => recordTokens(tokensFromResponse(r), streamAttempt()))
        .catch(recordStreamFailure);
    };
    if (passthrough) {
      // Same wire in and out — the client gets the upstream bytes verbatim
      // (no transform round-trip that could alter them); a tee'd copy is
      // decoded purely to meter. The meter branch doubles as the
      // pre-commit peek: an in-stream rejection that precedes any output
      // (Anthropic emits `event: error` on a 200 for overloaded_error
      // etc.) surfaces BEFORE the byte-verbatim response is committed, so
      // a non-final hop can walk instead of dying inside a committed
      // stream. The client branch stays byte-verbatim either way.
      const [toClient, toMeter] = upstreamBody.tee();
      const peeked = await peekFirstChunk(
        decodeUpstreamStream(
          wire,
          toMeter,
          hop.providerModelId,
          toolNameMap,
          streamObserver.observe,
        ),
        isMeaningfulChunk,
        // The meter's decoded view is LOSSY (schema-unknown frames are
        // dropped): an empty decode of a byte-verbatim passthrough must
        // commit, not walk — the client's bytes ride `toClient` untouched.
        { emptyStreamIsError: false, isRefusal: isRefusalChunk },
      );
      if (peeked.kind === "error") {
        void toClient.cancel().catch(() => undefined);
        return peekedError(peeked.error);
      }
      if (peeked.kind === "refusal" && refusalWalks()) {
        void toClient.cancel().catch(() => undefined);
        void peeked.chunks.cancel().catch(() => undefined);
        return hopRetry("content filter refusal");
      }
      meter(peeked.chunks);
      return new Response(heartbeat(toClient), {
        status: resp.status,
        headers: passthroughHeaders(resp),
      });
    }
    // Cross-wire (or chatgpt): decode → peek → the shared delivery tail
    // (tee → meter + re-encode + heartbeat — `deliverChunkStream`, the same
    // tail the native bridge uses). The signal-bounded first-event peek
    // keeps the response uncommitted until the first meaningful chunk, so a
    // pre-output in-stream rejection (context overflow) WALKS a non-final
    // hop instead of dying inside a committed stream — however long the
    // vendor's prefill takes to produce it.
    const peeked = await peekFirstChunk(
      decodeUpstreamStream(
        wire,
        upstreamBody,
        hop.providerModelId,
        toolNameMap,
        streamObserver.observe,
      ),
      isMeaningfulChunk,
      { isRefusal: isRefusalChunk },
    );
    if (peeked.kind === "error") return peekedError(peeked.error);
    if (peeked.kind === "refusal" && refusalWalks()) {
      void peeked.chunks.cancel().catch(() => undefined);
      return hopRetry("content filter refusal");
    }
    return deliverChunkStream(peeked.chunks, {
      surface: args.surface,
      clientWire,
      providerModelId: hop.providerModelId,
      status: resp.status,
      onResponse: (r) => recordTokens(tokensFromResponse(r), streamAttempt()),
      onError: recordStreamFailure,
      stripSubagentIsolation: hop.stripSubagentIsolation,
      toolKinds: recordToolKinds,
    });
  }

  // ── Client wants a single JSON response ─────────────────────────────
  const jsonHeaders = { "content-type": "application/json" } as const;

  if (upstreamStreams) {
    // The upstream streamed but the client wants JSON (chatgpt, whose Codex
    // endpoint always streams): peek the first event, then DRAIN → one
    // response. The peek splits the two failure classes: a FIRST-event
    // rejection (the gpt-5.6 overflow incident shape: HTTP 200, then
    // `error: Your input exceeds the context window`) arrives before the
    // vendor generated anything, so a non-final hop WALKS without
    // double-generation; a failure AFTER output began is terminal — the
    // vendor already spent tokens on this turn, so it is never
    // re-dispatched.
    const peeked = await peekFirstChunk(
      decodeUpstreamStream(
        wire,
        upstreamBody,
        hop.providerModelId,
        toolNameMap,
        streamObserver.observe,
      ),
      isMeaningfulChunk,
      { isRefusal: isRefusalChunk },
    );
    if (peeked.kind === "error") return peekedError(peeked.error);
    if (peeked.kind === "refusal" && refusalWalks()) {
      void peeked.chunks.cancel().catch(() => undefined);
      return hopRetry("content filter refusal");
    }
    let canonical: TChatCompletionResponse;
    try {
      canonical = await accumulateChunksToResponse(
        peeked.chunks,
        hop.providerModelId,
      );
    } catch (err) {
      // Mid-drain failure (output had begun): terminal, never retried.
      // Keep the vendor's terminal error (with its upstreamType code, not
      // the UpstreamStreamError class name) / the drain failure's first
      // line instead of a bare generic message. Recorded as an ERROR row —
      // the client receives a 502, so `statusFor(resp.status)`'s "success"
      // (from the upstream 200) would misreport the outcome.
      recordStreamFailure(err);
      return errorJson(
        502,
        `upstream stream failed after output began: ${streamFailureDetail(err)}`,
      );
    }
    recordTokens(tokensFromResponse(canonical), streamAttempt());
    return deliverJsonResponse(
      canonical,
      args.surface,
      clientWire,
      resp.status,
      hop.stripSubagentIsolation,
    );
  }

  // Upstream returned JSON + client wants JSON (anthropic/kimi non-stream).
  // Decode for tokens + client re-encode; on parse/decode failure surface
  // the upstream payload verbatim rather than mangling it.
  //
  // The read itself can fail: the upstream committed a 200 and then dropped
  // the connection mid-body. Unguarded, that rejection escapes `runWalker`
  // entirely — no row is written and the daemon's outer handler synthesizes a
  // bare 500, the most invisible failure this walker can produce. Treat it as
  // the post-commit stream failure it is.
  let text: string;
  try {
    text = await resp.text();
  } catch (err) {
    recordStreamFailure(err);
    return errorJson(
      502,
      `upstream stream failed after output began: ${streamFailureDetail(err)}`,
    );
  }
  // An undecodable body is NOT a failed request: the client receives the
  // upstream's 200 bytes verbatim, so the row's status stays "success". What
  // is lost is METERING — we can't read the token counts — and a zero-token
  // success row is exactly the undebuggable shape this file is trying to
  // eliminate. So the row keeps its honest status and carries a note saying
  // why the counts are zero, rather than silently looking like a free request.
  //
  // Unlike the cloud runner (which classifies an undecodable 2xx as
  // `accepted_unreadable` and surfaces), the daemon never re-enters
  // classifyHopError on a 2xx here — it forwards and stops. That is safe: the
  // provider already accepted (and may have billed) the request, so the next
  // hop is never dialed.
  const recordUnmetered = (reason: string): void =>
    report(
      {
        ...baseRow,
        ...ZERO_TOKENS,
        latency_ms: elapsed(),
        error: `delivered verbatim but not metered: ${reason}`,
      },
      args.originParam,
      undefined,
      { sent: true, usage: null, definiteProviderError: false },
    );
  let upstreamJson: unknown;
  try {
    upstreamJson = JSON.parse(text);
  } catch (err) {
    recordUnmetered(`response body is not JSON (${streamFailureDetail(err)})`);
    return new Response(text, {
      status: resp.status,
      headers: passthroughHeaders(resp),
    });
  }
  let canonical: TChatCompletionResponse;
  try {
    canonical = decodeUpstreamJson(
      wire,
      upstreamJson,
      hop.providerModelId,
      toolNameMap,
    );
  } catch (err) {
    recordUnmetered(
      `response did not decode on the ${wire} wire (${streamFailureDetail(err)})`,
    );
    return new Response(text, {
      status: resp.status,
      headers: passthroughHeaders(resp),
    });
  }
  // A 200 whose decoded body IS a structured refusal walks a non-final hop
  // (nothing to double-spend), mirroring the streaming pre-commit peek and
  // the cloud non-stream promotion. The final hop surfaces it verbatim.
  if (isCanonicalRefusal(canonical) && refusalWalks()) {
    const usage = jsonUsage(upstreamJson);
    holdFieldsForRecord(
      { ...baseRow, status: "error", ...usage.tokens },
      jsonAttempt(upstreamJson, wire),
    );
    return hopRetry("content filter refusal");
  }
  recordTokens(tokensFromResponse(canonical), jsonAttempt(upstreamJson, wire));
  // Passthrough returns the upstream bytes verbatim; cross-wire re-encodes
  // through the shared delivery tail.
  return passthrough
    ? new Response(text, { status: resp.status, headers: jsonHeaders })
    : deliverJsonResponse(
        canonical,
        args.surface,
        clientWire,
        resp.status,
        hop.stripSubagentIsolation,
      );
};

/**
 * Serve a multi-round-adapter hop (today Kimi's argument echo) whose client
 * declared the Anthropic server search
 * tool, over Moonshot's builtin `$web_search` PROTOCOL ECHO (see
 * `@openllmsh/sdk/wire/providers/kimi/web-search`): each round's builtin
 * tool calls are answered by echoing their opaque arguments back verbatim —
 * the search already ran server-side; Moonshot injects the stored results
 * into context on the next round. The walker extracts nothing, executes
 * nothing, and synthesizes nothing. Rounds are read in full (a `stream:
 * true` client gets the final answer as a one-shot SSE re-encode); each
 * echoed search is reported as a canonical `ProviderToolRecord` (opaque —
 * Moonshot never exposes the query) so the client's search counter works.
 * ONE usage row is recorded, summed across rounds.
 */
const serveMultiRoundHop = async (
  hop: THop,
  args: TWalkArgs,
  _finalHop: boolean,
  acquired: {
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly accountHash: string | null;
  },
  initialBody: unknown,
  adapter: TVariantAdapter,
  wire: TUpstreamWire,
): Promise<THopServeOutcome> => {
  const clientWantsStream =
    (args.rawBody as { stream?: unknown } | null)?.stream === true;
  const clientWire = clientWireOf(args.surface);
  let body = initialBody as Record<string, unknown>;
  // Rounds must be read in full to see the builtin calls.
  body = { ...body, stream: false };
  const executed: TProviderToolRecord[] = [];
  const totals = { ...ZERO_TOKENS };
  let roundTokens = { ...ZERO_TOKENS };
  let roundAttempt = jsonAttempt(undefined, wire);
  const addTokens = (raw: unknown): void => {
    roundTokens = jsonUsage(raw).tokens;
    roundAttempt = jsonAttempt(raw, wire);
    totals.tokens_in += roundTokens.tokens_in;
    totals.tokens_out += roundTokens.tokens_out;
  };
  const recordOnce = (
    status: TRequestStatus,
    cooldownReason?: TCooldownReason,
    definiteProviderError = false,
  ): void =>
    report(
      {
        model: hop.modelId,
        provider: hop.provider,
        status,
        latency_ms: Date.now() - args.startedAt,
        endpoint: args.endpoint,
        ...(cooldownReason !== undefined
          ? { cooldown_reason: cooldownReason }
          : {}),
        ...(acquired.accountHash !== null
          ? { account_hash: acquired.accountHash }
          : {}),
        ...(currentHoldNonce() !== null ? roundTokens : totals),
      },
      args.originParam,
      undefined,
      { ...roundAttempt, definiteProviderError },
    );

  for (let round = 0; ; round++) {
    roundTokens = { ...ZERO_TOKENS };
    roundAttempt = jsonAttempt(undefined, wire);
    const resp = await postWithReplayStripRetry(
      acquired.url,
      acquired.headers,
      body,
      wire,
      args.req.signal,
    );
    // Round 0 keeps `serveSubscription`'s walk semantics (nothing consumed
    // yet). A LATER round already burned echo rounds + tokens on this hop —
    // walking to another provider would silently discard that usage and
    // re-run the whole conversation, so surface the continuation failure
    // instead and record what was consumed.
    if (resp === null) {
      if (round === 0) {
        return hopRetry("network error", { cooldownReason: "network" });
      }
      recordOnce("error");
      return errorJson(
        502,
        "built-in web search: continuation round failed (network)",
      );
    }
    if (!resp.ok) {
      let readable = true;
      const raw = await resp.text().catch(() => {
        readable = false;
        return "";
      });
      try {
        addTokens(JSON.parse(raw));
      } catch {
        /* no reported usage */
      }
      const bodySnippet = hopBodySnippet(raw);
      const cls = classifyPrecommitResponse(
        resp.status,
        raw,
        wire,
        args.req.signal.aborted,
        hop.provider,
      );
      if (round === 0 && cls.kind === "transient") {
        // Round 0 has consumed nothing yet, so hand the decision to the
        // walker-level handler regardless of hop position: it applies a bounded
        // in-place retry for retry_in_place reasons (honouring Retry-After), or
        // surfaces this authentic upstream response for cool/walk policies —
        // the same unified path every other hop uses. `resp` is already drained
        // by `.text()`, so pass a reconstructed Response with the real status +
        // body + recover floor.
        const upstreamResponse = new Response(raw.length > 0 ? raw : null, {
          status: resp.status,
          headers: passthroughHeaders(resp),
        });
        holdFieldsForRecord(
          {
            model: hop.modelId,
            provider: hop.provider,
            status: "error",
            ...roundTokens,
          },
          classifyAttemptOutcome(
            true,
            resp.status,
            readable && isReadableProviderBody(raw),
            roundAttempt.usage,
          ),
        );
        return hopRetry(
          `HTTP ${resp.status}: ${bodySnippet || "upstream rejected"}`,
          {
            status: resp.status,
            bodySnippet,
            cooldownReason: cls.reason,
            upstreamResponse,
            recoverAtMs: retryAfterRecoverAtMs(resp),
          },
        );
      }
      recordOnce(
        statusFor(resp.status),
        cls.kind === "transient" ? cls.reason : undefined,
        classifyAttemptOutcome(
          true,
          resp.status,
          readable && isReadableProviderBody(raw),
          roundAttempt.usage,
        ).definiteProviderError,
      );
      return new Response(raw.length > 0 ? raw : null, {
        status: resp.status,
        headers: passthroughHeaders(resp),
      });
    }
    const text = await resp.text();
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(text);
    } catch {
      recordOnce("error");
      return new Response(text, {
        status: resp.status,
        headers: passthroughHeaders(resp),
      });
    }
    addTokens(rawJson);

    const nextRequest = adapter.continue?.({
      request: { form: "body", body },
      response: rawJson,
      usage: { tokens_in: totals.tokens_in, tokens_out: totals.tokens_out },
    });
    const maxRounds = adapter.maxRounds ?? 0;
    // Round ceiling: a model STILL searching at the cap cannot be decoded as
    // a final answer (its builtin tool_calls would fail the canonical decode
    // and leak raw vendor JSON to the client) — fail explicitly instead.
    if (
      nextRequest !== null &&
      nextRequest !== undefined &&
      round >= maxRounds
    ) {
      recordOnce("error");
      return errorJson(
        502,
        `built-in web search exceeded the round limit (${maxRounds})`,
      );
    }
    if (nextRequest === null || nextRequest === undefined) {
      // FINAL round — decode canonically, attach the executed searches, and
      // re-encode for the client.
      let canonical: TChatCompletionResponse;
      try {
        canonical = decodeUpstreamJson(wire, rawJson, hop.providerModelId);
      } catch {
        recordOnce("error");
        return new Response(text, {
          status: resp.status,
          headers: passthroughHeaders(resp),
        });
      }
      const choice = canonical.choices[0];
      const final: TChatCompletionResponse =
        executed.length > 0 && choice !== undefined
          ? {
              ...canonical,
              usage: {
                ...canonical.usage,
                prompt_tokens: totals.tokens_in,
                completion_tokens: totals.tokens_out,
                total_tokens: totals.tokens_in + totals.tokens_out,
              },
              choices: [
                {
                  ...choice,
                  message: {
                    ...choice.message,
                    provider_tool_calls: executed,
                  },
                },
                ...canonical.choices.slice(1),
              ],
            }
          : canonical;
      recordOnce(statusFor(resp.status));
      // Tokens already recorded — encode-only via the shared delivery tail.
      return clientWantsStream
        ? sseResponseForClient(
            responseToChunkStream(final),
            args.surface,
            clientWire,
            undefined,
            hop.stripSubagentIsolation,
          )
        : deliverJsonResponse(
            final,
            args.surface,
            clientWire,
            undefined,
            hop.stripSubagentIsolation,
          );
    }

    // The next send is a separate attempt; retain this round's evidence without
    // settling the hold before the search loop has finished.
    holdFieldsForRecord(
      {
        model: hop.modelId,
        provider: hop.provider,
        status: "error",
        ...roundTokens,
      },
      roundAttempt,
    );

    // Echo round: report each server-executed search (query is opaque to
    // this box) and feed the arguments back verbatim.
    executed.push(...adapter.records(rawJson));
    if (nextRequest.form === "body") {
      body = nextRequest.body as Record<string, unknown>;
    }
  }
};

/**
 * Walk the plan and return the committed `Response`. The walker is the
 * daemon's ONLY data path — there is no core-backed fallback — so it
 * always answers with a Response (never throws; a bare throw would 500 the
 * user instead of surfacing a clean error). A request the listener could
 * not resolve a plan for → 400.
 */
/**
 * The plan hop with the LARGEST known input window, and that window — the
 * last-resort compaction target. Unknown-limit hops are ignored (no window to
 * size a budget from). Returns `null` when no hop declares a limit.
 */
const largestContextHop = (
  hops: ReadonlyArray<THop>,
): { hop: THop; window: number } | null => {
  let best: { hop: THop; window: number } | null = null;
  for (const hop of hops) {
    const window = lookupCatalogEntry(hop.modelId)?.input_token_limit ?? null;
    if (window !== null && (best === null || window > best.window)) {
      best = { hop, window };
    }
  }
  return best;
};

// A miss with no known peer re-reads the bootstrap (a peer that came online
// after the last 5-minute poll is otherwise invisible). At most one re-read
// per interval, timed on the monotonic clock from the last ATTEMPT, so a
// failing or slow cloud (or a wall-clock jump) never makes every miss wait.
// Concurrent misses share the one in flight, and all of them stop waiting at
// the first miss's deadline.
const FLEET_MISS_REFRESH_INTERVAL_MS = 30_000;
const FLEET_MISS_REFRESH_WAIT_MS = 3_000;
let lastFleetMissRefreshAttemptAt: number | null = null;
let fleetMissRefresh: {
  readonly done: Promise<boolean>;
  readonly deadline: number;
} | null = null;

const bootstrapIsFresh = (): boolean => {
  const age = Date.now() - bootstrapAppliedAtMs();
  // A negative age means the wall clock moved back: treat it as stale.
  return age >= 0 && age < FLEET_MISS_REFRESH_INTERVAL_MS;
};

const refreshFleetPeersAfterMiss = async (
  bypassFresh = false,
): Promise<boolean> => {
  const now = Date.now();
  if (fleetMissRefresh === null) {
    if (!bypassFresh && bootstrapIsFresh()) return false;
    // A negative age means the wall clock moved back: don't stay throttled.
    const sinceLastAttempt =
      lastFleetMissRefreshAttemptAt === null
        ? null
        : now - lastFleetMissRefreshAttemptAt;
    if (
      sinceLastAttempt !== null &&
      sinceLastAttempt >= 0 &&
      sinceLastAttempt < FLEET_MISS_REFRESH_INTERVAL_MS
    )
      return false;
    lastFleetMissRefreshAttemptAt = now;
    fleetMissRefresh = {
      done: refreshBootstrap().finally(() => {
        fleetMissRefresh = null;
      }),
      deadline: now + FLEET_MISS_REFRESH_WAIT_MS,
    };
  }
  const { done, deadline } = fleetMissRefresh;
  const waitMs = deadline - now;
  if (waitMs <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return true;
};

const FLEET_PEER_OUTCOME_TTL_MS = 120_000;
const fleetPeerOutcomes = new Map<string, { ok: boolean; atMs: number }>();

export const recordFleetPeerOutcome = (
  provider: string,
  peer: string,
  ok: boolean,
  model?: string,
): void => {
  // A successful model request also proves the provider transport is healthy.
  if (ok && model !== undefined) recordFleetPeerOutcome(provider, peer, true);
  const key = JSON.stringify([provider, peer, model ?? null]);
  fleetPeerOutcomes.delete(key);
  fleetPeerOutcomes.set(key, { ok, atMs: Date.now() });
  if (fleetPeerOutcomes.size > 256) {
    const oldest = fleetPeerOutcomes.keys().next().value;
    if (oldest !== undefined) fleetPeerOutcomes.delete(oldest);
  }
};

export const rankFleetPeers = (
  provider: string,
  model: string,
  peers: readonly string[],
): string[] => {
  const now = Date.now();
  const outcomeFor = (
    peer: string,
    scope: string | null,
  ): boolean | undefined => {
    const key = JSON.stringify([provider, peer, scope]);
    const outcome = fleetPeerOutcomes.get(key);
    if (outcome === undefined) return undefined;
    if (
      now - outcome.atMs < 0 ||
      now - outcome.atMs >= FLEET_PEER_OUTCOME_TTL_MS
    ) {
      fleetPeerOutcomes.delete(key);
      return undefined;
    }
    return outcome.ok;
  };
  const rank = (peer: string): number => {
    const providerOutcome = outcomeFor(peer, null);
    const modelOutcome = outcomeFor(peer, model);
    if (providerOutcome === false || modelOutcome === false) return 2;
    return providerOutcome === true || modelOutcome === true ? 0 : 1;
  };
  return [...peers].sort((a, b) => rank(a) - rank(b));
};

const fleetDecline = (provider: string, cause: TFleetDeclineCause): Response =>
  new Response(
    JSON.stringify({
      error: {
        message: `${provider} can't be served on this device`,
        type: "fleet_decline",
      },
    }),
    {
      status: 503,
      headers: {
        "content-type": "application/json",
        [FLEET_DECLINE_HEADER]: cause,
      },
    },
  );

// The error's class only: a peer's RESET message can carry request content,
// and log metadata is not redacted.
const fleetTunnelErrorReason = (error: unknown): string =>
  error instanceof Error && error.name.length > 0 ? error.name : "unknown";

const summarizePeerOutcomes = (outcomes: readonly string[]): string => {
  const counts = new Map<string, number>();
  for (const outcome of outcomes)
    counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  return [...counts]
    .map(([outcome, count]) => (count > 1 ? `${count}× ${outcome}` : outcome))
    .join(", ");
};

/** Why the fleet couldn't serve a hop; null when it was not allowed to try. */
type TFleetMiss = {
  readonly missReason: string | null;
  readonly outcome: TFleetOutcome | null;
};

/**
 * Fleet subscription tunnel — the consuming-daemon fallback for a
 * subscription hop this box could not serve locally.
 *
 * Single call site after local serve is exhausted for ANY subscription
 * provider (auth gate miss, bridge decline, handrolled hopRetry, empty
 * local method list). The trigger is "this box can't serve" — never a
 * per-slug branch. Without this, browser→B→A never exercises when B has
 * the CLI installed but no login, or when a bridge-only hop declines.
 *
 * When the bootstrap snapshot names an online fleet peer serving the
 * provider, the ORIGINAL inbound request tunnels to the peer over the
 * relay; the peer walks it with its own credential (its local plan fetch
 * pins the same alias, so the same chain policy applies). Returns a `TFleetMiss`
 * ("fall through like any failed hop", with why) when: the request is
 * itself tunnel-borne from a fleet daemon (loop guard — stamped by
 * tunnel-server only for `consumer:"daemon"`; browser→device omits it so
 * this selected device can still fleet once), no peer serves the
 * provider (after one throttled bootstrap re-read), or every listed peer's
 * tunnel fails before the response head. Each miss is logged (`no_peer`
 * with the snapshot age, `tunnel_failed` with the peer and reason).
 */
const tryFleetTunnel = async (
  hop: THop,
  args: TWalkArgs,
  hopTrail: THopTrailEntry[],
): Promise<Response | TFleetMiss> => {
  if (args.req.headers.get(TUNNELED_REQUEST_HEADER) === TUNNELED_REQUEST_VALUE)
    return { missReason: null, outcome: null };
  let peers = fleetSubscriptionServersFor(hop.provider);
  if (peers.length === 0 && (await refreshFleetPeersAfterMiss()))
    peers = fleetSubscriptionServersFor(hop.provider);
  if (peers.length === 0) {
    const appliedAt = bootstrapAppliedAtMs();
    logWarn("fleet", "No other device serves this provider.", {
      outcome: "no_peer",
      provider: hop.provider,
      snapshot_age_ms: appliedAt === 0 ? null : Date.now() - appliedAt,
    });
    return {
      missReason: "no other online device serves it",
      outcome: "no_peer",
    };
  }
  const clientWantsStream =
    (args.rawBody as { stream?: unknown } | null)?.stream === true;
  const attempted = new Set<string>();
  // Peer outcomes in try order, so the hop's recorded error says what the
  // fleet did instead of only this device's own miss (#1146). No key ids:
  // this text reaches the API caller; the logs and hopTrail name the peer.
  const peerOutcomes: string[] = [];
  let refreshedAfterExhaustion = false;
  while (true) {
    for (const peerKeyId of rankFleetPeers(hop.provider, hop.modelId, peers)) {
      if (attempted.has(peerKeyId)) continue;
      attempted.add(peerKeyId);
      try {
        // A same-user peer gets a claim for the CALLER's key, addressed to it;
        // without the caller's own key (a tunnel arrival) there is none.
        const permissionClaim =
          args.callerKey === undefined
            ? null
            : await fetchPermissionClaim(
                peerKeyId,
                args.callerKey,
                args.req.signal,
              );
        const res = await tunnelToPeer({
          keyId: peerKeyId,
          ...(permissionClaim === null ? {} : { permissionClaim }),
          fleetProvider: hop.provider,
          fleetModel: hop.modelId,
          surface:
            args.surface === "messages"
              ? "messages"
              : args.surface === "responses"
                ? "responses"
                : "chat_completions",
          body: new Uint8Array(args.rawBytes),
          accept: clientWantsStream ? "text/event-stream" : "application/json",
          ...(args.tunnelToPeer !== undefined
            ? { transport: args.tunnelToPeer }
            : {}),
          anthropicVersion:
            args.surface === "messages"
              ? args.req.headers.get("anthropic-version")
              : null,
          anthropicBeta:
            args.surface === "messages"
              ? args.req.headers.get("anthropic-beta")
              : null,
          userAgent: args.req.headers.get("user-agent"),
          signal: args.req.signal,
        });
        const decline = res.headers.get(FLEET_DECLINE_HEADER);
        if (decline !== null) {
          try {
            await res.body?.cancel();
          } catch {
            /* Already closed. */
          }
          if (args.req.signal.aborted)
            return errorJson(499, "client aborted request");
          recordFleetPeerOutcome(hop.provider, peerKeyId, false, hop.modelId);
          const declineCause = isFleetDeclineCause(decline)
            ? decline
            : "unknown";
          peerOutcomes.push(`declined (${declineCause})`);
          logWarn("fleet", "Another device declined this provider.", {
            outcome: "peer_declined",
            provider: hop.provider,
            peer_key_id: peerKeyId,
            cause: declineCause,
          });
          continue;
        }
        recordFleetPeerOutcome(hop.provider, peerKeyId, true, hop.modelId);
        const headers = new Headers(res.headers);
        headers.set(SERVED_BY_DEVICE_HEADER, peerKeyId);
        return new Response(res.body, { status: res.status, headers });
      } catch (error) {
        if (args.req.signal.aborted)
          return errorJson(499, "client aborted request");
        const preDispatch = isPreDispatchTunnelError(error);
        recordFleetPeerOutcome(hop.provider, peerKeyId, false);
        const cause =
          error instanceof PreDispatchTunnelError ? error.causeCode : undefined;
        const reason = `${fleetTunnelErrorReason(error)}${cause === undefined ? "" : ` (${cause})`}`;
        hopTrail.push({ modelId: hop.modelId, provider: hop.provider, reason });
        peerOutcomes.push(`unreachable (${reason})`);
        logWarn("fleet", "Couldn't reach another device for this provider.", {
          outcome: "tunnel_failed",
          provider: hop.provider,
          peer_key_id: peerKeyId,
          pre_dispatch: preDispatch,
          reason,
          ...(cause === undefined ? {} : { cause }),
        });
        // Explicit fleet exception to native capture's uncertain-send rule:
        // availability wins over once-only here. Even after dispatch, a dropped
        // tunnel moves to the next peer or hop, at the risk of duplicate work.
      }
    }
    if (refreshedAfterExhaustion || !(await refreshFleetPeersAfterMiss(true)))
      break;
    refreshedAfterExhaustion = true;
    peers = fleetSubscriptionServersFor(hop.provider);
  }
  if (attempted.size === 0)
    return {
      missReason: "no other online device serves it",
      outcome: "no_peer",
    };
  return {
    missReason:
      peerOutcomes.length === 0
        ? "other devices failed"
        : `other devices failed: ${summarizePeerOutcomes(peerOutcomes)}`,
    outcome: "peers_failed",
  };
};

/** The hop's error after a local miss: the local cause plus the fleet's. */
const withFleetMiss = (localError: string, miss: TFleetMiss): string =>
  miss.missReason === null ? localError : `${localError}; ${miss.missReason}`;

export const runWalker = async (walkArgs: TWalkArgs): Promise<Response> => {
  // The serving account's own features follow this scope (`isolate(scopes)`):
  // account only on a verified claim, never on a header or a caller's field.
  const accountScope = await accountScopeOf(walkArgs.req);
  return withRequestingKey(requestingKeyOf(accountScope), () =>
    walkVerified(walkArgs, accountScope),
  );
};

const walkVerified = async (
  walkArgs: TWalkArgs,
  accountScope: TAccountScope,
): Promise<Response> => {
  const args: TWalkArgs = {
    ...walkArgs,
    toolScopes: toolScopesOf(accountScope),
    toolDecoding: decodeToolKinds(
      toolWireOfSurface(walkArgs.surface),
      walkArgs.rawBody,
    ),
  };
  const strategy = resolveContextOverflowStrategy(
    args.contextOverflowStrategy ??
      (args.sigParam === null ? bootstrapContextOverflowStrategy() : null),
  );
  const planModelIds = parsePlan(args.planParam);
  if (planModelIds.length === 0) {
    return errorJson(
      400,
      "the daemon could not resolve a plan for this request — send an explicit `model` so it can fetch a signed plan from the gateway",
    );
  }

  // Reject a forged plan: when the cloud configured a signing secret (so it
  // handed us a per-user key at bootstrap), the plan MUST carry a valid sig
  // over the full canonical payload (plan + pmids + origin). No key → unsigned
  // mode (dev), accept. (§9 + daemon-presence-without-heartbeat)
  if (
    !planSignatureOk(
      args.planParam,
      args.pmidsParam,
      args.originParam,
      args.contextOverflowStrategy ?? null,
      args.sigParam,
    )
  ) {
    return errorJson(403, "invalid or missing plan signature");
  }

  // The concrete upstream ids ride parallel to the plan — split WITHOUT
  // trimming empties so positions stay aligned (an empty entry = uncatalogued
  // hop, falls back inside resolveHop).
  const pmids = args.pmidsParam === null ? [] : args.pmidsParam.split(",");
  const hops = planModelIds.map((m, i) => resolveHop(m, pmids[i]));
  if (!canWalkPlan(hops)) {
    return errorJson(
      400,
      "the plan contains a subscription provider the daemon has no upstream for",
    );
  }

  // Tool access (issue #1120, observe mode): the arrival is the signed team
  // grant's, narrowed per hop by `isTeamHop`; never a caller header.
  const grantedTeam = currentTeamGrantFieldsOf() !== null;
  const observedArrivals: TToolArrival[] = [];
  if (grantedTeam || hops.some(isTeamHop)) observedArrivals.push("team");
  if (!grantedTeam && hops.some((hop) => !isTeamHop(hop))) {
    observedArrivals.push("owner");
  }
  observeToolAccess({
    scopes: args.toolScopes ?? PUBLIC_TOOL_SCOPES,
    decoding:
      args.toolDecoding ??
      decodeToolKinds(toolWireOfSurface(args.surface), args.rawBody),
    arrivals: observedArrivals,
  });

  // First: walk the plan as-is. LAST-RESORT compaction (below) only runs if that
  // whole walk fails on SIZE — every hop oversized — so a healthy request never
  // pays for a rewrite (same last-resort-only rule as the cloud chain; see
  // wire/features/context-skip.ts).
  const firstPass = await walkPlan(args, hops, strategy);
  if (!(await isContextOverflowResponse(firstPass))) {
    return withoutContextOverflowHopTag(firstPass);
  }

  const compactHop = shouldDemoteOnContextOverflow(strategy)
    ? largestContextHop(hops)
    : (() => {
        const modelId = firstPass.headers.get(CONTEXT_OVERFLOW_HOP_HEADER);
        if (modelId === null) return null;
        const hop = hops.find((candidate) => candidate.modelId === modelId);
        const window =
          hop === undefined
            ? null
            : (lookupCatalogEntry(hop.modelId)?.input_token_limit ?? null);
        return hop === undefined || window === null ? null : { hop, window };
      })();

  const largest = compactHop;
  // Measure with the ruler family that matches the wire (Claude for `messages`,
  // o200k otherwise) — the same choice the compactor's fit check uses.
  const encoding = encodingForSurface(args.surface);
  // A CONFIRMED vendor overflow forces a real shrink. We do NOT bail merely
  // because the local ruler thinks the body already "fits" a static target
  // (RC1) — the vendor's own tokenizer already rejected it, so a false local fit
  // must not veto compaction. Bail only when there is no sized hop to aim the
  // cut at, or the client went away.
  if (largest === null || args.req.signal.aborted) {
    return withoutContextOverflowHopTag(firstPass);
  }
  // Warm the BPE ruler before the compactor's internal fit checks — this is the
  // one place an exact count decides HOW MUCH to cut. The ~160 ms one-time load
  // per isolate is trivial next to the re-walk it gates (the alternative here is
  // a hard 502), and every later oversized request on this warm daemon process
  // reuses the counter for free; the healthy path never warms it and stays on
  // the cheap `chars/4` fallback.
  await getTokenCounter(encoding);
  // The daemon forwards the RAW inbound body per surface, so the compactor must
  // match: `responses` (Codex) is `{ input: item[] }`, `messages` (Claude) is
  // Anthropic-shaped, `chat_completions` is canonical OpenAI.
  const surface: TCompactionSurface = args.surface;
  // BOUNDED vendor-grounded retry. Each round sizes the cut from the FRESH
  // vendor numbers in the latest overflow envelope (the ruler→vendor ratio
  // self-calibrates and converges), compacts, and re-walks. Hard-capped so a
  // persistently-rejecting upstream can never spin an infinite compaction loop.
  let currentBody = args.rawBody;
  let overflowResponse = firstPass;
  for (let round = 0; round < MAX_LAST_RESORT_COMPACTION_ROUNDS; round++) {
    if (args.req.signal.aborted) {
      return withoutContextOverflowHopTag(overflowResponse);
    }
    // Size the cut from the vendor's own count for the body we just sent — the
    // observed ratio is exact calibration for THIS conversation. Clamped no
    // looser than the static target; falls back to it when the vendor gave no
    // count.
    const localEstimate = estimateBodyTokensExact(currentBody, encoding);
    const target = compactionTargetFromOverflow({
      requiredTokens: await overflowRequiredTokensOf(overflowResponse),
      window: largest.window,
      localEstimate,
      provider: largest.hop.provider,
    });
    // A confirmed overflow always forces a real shrink (see
    // forcedCompactionTarget) so a false local fit never re-sends the same
    // body.
    const forcedTarget = forcedCompactionTarget(target, localEstimate);
    const compacted = compactRequestToFit(
      currentBody,
      surface,
      forcedTarget,
      encoding,
    );
    // Nothing left to reduce (or the cut didn't actually shrink the body) —
    // surface the last overflow rather than re-sending an identical body.
    if (!compacted.compacted || compacted.estimatedTokens >= localEstimate) {
      return withoutContextOverflowHopTag(overflowResponse);
    }
    const compactedArgs: TWalkArgs = {
      ...args,
      // Decoded from the compacted body: compaction can drop a message that
      // carried a tool reference, which must not keep gating the retry.
      toolDecoding: decodeToolKinds(
        toolWireOfSurface(args.surface),
        compacted.body,
      ),
      rawBody: compacted.body,
      rawBytes: new TextEncoder().encode(JSON.stringify(compacted.body))
        .buffer as ArrayBuffer,
    };
    const retry = await walkPlan(
      compactedArgs,
      shouldDemoteOnContextOverflow(strategy) ? hops : [largest.hop],
      strategy,
    );
    if (!(await isContextOverflowResponse(retry))) {
      return withoutContextOverflowHopTag(retry);
    }
    // Still overflowing — recompute the target from the retry's FRESH vendor
    // numbers and compact tighter on the next bounded round.
    overflowResponse = retry;
    currentBody = compacted.body;
  }
  return withoutContextOverflowHopTag(overflowResponse);
};

/**
 * The upstream tokenizer's authoritative request size carried in a walk's
 * overflow Response body, or null when the envelope carried no parseable count
 * (then the caller falls back to the static target). Clones so the Response body
 * is left intact for the caller.
 */
const overflowRequiredTokensOf = async (
  response: Response,
): Promise<number | null> => {
  const text = await response
    .clone()
    .text()
    .catch(() => "");
  return contextOverflowRequiredTokens(text);
};

/**
 * True when a walk's terminal Response is a context-overflow failure — either
 * the synthesized 502 fall-through or an upstream 4xx whose body carries the
 * "maximum context length" diagnostic. This is the signal that last-resort
 * compaction should retry; any other outcome (success, a non-size error) returns
 * to the caller untouched.
 */
const isContextOverflowResponse = async (
  response: Response,
): Promise<boolean> => {
  if (response.ok) return false;
  const text = await response
    .clone()
    .text()
    .catch(() => "");
  // Do NOT treat the generic "all hops in the plan failed" 502 as overflow —
  // that fall-through covers auth / rate-limit / 5xx exhaustion too, and
  // compacting then re-walking a doomed plan only wastes another hop round.
  // Require a real size-rejection signal from the hop trail / upstream body.
  // An upstream overflow envelope — either the exact "contains N tokens" form
  // (which also yields the required-token count) or the broader vendor phrasing
  // the shared error classifier recognises (`maximum context length`, `exceeds
  // the context window`, …). Reuse wire's CONTEXT_OVERFLOW_BODY so the retry
  // triggers on exactly the envelopes the walk classifies as `context_overflow`.
  if (contextOverflowRequiredTokens(text) !== null) return true;
  return CONTEXT_OVERFLOW_BODY.test(text);
};

/**
 * Walk a resolved plan once and return its terminal Response. Extracted from
 * `runWalker` so the last-resort compaction path can re-invoke the identical
 * walk with a shrunk body. All plan/signature validation stays in `runWalker`
 * (it must not re-run on the compacted retry).
 */
// Monotonic, per-process walk counter → a hermetic walk-local session key (no
// crypto / Date-based entropy, so tests are deterministic). Identifies which
// walk set a hop cooldown, so a recovery pass can distinguish "a sibling cooled
// this" (bypassable) from "I cooled this" (already tried — never re-dial).
let walkCounter = 0;
// Which hop and account last served each conversation, so the next turn
// lands on the same backend and keeps its prompt cache warm.
const processAffinity = createAffinityMemory();

// Sentinel returned by `serveSubscriptionHop` meaning "this hop produced no
// terminal response — keep walking" (the extracted stand-in for a `continue`).
const HOP_CONTINUE: unique symbol = Symbol("hop-continue");
type THopContinue = typeof HOP_CONTINUE;

// Returned by `serveSubscriptionHop` when the shared tool decision DECLINED the
// hop: it cannot run a declared kind and a later hop in the plan maps it. The
// hop was never dialled, so sibling accounts and the fleet are not tried and
// no failure is reported; the walker may come back to it, stripped, once the
// walk ends unserved.
const HOP_KIND_DECLINE: unique symbol = Symbol("hop-kind-decline");
type THopKindDecline = typeof HOP_KIND_DECLINE;

// Internal only: lets `runWalker` retain the actual overflowing hop while
// `walkPlan` continues to return a Response for its normal path. It is removed
// before any terminal response reaches the localhost client.
const CONTEXT_OVERFLOW_HOP_HEADER = "x-openllm-internal-context-overflow-hop";

const tagContextOverflowHop = (response: Response, hop: THop): Response => {
  const headers = passthroughHeaders(response);
  headers.set(CONTEXT_OVERFLOW_HOP_HEADER, hop.modelId);
  return new Response(response.body, { status: response.status, headers });
};

const withoutContextOverflowHopTag = (response: Response): Response => {
  if (!response.headers.has(CONTEXT_OVERFLOW_HOP_HEADER)) return response;
  const headers = passthroughHeaders(response);
  headers.delete(CONTEXT_OVERFLOW_HOP_HEADER);
  return new Response(response.body, { status: response.status, headers });
};

// A committed terminal Response from a subscription hop, tagged with its ORIGIN.
// `servedLocally` is true when THIS box's native-runtime or handrolled transport
// produced the Response (so a 2xx proves THIS box's account recovered); false
// when a fleet peer served it over the tunnel (a DIFFERENT account — no proof
// about this box, so it must not clear this box's cooldown sign).
type THopServed = {
  readonly response: Response;
  readonly servedLocally: boolean;
  /** Capture owned (or may have owned) the upstream send: a terminal, never held. */
  readonly captureOwned?: boolean;
  /** Local account slot that served it (multi-account); absent ⇒ 0. */
  readonly accountIndex?: number;
};

const walkPlan = async (
  args: TWalkArgs,
  planHops: ReadonlyArray<THop>,
  contextOverflowStrategy: TContextOverflowStrategy,
): Promise<Response> => {
  const fleetProvider =
    args.req.headers.get(TUNNELED_REQUEST_HEADER) === TUNNELED_REQUEST_VALUE
      ? args.req.headers.get(FLEET_PROVIDER_HEADER)
      : null;
  const fleetModel =
    fleetProvider === null ? null : args.req.headers.get(FLEET_MODEL_HEADER);
  const isFleetTarget = (hop: THop): boolean =>
    hop.provider === fleetProvider && hop.modelId === fleetModel;
  // This device's plan doesn't hold the hop the consumer asked for: serving
  // any other hop would answer with a model it didn't ask for, so decline
  // and let the consumer try its next peer.
  if (fleetProvider !== null && !planHops.some(isFleetTarget)) {
    return fleetDecline(fleetProvider, "unavailable");
  }
  // A fleet request walks only the hop the consumer asked for: an earlier
  // hop's answer would be a model it didn't ask for, and running it only to
  // discard it would spend that account's quota for nothing.
  const hops =
    fleetProvider === null ? planHops : planHops.filter(isFleetTarget);
  const limitedBody = clampHoldOutputLimit(
    args.rawBody,
    args.surface,
    currentHoldOutputLimit(),
  );
  if (limitedBody !== args.rawBody) {
    args = {
      ...args,
      rawBody: limitedBody,
      rawBytes: new TextEncoder().encode(JSON.stringify(limitedBody))
        .buffer as ArrayBuffer,
    };
  }
  // Each hop dials with its own Fusion ceiling (lower-only, on top of the
  // hold's). Closures read `args`, so it is rebound before every dial.
  const baseArgs = args;
  const argsForHop = (hop: THop): typeof args => {
    const limit = hopOutputLimitOf(hop.modelId);
    if (limit === null) return baseArgs;
    const body = clampHoldOutputLimit(
      baseArgs.rawBody,
      baseArgs.surface,
      limit,
    );
    return body === baseArgs.rawBody
      ? baseArgs
      : {
          ...baseArgs,
          rawBody: body,
          rawBytes: new TextEncoder().encode(JSON.stringify(body))
            .buffer as ArrayBuffer,
        };
  };
  walkCounter += 1;
  const walkSessionKey = `walk-${walkCounter}`;
  const hopRetryDelayMs = args.hopRetryDelayMs ?? DEFAULT_HOP_RETRY_DELAY_MS;
  const hopRetryAfterCapMs =
    args.hopRetryAfterCapMs ?? DEFAULT_HOP_RETRY_AFTER_CAP_MS;
  // Keyed per provider ACCOUNT (ambient `runWithAccount`; account 0 = slug).
  const accountHashByProvider = new AccountKeyedMap<string | null>();
  // Shared per-request cache of `delegate.status()` — the local auth gate and
  // the quota-account lookup both read through it so a hop pays status once.
  const connectedByProvider = new AccountKeyedMap<TLocalSubscriptionAuth>();
  // Other local accounts of the hop's provider still to try after the one
  // being dialled. While > 0, a failure cools only that account locally and
  // is not reported as a model cooldown to the cloud.
  let siblingAccountsRemaining = 0;
  // Canonical view of the inbound for native-runtime eligibility and encoding.
  const canonical = canonicalFromInbound(args.surface, args.rawBody);
  const conversation = conversationAffinityKey(args.rawBody);
  const conversationAffinity = args.affinity ?? processAffinity;
  const baseEstimate = estimateBodyTokens(args.rawBody);

  // The cloud's execution preference — a global value plus per-provider
  // overrides — sampled ONCE per request from the cached bootstrap
  // snapshot so it can never switch mid-hop (a bootstrap refresh landing
  // mid-walk applies to the NEXT request). Resolved per hop against the
  // provider's registry defaults in `resolveHopExecution` (+ caller policy:
  // first-party Claude → handrolled-only; other Claude callers and
  // Cursor/Muse/Antigravity → vendor runtime only).
  const claudeCodeOriginator = isClaudeCodeOriginator(args.req.headers);
  const requestedExecutionSelection = activeExecutionSelection();
  const executionSelectionOverrides = activeExecutionSelectionOverrides();

  // The tool kinds the request declares, decoded ONCE from the raw body by the
  // shared decoder (never a parsed form). Each hop's verdict is checked
  // against them before anything is sent.
  const toolWire = toolWireOfSurface(args.surface);
  const toolDecoding =
    args.toolDecoding ?? decodeToolKinds(toolWire, baseArgs.rawBody);
  const declaredToolKinds: ReadonlyArray<TToolHitKind> =
    capabilityKindsOf(toolDecoding);
  const strippableKinds = strippableToolKinds(toolDecoding);
  const hopKeyOf = (hop: THop): string => `${hop.provider}|${hop.modelId}`;
  // What each hop stripped before it served, for `x-openllm-stripped-tools`.
  const strippedByHop = new Map<string, ReadonlyArray<TToolHitKind>>();
  // Does a LATER hop map `kind`? A hop the walker can inspect (a local
  // subscription) answers from its own route's verdict; one it cannot (an
  // API-key, team or local-server hop) is treated as "may map", and the
  // come-back catches a miss.
  const hopMapsKind = (later: THop, kind: TToolHitKind): boolean => {
    // Local-server and local-key hops are served with no adapter and can
    // never run a hosted kind.
    if (
      isLocalServerSlug(later.provider) ||
      isLocalKeyProviderSlug(later.provider)
    ) {
      return false;
    }
    if (!isOAuthSlug(later.provider)) return true;
    const { toolVerdicts } = resolveHopExecution({
      provider: later.provider,
      executionPreference: requestedExecutionSelection,
      executionOverrides: executionSelectionOverrides,
      originator: { isClaudeCode: claudeCodeOriginator },
      kinds: [kind],
      wire: toolWire,
    });
    return Object.values(toolVerdicts ?? {}).some((verdict) =>
      verdict.served.includes(kind),
    );
  };
  // Hops that declined a kind to a later hop (never dialled), in chain order.
  const kindDeclines: Array<{
    readonly hop: THop;
    readonly note: string;
  }> = [];
  // Explicit selections that refused a kind (`tool_unsupported`).
  const toolRefusals: string[] = [];
  // The hop being dialled a second time with its tools stripped.
  let comeBackKey: string | null = null;
  // Error rows reported to the cloud by hop failures.
  let failureRows = 0;

  let lastError: string | null = null;
  let firstTerminalResponse: Response | null = null;
  const hopTrail: THopTrailEntry[] = [];
  // Trail entries of hops that failed only because this device is signed out
  // of the subscription. A walk whose whole trail is these answers 403, not a
  // retryable 502 (#640).
  const signedOutEntries = new Set<THopTrailEntry>();
  // Trail entries of hops the cooldown gate skipped. The mark doesn't say the
  // device is signed out (an upstream 401 sets `auth` too), so they count only
  // if the recovery pass's own status read then sees that.
  const cooldownSkipEntries = new Set<THopTrailEntry>();
  const attempted: string[] = [];
  let contextDemotionTarget: string | null = null;
  const sampleQuotaUsage = (
    provider: string,
    accountHash: string | null | undefined,
  ): void => {
    const delegate = getDelegate(provider);
    if (delegate === null) return;
    sampleUsageAfterRequest(
      provider,
      () => delegate.usage(),
      accountHash ?? undefined,
    );
  };
  const reportHopFailure = (
    hop: THop,
    reason: string,
    status?: number,
    cooldownReason?: TCooldownReason,
    fleetOutcome?: TFleetOutcome | null,
  ): void => {
    failureRows += 1;
    report(
      {
        model: hop.modelId,
        provider: hop.provider,
        status: status === undefined ? "error" : statusFor(status),
        ...ZERO_TOKENS,
        latency_ms: Date.now() - args.startedAt,
        endpoint: args.endpoint,
        error: reason,
        ...(fleetOutcome === null || fleetOutcome === undefined
          ? {}
          : { fleet_outcome: fleetOutcome }),
        ...(cooldownReason !== undefined && siblingAccountsRemaining === 0
          ? { cooldown_reason: cooldownReason }
          : {}),
      },
      args.originParam,
      // Ambient account map — multi-account dials run inside `runWithAccount`,
      // so this is the dialled slot's hash (null/absent for single-account).
      accountHashByProvider.get(hop.provider) ?? undefined,
      { sent: true, usage: null, definiteProviderError: false },
    );
    // Another local account of this provider can still serve the model: the
    // failure cooled only this account, so the plan stays valid.
    if (siblingAccountsRemaining > 0) return;
    // A hop that failed is about to cool on the cloud (daemon-record →
    // publishCooldownMark). Drop the signed-plan cache so the next request
    // re-resolves a plan that skips the cooled model instead of replaying
    // the same rate-limited leader for the rest of the 45s TTL.
    clearPlanCache();
  };
  // The fleet's miss for the hop being served right now. Scoped to one
  // serve call (see `scopedFleetMiss`) so it never reaches a later hop or a
  // later serve of the same hop.
  let fleetMissOfHop: { readonly hop: THop; readonly miss: TFleetMiss } | null =
    null;
  const fleetMissFor = (hop: THop): TFleetMiss | null =>
    fleetMissOfHop !== null && fleetMissOfHop.hop === hop
      ? fleetMissOfHop.miss
      : null;
  const scopedFleetMiss =
    <TArgs extends unknown[], TResult>(
      serve: (...args: TArgs) => Promise<TResult>,
    ): ((...args: TArgs) => Promise<TResult>) =>
    async (...args: TArgs): Promise<TResult> => {
      const outer = fleetMissOfHop;
      try {
        return await serve(...args);
      } finally {
        fleetMissOfHop = outer;
      }
    };
  const addHopFailure = (
    hop: THop,
    reason: string,
    status?: number,
    cooldownReason?: TCooldownReason,
    recoverAtMs?: number,
    fleetOutcome?: TFleetOutcome | null,
  ): void => {
    // A failure of the hop whose fleet attempt just missed carries that miss.
    const miss = fleetOutcome === undefined ? fleetMissFor(hop) : null;
    if (miss !== null && miss.outcome !== null) {
      fleetOutcome = miss.outcome;
      if (miss.missReason !== null && !reason.includes(miss.missReason))
        reason = withFleetMiss(reason, miss);
    }
    hopTrail.push({
      modelId: hop.modelId,
      provider: hop.provider,
      reason,
      ...(status !== undefined ? { status } : {}),
    });
    // Cool the hop on THIS box too — the cloud mark is best-effort and
    // cross-process, so without a local table an exhausted account is
    // re-dialled on every subsequent request (see hop-cooldown.ts). Stamp the
    // walk's session key + the vendor recover floor as provenance so a recovery
    // pass can tell whose mark this is and whether it's provably doomed.
    if (
      cooldownReason !== undefined &&
      cooldownPolicyFor(cooldownReason).action === "cool_and_advance"
    ) {
      // Marks the cooldown and, on `quota_exhausted`, samples the account's
      // usage at once (shared with the media walkers).
      const changed = noteAccountFailure(hop, cooldownReason, {
        accountHash: accountHashByProvider.get(hop.provider),
        sessionKey: walkSessionKey,
        ...(recoverAtMs !== undefined ? { recoverAtMs } : {}),
      });
      // A NEW/changed `auth` mark on a subscription hop: push status now so
      // the dashboard overlay does not wait for the 15s watcher. Repeated
      // identical marks (in-place retry) do not re-arm. Never refresh.
      // (`noteAccountFailure` already invalidated and pushed status.)
      if (changed && cooldownReason === "auth" && isOAuthSlug(hop.provider)) {
        args.onAuthCooldownStatusPush?.();
      }
    }
    reportHopFailure(hop, reason, status, cooldownReason, fleetOutcome);
  };
  // Did this walk's status read definitely see every given account signed out?
  // A probe that timed out or failed is not a logout, and never counts.
  const isSignedOutHere = (
    provider: string,
    accounts: readonly number[],
  ): boolean =>
    accounts.every((index) =>
      runWithAccount(
        index,
        () => connectedByProvider.get(provider)?.signedOut === true,
      ),
    );
  /** Every account's mark is an `auth` one, and a status read (once per walk)
   *  says this device has no login for the hop. */
  const isCooledBySignOut = async (
    hop: THop,
    accounts: readonly number[],
  ): Promise<boolean> => {
    if (
      !isOAuthSlug(hop.provider) ||
      !accounts.every(
        (index) =>
          runWithAccount(index, () =>
            peekHopCooldown(hop.provider, hop.modelId),
          )?.reason === "auth",
      )
    ) {
      return false;
    }
    await Promise.all(
      accounts.map((index) =>
        runWithAccount(index, () =>
          ensureLocalSubscription(
            hop.provider,
            connectedByProvider,
            accountHashByProvider,
          ),
        ),
      ),
    );
    return isSignedOutHere(hop.provider, accounts);
  };
  // No local login and no fleet answer: where both auth gates (single- and
  // multi-account) land. Only a definite signed-out read with no other device
  // serving the provider is user-actionable (#640); a failed probe or a failed
  // peer may recover, so it stays an ordinary, uncooled, retryable failure.
  //
  // A signed-out miss cools the hop for `auth` on every account and writes one
  // ledger row per cooldown window: a retry while every account is already
  // under a hard mark adds a trail entry, not a `requests` row. Marked
  // directly, not through `noteAccountFailure`: the status read already says
  // signed out, so no status re-probe or push.
  const noteAuthGateMiss = (
    hop: THop,
    reason: string,
    fleetOutcome: TFleetOutcome | null,
  ): void => {
    const accounts = subscriptionAccounts(hop.provider);
    if (
      fleetOutcome === "peers_failed" ||
      !isSignedOutHere(hop.provider, accounts)
    ) {
      addHopFailure(hop, reason, undefined, undefined, undefined, fleetOutcome);
      return;
    }
    const entry: THopTrailEntry = {
      modelId: hop.modelId,
      provider: hop.provider,
      reason,
    };
    hopTrail.push(entry);
    signedOutEntries.add(entry);
    const alreadyCooled = accounts.every((index) => {
      const mark = runWithAccount(index, () =>
        peekHopCooldown(hop.provider, hop.modelId),
      );
      return mark !== undefined && !TRANSIENT_COOLDOWN_REASONS.has(mark.reason);
    });
    if (alreadyCooled) return;
    for (const index of accounts) {
      runWithAccount(index, () =>
        markHopCooldown(hop.provider, hop.modelId, "auth", walkSessionKey),
      );
    }
    reportHopFailure(hop, reason, undefined, "auth", fleetOutcome);
  };
  // A quota skip trails the hop with the fleet's miss, if any. It is not a
  // failure: no cloud row, no `failureRows`, no plan-cache bust.
  const noteQuotaSkip = (hop: THop, localReason: string): string => {
    const miss = fleetMissFor(hop);
    const reason =
      miss !== null && miss.outcome !== null
        ? withFleetMiss(localReason, miss)
        : localReason;
    hopTrail.push({ modelId: hop.modelId, provider: hop.provider, reason });
    return reason;
  };
  // `winner` is the hop that produced a SUCCESS response: it is reported as
  // `x-openllm-resolved-model: <provider>/<model>` + the fallback count, the
  // same observability headers the cloud sets. A forwarded cloud hop already
  // carries the cloud's own (more precise) value, which is kept.
  const withHopTrailHeaders = (resp: Response, winner?: THop): Response => {
    const won = winner !== undefined && resp.status < 400;
    if (attempted.length === 0 && hopTrail.length === 0 && !won) return resp;
    const headers = passthroughHeaders(resp);
    if (attempted.length > 0) {
      const remoteChain = headers.get(OPENLLM_CHAIN_HEADER);
      headers.set(
        OPENLLM_CHAIN_HEADER,
        [attempted.join(","), remoteChain].filter(Boolean).join(","),
      );
    }
    if (hopTrail.length > 0) {
      const remoteFailures = headers.get("x-openllm-hop-failures");
      headers.set(
        "x-openllm-hop-failures",
        [formatHopFailuresHeader(hopTrail), remoteFailures]
          .filter(Boolean)
          .join(";"),
      );
    }
    if (won) {
      const stripped = strippedByHop.get(hopKeyOf(winner));
      if (stripped !== undefined && stripped.length > 0) {
        headers.set(STRIPPED_TOOLS_HEADER, stripped.join(","));
      }
      if (conversation !== null) {
        conversationAffinity.set(
          affinitySlot.hop(conversation),
          winner.modelId,
        );
      }
      if (!headers.has("x-openllm-resolved-model")) {
        headers.set(
          "x-openllm-resolved-model",
          `${winner.provider}/${winner.providerModelId}`,
        );
      }
      if (attempted.length > 1) {
        headers.set(
          "x-openllm-attempted-fallbacks",
          String(attempted.length - 1),
        );
      }
    }
    return new Response(resp.body, { status: resp.status, headers });
  };
  // Commit a subscription hop's terminal Response. A SUCCESS (HTTP < 400) proves
  // the hop is healthy right now, so drop any stale cooldown sign IMMEDIATELY:
  // sibling walks and the next request then skip the whole exhaust-then-recover
  // detour instead of re-earning quota for the full TTL. A committed ERROR
  // Response (4xx/5xx) is not proof of health and never clears; nor does
  // HOP_CONTINUE (no committed response). The final-hop success path flows
  // through here too, so a final hop dialled while cooled also clears.
  //
  // The clear fires ONLY on a LOCALLY-served 2xx. A fleet-tunnel 2xx is served
  // by a REMOTE peer using a DIFFERENT subscription account, so it proves
  // nothing about THIS box's account — clearing on it could erase a live
  // `quota_exhausted` backstop and let concurrent siblings re-storm the still-
  // exhausted local account during the usage-sample lag. The clear stays GLOBAL
  // (it benefits all local consumers); only the trigger narrows to local serves.
  const commitSubscriptionServe = (hop: THop, served: THopServed): Response => {
    if (served.servedLocally && served.response.status < 400) {
      runWithAccount(served.accountIndex ?? DEFAULT_ACCOUNT_INDEX, () =>
        clearHopCooldown(hop.provider, hop.modelId),
      );
    }
    return withHopTrailHeaders(served.response, hop);
  };
  // ── Multi-account expansion (docs/plan/multi-account-subscriptions.md §6) ─
  // A subscription hop names a provider, not an account: on this device it
  // expands into the provider's roster. Signed-in, non-cooling accounts are
  // ranked (pinned → least remaining quota → unknown by index) and dialled in
  // order; an account switch happens only between attempts, never mid-stream
  // (in-place retries stay inside `serveSubscriptionHop`'s ambient account).
  // A single-account provider takes the original path unchanged.
  const subscriptionAccounts = (provider: string): readonly number[] =>
    isOAuthSlug(provider) ? accountIndexes(provider) : [DEFAULT_ACCOUNT_INDEX];
  const serveSubscriptionAccountsBody = async (
    hop: THop,
    finalHop: boolean,
    opts: { readonly forceContextAttempt: boolean },
  ): Promise<THopServed | THopContinue | THopKindDecline> => {
    const plan = await planSubscriptionAccounts(hop, {
      connectedByProvider,
      accountHashByProvider,
    });
    if (plan === null) {
      return serveSubscriptionHop(hop, finalHop, { ...opts, retryAttempt: 0 });
    }
    const { signedIn, fallbackIndex } = plan;
    let order: readonly number[] = plan.ranked;

    // Never-drop-all: on the FINAL hop, when every signed-in account is
    // cooled or exhausted, still dial the least-bad one for a real error
    // (pinned → most remaining trusted quota → lowest index).
    if (order.length === 0 && signedIn.length > 0) {
      // Every local account is exhausted or cooling. Another device of this
      // user may hold a different account with quota — ask it before dialling
      // a dead account here (or advancing the plan).
      if (isFleetTarget(hop))
        return {
          response: fleetDecline(
            hop.provider,
            signedIn.every((account) => account.cooling)
              ? "cooling"
              : "no_quota",
          ),
          servedLocally: false,
        };
      const tunneled = await tryFleetTunnel(hop, args, hopTrail);
      if (tunneled instanceof Response) {
        return { response: tunneled, servedLocally: false };
      }
      fleetMissOfHop = { hop, miss: tunneled };
    }
    if (order.length === 0 && finalHop && fallbackIndex !== undefined) {
      order = [fallbackIndex];
    }
    // Stay on the account that served this conversation while it is still
    // eligible; quota ranking only decides for a new conversation.
    const accountSlot =
      conversation === null
        ? null
        : affinitySlot.account(conversation, hop.provider);
    const rememberedAccount =
      accountSlot === null ? undefined : conversationAffinity.get(accountSlot);
    order = [
      ...preferRemembered(
        order,
        (index) => String(index) === rememberedAccount,
      ),
    ];
    for (let i = 0; i < order.length; i += 1) {
      const index = order[i] ?? DEFAULT_ACCOUNT_INDEX;
      siblingAccountsRemaining = order.length - 1 - i;
      try {
        const served = await runWithAccount(index, () =>
          serveSubscriptionHop(
            hop,
            finalHop && siblingAccountsRemaining === 0,
            {
              ...opts,
              retryAttempt: 0,
              fleetFallback: false,
            },
          ),
        );
        // A kind decline is decided before any account is dialled: no sibling
        // account or fleet peer would answer it differently.
        if (served === HOP_KIND_DECLINE) return HOP_KIND_DECLINE;
        if (served !== HOP_CONTINUE) {
          if (
            accountSlot !== null &&
            served.servedLocally &&
            served.response.status < 400
          ) {
            conversationAffinity.set(accountSlot, String(index));
          }
          return { ...served, accountIndex: index };
        }
      } finally {
        siblingAccountsRemaining = 0;
      }
      if (args.req.signal.aborted) return HOP_CONTINUE;
      // Context overflow is model-level; a sibling account cannot fix it.
      if (contextDemotionTarget !== null) return HOP_CONTINUE;
    }
    if (order.length === 0 && signedIn.length > 0) {
      lastError = noteQuotaSkip(
        hop,
        `${hop.provider}: no signed-in account with quota on this device`,
      );
    }
    // Same contract as the single-account auth gate: only a box with NO
    // signed-in account hands the hop to a fleet peer. A signed-in account
    // that failed (or is cooling/exhausted) advances the plan instead.
    if (signedIn.length > 0) return HOP_CONTINUE;
    lastError = `${hop.provider} not signed in on this device`;
    if (isFleetTarget(hop))
      return {
        response: fleetDecline(hop.provider, "not_signed_in"),
        servedLocally: false,
      };
    const tunneled = await tryFleetTunnel(hop, args, hopTrail);
    if (tunneled instanceof Response)
      return { response: tunneled, servedLocally: false };
    lastError = withFleetMiss(lastError, tunneled);
    noteAuthGateMiss(hop, lastError, tunneled.outcome);
    return HOP_CONTINUE;
  };
  const serveSubscriptionAccounts: typeof serveSubscriptionAccountsBody =
    scopedFleetMiss(serveSubscriptionAccountsBody);
  // Context skips preserve priority without permanently excluding a model:
  // once ordinary candidates are exhausted, retry the skipped candidates once
  // in original order with the heuristic bypassed. The final forced candidate
  // returns its authentic provider result, so failed retries cannot loop.
  const queue: Array<{
    readonly hop: THop;
    readonly forceContextAttempt: boolean;
  }> = (() => {
    // The hop that served this conversation last leads while it is still in
    // the plan, so a fallback that took over keeps the conversation.
    const remembered =
      conversation === null
        ? undefined
        : conversationAffinity.get(affinitySlot.hop(conversation));
    return preferRemembered(hops, (hop) => hop.modelId === remembered).map(
      (hop) => ({ hop, forceContextAttempt: false }),
    );
  })();
  const contextSkipped: THop[] = [];
  // Subscription hops the pass-1 cooldown gate skipped — candidates for the
  // post-loop recovery pass (a transient cooldown may be advisory).
  const cooldownSkipped: THop[] = [];
  // Hop identities (`provider|modelId`) THIS walk actually DIALLED in pass 1.
  // The authoritative at-most-once guard for the recovery pass: a concurrent
  // sibling can overwrite a cooldown entry's `setterSessionKey` (last-writer-
  // wins), so when the same model appears at two chain positions the setter
  // check alone can let recovery re-dial a hop pass 1 already tried. This set
  // is walk-local and immune to sibling writes.
  const dialedHops = new Set<string>();
  // Vendor Retry-After floors of cooldown-skipped hops, per account.
  const skippedRecoverAt = new Map<string, number>();
  // A failed final-hop answer held back for the recovery pass.
  let heldFinal: { readonly hop: THop; readonly served: THopServed } | null =
    null;
  // A later hop's terminal non-ok answer held while a kind-decline come-back is
  // pending: the declining hop may still serve with the kind stripped, and this
  // answer is returned only when that come-back also fails.
  let heldLaterTerminal: {
    readonly hop: THop;
    readonly response: Response;
  } | null = null;
  let requeuedSkipped = false;
  const preserveTerminalResponse = (
    response: Response | undefined,
    forceContextAttempt: boolean,
  ): void => {
    if (
      firstTerminalResponse === null &&
      response !== undefined &&
      !forceContextAttempt &&
      !requeuedSkipped &&
      contextSkipped.length > 0
    ) {
      firstTerminalResponse = response;
    }
  };
  // The per-subscription-hop serve body, extracted verbatim so the post-loop
  // recovery pass can re-dial a cooling hop directly, after the caller loop's
  // cooldown gate has already decided eligibility. Cooldown gating is owned by
  // the caller loop (pass 1's gate + the recovery pass's advisory bypass), NOT
  // this helper. Returns a committed raw Response (the caller wraps it with
  // `withHopTrailHeaders`) or {@link HOP_CONTINUE} meaning "keep walking" (the
  // extracted stand-in for a `continue`).
  const serveSubscriptionHopBody = async (
    hop: THop,
    finalHop: boolean,
    opts: {
      readonly forceContextAttempt: boolean;
      readonly retryAttempt: number;
      /** False while the account loop owns the fleet fallback. */
      readonly fleetFallback?: boolean;
    },
  ): Promise<THopServed | THopContinue | THopKindDecline> => {
    const { forceContextAttempt, retryAttempt } = opts;
    // ── Local auth gate (every subscription provider) ─────────────────
    // Install ≠ signed-in. status().status === "connected" is the same signal the cloud
    // uses for fleet_subscriptions. Without a local login, skip every local
    // transport (bridge spawn / handrolled credential) and go straight to
    // fleet — a doomed ACP handshake ("Invalid params") or credential throw
    // is not a hop resolution strategy.
    const localAuth = await ensureLocalSubscription(
      hop.provider,
      connectedByProvider,
      accountHashByProvider,
    );
    if (!localAuth.connected) {
      lastError = localAuth.detail
        ? `${localAuth.detail} (on this device)`
        : `${hop.provider} not signed in on this device`;
      if (opts.fleetFallback === false) return HOP_CONTINUE;
      if (isFleetTarget(hop))
        return {
          response: fleetDecline(hop.provider, "not_signed_in"),
          servedLocally: false,
        };
      const tunneled = await tryFleetTunnel(hop, args, hopTrail);
      if (tunneled instanceof Response) {
        return { response: tunneled, servedLocally: false };
      }
      lastError = withFleetMiss(lastError, tunneled);
      noteAuthGateMiss(hop, lastError, tunneled.outcome);
      return HOP_CONTINUE;
    }

    let gateSnapshot = await usageForActiveAccount(
      hop.provider,
      accountHashByProvider,
      connectedByProvider,
    );
    const gateMeter = lookupCatalogEntry(hop.modelId)?.subscription_meter;
    // Figures whose last refresh failed only because the stored token had
    // expired are unverified: never skip a hop on them without first healing
    // (renew + re-read) on this request's demand.
    if (
      usageCredentialStale(gateSnapshot) &&
      quotaGateDecision({
        snapshot: gateSnapshot,
        meter: gateMeter,
        finalHop: false,
        staleCapMs: GATE_STALE_CAP_MS,
        now: Date.now(),
      }).kind === "skip"
    ) {
      const healed = await healUsageForActiveAccount(
        hop.provider,
        accountHashByProvider,
      );
      // Still unverified (heal timed out, backing off, or failed): dial
      // anyway — the dispatch renews the token itself, and a real
      // exhaustion fails fast and cools the hop like any other.
      gateSnapshot = unverifiedAsUnknown(healed ?? gateSnapshot);
    }
    const gateNow = Date.now();
    // This device's only account is exhausted or cooling: another device of
    // this user may hold a different account with quota — ask it before
    // dialling a dead account (the final hop) or advancing the plan. The
    // multi-account loop owns this decision itself (`fleetFallback: false`).
    if (
      opts.fleetFallback !== false &&
      (isHopCoolingDown(hop.provider, hop.modelId, gateNow) ||
        quotaGateDecision({
          snapshot: gateSnapshot,
          meter: gateMeter,
          finalHop: false,
          staleCapMs: GATE_STALE_CAP_MS,
          now: gateNow,
        }).kind === "skip")
    ) {
      if (isFleetTarget(hop))
        return {
          response: fleetDecline(
            hop.provider,
            isHopCoolingDown(hop.provider, hop.modelId, gateNow)
              ? "cooling"
              : "no_quota",
          ),
          servedLocally: false,
        };
      const tunneled = await tryFleetTunnel(hop, args, hopTrail);
      if (tunneled instanceof Response) {
        return { response: tunneled, servedLocally: false };
      }
      fleetMissOfHop = { hop, miss: tunneled };
    }
    const decision = quotaGateDecision({
      snapshot: gateSnapshot,
      meter: gateMeter,
      finalHop,
      staleCapMs: GATE_STALE_CAP_MS,
      now: gateNow,
    });
    if (decision.kind === "skip") {
      lastError = noteQuotaSkip(hop, decision.reason);
      // Quota skip advances to the next hop in THIS walk — the signed plan
      // is still valid for the burst. Busting the cache here forced a WAN
      // re-fetch on every subsequent request in the same interactive burst.
      return HOP_CONTINUE;
    }

    // Resolve the outer transport and concrete variant together: a global
    // handrolled preference must not leak into a bridge-only provider's native
    // dispatch after its outer selector has fallen back to the provider default.
    const { methods, executionSelection, selectionOrigin, toolVerdicts } =
      resolveHopExecution({
        provider: hop.provider,
        executionPreference: requestedExecutionSelection,
        executionOverrides: executionSelectionOverrides,
        originator: { isClaudeCode: claudeCodeOriginator },
        kinds: declaredToolKinds,
        wire: toolWire,
      });
    // ── Shared tool decision ───────────────────────────────────────────
    // After the auth, quota and cooling gates and before anything is sent:
    // can this route run every declared kind? Capability never errors: a
    // default route declines to a later hop that maps the kind, else strips
    // it and serves; only an explicit selection refuses.
    let hopArgs = args;
    // The hosted kinds this hop serves: what the route runs of what the request
    // declares. The native runtime enables its vendor switches from it.
    const servedKinds: ReadonlyArray<Exclude<TToolHitKind, "unknown">> =
      toolVerdicts === undefined
        ? []
        : mergeToolCapabilities(Object.values(toolVerdicts)).served.filter(
            (kind): kind is Exclude<TToolHitKind, "unknown"> =>
              kind !== "unknown",
          );
    if (
      toolVerdicts !== undefined &&
      declaredToolKinds.length > 0 &&
      methods.length > 0
    ) {
      const decision = decideHopTools({
        capability: mergeToolCapabilities(Object.values(toolVerdicts)),
        origin: selectionOrigin ?? "default",
        laterHopMaps: (kind) =>
          queue.slice(queueIndex).some((later) => hopMapsKind(later.hop, kind)),
        comeBack: comeBackKey === hopKeyOf(hop),
        strippable: strippableKinds,
      });
      if (decision.action === "decline") {
        const note = `${hop.modelId} declined ${decision.kinds.join(",")}: a later hop maps it`;
        if (!kindDeclines.some((entry) => entry.hop === hop)) {
          kindDeclines.push({ hop, note });
        }
        return HOP_KIND_DECLINE;
      }
      if (decision.action === "refuse") {
        const reason = `${TOOL_UNSUPPORTED_CODE}: ${hop.modelId} cannot run ${decision.kinds.join(",")}`;
        lastError = reason;
        toolRefusals.push(reason);
        hopTrail.push({ modelId: hop.modelId, provider: hop.provider, reason });
        return HOP_CONTINUE;
      }
      if (decision.strip.length > 0) {
        const stripped = stripToolKinds(toolWire, args.rawBody, decision.strip);
        if (stripped.stripped.length > 0) {
          strippedByHop.set(hopKeyOf(hop), stripped.stripped);
          hopArgs = {
            ...args,
            rawBody: stripped.body,
            rawBytes: new TextEncoder().encode(JSON.stringify(stripped.body))
              .buffer as ArrayBuffer,
          };
        }
      }
    }
    // `store: true` is dropped on every hop this daemon serves itself (a
    // subscription route never keeps a stored response, whatever the key
    // holds): the field is omitted, never refused, so no backend is newly sent
    // it. Local-key and local-server hops are normalised the same way where
    // they are served above. An API-key hop is forwarded to the cloud, which
    // normalises it against the key's own permission.
    if (toolDecoding.wantsStore) {
      const normalised = forceStoreOff(hopArgs.rawBody, { omit: true });
      if (normalised.rewritten) {
        hopArgs = {
          ...hopArgs,
          rawBody: normalised.body,
          rawBytes: new TextEncoder().encode(JSON.stringify(normalised.body))
            .buffer as ArrayBuffer,
        };
      }
    }
    const wire = UPSTREAM_WIRE[hop.provider];
    const hasHandrolledFallback =
      methods.includes("handrolled") && wire !== undefined;
    let nativeDecline: string | null = null;
    let nativeCooldownReason: TCooldownReason | undefined;
    let nativeRecoverAtMs: number | undefined;
    let handrolledRetry: THopRetry | null = null;

    if (methods.includes("native") && isNativeRuntimeProvider(hop.provider)) {
      // Official vendor runtime for the hop's concrete selection (variant +
      // capture). Pre-commit declines fall through to handrolled when
      // `methods` still allows it; otherwise fleet.
      const serveNative = args.tryServeNativeRuntime ?? tryServeNativeRuntime;
      beginHeldAttempt();
      const native = await serveNative({
        provider: hop.provider,
        providerModelId: hop.providerModelId,
        surface: args.surface,
        rawBody: hopArgs.rawBody,
        canonical: applyModelSettings(
          // A Fusion ceiling or a stripped kind changed this hop's body:
          // re-read it.
          hopArgs.rawBody === baseArgs.rawBody
            ? canonical
            : canonicalFromInbound(args.surface, hopArgs.rawBody),
          hop.modelSettings,
        ),
        wantsStream:
          (hopArgs.rawBody as { stream?: unknown } | null)?.stream === true,
        // TODO(docs/audit/2026-08-30-claude-code-bridge-failures.md §4 B1):
        // route a valid token to its owner daemon before this per-request fleet
        // fallback. Until a durable owner registry exists, validation below gives
        // a precise wrong-owner/epoch decline rather than a misleading map miss.
        continuationToken: args.req.headers.get(TOOL_SESSION_HEADER),
        executionSelection,
        servedKinds,
        scopes: args.toolScopes ?? PUBLIC_TOOL_SCOPES,
        stripSubagentIsolation: hop.stripSubagentIsolation,
        signal: args.req.signal,
        record: (tokens, status, attempt) =>
          report(
            {
              model: hop.modelId,
              provider: hop.provider,
              status,
              latency_ms: Date.now() - args.startedAt,
              endpoint: args.endpoint,
              ...tokens,
            },
            args.originParam,
            accountHashByProvider.get(hop.provider) ?? undefined,
            attempt ?? {
              sent: true,
              usage: null,
              definiteProviderError: false,
            },
          ),
      });
      if (native instanceof Response) {
        if (!native.ok) {
          const raw = await native
            .clone()
            .text()
            .catch(() => "");
          const cls = classifyRawResponse(
            native.status,
            raw,
            "openai",
            args.req.signal.aborted,
            hop.provider,
          );
          if (cls.kind === "transient" && cls.reason === "context_overflow") {
            if (!shouldDemoteOnContextOverflow(contextOverflowStrategy)) {
              return {
                response: tagContextOverflowHop(native, hop),
                servedLocally: true,
              };
            }
            const requiredTokens =
              contextOverflowRequiredTokens(raw) ?? baseEstimate;
            const nextModel = nextLargerContextModel(
              hops.map((candidate) => candidate.modelId),
              hop.modelId,
              requiredTokens,
              (modelId) =>
                lookupCatalogEntry(modelId)?.input_token_limit ?? null,
              raw,
            );
            if (nextModel !== null && !args.req.signal.aborted) {
              contextDemotionTarget = nextModel;
              return HOP_CONTINUE;
            }
          }
          if (args.req.signal.aborted) {
            return {
              response: errorJson(499, "client aborted request"),
              servedLocally: true,
            };
          }
          if (cls.kind === "abort") {
            return {
              response: errorJson(499, "client aborted request"),
              servedLocally: true,
            };
          }
          const policy = cooldownPolicyFor(cls.reason);
          const shouldRetryInPlace =
            policy.action === "retry_in_place" ||
            (finalHop && cls.reason === "rate_limit");
          if (shouldRetryInPlace && retryAttempt === 0) {
            await abortableDelay(
              retryAfterDelayMs(native, hopRetryDelayMs, hopRetryAfterCapMs),
              args.req.signal,
            );
            if (args.req.signal.aborted) {
              return {
                response: errorJson(499, "client aborted request"),
                servedLocally: true,
              };
            }
            return serveSubscriptionHop(hop, finalHop, {
              forceContextAttempt,
              retryAttempt: 1,
              fleetFallback: opts.fleetFallback,
            });
          }
          const reason = `native hop ${hop.modelId} returned ${native.status}`;
          addHopFailure(hop, reason, native.status, cls.reason);
          if (policy.action === "surface") {
            return { response: native, servedLocally: true };
          }
          if (!finalHop) return HOP_CONTINUE;
        }
        if (
          native.status === 408 ||
          native.status === 429 ||
          native.status >= 500
        ) {
          clearPlanCache();
        }
        return { response: native, servedLocally: true };
      }
      nativeDecline = `native hop ${hop.modelId} declined: ${native.declined}`;
      nativeCooldownReason = native.cooldownReason;
      nativeRecoverAtMs = native.recoverAtMs;
      // Capture already owned (or may have owned) the upstream send — never
      // handroll, fleet, or advance to another provider for the same turn.
      const captureOwnership = native.captureOwnership;
      if (captureOwnership === "accepted" || captureOwnership === "uncertain") {
        if (args.req.signal.aborted) {
          return {
            response: errorJson(499, "client aborted request"),
            servedLocally: true,
          };
        }
        addHopFailure(
          hop,
          nativeDecline,
          undefined,
          nativeCooldownReason,
          nativeRecoverAtMs,
        );
        lastError = nativeDecline;
        return {
          response: errorJson(
            502,
            captureOwnership === "uncertain"
              ? `${nativeDecline} (capture send may have reached upstream; not retried)`
              : nativeDecline,
          ),
          servedLocally: true,
          captureOwned: true,
        };
      }
      // An upstream auth or rate refusal applies to this account, not just
      // the native transport. Manual uses the same CLI credential and upstream,
      // so cool and advance rather than immediately sending it again.
      if (
        captureOwnership === "none" &&
        (nativeCooldownReason === "auth" ||
          nativeCooldownReason === "rate_limit")
      ) {
        if (args.req.signal.aborted) {
          return {
            response: errorJson(499, "client aborted request"),
            servedLocally: true,
          };
        }
        lastError = nativeDecline;
        addHopFailure(
          hop,
          nativeDecline,
          undefined,
          nativeCooldownReason,
          nativeRecoverAtMs,
        );
        return HOP_CONTINUE;
      }
      if (hasHandrolledFallback) {
        nativeDecline += " — served by the manual transport";
      }
      lastError = nativeDecline;
    }

    if (hasHandrolledFallback && wire !== undefined) {
      // Manual subscription transport — sole path for kimi/grok; fallback
      // for bridge declines on claude_code + chatgpt when policy allows.
      const served = await serveSubscription(
        hop,
        wire,
        hopArgs,
        finalHop,
        sampleQuotaUsage,
        walkSessionKey,
      );
      if (!isHopRetry(served)) {
        if (
          forceContextAttempt &&
          !served.ok &&
          firstTerminalResponse !== null
        ) {
          return { response: firstTerminalResponse, servedLocally: true };
        }
        // Final-hop handrolled overflow returns a Response, not hopRetry, so
        // tag it here or compact-in-place cannot find the overflowing hop.
        return {
          // Only a CONFIRMED overflow is tagged: an ordinary 4xx must stay
          // holdable for a pending kind-decline come-back.
          response:
            !served.ok &&
            !shouldDemoteOnContextOverflow(contextOverflowStrategy) &&
            (await isContextOverflowResponse(served))
              ? tagContextOverflowHop(served, hop)
              : served,
          servedLocally: true,
        };
      }
      handrolledRetry = served;
      lastError = `subscription hop ${hop.modelId} failed pre-stream: ${served.reason}`;
      preserveTerminalResponse(served.upstreamResponse, forceContextAttempt);
    }

    // Once local authentication is confirmed, this daemon owns the outcome.
    // A bridge decline or handrolled failure follows the local retry/cooldown/
    // plan policy below; another account on a fleet peer must not mask it.
    // Generic fleet fallback is reserved for the auth-unavailable gate above.
    if (handrolledRetry !== null) {
      if (handrolledRetry.cooldownReason === "context_overflow") {
        if (!shouldDemoteOnContextOverflow(contextOverflowStrategy)) {
          if (handrolledRetry.upstreamResponse !== undefined) {
            return {
              response: tagContextOverflowHop(
                handrolledRetry.upstreamResponse,
                hop,
              ),
              servedLocally: true,
            };
          }
          addHopFailure(
            hop,
            handrolledRetry.reason,
            handrolledRetry.status,
            handrolledRetry.cooldownReason,
            handrolledRetry.recoverAtMs,
          );
          return HOP_CONTINUE;
        }
        const requiredTokens =
          contextOverflowRequiredTokens(
            handrolledRetry.bodySnippet ?? handrolledRetry.reason,
          ) ?? baseEstimate;
        const nextModel = nextLargerContextModel(
          hops.map((candidate) => candidate.modelId),
          hop.modelId,
          requiredTokens,
          (modelId) => lookupCatalogEntry(modelId)?.input_token_limit ?? null,
          handrolledRetry.bodySnippet ?? handrolledRetry.reason,
        );
        if (nextModel !== null && !args.req.signal.aborted) {
          hopTrail.push({
            modelId: hop.modelId,
            provider: hop.provider,
            reason: handrolledRetry.reason,
            ...(handrolledRetry.status !== undefined
              ? { status: handrolledRetry.status }
              : {}),
          });
          contextDemotionTarget = nextModel;
          return HOP_CONTINUE;
        }
        if (handrolledRetry.upstreamResponse !== undefined) {
          return {
            response: handrolledRetry.upstreamResponse,
            servedLocally: true,
          };
        }
      }
      if (args.req.signal.aborted) {
        return {
          response: errorJson(499, "client aborted request"),
          servedLocally: true,
        };
      }
      const cooldownReason = handrolledRetry.cooldownReason;
      const policy =
        cooldownReason === undefined
          ? undefined
          : cooldownPolicyFor(cooldownReason);
      // `rate_limit` remains cooling, but a final vendor hop keeps its historical
      // bounded Retry-After retry before its authentic response is surfaced.
      const shouldRetryInPlace =
        policy?.action === "retry_in_place" ||
        (finalHop && cooldownReason === "rate_limit");
      if (shouldRetryInPlace && retryAttempt === 0) {
        const response = handrolledRetry.upstreamResponse;
        await abortableDelay(
          response === undefined
            ? hopRetryDelayMs
            : retryAfterDelayMs(response, hopRetryDelayMs, hopRetryAfterCapMs),
          args.req.signal,
        );
        if (args.req.signal.aborted) {
          return {
            response: errorJson(499, "client aborted request"),
            servedLocally: true,
          };
        }
        return serveSubscriptionHop(hop, finalHop, {
          forceContextAttempt,
          retryAttempt: 1,
          fleetFallback: opts.fleetFallback,
        });
      }
      addHopFailure(
        hop,
        handrolledRetry.reason,
        handrolledRetry.status,
        cooldownReason,
        handrolledRetry.recoverAtMs,
      );
      if (
        (finalHop || policy?.action === "surface") &&
        handrolledRetry.upstreamResponse !== undefined
      ) {
        return {
          response: handrolledRetry.upstreamResponse,
          servedLocally: true,
        };
      }
      if (policy?.action === "surface") {
        return {
          response: errorJson(
            handrolledRetry.status ?? 502,
            handrolledRetry.reason,
            cooldownReason,
          ),
          servedLocally: true,
        };
      }
      return HOP_CONTINUE;
    }

    if (args.req.signal.aborted) {
      return {
        response: errorJson(499, "client aborted request"),
        servedLocally: true,
      };
    }
    lastError =
      nativeDecline ??
      (methods.length === 0
        ? `${hop.provider} hop ${hop.modelId} has no local transport on this box`
        : (lastError ??
          `${hop.provider} hop ${hop.modelId} could not be served locally`));
    addHopFailure(
      hop,
      lastError,
      undefined,
      nativeCooldownReason,
      nativeRecoverAtMs,
    );
    return HOP_CONTINUE;
  };
  const serveSubscriptionHop: typeof serveSubscriptionHopBody = scopedFleetMiss(
    serveSubscriptionHopBody,
  );
  const forwardCloudHop = async (
    hop: THop,
    finalHop: boolean,
  ): Promise<Response | null> => {
    for (let retryAttempt = 0; retryAttempt <= 1; retryAttempt++) {
      let response: Response;
      try {
        response = await forwardToCloud(
          args.req,
          args.rawBytes,
          hop.modelId,
          args.originParam,
        );
      } catch {
        if (args.req.signal.aborted || retryAttempt === 1) return null;
        await abortableDelay(hopRetryDelayMs, args.req.signal);
        continue;
      }
      if (response.ok || args.req.signal.aborted) return response;
      const raw = await response
        .clone()
        .text()
        .catch(() => "");
      const cls = classifyRawResponse(
        response.status,
        raw,
        "openai",
        false,
        hop.provider,
      );
      if (cls.kind === "abort") return response;
      const action = cooldownPolicyFor(cls.reason).action;
      const shouldRetryInPlace =
        action === "retry_in_place" ||
        (finalHop && cls.reason === "rate_limit");
      if (!shouldRetryInPlace || retryAttempt === 1) return response;
      await abortableDelay(
        retryAfterDelayMs(response, hopRetryDelayMs, hopRetryAfterCapMs),
        args.req.signal,
      );
      if (args.req.signal.aborted) {
        return errorJson(499, "client aborted request");
      }
    }
    return null;
  };
  let queueIndex = 0;
  while (true) {
    if (queueIndex >= queue.length) {
      if (
        !requeuedSkipped &&
        contextSkipped.length > 0 &&
        !args.req.signal.aborted
      ) {
        requeuedSkipped = true;
        queue.push(
          ...contextSkipped.map((hop) => ({
            hop,
            forceContextAttempt: true,
          })),
        );
        continue;
      }
      break;
    }
    const candidate = queue[queueIndex];
    if (candidate === undefined) break;
    queueIndex += 1;
    const { hop, forceContextAttempt } = candidate;
    args = argsForHop(hop);
    attempted.push(hop.modelId);
    // A skipped ordinary candidate means the physical queue still has a
    // forced-context epilogue. Its successor must remain walkable until that
    // retry receives the tokenizer's final verdict.
    // A fleet request's hop is never final here: the consumer owns the final
    // answer, so a failure declines and lets it try its next peer.
    const finalHop =
      fleetProvider === null &&
      queueIndex === queue.length &&
      (requeuedSkipped || contextSkipped.length === 0);
    if (
      contextDemotionTarget !== null &&
      hop.modelId !== contextDemotionTarget
    ) {
      const reason = `hop ${hop.modelId} skipped: context overflow requires a larger input window`;
      lastError = reason;
      hopTrail.push({
        modelId: hop.modelId,
        provider: hop.provider,
        reason,
      });
      continue;
    }
    contextDemotionTarget = null;
    // ── Local cooldown gate, per hop ──────────────────────────────────
    // A hop that just failed with a cooling reason (quota exhausted, rate
    // limited, auth) is not dialled again from this box until its policy TTL
    // expires. Never applied to the FINAL hop (never-drop-all: the caller gets
    // the real upstream error, not a synthetic one).
    // Nor to a hop cooled only because this device is signed out of it: that
    // says nothing about the user's other devices, and one may have come
    // online since. (The status read can clear the marks of a hop that has
    // signed in again, so the cooldown is read once more after it.)
    const accounts = subscriptionAccounts(hop.provider);
    const cooling = (): boolean =>
      allAccountsCoolingDown(hop.provider, hop.modelId, accounts);
    if (
      !finalHop &&
      cooling() &&
      !(await isCooledBySignOut(hop, accounts)) &&
      cooling()
    ) {
      if (isFleetTarget(hop) && isOAuthSlug(hop.provider)) {
        return fleetDecline(hop.provider, "cooling");
      }
      lastError = `hop ${hop.modelId} skipped: cooling down after a recent failure`;
      const skipEntry: THopTrailEntry = {
        modelId: hop.modelId,
        provider: hop.provider,
        reason: lastError,
      };
      hopTrail.push(skipEntry);
      cooldownSkipEntries.add(skipEntry);
      // Record subscription hops skipped by the cooldown gate for the post-loop
      // recovery pass (API-key hops cool via the cloud — excluded). A transient
      // sibling-set cooldown may be bypassable once the authoritative usage
      // floor confirms the shared account still has quota.
      if (isOAuthSlug(hop.provider)) {
        cooldownSkipped.push(hop);
        // Keep each account's vendor Retry-After floor: the cooldown entry
        // (and the floor with it) can expire before the recovery pass runs.
        for (const index of subscriptionAccounts(hop.provider)) {
          const floor = runWithAccount(
            index,
            () => peekHopCooldown(hop.provider, hop.modelId)?.recoverAtMs,
          );
          if (floor !== undefined) {
            skippedRecoverAt.set(
              `${hop.provider}|${hop.modelId}|${index}`,
              floor,
            );
          }
        }
      }
      continue;
    }
    // ── Context gate, per hop (shared with the cloud chain —
    // `shouldSkipHopForContext`) ──────────────────────────────────────
    // Plan A already happened (the catalog served correct budgets +
    // `/responses/compact` passes through, so the client compacts
    // itself). Skip a non-final hop when the conservative routing estimate
    // exceeds its known input budget; the final hop still lets the real
    // upstream tokenizer decide, the forced-context epilogue above retries
    // skipped hops once everything else exhausts, and the pre-output peek
    // walk below is the backstop for estimate misses.
    if (
      shouldSkipHopForSize(contextOverflowStrategy) &&
      !forceContextAttempt &&
      shouldSkipHopForContext({
        estimatedTokens: baseEstimate,
        inputTokenLimit:
          lookupCatalogEntry(hop.modelId)?.input_token_limit ?? null,
        finalHop,
      })
    ) {
      lastError = `hop ${hop.modelId} skipped: ~${baseEstimate}-token request clearly exceeds its input window`;
      contextSkipped.push(hop);
      hopTrail.push({
        modelId: hop.modelId,
        provider: hop.provider,
        reason: lastError,
      });
      continue;
    }
    if (isLocalKeyProviderSlug(hop.provider)) {
      dialedHops.add(`${hop.provider}|${hop.modelId}`);
      const keyResp = await serveLocalKeyHop(
        hop,
        {
          surface: args.surface,
          rawBody: storeOmittedBody(args.rawBody, toolDecoding.wantsStore),
          req: args.req,
          startedAt: args.startedAt,
          endpoint: args.endpoint,
          originParam: args.originParam,
        },
        finalHop,
      );
      if (keyResp === null) {
        lastError = `local key hop ${hop.modelId} unavailable on this device`;
        hopTrail.push({
          modelId: hop.modelId,
          provider: hop.provider,
          reason: lastError,
        });
        continue;
      }
      return withHopTrailHeaders(keyResp, hop);
    }
    if (isLocalServerSlug(hop.provider)) {
      dialedHops.add(`${hop.provider}|${hop.modelId}`);
      const localResp = await serveLocalHop(
        hop,
        {
          surface: args.surface,
          rawBody: storeOmittedBody(args.rawBody, toolDecoding.wantsStore),
          req: args.req,
          startedAt: args.startedAt,
          endpoint: args.endpoint,
          originParam: args.originParam,
        },
        finalHop,
      );
      if (localResp === null) {
        // Local miss (model gone, port dead, or a non-final eligible upstream
        // rejection): trail + advance. Do NOT `addHopFailure` — that reports an
        // error row to the cloud and clears the plan cache, which would cool a
        // loopback server that was merely momentarily unavailable.
        lastError = `local hop ${hop.modelId} unavailable on this device`;
        hopTrail.push({
          modelId: hop.modelId,
          provider: hop.provider,
          reason: lastError,
        });
        continue;
      }
      return withHopTrailHeaders(localResp, hop);
    }
    if (isOAuthSlug(hop.provider)) {
      // Record the DIALLED identity before serving so the recovery pass can
      // never re-dial it, independent of the (sibling-overwritable) setter key.
      dialedHops.add(`${hop.provider}|${hop.modelId}`);
      const served = await serveSubscriptionAccounts(hop, finalHop, {
        forceContextAttempt,
      });
      // Declined undialled for a kind a later hop maps: walk on, no failure.
      if (served === HOP_KIND_DECLINE) continue;
      if (served === HOP_CONTINUE) {
        if (args.req.signal.aborted)
          return errorJson(499, "client aborted request");
        // The consumer asked this device for exactly this hop and its route
        // refused a kind: that is a definitive answer, not "can't serve here".
        // Declining would make the consumer report its own unrelated state
        // (e.g. "not signed in"), so the refusal itself goes back.
        if (isFleetTarget(hop) && toolRefusals.length > 0)
          return errorJson(
            400,
            toolRefusals.join("; "),
            "invalid_request_error",
            TOOL_UNSUPPORTED_CODE,
          );
        if (isFleetTarget(hop))
          return fleetDecline(hop.provider, "unavailable");
        continue;
      }
      // The final hop's vendor refused the request (a 4xx, before any output)
      // while an earlier hop was only skipped for a cooldown: hold this answer
      // and give the recovery pass its turn first; it is returned unchanged
      // when that pass finds nothing. Never held: a context overflow tagged
      // for compact-in-place (that hop is retried by compaction), and 5xx
      // answers — including the 502s for a send that may already have reached
      // upstream or failed after output began, which are never re-dispatched.
      if (
        finalHop &&
        served.servedLocally &&
        served.response.status >= 400 &&
        // < 499 on purpose: 499 is a client abort, never held.
        served.response.status < 499 &&
        !served.response.headers.has(CONTEXT_OVERFLOW_HOP_HEADER) &&
        !args.req.signal.aborted &&
        cooldownSkipped.some(
          (h) => !dialedHops.has(`${h.provider}|${h.modelId}`),
        )
      ) {
        heldFinal = { hop, served };
        break;
      }
      // A later hop's terminal refusal while a kind decline is pending: hold it
      // for the come-back (never a success, an abort, a capture-owned/uncertain
      // terminal, or anything already streaming).
      if (
        kindDeclines.length > 0 &&
        served.servedLocally &&
        served.captureOwned !== true &&
        !served.response.ok &&
        served.response.status !== 499 &&
        !served.response.headers.has(CONTEXT_OVERFLOW_HOP_HEADER) &&
        !args.req.signal.aborted
      ) {
        heldFinal = { hop, served };
        break;
      }
      return commitSubscriptionServe(hop, served);
    }
    // Team hop: dial the supplier device directly. The cloud never tunnels a
    // device-forwarded request, so forwarding would reach only API-key shares;
    // that forward stays the fallback below.
    if (isTeamHop(hop)) {
      const direct = await tryDirectTeamLeg({
        onDispatch: beginHeldAttempt,
        request: args.req,
        callerKey: args.callerKey,
        holdNonce: currentHoldNonce(),
        body: new Uint8Array(args.rawBytes),
        model: hop.modelId,
        surface: args.surface,
      });
      if (direct !== null && (direct.ok || finalHop)) {
        if (currentHoldNonce() !== null && direct.ok && direct.body !== null) {
          const body = observeTeamResponseStream(
            direct.body,
            direct.headers
              .get("content-type")
              ?.includes("text/event-stream") === true,
            args.surface === "messages" ? "anthropic" : "openai",
            (tokens) => {
              report(
                {
                  model: hop.modelId,
                  provider: hop.provider,
                  status: "success",
                  tokens_in: tokens?.in ?? 0,
                  tokens_out: tokens?.out ?? 0,
                  latency_ms: Date.now() - args.startedAt,
                  endpoint: args.endpoint,
                },
                args.originParam,
                undefined,
                { sent: true, usage: tokens, definiteProviderError: false },
              );
            },
          );
          return withHopTrailHeaders(
            new Response(body, {
              status: direct.status,
              statusText: direct.statusText,
              headers: direct.headers,
            }),
            hop,
          );
        }
        return withHopTrailHeaders(direct, hop);
      }
    }
    // API-key hop: forward to the cloud pinned to this concrete model.
    const forwarded = await forwardCloudHop(hop, finalHop);
    if (forwarded === null) {
      lastError = `forward of ${hop.modelId} to cloud failed`;
      // Client hung up while the cloud fetch was in flight. Terminal but NOT
      // an upstream fault: `addHopFailure` would report status "error" and the
      // cloud record handler would cool the model as `upstream_rejection`.
      if (args.req.signal.aborted) {
        return withHopTrailHeaders(errorJson(499, "client aborted request"));
      }
      addHopFailure(hop, lastError);
      continue;
    }
    const resp = forwarded;
    if (!resp.ok) {
      const raw = await resp
        .clone()
        .text()
        .catch(() => "");
      // Forwarded cloud responses are normalized to the shared envelope;
      // provider format only affects reason tagging, never walk eligibility.
      const cls = classifyRawResponse(
        resp.status,
        raw,
        "openai",
        args.req.signal.aborted,
        hop.provider,
      );
      if (
        cls.kind === "transient" &&
        cls.reason === "context_overflow" &&
        !shouldDemoteOnContextOverflow(contextOverflowStrategy)
      ) {
        return tagContextOverflowHop(
          new Response(resp.body, {
            status: resp.status,
            headers: passthroughHeaders(resp),
          }),
          hop,
        );
      }
      if (
        cls.kind === "transient" &&
        cooldownPolicyFor(cls.reason).action !== "surface" &&
        !finalHop
      ) {
        lastError = `cloud hop ${hop.modelId} returned ${resp.status}`;
        const reason =
          hopBodySnippet(raw).length > 0
            ? `HTTP ${resp.status}: ${hopBodySnippet(raw)}`
            : lastError;
        if (cls.reason === "context_overflow") {
          const requiredTokens =
            contextOverflowRequiredTokens(raw) ?? baseEstimate;
          const nextModel = nextLargerContextModel(
            hops.map((candidate) => candidate.modelId),
            hop.modelId,
            requiredTokens,
            (modelId) => lookupCatalogEntry(modelId)?.input_token_limit ?? null,
            raw,
          );
          if (nextModel !== null && !args.req.signal.aborted) {
            hopTrail.push({
              modelId: hop.modelId,
              provider: hop.provider,
              reason,
              status: resp.status,
            });
            contextDemotionTarget = nextModel;
            continue;
          }
          return withHopTrailHeaders(
            new Response(resp.body, {
              status: resp.status,
              headers: passthroughHeaders(resp),
            }),
          );
        }
        addHopFailure(hop, reason, resp.status, cls.reason);
        preserveTerminalResponse(resp.clone(), forceContextAttempt);
        continue;
      }
      if (forceContextAttempt && firstTerminalResponse !== null) {
        return withHopTrailHeaders(firstTerminalResponse);
      }
    }
    const finalResponse = new Response(resp.body, {
      status: resp.status,
      headers: passthroughHeaders(resp),
    });
    if (
      !resp.ok &&
      kindDeclines.length > 0 &&
      resp.status !== 499 &&
      !resp.headers.has(CONTEXT_OVERFLOW_HOP_HEADER) &&
      !args.req.signal.aborted
    ) {
      heldLaterTerminal = { hop, response: finalResponse };
      break;
    }
    return withHopTrailHeaders(finalResponse, hop);
  }
  // ── Recovery pass ─────────────────────────────────────────────────────
  // The whole chain walked to a terminal failure, but some subscription hops
  // were skipped by the ADVISORY cooldown gate. Under N concurrent agents on
  // ONE shared subscription account, the first agent's transient 429 cools the
  // hop process-globally and every sibling then skips the entire all-one-account
  // chain — where N direct vendor connections would each just retry and succeed.
  // Re-dial such a hop ONCE, but only when it is provably NOT doomed: a transient
  // cooldown set by a DIFFERENT walk, past any vendor Retry-After floor, AND with
  // the authoritative usage cache confirming the account still has quota (the
  // stricter gate — never the bare pass-1 "allow").
  //
  // Restart from the TOP of the chain, not from the leftover skip list: iterate
  // the plan's hops in CHAIN ORDER from index 0 so the request lands on the
  // HIGHEST-PRIORITY usable hop (e.g. opus-5), not whatever degraded lower hop
  // happened to be skipped. Only a hop pass 1 SKIPPED by the advisory cooldown
  // gate is a candidate (`cooldownSkippedSet`) — a hop pass 1 already DIALLED
  // (and failed) is never re-dialled; `recoveryDialed` keeps it at-most-once
  // across the recovery loop too. The FIRST successful dial wins and returns.
  const cooldownSkippedSet = new Set(
    cooldownSkipped.map((h) => `${h.provider}|${h.modelId}`),
  );
  const recoveryDialed = new Set<string>();
  for (const hop of hops) {
    if (args.req.signal.aborted) break;
    // Skipped by the advisory cooldown gate in pass 1 — never a dialled-and-
    // failed hop, and never an API-key hop (those cool via the cloud).
    if (!cooldownSkippedSet.has(`${hop.provider}|${hop.modelId}`)) continue;
    // Authoritative at-most-once: never re-dial a hop identity pass 1 already
    // dialled, even when a concurrent sibling overwrote its cooldown setter key
    // (last-writer-wins) so the `setterSessionKey` check below no longer sees
    // this walk. Covers a chain that lists the same model at two positions.
    if (dialedHops.has(`${hop.provider}|${hop.modelId}`)) continue;
    if (recoveryDialed.has(`${hop.provider}|${hop.modelId}`)) continue; // at-most-once per hop
    args = argsForHop(hop);
    // Each account of the provider is its own candidate (its own cooldown
    // provenance and usage floor); single-account providers loop once.
    for (const index of subscriptionAccounts(hop.provider)) {
      if (recoveryDialed.has(`${hop.provider}|${hop.modelId}|${index}`))
        continue;
      const recovered = await runWithAccount(
        index,
        async (): Promise<THopServed | null> => {
          // Last chance before the request fails: a cooldown is only a guess
          // that the hop still fails (a 60s sign-in mark outlives a credential
          // that has already recovered), so any reason is retried once. Only
          // hard evidence that the dial is doomed skips it: the vendor's own
          // Retry-After floor, size, or a confirmed exhausted quota.
          const recoverAtMs =
            peekHopCooldown(hop.provider, hop.modelId)?.recoverAtMs ??
            skippedRecoverAt.get(`${hop.provider}|${hop.modelId}|${index}`);
          if (recoverAtMs !== undefined && Date.now() < recoverAtMs)
            return null;
          // Provably doomed by size: pass 1's cooldown gate runs BEFORE its context
          // gate, so a cooldown-skipped hop was never size-checked. Mirror pass 1's
          // `shouldSkipHopForContext` (finalHop:false — the recovery dial is never
          // final) so a context-ineligible hop is not re-dialled into a guaranteed
          // context_overflow (which doesn't even cool — pure waste). Checked BEFORE
          // the usage read so an ineligible hop never pays for a vendor usage probe.
          if (
            shouldSkipHopForSize(contextOverflowStrategy) &&
            shouldSkipHopForContext({
              estimatedTokens: baseEstimate,
              inputTokenLimit:
                lookupCatalogEntry(hop.modelId)?.input_token_limit ?? null,
              finalHop: false,
            })
          ) {
            return null;
          }
          // A confirmed quota snapshot the gate rejects is doomed; unknown
          // usage (e.g. after a sign-in failure) is no evidence — dial it.
          const snap = await usageForActiveAccount(
            hop.provider,
            accountHashByProvider,
            connectedByProvider,
          );
          const gate =
            snap === null || snap.kind !== "quota"
              ? ({ kind: "allow" } as const)
              : quotaGateDecision({
                  snapshot: snap,
                  meter: lookupCatalogEntry(hop.modelId)?.subscription_meter,
                  finalHop: false,
                  staleCapMs: GATE_STALE_CAP_MS,
                  now: Date.now(),
                });
          if (gate.kind !== "allow") return null;
          recoveryDialed.add(`${hop.provider}|${hop.modelId}`);
          recoveryDialed.add(`${hop.provider}|${hop.modelId}|${index}`);
          const served = await serveSubscriptionHop(hop, false, {
            forceContextAttempt: false,
            retryAttempt: 0,
            // The recovery pass re-dials THIS device's cooling account on
            // purpose; it must not be diverted to a peer.
            fleetFallback: false,
          });
          // A bypass failure re-marks the hop with THIS walk's session key (setter ==
          // mine), so it can never be reconsidered here — at-most-once, no loop. A
          // success clears the stale cooldown sign (`commitSubscriptionServe`).
          return served === HOP_CONTINUE || served === HOP_KIND_DECLINE
            ? null
            : { ...served, accountIndex: index };
        },
      );
      if (recovered !== null) {
        // The recovery answer replaces the held final-hop one: release the
        // discarded response's upstream body (best effort).
        if (heldFinal !== null) {
          void heldFinal.served.response.body?.cancel().catch(() => {});
          heldFinal = null;
        }
        if (heldLaterTerminal !== null) {
          void heldLaterTerminal.response.body?.cancel().catch(() => {});
          heldLaterTerminal = null;
        }
        return commitSubscriptionServe(hop, recovered);
      }
    }
  }
  // ── Come-back for a kind decline ───────────────────────────────────────
  // A hop declined a kind because a later hop maps it, but a hop that MAPS a
  // kind does not always SERVE (signed out, cooling, over quota). The walk
  // ended unserved, so go back to the first hop that declined and serve it with
  // the kind stripped: a request that works today never ends in an error. This
  // runs after the recovery loop (it never pre-empts a hop recovery can still
  // serve) and before the held final answer commits (it still runs when a final
  // 4xx is held). It is the ONE second dial of that hop; the decline happened
  // before anything was sent, so nothing is sent twice. A capture-owned
  // terminal from an earlier hop returned out of the loop above, so it never
  // reaches here; one produced BY a come-back dial ends this loop at once.
  // Every declined hop gets its come-back, in chain order: the first to serve
  // (ok) wins; a hop whose come-back also fails does not end the loop. A non-ok
  // come-back response never commits mid-loop: the FIRST one is kept as a
  // fallback (answered after the held answers, before the generic tail) so a
  // failing early hop cannot starve a later declined hop of its come-back.
  let keptComeBackError: {
    readonly hop: (typeof kindDeclines)[number]["hop"];
    readonly served: THopServed;
  } | null = null;
  const comeBackFailed: Array<(typeof kindDeclines)[number]> = [];
  for (const decline of kindDeclines) {
    if (args.req.signal.aborted) break;
    const rowsBefore = failureRows;
    args = argsForHop(decline.hop);
    comeBackKey = hopKeyOf(decline.hop);
    let served: THopServed | THopContinue | THopKindDecline;
    try {
      served = await serveSubscriptionAccounts(decline.hop, true, {
        forceContextAttempt: false,
      });
    } finally {
      comeBackKey = null;
    }
    // The caller left during the come-back: answer the cancellation itself,
    // not a held error, and report no provider fault.
    if (
      args.req.signal.aborted &&
      served !== HOP_CONTINUE &&
      served !== HOP_KIND_DECLINE &&
      !served.response.ok
    ) {
      void served.response.body?.cancel().catch(() => {});
      if (heldFinal !== null) {
        void heldFinal.served.response.body?.cancel().catch(() => {});
        heldFinal = null;
      }
      if (heldLaterTerminal !== null) {
        void heldLaterTerminal.response.body?.cancel().catch(() => {});
        heldLaterTerminal = null;
      }
      if (keptComeBackError !== null) {
        void keptComeBackError.served.response.body?.cancel().catch(() => {});
        keptComeBackError = null;
      }
      return errorJson(499, "client aborted request");
    }
    if (
      served !== HOP_CONTINUE &&
      served !== HOP_KIND_DECLINE &&
      (served.response.ok || served.captureOwned === true)
    ) {
      // A capture-owned come-back may have sent upstream: never dial another
      // hop for the same turn, so it commits even though it is not ok.
      if (heldFinal !== null) {
        void heldFinal.served.response.body?.cancel().catch(() => {});
        heldFinal = null;
      }
      if (heldLaterTerminal !== null) {
        void heldLaterTerminal.response.body?.cancel().catch(() => {});
        heldLaterTerminal = null;
      }
      if (keptComeBackError !== null) {
        void keptComeBackError.served.response.body?.cancel().catch(() => {});
        keptComeBackError = null;
      }
      // Hops that failed their come-back before this one keep their trail note.
      for (const failed of comeBackFailed) {
        hopTrail.push({
          modelId: failed.hop.modelId,
          provider: failed.hop.provider,
          reason: failed.note,
        });
      }
      return commitSubscriptionServe(decline.hop, served);
    }
    // A non-ok come-back response: the first is kept as a fallback when
    // nothing else is held; any other is discarded, so release its upstream
    // body (best effort).
    if (served !== HOP_CONTINUE && served !== HOP_KIND_DECLINE) {
      if (
        keptComeBackError === null &&
        heldFinal === null &&
        heldLaterTerminal === null
      ) {
        keptComeBackError = { hop: decline.hop, served };
      } else {
        void served.response.body?.cancel().catch(() => {});
      }
    }
    // The walk reports exactly one error row per failed come-back (the dial's
    // own when it wrote one, else the decline note).
    if (failureRows === rowsBefore) {
      reportHopFailure(decline.hop, decline.note);
    }
    comeBackFailed.push(decline);
  }
  // Every come-back failed (or the request aborted): the deferred notes join
  // the trail.
  for (const entry of kindDeclines) {
    hopTrail.push({
      modelId: entry.hop.modelId,
      provider: entry.hop.provider,
      reason: entry.note,
    });
  }
  if (heldFinal !== null) {
    return commitSubscriptionServe(heldFinal.hop, heldFinal.served);
  }
  if (heldLaterTerminal !== null) {
    return withHopTrailHeaders(
      heldLaterTerminal.response,
      heldLaterTerminal.hop,
    );
  }
  if (keptComeBackError !== null) {
    return commitSubscriptionServe(
      keptComeBackError.hop,
      keptComeBackError.served,
    );
  }
  // An explicit selection refused a kind and nothing else failed or served:
  // surface the refusal itself, not a generic all-hops-failed.
  if (toolRefusals.length > 0 && failureRows === 0) {
    return withHopTrailHeaders(
      errorJson(
        400,
        toolRefusals.join("; "),
        "invalid_request_error",
        TOOL_UNSUPPORTED_CODE,
      ),
    );
  }
  // Every hop in the plan failed pre-stream. Surface the trail so the client
  // (and Overview once rows land in Neon) can see WHY earlier hops walked.
  const trailSummary =
    hopTrail.length > 0
      ? ` (trail: ${formatHopFailuresHeader(hopTrail)}; last: ${lastError ?? "unknown"})`
      : lastError !== null
        ? ` (last: ${lastError})`
        : "";
  // Every hop failed only because this device is signed out of it: the
  // user has to sign in, so no retry can help — answer a non-retryable 403
  // (mirroring the cloud's `subscription_requires_daemon`), not a 502 every
  // SDK retries (#640).
  if (
    hopTrail.length > 0 &&
    hopTrail.every(
      (entry) =>
        signedOutEntries.has(entry) ||
        (cooldownSkipEntries.has(entry) &&
          isSignedOutHere(
            entry.provider,
            subscriptionAccounts(entry.provider),
          ) &&
          // The skip never asked the fleet; a peer could serve a retry.
          fleetSubscriptionServersFor(entry.provider).length === 0),
    )
  ) {
    return withHopTrailHeaders(
      errorJson(
        403,
        `subscription not signed in on this device${trailSummary}`,
        SUBSCRIPTION_NOT_SIGNED_IN_ERROR_CODE,
      ),
    );
  }
  return withHopTrailHeaders(
    errorJson(502, `all hops in the plan failed${trailSummary}`),
  );
};

/** Upstream compact endpoint for a Codex `/responses` URL — codex-rs calls
 *  `<base>/responses/compact`, so the delegate's captured inference URL
 *  (`…/backend-api/codex/responses`) just gains the `/compact` suffix. */
export const compactUpstreamUrl = (responsesUrl: string): string =>
  `${responsesUrl.replace(/\/+$/, "")}/compact`;

/**
 * The provider model id a `/responses/compact` call should pin: the
 * plan's first chatgpt hop when a (cloud-resolved) plan was fetched or
 * replayed from the signed-plan cache — the same alias→pmid authority every
 * inference call uses — else the body's own model id forwarded verbatim
 * (a client naming a concrete Codex model needs no translation).
 */
export const resolveCompactModelId = (
  planParam: string | null,
  pmidsParam: string | null,
  rawBody: unknown,
): string => {
  const planModelIds = parsePlan(planParam);
  const pmids = pmidsParam === null ? [] : pmidsParam.split(",");
  for (const [i, m] of planModelIds.entries()) {
    const hop = resolveHop(m, pmids[i]);
    if (hop.provider === "chatgpt") return hop.providerModelId;
  }
  const model = (rawBody as { model?: unknown } | null)?.model;
  return typeof model === "string" ? model : "";
};

/**
 * Upstream count-tokens endpoint for an Anthropic `/v1/messages` URL — the
 * delegate's captured inference URL just gains the `/count_tokens` leaf, with
 * the query string preserved. Returns `null` when the captured URL is NOT a
 * `/messages` endpoint: we never GUESS a vendor path, and the caller falls back
 * to the local estimate instead.
 */
export const countTokensUpstreamUrl = (messagesUrl: string): string | null => {
  let u: URL;
  try {
    u = new URL(messagesUrl);
  } catch {
    return null;
  }
  const path = u.pathname.replace(/\/+$/, "");
  if (!path.endsWith("/messages")) return null;
  u.pathname = `${path}/count_tokens`;
  return u.toString();
};

/**
 * Serve `POST /v1/messages/count_tokens` — Claude Code's PREFLIGHT (model
 * availability + the context-window indicator). It is NOT inference and must
 * never be walked as such.
 *
 * It used to be: the listener's surface test (`endsWith("/messages")`) missed
 * this path, so it fell through to the `chat_completions` default, the body was
 * pushed through the OpenAI→Anthropic adapter (which deliberately DROPS
 * `cache_control` — no non-Anthropic upstream honours it) and POSTed to the
 * captured INFERENCE url. Every context-indicator tick therefore ran a real,
 * fully-uncached, max-context Opus generation, walked the whole fallback chain
 * when it failed, and drew opaque `rate_limit_error` 429s from Anthropic — a
 * request shape no genuine Claude Code ever sends.
 *
 * Now: ONE hop, no walk. When the plan's head speaks the Anthropic wire we
 * forward the client's body verbatim to the vendor's own `/count_tokens` leaf
 * (free, consumes no quota) through the shared `buildUpstreamRequest` recipe —
 * so it carries the same identity + `anthropic-version`/`anthropic-beta` as
 * inference, with only `model` pinned and adaptive-thinking normalised.
 * ANYTHING else — untrusted plan, non-Anthropic head, no credential, an
 * unrecognised captured url, or a non-2xx upstream — answers
 * `estimateAnthropicInputTokens`, the SAME estimator the cloud handler serves,
 * so the number a client sees doesn't shift with which surface answered. A
 * preflight always returns a `{ input_tokens }` body, never a bare 4xx. No usage
 * row is recorded; the vendor bills nothing for a token count.
 */
export const runCountTokens = async (args: TWalkArgs): Promise<Response> => {
  const estimate = async (
    encoding: TTokenEncoding,
    reason: string | null,
  ): Promise<Response> => {
    if (reason !== null) {
      logWarn("count-tokens", "Serving local estimate.", {
        endpoint: args.endpoint,
        reason,
      });
    }
    return new Response(
      JSON.stringify({
        input_tokens: await estimateAnthropicInputTokens(
          args.rawBody,
          encoding,
        ),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  // A forged plan must not steer which vendor sees the body (same rule as
  // `runWalker`); an untrusted plan degrades to the estimate rather than 403ing
  // — the preflight contract is a number, not an error.
  if (
    !planSignatureOk(
      args.planParam,
      args.pmidsParam,
      args.originParam,
      args.contextOverflowStrategy ?? null,
      args.sigParam,
    )
  ) {
    return estimate(DEFAULT_ENCODING, "plan signature missing or invalid");
  }
  const planModelIds = parsePlan(args.planParam);
  const head = planModelIds[0];
  if (head === undefined) return estimate(DEFAULT_ENCODING, null);
  const pmids = args.pmidsParam === null ? [] : args.pmidsParam.split(",");
  // The HEAD of the chain only: it's the hop that would serve the matching
  // `/v1/messages` call, so it's the one whose tokenizer the client is asking
  // about. A preflight never walks — a fallback hop's count would describe a
  // model the request isn't going to.
  const hop = resolveHop(head, pmids[0]);
  const hopEncoding: TTokenEncoding =
    UPSTREAM_WIRE[hop.provider] === "anthropic" ? "claude" : DEFAULT_ENCODING;
  if (UPSTREAM_WIRE[hop.provider] !== "anthropic") {
    // Known non-Anthropic wire: no count_tokens leaf exists. Local BPE only —
    // never a fetch, never a warning (this is the expected ChatGPT/Kimi/Grok
    // preflight path).
    return estimate(hopEncoding, null);
  }
  // The count URL is the captured delegate inference URL + `/count_tokens`.
  // That host is not in the unsigned request; guessing it would mix custom
  // endpoints. `acquireUpstream` is therefore required to *name* the
  // identity (it may refresh CLI auth as a side effect). Once named, a
  // remembered-unsupported hop skips the count HTTP below — not the
  // acquire.
  const acquired = await acquireUpstream(hop.provider, args, hop);
  if (acquired === "retry") {
    return estimate(hopEncoding, `no usable ${hop.provider} credential`);
  }
  const url = countTokensUpstreamUrl(acquired.url);
  if (url === null) {
    return estimate(
      hopEncoding,
      "captured upstream url is not a /messages endpoint",
    );
  }
  const scope = {
    provider: hop.provider,
    endpointIdentity: countTokensEndpointIdentity(url),
  };
  const capability = args.countTokensCapability ?? {
    isUnsupported: isCountTokensUnsupported,
    remember: rememberCountTokensUnsupported,
  };
  if (capability.isUnsupported(scope)) {
    return estimate(hopEncoding, null);
  }
  const built = buildUpstreamRequest({
    surface: "messages",
    upstreamWire: "anthropic",
    rawBody: args.rawBody,
    provider: hop.provider,
    providerModelId: hop.providerModelId,
    // `undefined` preserves the body's own stream flag — a count_tokens body
    // carries none, and injecting one would diverge from the real CLI.
    stream: undefined,
    baseHeaders: acquired.headers,
    inboundBeta: inboundBetaOf(args),
    isOAuth: true,
    caps: hop.caps,
    modelSettings: hop.modelSettings,
    capabilities: hop.capabilities,
  });
  // Already cancelled: the fetch below rejects without sending.
  if (!args.req.signal.aborted) beginHeldAttempt();
  let resp: Response;
  let text: string;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers: built.headers,
      body: JSON.stringify(built.body),
      signal: args.req.signal,
    });
    // The body read is INSIDE the try: a mid-body stream error (or the client
    // aborting) rejects here, and a preflight that throws would surface as a
    // 500 — the one thing this handler promises never to do.
    text = await resp.text();
  } catch (err) {
    return estimate(
      hopEncoding,
      `upstream unreachable: ${sanitizeErrorLine(err, 200)}`,
    );
  }
  if (!resp.ok) {
    if (countTokensUnsupportedFromUpstream(resp.status, text)) {
      capability.remember(scope);
      return estimate(hopEncoding, null);
    }
    return estimate(
      hopEncoding,
      `upstream ${resp.status}: ${text.slice(0, 200)}`,
    );
  }
  return new Response(text, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

/**
 * Serve `POST /v1/responses/compact` — the Codex CLI's OWN compaction
 * call (Plan A of the context ladder: the client compacts itself).
 * Without this passthrough a Codex client pointed at openllm gets a 404
 * from its `/responses/compact` call, its self-compaction silently
 * breaks, and sessions balloon until the gateway-side overflow ladder
 * has to intervene every turn. Mirrors ref/CLIProxyAPI's
 * `executeCompact`: build the normal Codex upstream request (identity
 * headers + preamble via `buildUpstreamRequest`), pin the resolved
 * model, POST non-streaming to `<responses-url>/compact`, and return
 * the upstream JSON verbatim. chatgpt-only — no other provider exposes
 * the endpoint.
 */
export const runResponsesCompact = async (
  args: TWalkArgs,
  requirePlan = false,
): Promise<Response> => {
  // A forged plan must not steer the model id: honour the plan only when
  // it verifies (same rule as `runWalker`); an invalid plan falls back to
  // the body's own model rather than 403ing — compact works planless.
  const planTrusted = planSignatureOk(
    args.planParam,
    args.pmidsParam,
    args.originParam,
    args.contextOverflowStrategy ?? null,
    args.sigParam,
  );
  const providerModelId = resolveCompactModelId(
    planTrusted ? args.planParam : null,
    planTrusted ? args.pmidsParam : null,
    args.rawBody,
  );
  const compactPlan = parsePlan(planTrusted ? args.planParam : null);
  const compactPmids =
    planTrusted && args.pmidsParam !== null ? args.pmidsParam.split(",") : [];
  const compactHop = compactPlan
    .map((modelId, i) => resolveHop(modelId, compactPmids[i]))
    .find((h) => h.provider === "chatgpt");
  if (requirePlan && (!planTrusted || compactHop === undefined)) {
    return errorJson(
      403,
      "Compact requires an authorized ChatGPT route",
      "plan_error",
    );
  }
  const acquired = await acquireUpstream(
    "chatgpt",
    args,
    compactHop ?? { provider: "chatgpt", modelId: providerModelId },
  );
  if (acquired === "retry") {
    return errorJson(
      502,
      "no usable chatgpt credential on this daemon — connect the Codex CLI on /providers first",
    );
  }
  const built = buildUpstreamRequest({
    surface: "responses",
    upstreamWire: "chatgpt",
    rawBody: args.rawBody,
    provider: "chatgpt",
    providerModelId,
    stream: false,
    baseHeaders: acquired.headers,
    inboundBeta: null,
    isOAuth: false,
    codexInstructions: wantsCodexPreamble("chatgpt"),
    caps: compactHop?.caps,
    capabilities: compactHop?.capabilities ?? [],
  });
  // Compact is strictly non-streaming — codex-rs DELETES the stream flag
  // rather than sending `stream: false`.
  const body =
    built.body !== null && typeof built.body === "object"
      ? (({ stream: _stream, ...rest }): Record<string, unknown> => rest)(
          built.body as Record<string, unknown>,
        )
      : built.body;
  // Already cancelled: the fetch below rejects without sending.
  if (!args.req.signal.aborted) beginHeldAttempt();
  let resp: Response;
  try {
    resp = await fetch(compactUpstreamUrl(acquired.url), {
      method: "POST",
      headers: built.headers,
      body: JSON.stringify(body),
      signal: args.req.signal,
    });
  } catch (err) {
    return errorJson(
      502,
      `compact upstream unreachable: ${sanitizeErrorLine(err, 300)}`,
    );
  }
  // Verbatim passthrough — the Codex client owns the compact protocol; no
  // usage row (the vendor bills compaction as part of the session). Headers
  // forward via the same transport-safe filter every other passthrough
  // uses, so upstream retry metadata (429 `retry-after`, rate-limit
  // headers) reaches the client intact.
  const text = await resp.text();
  return new Response(text, {
    status: resp.status,
    headers: passthroughHeaders(resp),
  });
};

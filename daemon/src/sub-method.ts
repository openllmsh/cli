/**
 * Per-hop execution resolution — the ONE home for "which transport does this
 * subscription hop use?".
 *
 * The cloud publishes a preference in the bootstrap snapshot
 * (`config.ts#activeExecutionSelection` + per-provider
 * `config.ts#activeExecutionSelectionOverrides`, both from the cloud env
 * `ACTIVE_SUB_METHOD`): a named vendor variant (`stream-json`, `sdk-facade`,
 * `acp`, `app-server`, `msp`, optionally with capture) or `handrolled` (the
 * walker's manual upstream-HTTP transport). Supported variants and defaults
 * live in `execution-registry.ts`; this module combines them with caller
 * policy.
 *
 * The walker samples the selection ONCE per hop, before local execution.
 * `handrolled` never probes or spawns a vendor runtime; a concrete vendor
 * selection is honored exactly (a refusal declines the hop pre-dispatch —
 * never a silent substitute). A registry-default vendor selection keeps the
 * pre-commit decline → manual fallback on the same hop when the provider
 * also supports `handrolled`.
 */

import type {
  TExecutionSelection,
  TToolCapability,
  TToolHitKind,
  TToolWire,
} from "@openllmsh/sdk/protocol";
import {
  defaultExecutionSelectionFor,
  isExplicitOnlyVariant,
  providerSupportsVariant,
  registeredVariantsFor,
} from "./execution-registry";
import { toolCapabilityFor } from "./variant-adapters";

/** A local transport the walker may attempt for one hop. */
export type THopTransport = "native" | "handrolled";

/**
 * Is the inbound request from a REAL first-party Claude client? Claude
 * Code stamps `user-agent: claude-cli/<semver> …`, Claude Cowork (and
 * sibling official Claude apps) stamp their own `claude*` identity, and
 * the gateway/daemon forward the header verbatim
 * (`originatorHeadersFrom`) — so the `claude` prefix is the family
 * signature. A spoof (or an unrelated third-party lib that happens to
 * name itself `claude-*`) gains nothing: it merely selects the MORE
 * ToS-aligned transport, which serves every request shape anyway.
 */
export const isClaudeCodeOriginator = (headers: Headers): boolean =>
  headers.get("user-agent")?.toLowerCase().startsWith("claude") === true;

export type ResolveHopExecutionParams = {
  readonly provider: string;
  readonly executionPreference: TExecutionSelection | null;
  readonly executionOverrides: Readonly<Record<string, TExecutionSelection>>;
  readonly originator?: { readonly isClaudeCode: boolean };
  /** The tool kinds the request declares (the shared decoder's hits). When
   *  given, the result also carries `selectionOrigin` and `toolVerdicts`. */
  readonly kinds?: ReadonlyArray<TToolHitKind>;
  /** The wire `kinds` were decoded from (a variant may serve a kind from some
   *  wires only). */
  readonly wire?: TToolWire;
};

/** Who chose the route: a configured selection (explicit: it refuses what it
 *  cannot run) or the registry / caller policy default (it declines, never
 *  substitutes). */
export type TSelectionOrigin = "explicit" | "default";

export type THopExecution = {
  /** Ordered local transports; empty = local-exhausted (walker tries fleet). */
  readonly methods: readonly THopTransport[];
  /** The concrete vendor selection `native` dispatches; null when the hop
   *  has no native transport. */
  readonly executionSelection: TExecutionSelection | null;
  /** Present only when `kinds` was given. */
  readonly selectionOrigin?: TSelectionOrigin;
  /** Per transport, what the route can run of the declared `kinds`. Present
   *  only when `kinds` was given. */
  readonly toolVerdicts?: Readonly<
    Partial<Record<THopTransport, TToolCapability>>
  >;
};

const LOCAL_EXHAUSTED: THopExecution = {
  methods: [],
  executionSelection: null,
};

const nativeThenMaybeHandrolled = (
  provider: string,
  selection: TExecutionSelection,
  allowHandrolledFallback: boolean,
): THopExecution => ({
  methods:
    allowHandrolledFallback && providerSupportsVariant(provider, "handrolled")
      ? ["native", "handrolled"]
      : ["native"],
  executionSelection: selection,
});

const fromDefault = (
  provider: string,
  originator: { readonly isClaudeCode: boolean } | undefined,
): THopExecution => {
  const selection = defaultExecutionSelectionFor(provider, originator);
  if (selection === null) return LOCAL_EXHAUSTED;
  if (selection.kind === "handrolled") {
    return { methods: ["handrolled"], executionSelection: null };
  }
  return nativeThenMaybeHandrolled(
    provider,
    selection,
    // Non-CC claude_code must never fall to handrolled on this box (it would
    // spoof a Claude Code identity the client never sent); fleet covers it.
    provider !== "claude_code",
  );
};

/**
 * Resolve one hop's transports + concrete selection from the sampled
 * preference. Deterministic, provider-agnostic apart from the two Claude
 * ToS policies:
 *
 * - A `claude_code` hop from the REAL Claude Code client is ALWAYS
 *   handrolled (beats `ACTIVE_SUB_METHOD`): forwarding the genuine client's
 *   own request on its own credential IS the official-client flow, and
 *   nesting a second Claude runtime around it would be slower and lossier.
 * - Any other `claude_code` caller never runs handrolled locally; a
 *   handrolled preference resolves to the registry's policy fallback.
 *
 * Unknown providers have no registration → empty methods (fleet).
 */
type TResolvedBase = {
  readonly execution: THopExecution;
  readonly origin: TSelectionOrigin;
};

const byPolicy = (execution: THopExecution): TResolvedBase => ({
  execution,
  origin: "default",
});

const configured = (execution: THopExecution): TResolvedBase => ({
  execution,
  origin: "explicit",
});

const resolveBase = ({
  provider,
  executionPreference,
  executionOverrides,
  originator,
}: ResolveHopExecutionParams): TResolvedBase => {
  if (registeredVariantsFor(provider).length === 0) {
    return byPolicy(LOCAL_EXHAUSTED);
  }
  if (provider === "claude_code" && originator?.isClaudeCode === true) {
    return byPolicy({ methods: ["handrolled"], executionSelection: null });
  }
  const override = executionOverrides[provider];
  const requested = override ?? executionPreference;
  if (requested === null) return byPolicy(fromDefault(provider, originator));
  // A global preference never selects a provider's explicit-only variant.
  if (
    override === undefined &&
    requested.kind === "bridge" &&
    isExplicitOnlyVariant(provider, requested.variant)
  ) {
    return byPolicy(fromDefault(provider, originator));
  }
  if (requested.kind === "bridge") {
    // Never turn a refused concrete variant into a successful handrolled call.
    return configured(nativeThenMaybeHandrolled(provider, requested, false));
  }
  const handrolledAllowed =
    providerSupportsVariant(provider, "handrolled") &&
    provider !== "claude_code";
  return handrolledAllowed
    ? configured({ methods: ["handrolled"], executionSelection: null })
    : byPolicy(fromDefault(provider, originator));
};

const verdictsOf = (
  provider: string,
  execution: THopExecution,
  kinds: ReadonlyArray<TToolHitKind>,
  wire: TToolWire | undefined,
): Readonly<Partial<Record<THopTransport, TToolCapability>>> => {
  const verdicts: Partial<Record<THopTransport, TToolCapability>> = {};
  for (const method of execution.methods) {
    const variant =
      method === "handrolled"
        ? "handrolled"
        : execution.executionSelection?.kind === "bridge"
          ? execution.executionSelection.variant
          : null;
    if (variant !== null) {
      verdicts[method] = toolCapabilityFor(provider, variant, kinds, wire);
    }
  }
  return verdicts;
};

export const resolveHopExecution = (
  params: ResolveHopExecutionParams,
): THopExecution => {
  const { execution, origin } = resolveBase(params);
  if (params.kinds === undefined) return execution;
  return {
    ...execution,
    selectionOrigin: origin,
    toolVerdicts: verdictsOf(
      params.provider,
      execution,
      params.kinds,
      params.wire,
    ),
  };
};

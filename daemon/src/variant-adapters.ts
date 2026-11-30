/**
 * The variant adapter registry (issue #1120 §3): adapter id -> adapter.
 *
 * `PROVIDER_EXECUTION_REGISTRY` names each variant's adapter declaratively
 * (`adapterIdsFor`) and never imports a runtime; this module is the one place
 * that does, so the walker and the pipeline look an adapter up here and import
 * no variant module themselves.
 */

import type {
  TToolCapability,
  TToolHitKind,
  TToolKind,
  TToolScope,
  TVariantAdapter,
  TVariantAdapterId,
  TVariantToolKinds,
} from "@openllmsh/sdk/protocol";
import { PUBLIC_TOOL_SCOPES, toolCapabilityOf } from "@openllmsh/sdk/protocol";
import {
  decodeToolKinds,
  toolWireOfSurface,
} from "@openllmsh/sdk/wire/lib/tool-kinds/decode";
import { claudeHandrolledAdapter } from "@openllmsh/sdk/wire/providers/anthropic/adapter";
import { chatgptHandrolledAdapter } from "@openllmsh/sdk/wire/providers/chatgpt/adapter";
import { grokHandrolledAdapter } from "@openllmsh/sdk/wire/providers/grok/adapter";
import { kimiHandrolledAdapter } from "@openllmsh/sdk/wire/providers/kimi/adapter";
import type { TExecutionVariant } from "./execution-registry";
import { registeredVariantsFor } from "./execution-registry";
import {
  antigravityAcpAdapter,
  antigravityStreamJsonAdapter,
  claudeSdkFacadeAdapter,
  claudeStreamJsonAdapter,
  cursorAcpAdapter,
} from "./native-runtime/bridge-adapters";
import { codexAppServerAdapter } from "./native-runtime/codex-adapter";
import { museMspAdapter } from "./native-runtime/muse-adapter";

export const VARIANT_ADAPTERS: ReadonlyArray<TVariantAdapter> = [
  claudeHandrolledAdapter,
  claudeStreamJsonAdapter,
  claudeSdkFacadeAdapter,
  chatgptHandrolledAdapter,
  codexAppServerAdapter,
  cursorAcpAdapter,
  museMspAdapter,
  antigravityAcpAdapter,
  antigravityStreamJsonAdapter,
  kimiHandrolledAdapter,
  grokHandrolledAdapter,
];

const ADAPTERS_BY_ID: ReadonlyMap<TVariantAdapterId, TVariantAdapter> = new Map(
  VARIANT_ADAPTERS.map((adapter) => [adapter.id, adapter]),
);

/** The adapter a registered (provider, variant) pair names, if any. */
export const variantAdapterFor = (
  provider: string,
  variant: TExecutionVariant,
): TVariantAdapter | undefined =>
  ADAPTERS_BY_ID.get(`${provider}:${variant}` as TVariantAdapterId);

/** The registry's `tools` map: it IS the adapter's `kinds`. */
export const toolKindsFor = (
  provider: string,
  variant: TExecutionVariant,
): TVariantToolKinds => variantAdapterFor(provider, variant)?.kinds ?? {};

/** True when the (provider, variant) adapter serves `kind`. */
export const variantServesKind = (
  provider: string,
  variant: TExecutionVariant,
  kind: TToolKind,
): boolean => kind in toolKindsFor(provider, variant);

/**
 * What the (provider, variant) route can run of the declared `kinds`
 * (`served` / `ignored` / `unsupported`). A pair with no adapter serves
 * nothing, so every kind is unsupported.
 */
export const toolCapabilityFor = (
  provider: string,
  variant: TExecutionVariant,
  kinds: ReadonlyArray<TToolHitKind>,
): TToolCapability =>
  toolCapabilityOf(
    variantAdapterFor(provider, variant) ?? { kinds: {} },
    kinds,
  );

/**
 * The kinds the provider's NATIVE runtime serves out of what the request
 * declares (decoded from the raw body). The walker passes its per-hop verdict
 * to the runtime; a direct caller that does not derives it here, so a runtime
 * never serves a kind nobody declared. Handrolled is not a native runtime.
 */
export const nativeServedKindsOf = (
  provider: string,
  surface: "messages" | "responses" | "chat_completions",
  rawBody: unknown,
): ReadonlyArray<TToolKind> => {
  const nativeKinds = registeredVariantsFor(provider)
    .filter((variant) => variant !== "handrolled")
    .flatMap((variant) => Object.keys(toolKindsFor(provider, variant)));
  return decodeToolKinds(toolWireOfSurface(surface), rawBody).kinds.filter(
    (kind) => nativeKinds.includes(kind),
  );
};

/**
 * The model key a native runtime's stored session is filed under. A stored
 * thread keeps the tool setup it was started with (a loaded resume ignores its
 * config), so when the provider's native variants serve hosted kinds the key
 * carries the served set: a turn with a different set never resumes it (it
 * starts afresh with the full history), which also holds across a daemon
 * restart, when the in-memory thread keys are gone. A provider whose native
 * variants serve no kind keeps its key unchanged.
 */
export const nativeSessionModelKey = (
  provider: string,
  providerModelId: string,
  served: ReadonlyArray<TToolKind>,
  scopes: ReadonlySet<TToolScope> = PUBLIC_TOOL_SCOPES,
): string => {
  const nativeVariants = registeredVariantsFor(provider).filter(
    (variant) => variant !== "handrolled",
  );
  const servesKinds = nativeVariants.some(
    (variant) => Object.keys(toolKindsFor(provider, variant)).length > 0,
  );
  // The isolation switches join the key like the served set: a thread keeps the
  // account features it started with, so an account-scope thread is never
  // resumed by a public or team request (and the reverse), restart included.
  const isolates = nativeVariants.some(
    (variant) => variantAdapterFor(provider, variant)?.followsScope === true,
  );
  const base = servesKinds
    ? `${providerModelId}|served:${[...served].sort().join(",")}`
    : providerModelId;
  return isolates && scopes.has("account") ? `${base}|scope:account` : base;
};

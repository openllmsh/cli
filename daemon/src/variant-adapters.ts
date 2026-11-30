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
  TVariantAdapter,
  TVariantAdapterId,
  TVariantToolKinds,
} from "@openllmsh/sdk/protocol";
import { toolCapabilityOf } from "@openllmsh/sdk/protocol";
import { claudeHandrolledAdapter } from "@openllmsh/sdk/wire/providers/anthropic/adapter";
import { chatgptHandrolledAdapter } from "@openllmsh/sdk/wire/providers/chatgpt/adapter";
import { grokHandrolledAdapter } from "@openllmsh/sdk/wire/providers/grok/adapter";
import { kimiHandrolledAdapter } from "@openllmsh/sdk/wire/providers/kimi/adapter";
import type { TExecutionVariant } from "./execution-registry";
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

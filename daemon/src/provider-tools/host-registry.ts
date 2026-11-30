import type {
  TProviderToolHost,
  TProviderToolProvider,
} from "@openllmsh/sdk/protocol";

/**
 * The tool hosts this daemon runs, by provider. Registered at boot
 * (`register.ts`); a provider with no host answers `provider_tool_unavailable`.
 */
const hosts = new Map<TProviderToolProvider, TProviderToolHost>();

export const registerProviderToolHost = (host: TProviderToolHost): void => {
  hosts.set(host.provider, host);
};

export const providerToolHost = (
  provider: TProviderToolProvider,
): TProviderToolHost | null => hosts.get(provider) ?? null;

/** Drop every registered host (daemon shutdown). */
export const clearProviderToolHosts = (): void => {
  hosts.clear();
};

/**
 * CLI MCP host glue (`openllm mcp`) — stdio transport, onboarding, gateway
 * tier lookup, local-auth tools, and ffmpeg transcription. Tool defs and
 * `createMcpServer` come from `@openllmsh/sdk/mcp`.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type {
  TBeginMarketplaceLoadOptions,
  THostTool,
  TMarketplaceLaunch,
  TMarketplaceLoad,
  TPermission,
  TUpstream,
} from "@openllmsh/sdk/mcp";
import {
  attachMarketplaceUpstreams,
  availableProviderUpstreams,
  beginHostUpstreams,
  beginMarketplaceLoad as beginMarketplaceLoadSdk,
  createMcpServer as createSdkMcpServer,
  LAUNCH_TIMEOUT_MS,
  OPENLLM_MEMORY_BUILTIN_ID,
  startProviderToolsRefresh,
  syncUpstreams,
} from "@openllmsh/sdk/mcp";
import type { TGateway } from "../clients/gateway";
import { fetchAccess, resolveGateway } from "../clients/gateway";
import type { TMarketplaceLaunch as TCliMarketplaceLaunch } from "../clients/marketplace";
import type { TMcpGroup } from "../commands";
import { mcpGroupsForTier } from "../commands";
import { CLI_VERSION } from "../env";
import { requireCliApiKey } from "../onboarding";
import { handleLocalAuthTool, localAuthToolDefs } from "./local-auth";
import { connectUpstreams as connectUpstreamsWithStdio } from "./marketplace/upstream";
import { transcribeAudio } from "./openllm/transcribe-audio";

export type { TMcpGroup } from "../commands";
export { MCP_ONLY_GROUPS as MCP_GROUPS } from "../commands";
export {
  attachMarketplaceUpstreams,
  LAUNCH_TIMEOUT_MS,
  OPENLLM_MEMORY_BUILTIN_ID,
};

/** Local-auth tools an agent needs up front; the rest are found on demand. */
const LISTED_LOCAL_AUTH: ReadonlySet<string> = new Set([
  "local_auth_status",
  "local_auth_login",
]);

/** The CLI-only local-auth group, as SDK host tools. */
const localAuthHostTools: readonly THostTool[] = localAuthToolDefs.map(
  (tool): THostTool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations,
    listed: LISTED_LOCAL_AUTH.has(tool.name),
    run: (args) => handleLocalAuthTool(tool.name, args),
  }),
);

/**
 * Build the MCP server for this process: SDK tools + CLI local-auth +
 * optional ffmpeg transcription. Marketplace upstreams may include stdio
 * (CLI-only) via {@link connectUpstreamsWithStdio}.
 */
export const createCliMcpServer = ({
  requested,
  tier,
  permissions,
  config,
  upstreams = [],
  admin = false,
}: {
  requested: readonly TMcpGroup[];
  tier: Parameters<typeof mcpGroupsForTier>[1];
  /** The key's permissions; only tools it may call are listed. */
  permissions?: readonly TPermission[];
  config: { baseUrl: string; apiKey: string };
  upstreams?: readonly TUpstream[];
  /** A gateway admin's key: admin operations become findable. */
  admin?: boolean;
}): McpServer => {
  const groups = mcpGroupsForTier(requested, tier);
  return createSdkMcpServer({
    version: CLI_VERSION,
    groups,
    config,
    upstreams,
    includeFreeTierOnlyTools: tier === "free",
    admin,
    ...(permissions !== undefined ? { permissions } : {}),
    // Upload to this machine's daemon when it answers: subscription hops
    // (Grok, Claude Dictation) then serve locally, past Vercel's 4.5 MB body
    // cap on 16 kHz WAV, and the daemon forwards API-key hops to the cloud.
    transcribe: (args, cfg) =>
      transcribeAudio(args, cfg, {
        uploadBase: async () => (await resolveGateway()).base,
      }),
    hostTools: groups.includes("openllm") ? localAuthHostTools : [],
  });
};

/**
 * Provider tools (claude__*, codex__*) belong to the `openllm` group: attached
 * only when that group is requested (`--only openllm-memory` lists none) and
 * the key holds `provider_account.use`.
 */
export const wantsProviderTools = ({
  requested,
  tier,
  permissions,
}: {
  requested: readonly TMcpGroup[];
  tier: Parameters<typeof mcpGroupsForTier>[1];
  permissions: readonly TPermission[] | undefined;
}): boolean =>
  permissions?.includes("provider_account.use") === true &&
  mcpGroupsForTier(requested, tier).includes("openllm");

/** Tests and older imports still call `createMcpServer` from this module. */
export const createMcpServer = createCliMcpServer;

type TCliBeginOptions = {
  readonly fetchLaunch?: (
    gateway: TGateway,
  ) => Promise<TCliMarketplaceLaunch | TMarketplaceLaunch>;
  readonly connect?: (
    servers: TCliMarketplaceLaunch["servers"],
  ) => Promise<readonly TUpstream[]>;
};

/** CLI-shaped wrapper around the SDK loader (requested groups first). */
export const beginMarketplaceLoad = (
  requested: readonly TMcpGroup[],
  gateway: TGateway,
  options: TCliBeginOptions = {},
): TMarketplaceLoad => {
  const config = { baseUrl: gateway.cloudOrigin, apiKey: gateway.apiKey };
  const sdkOptions: TBeginMarketplaceLoadOptions = {
    groups: requested,
    clientVersion: CLI_VERSION,
    ...(options.fetchLaunch === undefined
      ? {}
      : {
          fetchLaunch: async () => {
            const launch = await options.fetchLaunch?.(gateway);
            return (launch ?? { servers: [] }) as TMarketplaceLaunch;
          },
        }),
    ...(options.connect === undefined
      ? {
          connect: (servers) => connectUpstreamsWithStdio(servers),
        }
      : {
          connect: async (servers) => options.connect?.(servers) ?? [],
        }),
  };
  return beginMarketplaceLoadSdk(config, sdkOptions);
};

export const runMcpServer = async (
  requested: readonly TMcpGroup[],
): Promise<void> => {
  // stdout is reserved for MCP JSON-RPC; push all logs to stderr.
  console.log = (...args: unknown[]) =>
    process.stderr.write(`[LOG] ${args.join(" ")}\n`);
  console.warn = (...args: unknown[]) =>
    process.stderr.write(`[WARN] ${args.join(" ")}\n`);
  console.error = (...args: unknown[]) =>
    process.stderr.write(`[ERR] ${args.join(" ")}\n`);

  const credential = await requireCliApiKey("machine");
  if (!credential.ok) {
    process.stderr.write(credential.message);
    process.exitCode = 1;
    return;
  }
  const cfg = credential.config;
  const config = { baseUrl: cfg.gatewayUrl, apiKey: cfg.apiKey };
  const gateway: TGateway = {
    base: cfg.gatewayUrl,
    apiKey: cfg.apiKey,
    cloudOrigin: cfg.gatewayUrl,
    local: false,
  };
  const accessPromise = fetchAccess(gateway);
  // Wrapper defaults connect to the CLI stdio+HTTP dialer.
  // One shared composition with the browser chat: marketplace + provider tools.
  const {
    launchPromise,
    marketplacePromise,
    providerTools: providerToolsPromise,
  } = beginHostUpstreams({
    baseUrl: gateway.cloudOrigin,
    apiKey: gateway.apiKey,
    groups: requested,
    clientVersion: CLI_VERSION,
    connect: (servers) => connectUpstreamsWithStdio(servers),
    providerToolsBase: async () => (await resolveGateway()).base,
    permissions: accessPromise.then(({ permissions }) => permissions),
    providerToolsEnabled: accessPromise.then(({ tier, permissions }) =>
      wantsProviderTools({ requested, tier, permissions }),
    ),
  });
  let upstreams: readonly TUpstream[] = [];
  let marketplaceSettled = false;
  const marketplaceTask = marketplacePromise.then(
    (connected) => {
      upstreams = connected.upstreams;
      marketplaceSettled = true;
      return connected;
    },
    (err: unknown) => {
      marketplaceSettled = true;
      console.warn(
        `[MCP] marketplace: ${err instanceof Error ? err.message : String(err)}`,
      );
      return {
        upstreams: [] as readonly TUpstream[],
      };
    },
  );
  const closeUpstreams = (): void => {
    for (const upstream of upstreams) void upstream.close();
  };
  process.once("exit", closeUpstreams);
  process.stdin.once("end", closeUpstreams);

  let attachedLate = false;
  serveStdio(async () => {
    const [{ tier, permissions, admin }] = await Promise.all([
      accessPromise,
      Promise.race([
        launchPromise.then(() => undefined),
        new Promise<void>((resolve) => {
          setTimeout(resolve, LAUNCH_TIMEOUT_MS);
        }),
      ]),
    ]);
    // Provider tools (claude__*, codex__*) when the key may use them: the
    // connect-time listing is awaited (capped) so the first `tools/list`
    // already carries them; re-listed every 10 minutes, a change sends
    // `list_changed`. One listing per connect, never a second one.
    const providerTools = await providerToolsPromise;
    let server: ReturnType<typeof createCliMcpServer> | undefined;
    if (providerTools !== undefined) {
      const refresh = startProviderToolsRefresh(providerTools, () => {
        if (server !== undefined)
          syncUpstreams(server, availableProviderUpstreams(providerTools));
      });
      process.once("exit", refresh.stop);
      process.stdin.once("end", refresh.stop);
      await Promise.race([
        refresh.first,
        new Promise<void>((resolve) => {
          setTimeout(resolve, LAUNCH_TIMEOUT_MS);
        }),
      ]);
    }
    const marketplaceAtCreate = upstreams;
    server = createCliMcpServer({
      requested,
      tier,
      ...(permissions !== undefined ? { permissions } : {}),
      admin,
      config,
      upstreams: marketplaceAtCreate,
    });
    // Registered through the sync (not at create) so later refreshes own and
    // update these names instead of seeing them as foreign.
    if (providerTools !== undefined)
      syncUpstreams(server, availableProviderUpstreams(providerTools));
    if (marketplaceAtCreate.length > 0) attachedLate = true;
    if (!marketplaceSettled) {
      void marketplaceTask.then((connected) => {
        if (attachedLate || connected.upstreams.length === 0) return;
        attachedLate = true;
        attachMarketplaceUpstreams(server, connected.upstreams);
      });
    }
    return server;
  });
  console.log(
    `[MCP] openllm v${CLI_VERSION} listening on stdio (groups: ${requested.join(", ")})`,
  );
};

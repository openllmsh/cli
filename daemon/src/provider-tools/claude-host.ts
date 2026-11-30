/**
 * The Claude tool host (`host: "mcp-serve"`, kinds: artifact, cloud_task): one
 * `CLAUDE_CODE_ARTIFACT=1 claude mcp serve` child per account
 * (`claude-mcp-serve.ts`). Only the classified tools are offered
 * (`CLAUDE_PROVIDER_TOOLS`: Artifact, ArtifactComments, ArtifactData, and
 * RemoteTrigger); every other `mcp serve` tool is a machine-local CLI tool
 * (Bash, Read, ...) that is never served, and `PushNotification` has no kind.
 * Artifact counts as missing when the child does not list it (the switch is
 * undocumented, so a per-release live test pins it).
 */

import type {
  TProviderToolAccount,
  TProviderToolCallOptions,
  TProviderToolCallResult,
  TProviderToolDescriptor,
  TProviderToolHost,
} from "@openllmsh/sdk/protocol";
import { claudeProviderToolKind } from "@openllmsh/sdk/protocol";
import { artifactPathRefusal, withArtifactFile } from "./artifact-adapter";
import type { ClaudeMcpServeSession } from "./claude-mcp-serve";
import { claudeMcpServeSession } from "./claude-mcp-serve";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const callResultOf = (raw: unknown): TProviderToolCallResult => {
  const result = isRecord(raw) ? raw : {};
  const content = Array.isArray(result.content)
    ? result.content.filter(isRecord)
    : [];
  return {
    content,
    ...(typeof result.isError === "boolean" ? { isError: result.isError } : {}),
    ...(isRecord(result.structuredContent)
      ? { structuredContent: result.structuredContent }
      : {}),
  };
};

export type TClaudeToolHostDeps = {
  readonly session: (account: TProviderToolAccount) => ClaudeMcpServeSession;
};

const defaultDeps: TClaudeToolHostDeps = {
  session: (account) => claudeMcpServeSession(account.index),
};

export const createClaudeToolHost = (
  deps: TClaudeToolHostDeps = defaultDeps,
): TProviderToolHost => ({
  provider: "claude",
  preflight: (_tool, args) => artifactPathRefusal(args),
  list: async (
    account: TProviderToolAccount,
    opts: TProviderToolCallOptions,
  ): Promise<ReadonlyArray<TProviderToolDescriptor>> => {
    const listed = await deps.session(account).listTools(opts);
    const out: TProviderToolDescriptor[] = [];
    for (const tool of listed) {
      const name = typeof tool.name === "string" ? tool.name : "";
      const kind = claudeProviderToolKind(name);
      if (kind === null) continue;
      out.push({
        provider: "claude",
        name,
        ...(typeof tool.description === "string"
          ? { description: tool.description }
          : {}),
        input_schema: isRecord(tool.inputSchema)
          ? tool.inputSchema
          : { type: "object" },
        kind,
      });
    }
    return out;
  },
  call: async (
    account: TProviderToolAccount,
    tool: string,
    args: Record<string, unknown>,
    opts: TProviderToolCallOptions,
  ): Promise<TProviderToolCallResult> => {
    if (claudeProviderToolKind(tool) === null) {
      return {
        content: [{ type: "text", text: `"${tool}" is not an offered tool.` }],
        isError: true,
      };
    }
    const session = deps.session(account);
    // A tool the child does not list is missing (e.g. Artifact when the
    // switch stopped working), never called blind.
    const listed = await session.listTools(opts);
    if (!listed.some((t) => t.name === tool)) {
      return {
        content: [{ type: "text", text: `"${tool}" is not available here.` }],
        isError: true,
      };
    }
    const raw = await withArtifactFile(args, (adapted) =>
      session.callTool(tool, adapted, opts),
    );
    return callResultOf(raw);
  },
});

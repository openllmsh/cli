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
import { cliBin, cliEnv } from "../cli-paths";
import { cliVersion } from "../delegation/spawn";
import {
  artifactInputSchema,
  artifactRefusal,
  scrubArtifactResult,
  withArtifactFile,
} from "./artifact-adapter";
import type { ClaudeMcpServeSession } from "./claude-mcp-serve";
import { claudeMcpServeSession } from "./claude-mcp-serve";
import { isRecord } from "./is-record";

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
  readonly cliVersion: (
    account: TProviderToolAccount,
  ) => Promise<string | null>;
};

const defaultDeps: TClaudeToolHostDeps = {
  session: (account) => claudeMcpServeSession(account.index, account.hash),
  cliVersion: (account) =>
    cliVersion(cliBin("claude_code"), cliEnv("claude_code", account.index)),
};

export const createClaudeToolHost = (
  overrides: Partial<TClaudeToolHostDeps> = {},
): TProviderToolHost => {
  const deps: TClaudeToolHostDeps = { ...defaultDeps, ...overrides };
  return {
    provider: "claude",
    cliVersion: (account) => deps.cliVersion(account),
    preflight: (tool, args) => artifactRefusal(tool, args),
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
            ? name === "Artifact"
              ? artifactInputSchema(tool.inputSchema)
              : tool.inputSchema
            : name === "Artifact"
              ? artifactInputSchema({})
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
          content: [
            { type: "text", text: `"${tool}" is not an offered tool.` },
          ],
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
      // Only `Artifact` is adapted (content -> a private file); every other
      // tool's arguments go through as the caller sent them.
      const abandoned: Promise<void>[] = [];
      const callOpts = {
        ...opts,
        onAbandoned: (finished: Promise<void>): void => {
          abandoned.push(finished);
          opts.holdSlot?.(finished);
        },
      };
      const raw =
        tool === "Artifact"
          ? await withArtifactFile(
              args,
              (adapted) => session.callTool(tool, adapted, callOpts),
              abandoned,
            )
          : await session.callTool(tool, args, callOpts);
      const result = callResultOf(raw);
      return tool === "Artifact" ? scrubArtifactResult(result) : result;
    },
  };
};

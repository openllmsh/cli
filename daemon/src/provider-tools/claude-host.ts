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
  isStaleArtifactRefusal,
  scrubArtifactResult,
  withArtifactFile,
  withArtifactRead,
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

/** How long a listing without Artifact is trusted before a listing re-asks the child. */
const LISTING_REFRESH_MS = 30_000;

const NOT_AVAILABLE_ARTIFACT =
  '"Artifact" is not available here. It needs a claude.ai subscription login (Pro, Max, Team or Enterprise) with artifacts enabled for the account; API-key, cloud-provider and zero-data-retention sessions cannot publish.';

const STALE_ARTIFACT_MESSAGE = (url: string): string =>
  `The artifact ${url} changed since it was last read here, and it could not be refreshed automatically. Read it (action "read") and publish again.`;

const errorText = (text: string): TProviderToolCallResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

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
      const session = deps.session(account);
      let listed = await session.listTools(opts);
      // The child lists its tools once at the handshake; Artifact can appear
      // later (org policy loads late), so a listing without it asks again.
      if (!listed.some((t) => t.name === "Artifact")) {
        listed = await session.refreshTools(opts, LISTING_REFRESH_MS);
      }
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
      // switch stopped working), never called blind. The list is frozen at the
      // handshake, so a known tool that is missing is looked for once more.
      let listed = await session.listTools(opts);
      if (!listed.some((t) => t.name === tool)) {
        listed = await session.refreshTools(opts);
      }
      if (!listed.some((t) => t.name === tool)) {
        return errorText(
          tool === "Artifact"
            ? NOT_AVAILABLE_ARTIFACT
            : `"${tool}" is not available here.`,
        );
      }
      const abandoned: Promise<void>[] = [];
      const callOpts = {
        ...opts,
        onAbandoned: (finished: Promise<void>): void => {
          abandoned.push(finished);
          opts.holdSlot?.(finished);
        },
      };
      if (tool !== "Artifact") {
        return callResultOf(await session.callTool(tool, args, callOpts));
      }
      // Only `Artifact` is adapted (content -> a private file, read -> a
      // private out_dir); every other tool's arguments go as the caller sent.
      const publish = async (): Promise<TProviderToolCallResult> =>
        callResultOf(
          await withArtifactFile(
            args,
            (adapted) => session.callTool(tool, adapted, callOpts),
            abandoned,
          ),
        );
      const read = async (
        url: string,
      ): Promise<{ result: TProviderToolCallResult; page: string | null }> => {
        const { result, page } = await withArtifactRead(
          { action: "read", url },
          (adapted) => session.callTool(tool, adapted, callOpts),
          abandoned,
        );
        return { result: callResultOf(result), page };
      };
      if (args.action === "read" && typeof args.url === "string") {
        // The host may save the page to a file and only name it: inline it.
        const { result, page } = await read(args.url);
        const scrubbed = scrubArtifactResult(result);
        return page === null || result.isError === true
          ? scrubbed
          : {
              ...scrubbed,
              content: [...scrubbed.content, { type: "text", text: page }],
            };
      }
      let result = await publish();
      const url = args.url;
      if (
        typeof url === "string" &&
        (args.action ?? "publish") === "publish" &&
        isStaleArtifactRefusal(result)
      ) {
        // The session never read (or lost, with its retired child) the latest
        // version: read it on this child, then publish once more. The caller's
        // own request is to publish this content to this url; never `force`.
        const refreshed = await read(url);
        if (refreshed.result.isError === true) {
          return errorText(STALE_ARTIFACT_MESSAGE(url));
        }
        result = await publish();
        if (isStaleArtifactRefusal(result)) {
          return errorText(STALE_ARTIFACT_MESSAGE(url));
        }
      }
      return scrubArtifactResult(result);
    },
  };
};

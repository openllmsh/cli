/**
 * The Codex tool host (`host: "app-server"`, kinds: connector). It drives the
 * logged-in `codex app-server` the daemon already runs for inference:
 *
 * - LISTING comes from `mcpServerStatus/list` (the `codex_apps` server's
 *   tools). `app/list` is NOT used: it only names apps, and it failed on a
 *   real daemon ("failed to list apps: Failed to send request", live
 *   2026-11-30).
 * - CALLING is `mcpServer/tool/call` through the client's hidden ephemeral
 *   thread (`CodexAppServerClient.callMcpServerTool`), with the call's own
 *   timeout and abort.
 * - The catalog deny list (`provider-tool-catalog.ts`) removes tools that are
 *   never offered remotely from the listing; the handler enforces it again at
 *   call time.
 */

import type {
  TProviderToolAccount,
  TProviderToolCallOptions,
  TProviderToolCallResult,
  TProviderToolDescriptor,
  TProviderToolHost,
} from "@openllmsh/sdk/protocol";
import {
  bareProviderToolName,
  isProviderToolDenied,
} from "@openllmsh/sdk/protocol";
import { cliBin, cliEnv } from "../cli-paths";
import { cliVersion } from "../delegation/spawn";
import type { CodexAppServerClient } from "../native-runtime/codex-app-server";
import {
  CodexOutdatedError,
  clientFor,
} from "../native-runtime/codex-app-server";
import { isRecord } from "./is-record";
import { ProviderToolUnavailableError } from "./unavailable-error";

/** The Codex MCP server that carries the account's connectors. */
export const CODEX_CONNECTORS_SERVER = "codex_apps";

type TStatusTool = {
  readonly name?: unknown;
  readonly description?: unknown;
  readonly inputSchema?: unknown;
  readonly input_schema?: unknown;
};

/** The `codex_apps` tools out of an `mcpServerStatus/list` result. The tools
 *  are a name-keyed map in the protocol; an array is accepted too. */
export const connectorToolsFromStatus = (
  status: unknown,
): ReadonlyArray<TProviderToolDescriptor> => {
  const data =
    isRecord(status) && Array.isArray(status.data) ? status.data : [];
  const out: TProviderToolDescriptor[] = [];
  for (const server of data) {
    if (!isRecord(server) || server.name !== CODEX_CONNECTORS_SERVER) continue;
    const raw = server.tools;
    const entries: ReadonlyArray<readonly [string, unknown]> = Array.isArray(
      raw,
    )
      ? raw.map((tool): readonly [string, unknown] => [
          isRecord(tool) && typeof tool.name === "string" ? tool.name : "",
          tool,
        ])
      : isRecord(raw)
        ? Object.entries(raw)
        : [];
    for (const [key, value] of entries) {
      const tool: TStatusTool = isRecord(value) ? value : {};
      const name = typeof tool.name === "string" ? tool.name : key;
      if (name.length === 0 || !/^[A-Za-z0-9_.-]+$/.test(name)) continue;
      const schema = tool.inputSchema ?? tool.input_schema;
      out.push({
        provider: "codex",
        name,
        ...(typeof tool.description === "string"
          ? { description: tool.description }
          : {}),
        input_schema: isRecord(schema) ? schema : { type: "object" },
        kind: "connector",
      });
    }
  }
  return out;
};

/** What to tell the user when a connector's own sign-in lapsed: the
 *  `_meta._codex_apps.connector_auth_failure` of an error result. */
const connectorAuthNote = (raw: Record<string, unknown>): string | null => {
  if (raw.isError !== true || !isRecord(raw._meta)) return null;
  const apps = raw._meta._codex_apps;
  const failure = isRecord(apps) ? apps.connector_auth_failure : undefined;
  if (!isRecord(failure)) return null;
  const text = (key: string): string | null => {
    const value = failure[key];
    return typeof value === "string" && value.length > 0 ? value : null;
  };
  const url = text("install_url");
  const connector = text("connector_id") ?? "the connector";
  const details = [text("auth_reason"), text("error_action")].flatMap((v) =>
    v === null ? [] : [v],
  );
  return [
    url === null
      ? `Reconnect ${connector} in ChatGPT.`
      : `Connect ${connector} in ChatGPT: ${url}`,
    ...(details.length > 0 ? [`(${details.join(", ")})`] : []),
  ].join(" ");
};

/** A logged-out `codex_apps` serves no tools; say so rather than "none". */
const assertConnectorsSignedIn = (status: unknown): void => {
  const data =
    isRecord(status) && Array.isArray(status.data) ? status.data : [];
  const server = data.find(
    (row) => isRecord(row) && row.name === CODEX_CONNECTORS_SERVER,
  );
  if (isRecord(server) && server.authStatus === "notLoggedIn") {
    throw new ProviderToolUnavailableError(
      "ChatGPT connectors are unavailable: not signed in to ChatGPT in Codex.",
    );
  }
};

const callResultOf = (raw: unknown): TProviderToolCallResult => {
  const result = isRecord(raw) ? raw : {};
  const content = Array.isArray(result.content)
    ? result.content.filter(isRecord)
    : [];
  const note = connectorAuthNote(result);
  return {
    content:
      note === null ? content : [...content, { type: "text", text: note }],
    ...(typeof result.isError === "boolean" ? { isError: result.isError } : {}),
    ...(isRecord(result.structuredContent)
      ? { structuredContent: result.structuredContent }
      : {}),
  };
};

/**
 * A timeout or an abort of OUR request ends the call; anything else, even a
 * vendor message that says "timed out", is the tool's error. Matches only the
 * shapes `codex-app-server.ts` raises (`codex app-server <method> timed out`
 * / `aborted`), or a call whose own signal fired.
 */
const isLimitError = (error: unknown, signal: AbortSignal): boolean =>
  signal.aborted ||
  (error instanceof Error &&
    /^codex app-server \S+ (timed out|aborted)$/.test(error.message));

/**
 * The app-server itself going away mid-call is a failed request (the client
 * respawns for the next one), never the tool's answer.
 */
const isTransportError = (error: unknown): boolean =>
  error instanceof Error &&
  /^codex app-server (exited|not running|is not initialized)/.test(
    error.message,
  );

export type TCodexToolHostDeps = {
  readonly clientFor: (account: TProviderToolAccount) => CodexAppServerClient;
  readonly cliVersion: (
    account: TProviderToolAccount,
  ) => Promise<string | null>;
};

const defaultDeps: TCodexToolHostDeps = {
  clientFor: (account) =>
    clientFor(cliBin("chatgpt"), cliEnv("chatgpt", account.index)),
  cliVersion: (account) =>
    cliVersion(cliBin("chatgpt"), cliEnv("chatgpt", account.index)),
};

export const createCodexToolHost = (
  overrides: Partial<TCodexToolHostDeps> = {},
): TProviderToolHost => {
  const deps: TCodexToolHostDeps = { ...defaultDeps, ...overrides };
  return {
    provider: "codex",
    cliVersion: (account) => deps.cliVersion(account),
    list: async (
      account: TProviderToolAccount,
      opts: TProviderToolCallOptions,
    ): Promise<ReadonlyArray<TProviderToolDescriptor>> => {
      const status = await deps.clientFor(account).listMcpServerStatus({
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
      });
      assertConnectorsSignedIn(status);
      return connectorToolsFromStatus(status).filter(
        (tool) => !isProviderToolDenied("codex", tool.name),
      );
    },
    call: async (
      account: TProviderToolAccount,
      tool: string,
      args: Record<string, unknown>,
      opts: TProviderToolCallOptions,
    ): Promise<TProviderToolCallResult> => {
      try {
        const result = await deps.clientFor(account).callMcpServerTool(
          {
            server: CODEX_CONNECTORS_SERVER,
            tool: bareProviderToolName(tool),
            arguments: args,
          },
          {
            timeoutMs: opts.timeoutMs,
            signal: opts.signal,
            ...(opts.holdSlot === undefined
              ? {}
              : { onAbandoned: opts.holdSlot }),
          },
        );
        return callResultOf(result);
      } catch (error) {
        if (
          isLimitError(error, opts.signal) ||
          isTransportError(error) ||
          error instanceof CodexOutdatedError
        ) {
          throw error;
        }
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "The tool failed.",
            },
          ],
          isError: true,
        };
      }
    },
  };
};

/**
 * Variant adapters for the bridges that serve no hosted tool kind (issue
 * #1120 §3): Claude's `stream-json` passes `--tools ""` (`claude-spawn.ts`)
 * and its SDK facade sets `tools: []` (`claude-tool-sdk-options.ts`); Cursor
 * and Antigravity declare no hosted kinds, and their caller tools ride the
 * daemon's MCP server unaffected.
 */
import type {
  TAdapterRequest,
  TIsolateSwitch,
  TVariantAdapter,
} from "@openllmsh/sdk/protocol";
import { noKindsAdapter, PUBLIC_TOOL_SCOPES } from "@openllmsh/sdk/protocol";

// The Claude bridges run sealed. The switches below are the data their spawn
// builders read, through `isolate(scopes)` (issue #1120 T12): `claude-spawn.ts`
// builds its argv from `claudeStreamJsonAdapter.isolate(...)` and
// `claude-tool-sdk-options.ts` its options from `claudeSdkFacadeAdapter`.
// The bridges ask for the PUBLIC scope on every request, whatever the
// request's own scopes: a built-in tool (Bash, Read, WebSearch) is a machine-
// local tool, not an account feature, and no scope may offer it; account-scope
// Claude tools reach a caller only through the provider-tool host (step 6).
const CLAUDE_STREAM_JSON_ISOLATION: ReadonlyArray<TIsolateSwitch> = [
  {
    key: "--setting-sources",
    off: "",
    why: "Loads no user, project or local Claude settings, so the serving account's configured MCP servers, hooks and plugins never reach a request.",
    evidence: "packages/cli/daemon/src/native-runtime/claude-spawn.ts:33,151",
  },
  {
    key: "--strict-mcp-config",
    off: true,
    why: "Belt and suspenders with an empty setting-sources: only MCP servers named on the command line load, and none are.",
    evidence: "packages/cli/daemon/src/native-runtime/claude-spawn.ts:36,153",
  },
  {
    key: "--tools",
    off: "",
    why: "Strips every built-in tool (Bash, Read, WebSearch, ...), so the vendor CLI's machine-local and account tools never run.",
    evidence: "packages/cli/daemon/src/native-runtime/claude-spawn.ts:37,155",
  },
];

const CLAUDE_SDK_ISOLATION: ReadonlyArray<TIsolateSwitch> = [
  {
    key: "settingSources",
    off: [],
    why: "The Agent SDK loads no user, project or local settings, so the serving account's MCP servers, hooks and plugins never reach a request.",
    evidence:
      "packages/cli/daemon/src/native-runtime/claude-tool-sdk-options.ts:59",
  },
  {
    key: "tools",
    off: [],
    why: "Built-in tools are stripped; only the daemon's own caller-tool MCP server is offered.",
    evidence:
      "packages/cli/daemon/src/native-runtime/claude-tool-sdk-options.ts:60",
  },
];

const fragmentOf = (
  request: TAdapterRequest,
): Readonly<Record<string, unknown>> =>
  request.form === "runtime"
    ? request.config
    : (request.body as Readonly<Record<string, unknown>>);

/**
 * The `claude -p` flags the stream-json bridge always runs sealed with, from
 * the adapter's isolation data (`true` is a bare flag, a string its value).
 */
export const claudeStreamJsonIsolationArgv = (): string[] =>
  Object.entries(
    fragmentOf(claudeStreamJsonAdapter.isolate(PUBLIC_TOOL_SCOPES)),
  ).flatMap(([flag, value]) =>
    value === true ? [flag] : typeof value === "string" ? [flag, value] : [],
  );

/**
 * The Agent SDK options the facade always runs sealed with, from the adapter's
 * isolation data: no setting sources, no built-in tools.
 */
export const claudeSdkIsolationOptions = (): {
  readonly settingSources: [];
  readonly tools: string[];
} => {
  const fragment = fragmentOf(
    claudeSdkFacadeAdapter.isolate(PUBLIC_TOOL_SCOPES),
  );
  const { settingSources, tools } = fragment;
  if (
    !Array.isArray(settingSources) ||
    settingSources.length > 0 ||
    !Array.isArray(tools) ||
    tools.length > 0
  ) {
    throw new Error("the Claude SDK isolation must turn both lists off");
  }
  return { settingSources: [], tools: [] };
};

export const claudeStreamJsonAdapter: TVariantAdapter = noKindsAdapter(
  "claude_code",
  "stream-json",
  CLAUDE_STREAM_JSON_ISOLATION,
);
export const claudeSdkFacadeAdapter: TVariantAdapter = noKindsAdapter(
  "claude_code",
  "sdk-facade",
  CLAUDE_SDK_ISOLATION,
);
export const cursorAcpAdapter: TVariantAdapter = noKindsAdapter(
  "cursor",
  "acp",
);
export const antigravityAcpAdapter: TVariantAdapter = noKindsAdapter(
  "antigravity",
  "acp",
);
export const antigravityStreamJsonAdapter: TVariantAdapter = noKindsAdapter(
  "antigravity",
  "stream-json",
);

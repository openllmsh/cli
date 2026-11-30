/**
 * Variant adapters for the bridges that serve no hosted tool kind (issue
 * #1120 §3): Claude's `stream-json` passes `--tools ""` (`claude-spawn.ts`)
 * and its SDK facade sets `tools: []` (`claude-tool-sdk-options.ts`); Cursor
 * and Antigravity declare no hosted kinds, and their caller tools ride the
 * daemon's MCP server unaffected.
 */
import type { TIsolateSwitch, TVariantAdapter } from "@openllmsh/sdk/protocol";
import { noKindsAdapter } from "@openllmsh/sdk/protocol";

// The Claude bridges already run sealed. The switches below are declared as
// data so the contract's `isolate(scopes)` has them when step 4 (T12) wires it;
// today they are always off, whatever the scopes.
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

/**
 * Variant adapters for the bridges that serve no hosted tool kind (issue
 * #1120 §3): Claude's `stream-json` passes `--tools ""` (`claude-spawn.ts`)
 * and its SDK facade sets `tools: []` (`claude-tool-sdk-options.ts`); Cursor
 * and Antigravity declare no hosted kinds, and their caller tools ride the
 * daemon's MCP server unaffected.
 */
import type { TVariantAdapter } from "@openllmsh/sdk/protocol";
import { noKindsAdapter } from "@openllmsh/sdk/protocol";

export const claudeStreamJsonAdapter: TVariantAdapter = noKindsAdapter(
  "claude_code",
  "stream-json",
);
export const claudeSdkFacadeAdapter: TVariantAdapter = noKindsAdapter(
  "claude_code",
  "sdk-facade",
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

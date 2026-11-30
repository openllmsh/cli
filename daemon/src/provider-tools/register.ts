import { createClaudeToolHost } from "./claude-host";
import { stopClaudeMcpServeSessions } from "./claude-mcp-serve";
import { createCodexToolHost } from "./codex-host";
import { registerProviderToolHost } from "./host-registry";

/** Register the tool hosts this daemon runs (called once at boot). */
export const registerProviderToolHosts = (): void => {
  registerProviderToolHost(createClaudeToolHost());
  registerProviderToolHost(createCodexToolHost());
};

/** Stop the long-lived tool-host children (daemon shutdown). */
export const stopProviderToolHosts = (): Promise<void> =>
  stopClaudeMcpServeSessions();

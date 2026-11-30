import { sweepStaleArtifactDirs } from "./artifact-adapter";
import { createClaudeToolHost } from "./claude-host";
import { stopClaudeMcpServeSessions } from "./claude-mcp-serve";
import { createCodexToolHost } from "./codex-host";
import { clearProviderToolListingCache } from "./handler";
import {
  clearProviderToolHosts,
  registerProviderToolHost,
} from "./host-registry";

/** Register the tool hosts this daemon runs (called once at boot). */
export const registerProviderToolHosts = (): void => {
  sweepStaleArtifactDirs();
  registerProviderToolHost(createClaudeToolHost());
  registerProviderToolHost(createCodexToolHost());
};

/**
 * Stop the long-lived tool-host children and forget the hosts and the tool
 * listings cached from them (daemon shutdown).
 */
export const stopProviderToolHosts = async (): Promise<void> => {
  clearProviderToolHosts();
  clearProviderToolListingCache();
  await stopClaudeMcpServeSessions();
};

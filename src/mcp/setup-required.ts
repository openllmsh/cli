/**
 * The MCP server `openllm mcp` serves when no usable API key is configured.
 *
 * Exiting left MCP clients with a bare "failed to connect". This tiny server
 * instead tells the agent, and the user reading its output, how to finish
 * setup. It carries no gateway tools and no secret.
 */

import { McpServer } from "@modelcontextprotocol/server";
import { CLI_VERSION, exportedApiKey } from "../env";
import { invalidExportedKeyDiagnostic } from "../onboarding";

export const SETUP_REQUIRED_TOOL = "openllm_setup_required";

/** Set by the npm launcher (`packages/cli/npm`), whose binary is not on PATH. */
const LAUNCHER_ENV = "OPENLLM_MCP_LAUNCHER";

const loginCommand = (): string =>
  process.env[LAUNCHER_ENV] === "npx"
    ? "npx -y @openllmsh/mcp login"
    : "openllm login";

export const setupGuidance = (): string =>
  // An exported key outranks a saved one, so signing in can't fix a bad one.
  exportedApiKey() !== undefined
    ? `${invalidExportedKeyDiagnostic().trim()}\nIt may come from this MCP server's own \`env\` settings. Then reconnect the MCP server.`
    : `OpenLLM isn't signed in on this computer.\nRun \`${loginCommand()}\` in a terminal and finish in the browser, then reconnect the MCP server.\nNo browser here? Set OPENLLM_API_KEY through your MCP client's secret storage instead. Never paste a key into chat.`;

export const createSetupRequiredServer = (): McpServer => {
  const guidance = setupGuidance();
  const server = new McpServer(
    { name: "openllm", version: CLI_VERSION },
    { capabilities: { tools: {} }, instructions: guidance },
  );
  server.registerTool(
    SETUP_REQUIRED_TOOL,
    {
      description:
        "OpenLLM has no working API key yet, so its tools are unavailable. Call this to see how to finish setup.",
      annotations: { readOnlyHint: true },
    },
    () => ({ content: [{ type: "text", text: guidance }] }),
  );
  return server;
};

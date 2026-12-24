/**
 * Full command tree for `openllm`. Loaded only after `main.ts` decides the
 * invocation is not a self-only version print.
 */

import { CLI_VERSION, printSelfVersion } from "./cli-version";
import { CLIENTS, isClientId, parseClientFlags } from "./clients/registry";
import type { TExecGroup, TMcpGroup } from "./commands";
import {
  AUTO_UPDATE_ACTIONS,
  EXEC_GROUPS,
  EXEC_VERBS,
  helpText,
  MCP_ONLY_GROUPS,
  normalizeMcpGroup,
} from "./commands";
import { runCompletionCommand } from "./completion";
import type { TDaemonLifecycleCommand } from "./daemon-delegation";
import { runManagedDaemonCommand } from "./daemon-delegation";
import {
  DOCTOR_REPORT_USAGE,
  isDoctorReportingVerb,
  runDoctorReportCommand,
} from "./doctor-report-cmd";
import type { TLifecycleCommand } from "./lifecycle-args";
import { lifecycleUsage, parseLifecycleArgs } from "./lifecycle-args";
import { runSetup } from "./setup-cmd";
import { runUninstall } from "./uninstall-cmd";
import { runUpdate } from "./update-cmd";

/** Re-export alias kept local so help/usage never load `mcp/server`. */
const MCP_GROUPS = MCP_ONLY_GROUPS;

const HELP = helpText(CLI_VERSION);

const PROMPT_FLAGS: readonly string[] = [
  "-p",
  "--prompt",
  "-m",
  "--model",
  "-s",
  "--system",
  "--no-stream",
  "--json",
  "--output-format",
];
/** Whether an argv token is a prompt-passing CLI flag. */
const isPromptFlag = (s: string): boolean =>
  PROMPT_FLAGS.includes(s) || /^--(prompt|model|system|output-format)=/.test(s);

/** Whether a CLI group should exec through to a client. */
const isExecGroup = (s: string): s is TExecGroup =>
  (EXEC_GROUPS as readonly string[]).includes(s);

/** `-h`/`--help` anywhere in a subcommand's args → print its usage, exit 0. */
const wantsHelp = (rest: readonly string[]): boolean =>
  rest.includes("-h") || rest.includes("--help");

/** Print top-level CLI usage to stderr. */
const usage = (text: string, exit: number): never => {
  (exit === 0 ? process.stdout : process.stderr).write(text);
  return process.exit(exit);
};

const MCP_USAGE = `usage: openllm mcp [--only <group>]

Run the unified MCP server over stdio (what mcpServers.openllm executes).
Groups: ${MCP_GROUPS.join(" | ")} (default: all; --only is for debugging).
Requires a configured API key. Run \`openllm start\` interactively to sign in and paste one when prompted.
`;

const EXEC_USAGE = `usage: openllm exec <group> <verb> [...]

Run a CLI utility — the one-shot path the plugin hooks + scripts use
(hooks can't speak MCP stdio; this is the same code over argv/stdout).

${EXEC_GROUPS.map((g) => `  openllm exec ${g} <${EXEC_VERBS[g].join("|")}>`).join("\n")}

  ctx index      --path <dir> [--force]        index a repo for semantic search
  ctx search     --path <dir> --query <q> [--limit N]
  ctx status     --path <dir>                  indexing progress/state
  ctx index-docs --url <url> [--force]         index a docs site
  ctx session-start|reindex-on-edit|grep-nudge  client hook event on stdin
  memory recall                              recall from a hook event on stdin
  memory extract                             start background memory extraction
`;

const API_USAGE = `usage: openllm api --spec

Print the embedded OpenAPI spec (the exact document the gateway serves at
/api/swagger; also the source of the MCP native-API tools).
`;

const SETUP_USAGE = `usage: openllm setup

Post-install setup: symlink openllm onto your PATH (/usr/local/bin or
~/.local/bin) and install shell completion for your current shell
(bash/zsh/fish). Idempotent — safe to re-run. Needed after a dashboard
(daemon-driven) install, which runs sandboxed and can't touch PATH dirs.
`;

const SELF_UPDATE_USAGE = `usage: openllm self-update

Converge this binary to the gateway's pinned release: fetch
/api/cli/version, download + sha256-verify the target, atomic swap.
Source builds (0.0.0-dev) never self-update.
`;

const UPDATE_USAGE = `usage: openllm update

Update the FULL product: rerun the trusted installer from your configured
gateway origin so the daemon AND CLI binaries converge and install invariants
are re-enforced. Distinct from \`self-update\` (CLI binary only) and from the
daemon's background \`auto-update\` preference. Preserves your env file and
never installs vendor CLIs or edits your shell.
`;

const STATUS_USAGE = `usage: openllm status

Show the local daemon status — a mirror of \`openllmd status\` (service
registration, supervisor state, a live /status probe, and paths).
`;

const AUTO_UPDATE_USAGE = `usage: openllm auto-update <on|off|status>

Read or change the managed daemon automatic-update preference.
`;

const COMPLETION_USAGE = `usage: openllm completion <bash|zsh|fish|install>

Print a completion script for a shell, or \`install\` to wire it into your
rc (~/.zshrc, ~/.bashrc) / fish completions dir automatically.
`;

/** Per-client usage — shown for `openllm <client> -h` of a SESSION client.
 *  Always-on clients print their own (`runRaycastCommand`, `runChatgptCommand`). */
const clientUsage = (id: string): string => {
  const client = CLIENTS[id as keyof typeof CLIENTS];
  const dangerous =
    client.dangerousFlag !== undefined
      ? `  openllm -d ${id}    skip every approval prompt (${client.dangerousFlag})\n`
      : "";
  const sessionFlags =
    client.daemonCli === undefined ? "" : "[--new|--attach [id]] ";
  const sessionSelection =
    client.daemonCli === undefined
      ? ""
      : `  openllm --new ${id}          always start a fresh session
  openllm --attach ${id}       attach to the best match without being asked
  openllm --attach <id> ${id}  attach to a specific session (id or prefix)

When ${client.name} sessions are already running on this machine — started here
OR from the browser — they are offered before a new one starts. Attaching joins
the LIVE session alongside any other viewer; it is not a vendor \`--resume\`.
List them any time with \`openllm sessions list\`.
`;
  return `usage: openllm [-d] ${sessionFlags}${id} [...args]

Runs ${client.name} through OpenLLM. EVERY argument after \`${id}\` is forwarded
to ${client.bin} verbatim, so \`openllm ${id} <args>\` behaves exactly like
\`${client.bin} <args>\` — including \`-d\` if ${client.bin} defines it.

${client.note}

openllm's own flags go BEFORE the client name:
${dangerous}
${sessionSelection}

The gateway is chosen automatically: your local daemon if it answers (no cloud
round trip), else the cloud origin, which tunnels subscription hops to one of
your online devices. Both come from ~/.openllm/.env (.dev.env in dev).

  openllm ${id} -- --help   # \`--\` also works, though nothing after the
                          # client name is ever read by openllm
`;
};

/** Dispatch `openllm` argv to client runners, setup, and daemon helpers. */
export const runCli = async (argv: readonly string[]): Promise<void> => {
  // OUR client flags sit BEFORE the subcommand (`openllm -d -r claude …`), so
  // they're stripped here — everything after the client name belongs to the
  // client. See `parseClientFlags` for why position matters (`-d` collides
  // with claude's --debug).
  const clientFlags = parseClientFlags([...argv]);
  const cmd = clientFlags.rest[0];
  if (clientFlags.sessionSelectionError !== undefined) {
    process.stderr.write(`[openllm] ${clientFlags.sessionSelectionError}\n`);
    process.exit(2);
  }
  const rest = clientFlags.rest.slice(1);

  // Client subcommands are dispatched from the registry (the SSOT) rather than
  // hand-written cases, so help/completion/dispatch can't drift.
  if (cmd !== undefined && isClientId(cmd)) {
    const client = CLIENTS[cmd];
    // ONLY a LEADING -h/--help is ours; anywhere else it belongs to the client
    // (`openllm claude --resume -h` must reach the client). `--` forwards it.
    // An always-on client (Raycast, ChatGPT) owns its help: its runner prints
    // the full usage (verbs, the daemon's real port, when to re-run), which
    // the registry note here can't carry.
    if (
      (rest[0] === "-h" || rest[0] === "--help") &&
      client.mode !== "always-on"
    ) {
      return usage(clientUsage(cmd), 0);
    }
    if (client.id === "hermes") {
      const { runHermesCommand } = await import("./clients/hermes");
      return process.exit(await runHermesCommand(rest, clientFlags));
    }
    const { isAlwaysOnClientId, runAlwaysOnCommand } = await import(
      "./clients/always-on"
    );
    if (isAlwaysOnClientId(client.id)) {
      return process.exit(
        await runAlwaysOnCommand(client.id, rest, clientFlags),
      );
    }
    const { runSessionClient } = await import("./clients/session");
    return process.exit(await runSessionClient(client, rest, clientFlags));
  }

  // One-shot inference: `openllm -p <prompt> [-m <model>]` (flags in any order).
  if (cmd !== undefined && isPromptFlag(cmd)) {
    const { CHAT_USAGE, runChat } = await import("./chat-cmd");
    if (wantsHelp(clientFlags.rest)) return usage(CHAT_USAGE, 0);
    return process.exit(await runChat(clientFlags.rest));
  }

  switch (cmd) {
    case "mcp": {
      if (wantsHelp(rest)) return usage(MCP_USAGE, 0);
      const onlyIdx = rest.indexOf("--only");
      let groups: readonly TMcpGroup[] = MCP_GROUPS;
      if (onlyIdx >= 0) {
        const raw = rest[onlyIdx + 1] ?? "";
        const g = normalizeMcpGroup(raw);
        if (!g) {
          process.stderr.write(
            `unknown group "${raw}" — expected one of: ${MCP_GROUPS.join(", ")}\n`,
          );
          process.exit(2);
        }
        groups = [g];
      }
      const { runMcpServer } = await import("./mcp/server");
      await runMcpServer(groups);
      break;
    }
    // Code search was removed. Hook configs written by released clients may
    // still call `openllm ctx …` / `openllm exec ctx …`; exit quietly rather
    // than failing every hook. Hidden from help/completion.
    case "ctx":
      return process.exit(0);
    case "exec": {
      if (rest.length === 0 || wantsHelp(rest)) {
        return usage(EXEC_USAGE, rest.length === 0 ? 2 : 0);
      }
      const group = rest[0];
      if (group === "ctx") return process.exit(0);
      if (!isExecGroup(group)) {
        process.stderr.write(
          `unknown exec group "${group}" — expected one of: ${EXEC_GROUPS.join(", ")}\n\n${EXEC_USAGE}`,
        );
        process.exit(2);
      }
      const verb = rest[1] ?? "";
      if (!(EXEC_VERBS[group] as readonly string[]).includes(verb)) {
        return usage(EXEC_USAGE, 2);
      }
      switch (group) {
        case "memory": {
          const { runMemoryHookCommand } = await import(
            "./memory-hooks/command"
          );
          return process.exit(await runMemoryHookCommand(rest.slice(1)));
        }
        case "agent": {
          const { runAgentHookCommand } = await import("./agent-hook-cmd");
          return process.exit(await runAgentHookCommand(rest.slice(2)));
        }
        case "ad": {
          const { runAdHookCommand } = await import("./ad-hook-cmd");
          return process.exit(await runAdHookCommand(rest.slice(1)));
        }
      }
      break;
    }
    case "api": {
      if (wantsHelp(rest)) return usage(API_USAGE, 0);
      if (rest[0] === "--spec") {
        const { default: spec } = await import(
          "@openllmsh/sdk/openapi/spec.json"
        );
        process.stdout.write(`${JSON.stringify(spec, null, 2)}\n`);
        process.exit(0);
      }
      return usage(API_USAGE, 2);
    }
    case "login": {
      const { LOGIN_USAGE, runLogin } = await import("./login-cmd");
      if (wantsHelp(rest)) return usage(LOGIN_USAGE, 0);
      return process.exit(await runLogin(rest));
    }
    case "config": {
      const { CONFIG_USAGE, runConfig } = await import("./config-cmd");
      if (wantsHelp(rest)) return usage(CONFIG_USAGE, 0);
      return process.exit(runConfig(rest));
    }
    case "setup":
      if (wantsHelp(rest)) return usage(SETUP_USAGE, 0);
      return process.exit(runSetup());
    case "completion":
      if (wantsHelp(rest)) return usage(COMPLETION_USAGE, 0);
      return process.exit(runCompletionCommand(rest));
    case "start":
    case "stop":
    case "restart": {
      const command = cmd as TDaemonLifecycleCommand & TLifecycleCommand;
      if (wantsHelp(rest)) return usage(lifecycleUsage(command), 0);
      const parsed = parseLifecycleArgs(command, rest);
      if (parsed === null) return usage(lifecycleUsage(command), 2);
      if (parsed.needsCredential) {
        // The one credential gate: browser sign-in, or `--api-key` to paste.
        const { requireCliApiKey } = await import("./onboarding");
        const gate = await requireCliApiKey("human", undefined, {
          apiKeyEntry: parsed.apiKeyEntry,
        });
        if (!gate.ok) {
          process.stderr.write(gate.message);
          return process.exit(1);
        }
      }
      // Start the daemon first so serving is never delayed by vendor installs.
      // Full mode then provisions missing vendor CLIs (same install.sh path as
      // first-run) — bounded and best-effort; failures are reported, not fatal.
      const exitCode = await runManagedDaemonCommand(command);
      if (command === "start" && exitCode === 0) {
        const { isMinimalSetupMode } = await import("./setup-mode");
        if (!isMinimalSetupMode()) {
          const { provisionMissingVendorClis } = await import(
            "./vendor-provision"
          );
          const provisionCode = await provisionMissingVendorClis();
          if (provisionCode !== 0) {
            process.stderr.write(
              `[start] vendor provisioning finished with exit ${provisionCode}\n`,
            );
          }
        }
      }
      return process.exit(exitCode);
    }
    case "auth": {
      const { authHelp } = await import("./generated/local-auth");
      if (rest.length === 0 || wantsHelp(rest))
        return usage(authHelp("openllm"), 0);
      return process.exit(await runManagedDaemonCommand("auth", rest));
    }
    case "status":
      if (wantsHelp(rest)) return usage(STATUS_USAGE, 0);
      if (rest.length > 0) return usage(STATUS_USAGE, 2);
      return process.exit(await runManagedDaemonCommand("status"));
    case "devices": {
      const { DEVICES_USAGE, runDevicesCommand } = await import(
        "./devices-cmd"
      );
      if (wantsHelp(rest)) return usage(DEVICES_USAGE, 0);
      return process.exit(await runDevicesCommand(rest));
    }
    case "auto-update": {
      if (wantsHelp(rest)) return usage(AUTO_UPDATE_USAGE, 0);
      const action = rest[0] ?? "";
      if (
        rest.length !== 1 ||
        !(AUTO_UPDATE_ACTIONS as readonly string[]).includes(action)
      ) {
        return usage(AUTO_UPDATE_USAGE, 2);
      }
      return process.exit(
        await runManagedDaemonCommand("auto-update", [action]),
      );
    }
    case "update":
      if (wantsHelp(rest)) return usage(UPDATE_USAGE, 0);
      if (rest.length > 0) return usage(UPDATE_USAGE, 2);
      return process.exit(await runUpdate());
    case "self-update": {
      if (wantsHelp(rest)) return usage(SELF_UPDATE_USAGE, 0);
      const { runSelfUpdate } = await import("./self-update");
      await runSelfUpdate();
      break;
    }
    case "sessions": {
      const { runSessionsCommand } = await import("./sessions-cmd");
      return process.exit(await runSessionsCommand(rest));
    }
    case "uninstall":
      return process.exit(await runUninstall(rest));
    case "doctor": {
      const verb = rest[0];
      if (verb !== undefined && isDoctorReportingVerb(verb)) {
        return process.exit(await runDoctorReportCommand(rest));
      }
      if (verb === "launchers") {
        // Help lives in runDoctorLaunchers (DOCTOR_LAUNCHERS_USAGE) — one source.
        const { runDoctorLaunchers } = await import("./doctor-launchers-cmd");
        return process.exit(await runDoctorLaunchers(rest.slice(1)));
      }
      if (wantsHelp(rest)) {
        // DOCTOR_REPORT_USAGE already lists `doctor launchers` — do not append
        // a third copy (CodeRabbit 4341596181 / audit item 7).
        process.stdout.write(
          `${DOCTOR_REPORT_USAGE}\nLegacy leftover scan (does not upload diagnostics):\n  openllm doctor [--fix] [--ai] [--model <alias>] [-c]\n`,
        );
        return process.exit(0);
      }
      const { runDoctor } = await import("./doctor-cmd");
      return process.exit(await runDoctor(rest));
    }
    case "version":
    case "-v":
    case "--version":
      return printSelfVersion();
    case undefined:
    case "help":
    case "-h":
    case "--help":
      process.stdout.write(HELP);
      return process.exit(cmd === undefined ? 2 : 0);
    default:
      process.stderr.write(`unknown command "${cmd}"\n\n${HELP}`);
      process.exit(2);
  }
};

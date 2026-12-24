/**
 * npx launcher for the OpenLLM MCP server. Zero dependencies.
 *
 * The server is the compiled `openllm` binary (`openllm mcp`). This resolves
 * one in order: OPENLLM_BIN, the binary the installer put in ~/.openllm/bin,
 * then a SHA-256-verified download of the pinned GitHub release into
 * ~/.openllm/mcp/<tag>/. It then runs `openllm mcp` with stdio inherited, or
 * `openllm login` for `npx @openllmsh/mcp login`: a downloaded binary is not
 * on PATH, so this is how an npx user signs in.
 * Everything human-readable goes to stderr; stdout belongs to JSON-RPC.
 *
 * `pins.json` is written by `scripts/build-npm.ts` from `manifest.ts`.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const readPins = () =>
  JSON.parse(readFileSync(new URL("./pins.json", import.meta.url), "utf8"));

const INSTALLER = "curl -fsSL https://www.openllm.sh/install | bash";

/** Release asset target for a Node platform/arch, or undefined. */
export const releaseTarget = (platform, arch) => {
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "darwin" && arch === "x64") return "darwin-x64-baseline";
  if (platform === "linux" && arch === "x64") return "linux-x64-baseline";
  if (platform === "linux" && arch === "arm64") return "linux-arm64";
  return undefined;
};

export const assetUrl = (pins, target) =>
  `https://github.com/${pins.repo}/releases/download/${pins.tag}/openllm-${target}.gz`;

const isExecutable = (file) => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const binaryRoot = (home) => join(home, ".openllm", "mcp");

/** Releases already downloaded, other than `tag`, newest download first. */
const otherReleases = (root, tag) => {
  let entries;
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  return entries
    .filter(
      (entry) => entry !== tag && isExecutable(join(root, entry, "openllm")),
    )
    .map((entry) => ({
      dir: join(root, entry),
      at: statSync(join(root, entry, "openllm")).mtimeMs,
    }))
    .sort((x, y) => y.at - x.at)
    .map(({ dir }) => dir);
};

/** Download, decompress and verify the pinned binary; returns its path.
 * @param {{pins?: {repo:string,tag:string,sha256:Record<string,string>}, home?:string, platform?:string, arch?:string, fetchImpl?:(url:string, options:RequestInit)=>Promise<Response>, log?:(line:string)=>void}} [options]
 */
export const ensureBinary = async ({
  pins = readPins(),
  home = homedir(),
  platform = process.platform,
  arch = process.arch,
  fetchImpl = fetch,
  log = (line) => process.stderr.write(`${line}\n`),
} = {}) => {
  const target = releaseTarget(platform, arch);
  if (target === undefined)
    throw new Error(
      `no OpenLLM binary for ${platform}/${arch}. Install from https://www.openllm.sh instead (${INSTALLER}).`,
    );
  const expected = pins.sha256[target];
  if (!expected)
    throw new Error(`release ${pins.tag} has no ${target} binary pinned`);
  const root = binaryRoot(home);
  const dir = join(root, pins.tag);
  const dest = join(dir, "openllm");
  if (isExecutable(dest)) return dest;
  log(
    `[openllm-mcp] downloading openllm ${pins.tag} (${target}), about 55 MB...`,
  );
  const res = await fetchImpl(assetUrl(pins, target), { redirect: "follow" });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const binary = gunzipSync(Buffer.from(await res.arrayBuffer()));
  const actual = createHash("sha256").update(binary).digest("hex");
  if (actual !== expected)
    throw new Error(
      `checksum mismatch for ${target} (expected ${expected.slice(0, 12)}..., got ${actual.slice(0, 12)}...). Refusing to run it.`,
    );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const staged = `${dest}.${process.pid}.tmp`;
  try {
    writeFileSync(staged, binary, { mode: 0o755 });
    renameSync(staged, dest);
  } finally {
    rmSync(staged, { force: true });
  }
  // ~120 MB each. The newest other release stays: a running client may have
  // started it, and two versions of this package can be in use side by side.
  for (const old of otherReleases(root, pins.tag).slice(1))
    rmSync(old, { recursive: true, force: true });
  return dest;
};

/** The argument that makes this package only download its pinned binary. */
const FETCH = "--fetch-binary";

/** Download the pinned binary in a process that outlives this one. */
const fetchInBackground = () => {
  spawn(process.execPath, [process.argv[1], FETCH], {
    detached: true,
    stdio: "ignore",
  })
    .once("error", () => {})
    .unref();
};

/**
 * Which binary to run: env override, installed copy, or a pinned download.
 *
 * npx moves to a new version of this package by itself, and an MCP client
 * gives a server only seconds to answer. So when an earlier release is already
 * here, run that one now and download the new one for the next start.
 */
export const resolveBinary = async (opts = {}) => {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const override = env.OPENLLM_BIN?.trim();
  if (override) {
    if (!isExecutable(override))
      throw new Error(`OPENLLM_BIN is not an executable file: ${override}`);
    return override;
  }
  const installed = join(home, ".openllm", "bin", "openllm");
  if (isExecutable(installed)) return installed;
  const root = binaryRoot(home);
  const { tag } = opts.pins ?? readPins();
  const [previous] = otherReleases(root, tag);
  if (previous !== undefined && !isExecutable(join(root, tag, "openllm"))) {
    (opts.background ?? fetchInBackground)();
    return join(previous, "openllm");
  }
  return ensureBinary({ ...opts, home });
};

/** The `openllm` arguments for this package's own: `login …`, else the server. */
export const openllmArgs = (args) =>
  args[0] === "login" ? args : ["mcp", ...args];

/** Run `openllm` for `args`; resolves with its exit code. */
export const main = async (args, opts = {}) => {
  if (args[0] === FETCH) {
    await ensureBinary(opts);
    return 0;
  }
  const env = opts.env ?? process.env;
  const bin = await resolveBinary(opts);
  const downloaded = bin.startsWith(binaryRoot(opts.home ?? homedir()));
  return new Promise((resolve, reject) => {
    const child = spawn(bin, openllmArgs(args), {
      stdio: "inherit",
      // Read by the CLI's setup guidance, to name the sign-in command that
      // works here (`packages/cli/src/mcp/setup-required.ts`).
      env: {
        ...env,
        OPENLLM_MCP_LAUNCHER: "npx",
        // A downloaded binary stays the one whose digest was checked: this
        // package's own version updates it, never the CLI's self-update.
        ...(downloaded && { OPENLLM_NO_UPDATE_CHECK: "1" }),
      },
    });
    const forward = (signal) => () => child.kill(signal);
    for (const signal of ["SIGINT", "SIGTERM"])
      process.once(signal, forward(signal));
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
};

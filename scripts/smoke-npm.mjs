/**
 * Prove a packed `@openllmsh/mcp` tarball works BEFORE it is published:
 * install it into an empty project, start it signed out under a clean HOME,
 * and check that it answers MCP with the sign-in tool. That covers the
 * download, the checksum and the server itself.
 *
 * Usage: node scripts/smoke-npm.mjs <path-to-tarball.tgz>
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const TIMEOUT_MS = 180_000;
const tarball = process.argv[2];
if (tarball === undefined) {
  console.error("usage: node scripts/smoke-npm.mjs <tarball.tgz>");
  process.exit(2);
}

const dir = mkdtempSync(join(tmpdir(), "mcp-smoke-"));
process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
writeFileSync(join(dir, "package.json"), '{"private":true}');
execFileSync("npm", ["install", "--no-audit", "--no-fund", resolve(tarball)], {
  cwd: dir,
  stdio: ["ignore", "inherit", "inherit"],
});

const { OPENLLM_API_KEY: _key, ...env } = process.env;
const child = spawn(join(dir, "node_modules", ".bin", "openllm-mcp"), [], {
  env: { ...env, HOME: dir },
  stdio: ["pipe", "pipe", "inherit"],
});
const finish = (code, message) => {
  console.log(message);
  child.kill();
  process.exit(code);
};
setTimeout(() => finish(1, "smoke failed: no answer in time"), TIMEOUT_MS);
child.once("error", (err) => finish(1, `smoke failed: ${err.message}`));
child.once("exit", (code) =>
  finish(1, `smoke failed: the server exited (${code}) instead of answering`),
);

let output = "";
child.stdout.on("data", (chunk) => {
  output += chunk;
  if (output.includes('"openllm_setup_required"')) finish(0, "smoke passed");
});
const send = (message) =>
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
send({
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "smoke", version: "0" },
  },
});
send({ method: "notifications/initialized" });
send({ id: 2, method: "tools/list" });

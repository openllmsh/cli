/**
 * Stage the `@openllmsh/mcp` npm package (`npm/`) for one release: copy the
 * launcher, write the pinned binary digests from `manifest.ts`, and stamp the
 * release version into the manifest and the MCP Registry entry.
 *
 * Runs in the public mirror's `.github/workflows/npm-publish.yml`, before any
 * `bun install`, so it may only import what needs no dependencies.
 *
 * Usage: bun scripts/build-npm.ts <new-output-dir>
 *   → <out>/package/     the package to pack
 *   → <out>/server.json  the registry entry
 */

import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLI_RELEASE } from "../manifest";
import pkg from "../npm/package.json" with { type: "json" };
import server from "../npm/server.json" with { type: "json" };
import type { TCliRelease } from "../release-types";

const SOURCE = join(import.meta.dir, "..", "npm");

export const buildNpmPackage = (
  out: string,
  release: TCliRelease = CLI_RELEASE,
): void => {
  const { repo, tag, sha256 } = release;
  if (!tag.startsWith("v"))
    throw new Error("build-npm: the manifest pins no published release");
  const version = tag.slice(1);
  const dir = join(out, "package");
  mkdirSync(dir, { recursive: true });
  for (const entry of ["bin", "lib", "README.md"])
    cpSync(join(SOURCE, entry), join(dir, entry), { recursive: true });
  cpSync(join(SOURCE, "..", "LICENSE"), join(dir, "LICENSE"));

  const writeJson = (path: string, value: unknown): void =>
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  writeJson(join(dir, "lib", "pins.json"), { repo, tag, sha256 });
  writeJson(join(dir, "package.json"), { ...pkg, version });
  writeJson(join(out, "server.json"), {
    ...server,
    version,
    packages: server.packages.map((entry) => ({ ...entry, version })),
  });
};

if (import.meta.main) {
  const out = process.argv[2];
  if (out === undefined) {
    console.error("usage: bun scripts/build-npm.ts <output-dir>");
    process.exit(2);
  }
  buildNpmPackage(out);
}

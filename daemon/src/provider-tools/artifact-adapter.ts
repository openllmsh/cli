/**
 * The Artifact adapter: the caller sends the page CONTENT; the daemon writes
 * it to a private temporary directory, hands that file to the tool, and
 * removes the directory afterwards. A path from the caller is never used (the
 * caller is on another machine, and a path would read this one).
 *
 * `Artifact`'s own input takes a local `file_path` (live 2026-11-30: a publish
 * with a local `file_path` returned a claude.ai URL, audience owner), which is
 * what the adapter fills in. Nothing else about the input is invented: every
 * other argument the caller sent passes through untouched.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { daemonTempDir } from "../sandbox/working-set/base";

/** Argument names that would carry a caller-chosen path. */
const PATH_KEYS: ReadonlySet<string> = new Set([
  "file_path",
  "filePath",
  "path",
  "paths",
  "file",
  "files",
  "cwd",
  "directory",
  "dir",
]);

export type TArtifactRefusal = {
  readonly status: 400;
  readonly message: string;
};

/** Refuse any caller-supplied path (a 400 before anything runs). */
export const artifactPathRefusal = (
  args: Record<string, unknown>,
): TArtifactRefusal | null => {
  const key = Object.keys(args).find((k) => PATH_KEYS.has(k));
  return key === undefined
    ? null
    : {
        status: 400,
        message: `A path is never taken from the caller ("${key}"). Send the page as "content".`,
      };
};

/** A bare file name: a base name with a safe charset, else the default. */
const safeFileName = (raw: unknown): string => {
  if (typeof raw !== "string") return "artifact.html";
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  return cleaned.length > 0 && cleaned.length <= 100
    ? cleaned
    : "artifact.html";
};

/** The private root: `<daemon temp>/artifact`, 0700. */
const artifactRoot = (): string => {
  const root = join(daemonTempDir(), "artifact");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
};

/**
 * Run `run` with the call's arguments adapted: when `content` is present it
 * is written to a fresh 0700 `mkdtemp` directory and passed as `file_path`
 * (`filename`, a bare name, only names the file). The directory is removed in
 * `finally`, however the call ends.
 */
export const withArtifactFile = async <T>(
  args: Record<string, unknown>,
  run: (adapted: Record<string, unknown>) => Promise<T>,
): Promise<T> => {
  const { content, filename, ...rest } = args;
  if (typeof content !== "string") return run(rest);
  const dir = mkdtempSync(join(artifactRoot(), "publish-"));
  try {
    const file = join(dir, safeFileName(filename));
    writeFileSync(file, content, { mode: 0o600 });
    return await run({ ...rest, file_path: file });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

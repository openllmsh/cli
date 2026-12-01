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

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { daemonTempDir } from "../sandbox/working-set/base";

/**
 * The ONLY argument names `Artifact` takes from a caller. Everything else is
 * refused (a 400 before anything runs): the tool's own schema also takes local
 * paths, directories and file maps, which would read THIS machine.
 */
const ARTIFACT_ARGUMENTS: ReadonlySet<string> = new Set([
  "action",
  "content",
  "filename",
  "title",
  "description",
  "icon",
  "label",
  "url",
  "pin",
  "prompt",
  "page",
  "force",
  "limit",
  "scope",
  "page_token",
]);

/**
 * The actions a caller may run. `publish` sends the page as `content`; `read`
 * and `list` take none. Under `claude mcp serve` a read never counts as
 * viewing, so an update to an existing `url` goes through only with the
 * caller's explicit `force`, which replaces the live version. Destructive or
 * account-wide actions (`delete`, `pin`, `unpin`) stay local-only.
 */
const ARTIFACT_ACTIONS = ["publish", "read", "list"] as const;
const READ_ONLY_ACTIONS: ReadonlySet<string> = new Set(["read", "list"]);

/** What the host's `read` takes (Claude Code 2.1.333 refuses anything else). */
const READ_ARGUMENTS: ReadonlySet<string> = new Set([
  "action",
  "url",
  "prompt",
  "page",
]);

/** Key names that would carry a caller-chosen path, wherever they nest. */
const PATH_KEYS: ReadonlySet<string> = new Set([
  "file_path",
  "filePath",
  "path",
  "paths",
  "file",
  "files",
  "root",
  "out_dir",
  "cwd",
  "directory",
  "dir",
]);

export type TArtifactRefusal = {
  readonly status: 400;
  readonly message: string;
};

const refuse = (message: string): TArtifactRefusal => ({
  status: 400,
  message,
});

/** A path-like key anywhere inside `value` (objects and arrays), or null. Past the depth cap it refuses. */
const nestedPathKey = (value: unknown, depth = 0): string | null => {
  if (typeof value !== "object" || value === null) return null;
  if (depth > 8) return "(too deeply nested)";
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = nestedPathKey(item, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  for (const [key, inner] of Object.entries(value)) {
    if (PATH_KEYS.has(key)) return key;
    const found = nestedPathKey(inner, depth + 1);
    if (found !== null) return found;
  }
  return null;
};

/**
 * Refuse an `Artifact` call the adapter cannot make safe: an unknown or
 * path-like argument (nested too), or a `content` that is not a string. Only
 * the `Artifact` tool is adapted and held to its argument list, but a path
 * key (nested too) is refused for EVERY tool: a caller's path never reaches
 * this machine's files (`ArtifactData update { file_path }` would read one).
 */
export const artifactRefusal = (
  tool: string,
  args: Record<string, unknown>,
): TArtifactRefusal | null => {
  if (tool !== "Artifact") {
    const found = nestedPathKey(args);
    return found === null
      ? null
      : refuse(`A path is never taken from the caller ("${found}").`);
  }
  for (const key of Object.keys(args)) {
    if (PATH_KEYS.has(key)) {
      return refuse(
        `A path is never taken from the caller ("${key}"). Send the page as "content".`,
      );
    }
    if (!ARTIFACT_ARGUMENTS.has(key)) {
      return refuse(`"${key}" is not an argument of the Artifact tool here.`);
    }
  }
  const nested = nestedPathKey(args);
  if (nested !== null) {
    return refuse(`A path is never taken from the caller ("${nested}").`);
  }
  const action = args.action ?? "publish";
  if (
    typeof action !== "string" ||
    !(ARTIFACT_ACTIONS as readonly string[]).includes(action)
  ) {
    return refuse(`"action" must be one of ${ARTIFACT_ACTIONS.join(", ")}.`);
  }
  if (args.force !== undefined && typeof args.force !== "boolean") {
    return refuse('"force" must be true or false.');
  }
  if (READ_ONLY_ACTIONS.has(action)) {
    return args.content === undefined
      ? null
      : refuse(`"${action}" takes no "content".`);
  }
  if (typeof args.content !== "string") {
    return refuse('Send the page as "content", a string.');
  }
  return null;
};

/**
 * The input schema `list` advertises for `Artifact`: the host's own, with the
 * local `file_path` replaced by the `content` + `filename` this adapter takes.
 * Every other real field stays; path-like fields are not offered.
 */
export const artifactInputSchema = (
  schema: Record<string, unknown>,
): Record<string, unknown> => {
  const properties =
    typeof schema.properties === "object" &&
    schema.properties !== null &&
    !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : {};
  const kept = Object.fromEntries(
    Object.entries(properties).filter(([key]) => ARTIFACT_ARGUMENTS.has(key)),
  );
  const required = Array.isArray(schema.required)
    ? schema.required.filter(
        (key): key is string => typeof key === "string" && key in kept,
      )
    : [];
  return {
    ...schema,
    type: "object",
    properties: {
      ...kept,
      action: {
        type: "string",
        enum: [...ARTIFACT_ACTIONS],
        description:
          "publish (the default) sends the page as content; read and list take none. Updating an existing url needs force: true, which replaces its live version: read it first and check the version is the one your content builds on.",
      },
      content: {
        type: "string",
        description: "The page, as HTML. Required for publish.",
      },
      filename: {
        type: "string",
        description: "A bare file name for the page, e.g. page.html.",
      },
    },
    required,
    additionalProperties: false,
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
export const artifactRoot = (): string => {
  const root = join(daemonTempDir(), "artifact");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
};

const STALE_ARTIFACT_DIR_MS = 60 * 60_000;

/**
 * Remove `publish-*` directories a crashed daemon left behind (called at
 * daemon start and before each publish). Only directories older than an hour,
 * so a call still running is never touched.
 */
export const sweepStaleArtifactDirs = (now: number = Date.now()): void => {
  let root: string;
  try {
    root = artifactRoot();
    for (const name of readdirSync(root)) {
      if (!name.startsWith("publish-") && !name.startsWith("read-")) continue;
      const dir = join(root, name);
      try {
        if (now - statSync(dir).mtimeMs > STALE_ARTIFACT_DIR_MS) {
          rmSync(dir, { recursive: true, force: true });
        }
      } catch {
        // gone already
      }
    }
  } catch {
    // no temp dir yet: nothing to sweep
  }
};

/**
 * Run `run` with the call's arguments adapted: when `content` is present it
 * is written to a fresh 0700 `mkdtemp` directory and passed as `file_path`
 * (`filename`, a bare name, only names the file). The directory is removed in
 * `finally`, however the call ends.
 */
const ARTIFACT_DIR_GRACE_MS = 60_000;

export const withArtifactFile = async <T>(
  args: Record<string, unknown>,
  run: (adapted: Record<string, unknown>) => Promise<T>,
  /** Work `run` gave up on that may still read the file (see `onAbandoned`). */
  abandoned: readonly Promise<void>[] = [],
): Promise<T> => {
  const { content, filename, ...rest } = args;
  if (typeof content !== "string") return run(rest);
  sweepStaleArtifactDirs();
  const dir = mkdtempSync(join(artifactRoot(), "publish-"));
  try {
    const file = join(dir, safeFileName(filename));
    writeFileSync(file, content, { mode: 0o600 });
    return await run({ action: "publish", ...rest, file_path: file });
  } finally {
    releaseDir(dir, abandoned);
  }
};

/**
 * Remove `dir` once nothing can still use it: at once, or, when the child may
 * still be running an abandoned call, when it answers (bounded by a grace).
 */
const releaseDir = (dir: string, abandoned: readonly Promise<void>[]): void => {
  const remove = (): void => rmSync(dir, { recursive: true, force: true });
  if (abandoned.length === 0) {
    remove();
    return;
  }
  const grace = setTimeout(remove, ARTIFACT_DIR_GRACE_MS);
  grace.unref?.();
  void Promise.all(abandoned).then(() => {
    clearTimeout(grace);
    remove();
  });
};

/** The most of a saved page that is handed back. */
export const ARTIFACT_PAGE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * `file`'s text when it is a regular file under the daemon temp dir, within
 * the cap, written since `since` (ms). Only a file this read just saved
 * qualifies: a path that page content merely mentions — another call's
 * earlier file — is never handed back.
 */
const readSavedPage = (file: string, since: number): string | null => {
  try {
    const real = realpathSync(file);
    const root = realpathSync(daemonTempDir());
    if (!real.startsWith(root + sep)) return null;
    // Validate the opened descriptor, not the path: the file could be swapped
    // (for a FIFO, or a symlink out of the root) between a stat and a read.
    const fd = openSync(
      real,
      fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > ARTIFACT_PAGE_MAX_BYTES) return null;
      if (stat.mtimeMs < since) return null;
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
};

const ABSOLUTE_PATH = /(?:^|[\s"'`(=:])(\/[^\s"'`)<>]+)/g;

/** Absolute paths a result's strings name (the host says where it saved a page). */
const reportedPaths = (value: unknown, out: string[], depth = 0): void => {
  if (depth > WALK_DEPTH_CAP) return;
  if (typeof value === "string") {
    for (const match of value.matchAll(ABSOLUTE_PATH)) {
      const path = match[1]?.replace(/[.,;]+$/, "");
      if (path !== undefined) out.push(path);
    }
  } else if (Array.isArray(value)) {
    for (const v of value) reportedPaths(v, out, depth + 1);
  } else if (typeof value === "object" && value !== null) {
    for (const v of Object.values(value)) reportedPaths(v, out, depth + 1);
  }
};

/**
 * The page a `read` saved, when the result names a file under the daemon's
 * temp roots. Never a file anywhere else. The host's `read` takes only `url`,
 * `prompt` and `page` (Claude Code 2.1.333 refuses `out_dir`), so the adapter
 * never chooses where it saves.
 */
const savedPageOf = (result: unknown, since: number): string | null => {
  const paths: string[] = [];
  reportedPaths(result, paths);
  for (const path of paths) {
    const page = readSavedPage(path, since);
    if (page !== null) return page;
  }
  return null;
};

/**
 * Run a `read` with the caller's own arguments, then hand back the page if the
 * host saved it to a file under the daemon temp roots, so the remote caller
 * gets it inline, not a local file name.
 */
export const withArtifactRead = async <T>(
  args: Record<string, unknown>,
  run: (adapted: Record<string, unknown>) => Promise<T>,
): Promise<{ readonly result: T; readonly page: string | null }> => {
  // Filesystem mtimes can be coarser than the clock: allow one second.
  const startedAt = Date.now() - 1_000;
  const result = await run(
    Object.fromEntries(
      Object.entries(args).filter(([key]) => READ_ARGUMENTS.has(key)),
    ),
  );
  return { result, page: savedPageOf(result, startedAt) };
};

const STALE_REFUSAL =
  /\b(not|n't|never)\b[^.\n]{0,60}\b(read|viewed|fetched|seen)\b|\b(stale|outdated|newer|older)\b/i;

/**
 * Whether the host refused a publish because this session has not read the
 * artifact's latest version. The wording is the host's, so it is matched
 * loosely ("has not read", "not viewed", "stale", "newer version").
 */
export const isStaleArtifactRefusal = (result: {
  readonly isError?: boolean;
  readonly content: ReadonlyArray<Record<string, unknown>>;
}): boolean =>
  result.isError === true &&
  result.content.some(
    (part) => typeof part.text === "string" && STALE_REFUSAL.test(part.text),
  );

/** Result keys that name a local file or directory (matched by name, wherever they nest). */
const PATH_RESULT_KEY =
  /path|saved_?(to|as|file)|local_?file|out_?dir|directory/i;
const WALK_DEPTH_CAP = 16;

/** Drops path-named keys; beyond the depth cap a branch is dropped, never passed through. */
const stripPathKeys = (value: unknown, depth = 0): unknown => {
  if (typeof value !== "object" || value === null) return value;
  if (depth > WALK_DEPTH_CAP) return null;
  if (Array.isArray(value))
    return value.map((v) => stripPathKeys(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !PATH_RESULT_KEY.test(key))
      .map(([key, inner]) => [key, stripPathKeys(inner, depth + 1)]),
  );
};

const realOrSelf = (dir: string): string => {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
};

/** Local roots a saved file may sit under, most specific first. */
const localRoots = (): string[] => {
  const raw = [
    join(daemonTempDir(), "artifact"),
    daemonTempDir(),
    tmpdir(),
    homedir(),
  ];
  const all = new Set<string>();
  for (const dir of raw) {
    all.add(dir);
    all.add(realOrSelf(dir));
  }
  return [...all]
    .filter((dir) => dir.length > 1)
    .sort((a, b) => b.length - a.length);
};

/** A redactor over the roots found once (per result, so env changes still show). */
const redactorFor =
  (roots: readonly string[]) =>
  (text: string): string => {
    let out = text;
    for (const dir of roots) out = out.split(dir).join("[redacted]");
    return out;
  };

/** Every string inside `value` goes through `fn` (depth-capped like the key walk). */
const mapStrings = (
  value: unknown,
  fn: (text: string) => string,
  depth = 0,
): unknown => {
  if (typeof value === "string") return fn(value);
  if (typeof value !== "object" || value === null) return value;
  if (depth > WALK_DEPTH_CAP) return null;
  if (Array.isArray(value))
    return value.map((v) => mapStrings(v, fn, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      mapStrings(inner, fn, depth + 1),
    ]),
  );
};

const scrubTextWith =
  (redact: (text: string) => string) =>
  (text: string): string => {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null) {
        return redact(JSON.stringify(stripPathKeys(parsed)));
      }
    } catch {
      // not JSON: redact only
    }
    return redact(text);
  };

/**
 * An `Artifact` result goes to the remote caller, so it must not carry this
 * machine's filesystem paths: path-named keys are dropped (JSON text too), and
 * every string anywhere in a content part or the structured content has the
 * daemon temp dir, the OS temp dir and the home dir redacted.
 */
export const scrubArtifactResult = <
  T extends {
    content: ReadonlyArray<Record<string, unknown>>;
    structuredContent?: Record<string, unknown>;
  },
>(
  result: T,
): T => {
  const redact = redactorFor(localRoots());
  const scrubText = scrubTextWith(redact);
  return {
    ...result,
    content: result.content.map(
      (part) => mapStrings(stripPathKeys(part), scrubText) as typeof part,
    ),
    ...(result.structuredContent === undefined
      ? {}
      : {
          structuredContent: mapStrings(
            stripPathKeys(result.structuredContent),
            redact,
          ) as Record<string, unknown>,
        }),
  };
};

/**
 * Download a release binary with a STALL timeout, not a total deadline: the
 * binary is ~120 MB, and a fixed deadline cut off every connection slower than
 * size/deadline, forever. Give up only when bytes stop arriving. Shared by the
 * CLI's `openllm self-update` and the daemon updater; no dependencies beyond Node built-ins.
 *
 * A plain HTTP 404 (including after the API's 302 to a missing GitHub asset)
 * stays a normal download failure — soft-skip for a pin that omitted this
 * host's arch comes from the pin's `targets` / bootstrap `cli_targets` (or
 * the API's explicit "no binary for" JSON), never from a generic 404 here.
 */
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

export const BINARY_STALL_TIMEOUT_MS = 30_000;

export const downloadWithStallTimeout = async (
  url: string,
  onProgress?: (received: number, total: number | null) => void,
  stallMs: number = BINARY_STALL_TIMEOUT_MS,
): Promise<Buffer> => {
  const abort = new AbortController();
  let stall = setTimeout(() => abort.abort(), stallMs);
  const bump = (): void => {
    clearTimeout(stall);
    stall = setTimeout(() => abort.abort(), stallMs);
  };
  const chunks: Uint8Array[] = [];
  try {
    const res = await fetch(url, { redirect: "follow", signal: abort.signal });
    if (!res.ok) throw new Error(`binary download failed: ${res.status}`);
    if (res.body === null) throw new Error("binary download had no body");
    const length = Number(res.headers.get("content-length"));
    const total = Number.isFinite(length) && length > 0 ? length : null;
    let received = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.byteLength;
      onProgress?.(received, total);
      bump();
    }
  } catch (err) {
    if (abort.signal.aborted) throw new Error("binary download stalled");
    throw err;
  } finally {
    clearTimeout(stall);
  }
  return Buffer.concat(chunks);
};

export type TDownloadToFileOpts = {
  readonly onProgress?: (received: number, total: number | null) => void;
  readonly stallMs?: number;
  /** File mode for the written file. */
  readonly mode?: number;
};

/**
 * Same download as {@link downloadWithStallTimeout}, streamed straight to
 * `path` instead of held in memory, gunzipping the release asset on the way
 * when it starts with the gzip magic (a raw binary passes through). Returns
 * the sha-256 of the bytes WRITTEN (decompressed — what will run).
 *
 * Memory stays at a few chunks rather than the whole ~120 MB binary twice
 * over, and nothing hashes or inflates synchronously on the event loop — on a
 * 1 GB box with no swap the buffered path could freeze the whole machine.
 */
export const downloadToFileWithStallTimeout = async (
  url: string,
  path: string,
  opts: TDownloadToFileOpts = {},
): Promise<string> => {
  const stallMs = opts.stallMs ?? BINARY_STALL_TIMEOUT_MS;
  const abort = new AbortController();
  let stall = setTimeout(() => abort.abort(), stallMs);
  const bump = (): void => {
    clearTimeout(stall);
    stall = setTimeout(() => abort.abort(), stallMs);
  };
  const hash = createHash("sha256");
  try {
    const res = await fetch(url, { redirect: "follow", signal: abort.signal });
    if (!res.ok) throw new Error(`binary download failed: ${res.status}`);
    if (res.body === null) throw new Error("binary download had no body");
    const length = Number(res.headers.get("content-length"));
    const total = Number.isFinite(length) && length > 0 ? length : null;
    const reader = res.body.getReader();
    let received = 0;
    const next = async (): Promise<Uint8Array | null> => {
      const { done, value } = await reader.read();
      if (done) return null;
      received += value.byteLength;
      opts.onProgress?.(received, total);
      bump();
      return value;
    };
    // Gather at least the two gzip magic bytes before deciding: a server
    // may send a 1-byte first chunk.
    let first: Uint8Array | null = await next();
    while (first !== null && first.byteLength < 2) {
      const more = await next();
      if (more === null) break;
      const joined = new Uint8Array(first.byteLength + more.byteLength);
      joined.set(first);
      joined.set(more, first.byteLength);
      first = joined;
    }
    const gzipped =
      first !== null &&
      first.byteLength >= 2 &&
      first[0] === 0x1f &&
      first[1] === 0x8b;
    async function* body(): AsyncGenerator<Uint8Array> {
      if (first === null) return;
      yield first;
      for (;;) {
        const chunk = await next();
        if (chunk === null) return;
        yield chunk;
      }
    }
    const hashing = new Transform({
      transform(chunk: Buffer, _enc, done): void {
        hash.update(chunk);
        done(null, chunk);
      },
    });
    const out = createWriteStream(path, { mode: opts.mode ?? 0o644 });
    if (gzipped) {
      await pipeline(Readable.from(body()), createGunzip(), hashing, out);
    } else {
      await pipeline(Readable.from(body()), hashing, out);
    }
  } catch (err) {
    if (abort.signal.aborted) throw new Error("binary download stalled");
    throw err;
  } finally {
    clearTimeout(stall);
  }
  return hash.digest("hex");
};

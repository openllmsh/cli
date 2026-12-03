/**
 * Free memory and swap, read from `/proc/meminfo`, for diagnostic records
 * that may be caused by memory pressure (an event-loop stall, a self-update).
 * A Routebox has 1 GB and no swap: without these, a box frozen by memory
 * exhaustion and one frozen by anything else look the same.
 */
import { readFileSync } from "node:fs";

export type TMemorySnapshot = {
  readonly mem_available_mib?: number;
  readonly swap_total_mib?: number;
  readonly swap_free_mib?: number;
};

const FIELDS = {
  MemAvailable: "mem_available_mib",
  SwapTotal: "swap_total_mib",
  SwapFree: "swap_free_mib",
} as const;

/** Parse `/proc/meminfo` text (kB values) into MiB fields. */
export const parseMeminfo = (text: string): TMemorySnapshot => {
  const out: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const m = /^(\w+):\s+(\d+)\s+kB$/.exec(line.trim());
    if (m === null) continue;
    const key = FIELDS[m[1] as keyof typeof FIELDS];
    if (key !== undefined) out[key] = Math.round(Number(m[2]) / 1024);
  }
  return out;
};

/** Current snapshot; empty off Linux or when `/proc` can't be read. */
export const memorySnapshot = (): TMemorySnapshot => {
  if (process.platform !== "linux") return {};
  try {
    return parseMeminfo(readFileSync("/proc/meminfo", "utf8"));
  } catch {
    return {};
  }
};

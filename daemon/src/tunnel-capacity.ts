const DEFAULT_SERVED_TUNNEL_CAPACITY = 16;
const MIN_SERVED_TUNNEL_CAPACITY = 1;
const MAX_SERVED_TUNNEL_CAPACITY = 256;

/**
 * Requests past capacity wait their turn instead of being refused: one client
 * running more parallel requests than the cap (subagents, a code reviewer)
 * would otherwise see every extra request fail. Bounded by the mux's own
 * live-stream limit, and by a wait well inside the consumer's 120 s
 * response-head timeout so a refusal still reaches it as `tunnel_busy`.
 */
const MAX_QUEUED_SERVED_TUNNELS = 256;
const SERVED_TUNNEL_QUEUE_WAIT_MS = 60_000;

const configuredCapacity = (): number => {
  const raw = process.env.OPENLLM_DAEMON_MAX_SERVED_TUNNELS;
  if (raw === undefined) return DEFAULT_SERVED_TUNNEL_CAPACITY;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed)) return DEFAULT_SERVED_TUNNEL_CAPACITY;
  return Math.min(
    MAX_SERVED_TUNNEL_CAPACITY,
    Math.max(MIN_SERVED_TUNNEL_CAPACITY, parsed),
  );
};

export const servedTunnelCapacity = (): number => configuredCapacity();

let servedTunnelCount = 0;
/** FIFO of requests waiting for a slot; each hands back the slot's load. */
const waiters: Array<(load: number) => void> = [];

export const servedTunnelLoad = (): number => servedTunnelCount;

export const servedTunnelQueueLength = (): number => waiters.length;

/** An OPEN can be admitted when a slot is free or the queue has room. */
export const canAdmitServedTunnel = (): boolean =>
  servedTunnelCount < servedTunnelCapacity() ||
  waiters.length < MAX_QUEUED_SERVED_TUNNELS;

/**
 * Take a served-tunnel slot, waiting in line when all are busy. Resolves to
 * the load including this request, or `null` when the queue is full, the
 * wait outlasts `waitMs`, or `signal` aborts (the request never ran).
 */
export const acquireServedTunnel = (
  signal: AbortSignal,
  waitMs: number = SERVED_TUNNEL_QUEUE_WAIT_MS,
): Promise<number | null> => {
  if (signal.aborted) return Promise.resolve(null);
  if (waiters.length === 0 && servedTunnelCount < servedTunnelCapacity()) {
    servedTunnelCount += 1;
    return Promise.resolve(servedTunnelCount);
  }
  if (waiters.length >= MAX_QUEUED_SERVED_TUNNELS) return Promise.resolve(null);
  return new Promise<number | null>((resolve) => {
    const leave = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      const index = waiters.indexOf(grant);
      if (index >= 0) waiters.splice(index, 1);
    };
    const grant = (load: number): void => {
      leave();
      resolve(load);
    };
    const onAbort = (): void => {
      leave();
      resolve(null);
    };
    const timer = setTimeout(onAbort, waitMs);
    signal.addEventListener("abort", onAbort, { once: true });
    waiters.push(grant);
  });
};

/** Release a slot and hand free slots to the waiters, oldest first. */
export const endServedTunnel = (): void => {
  servedTunnelCount = Math.max(0, servedTunnelCount - 1);
  while (waiters.length > 0 && servedTunnelCount < servedTunnelCapacity()) {
    servedTunnelCount += 1;
    // Granting removes the waiter from the queue.
    waiters[0]?.(servedTunnelCount);
  }
};

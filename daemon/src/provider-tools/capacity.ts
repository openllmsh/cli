/**
 * Admission for provider-tool calls, apart from inference's served-tunnel
 * slots (`tunnel-capacity.ts`): a slow tool call (an Artifact publish can take
 * minutes) must never hold one of the 16 slots chat needs.
 */

const DEFAULT_CAPACITY = 4;
const MIN_CAPACITY = 1;
const MAX_CAPACITY = 32;

export const providerToolCapacity = (): number => {
  const raw = process.env.OPENLLM_DAEMON_MAX_PROVIDER_TOOL_CALLS;
  if (raw === undefined) return DEFAULT_CAPACITY;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed)) return DEFAULT_CAPACITY;
  return Math.min(MAX_CAPACITY, Math.max(MIN_CAPACITY, parsed));
};

let active = 0;

export const providerToolLoad = (): number => active;

export const canBeginProviderToolCall = (): boolean =>
  active < providerToolCapacity();

/** Take a slot, or null when full. Release the returned function once. */
export const beginProviderToolCall = (): (() => void) | null => {
  if (!canBeginProviderToolCall()) return null;
  active += 1;
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    active = Math.max(0, active - 1);
  };
};

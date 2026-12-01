/**
 * Wait for a SHARED promise (a child's handshake, a hidden thread's start)
 * under ONE caller's own signal and deadline. The shared work is never bound to
 * a caller: when this caller gives up it stops waiting, and the work carries on
 * for the callers still waiting on it.
 */
export const awaitSharedWork = <T>(
  work: Promise<T>,
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  label: string,
): Promise<T> => {
  const { signal, timeoutMs } = options;
  if (signal === undefined && timeoutMs === undefined) return work;
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      // Still observe the shared work: if it rejects later with no other
      // waiter, that must not become an unhandled rejection (a daemon crash).
      work.catch(() => undefined);
      reject(new Error(`${label} aborted`));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = (): void =>
      settle(() => reject(new Error(`${label} aborted`)));
    const settle = (finish: () => void): void => {
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      finish();
    };
    if (timeoutMs !== undefined) {
      timer = setTimeout(
        () => settle(() => reject(new Error(`${label} timed out`))),
        timeoutMs,
      );
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => settle(() => resolve(value)),
      (error: unknown) => settle(() => reject(error)),
    );
  });
};

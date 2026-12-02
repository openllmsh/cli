/**
 * The daemon's loopback `Bun.serve` handle. Detached self-update yields it so
 * the replacement can bind, then restores it when readiness fails.
 */

type TListenServer = {
  readonly stop: (closeActiveConnections?: boolean) => void;
  readonly port: number;
};

let listenServer: TListenServer | null = null;
/** Rebind factory registered by `main` so a failed replace can restore listen. */
let rebindListen: (() => TListenServer) | null = null;

/** Remember the live loopback server (called once at bind). */
export const setListenServer = (server: TListenServer): void => {
  listenServer = server;
};

/**
 * Register how to recreate the loopback server after a yield. `main` passes a
 * closure over the same fetch/websocket handlers.
 */
export const registerListenRebind = (rebind: () => TListenServer): void => {
  rebindListen = rebind;
};

/** The live loopback server, or null after a yield / before bind. */
export const getListenServer = (): TListenServer | null => listenServer;

/**
 * Stop the loopback listener so a replacement can bind the same port.
 * Idempotent. Does not clear in-flight request accounting — callers drain
 * first. Returns whether a live server was stopped.
 */
export const yieldListenPort = (): boolean => {
  const server = listenServer;
  if (server === null) return false;
  listenServer = null;
  try {
    server.stop(true);
  } catch {
    // already closed
  }
  return true;
};

/**
 * Recreate the loopback server after a failed replace. Throws when no rebind
 * was registered (tests that never bound listen).
 */
export const restoreListenPort = (): TListenServer => {
  if (rebindListen === null) {
    throw new Error("loopback rebind was not registered");
  }
  const server = rebindListen();
  listenServer = server;
  return server;
};

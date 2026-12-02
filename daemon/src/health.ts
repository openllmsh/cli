/**
 * The daemon's read-only loopback HEALTH snapshot — the body of `GET /status`
 * (served in `main.ts`) and the shape `openllmd status` (the CLI, `service.ts`)
 * fetches to learn the LIVE state of a running daemon.
 *
 * It's deliberately a tiny, secret-free subset of the cloud-facing
 * `TDaemonStatus` (`computeStatus()` in `status.ts`): no `pubkey`, no
 * `connections`, no `usage`, and — crucially — it spawns NO delegate `status()`
 * subprocesses, so the CLI probe stays cheap. The contract lives here (not in
 * `packages/schema`) because both producer and consumer are the SAME binary;
 * there's no wire-version skew to guard against.
 *
 * The point of the endpoint: the supervisor (systemd/launchd) only knows
 * whether it has a process; it can't tell a daemon that's actually SERVING from
 * one that's crash-looping on the listener bind. A successful fetch of this body
 * IS the authoritative "the daemon is up and serving" signal, and it carries
 * the real `sandbox` posture the boot-time capability probe computed —
 * "enforced" means risky CHILDREN are wrapped via the `--sandbox-exec` shim
 * (`sandbox/exec.ts`), not that the daemon process is confined (the CLI can't
 * compute the posture itself — it never ran the probe).
 */
import type { TUpdateLease } from "../../src/update-lease";
import type { TCloudState } from "./config";
import { keychainTelemetrySnapshot } from "./delegation/keychain";
import { refreshTelemetrySnapshot } from "./delegation/refresh";
import { hasIdentityConflict } from "./identity-state";
import type { TSandboxState } from "./sandbox/landlock";

export type TDaemonHealth = {
  /** The RUNNING daemon's version (the code in this process). */
  readonly version: string;
  /** The version of the installed binary on disk (`~/.openllm/bin/openllm`),
   *  or null while it hasn't been probed. Ahead of `version` after a swap whose
   *  daemon code is unchanged — the daemon keeps running until its next
   *  restart. */
  readonly installed_version: string | null;
  readonly port: number;
  /**
   * This process's pid. Detached self-update readiness uses it to prove the
   * loopback answerer is the replacement, not the previous daemon.
   */
  readonly pid: number;
  /**
   * Relay control/presence session id after hello, or null until admitted.
   * A successful detached replace must show a NEW session (not the previous
   * daemon's) so readiness is more than "port bound".
   */
  readonly control_session_id: string | null;
  /** The per-child OS-sandbox posture from the boot capability probe
   *  (`sandboxState()`): "enforced" = risky children are wrapped. */
  readonly sandbox: TSandboxState;
  readonly cloud_state: TCloudState;
  readonly key_configured: boolean;
  /**
   * Where this process pulls bootstrap/plans and forwards BYOK hops
   * (`daemonEnv().cloudOrigin`). Secret-free — origin only, no key. Lets
   * `curl /status` answer "is the dev daemon on localhost:3000 or still
   * on staging?" without digging through process env.
   */
  readonly cloud_origin: string;
  /** Seconds since this process booted (whole seconds). */
  readonly uptime_s: number;
  /** The update replacing the binary right now (the update lease), or null.
   *  The desktop app reads the lease file itself too, so it keeps showing
   *  progress while this daemon is down for the restart. */
  readonly update: TUpdateLease | null;
  /** Attempt-level `security` spawn counters — no subprocess probe. */
  readonly keychain_spawns: ReturnType<typeof keychainTelemetrySnapshot>;
  /** Per-provider refresh counters — no subprocess probe. */
  readonly refresh_spawns: ReturnType<typeof refreshTelemetrySnapshot>;
  /**
   * Cloud write-once X25519 pin disagrees with this process's key.
   * Secret-free; recovery is a session-gated dashboard reset, not API-key rotate.
   */
  readonly identity_conflict: boolean;
  /**
   * Relay hello/session admitted for this process. False when only a cloud
   * channel ticket was minted — ticket alone is not admission.
   */
  readonly relay_admitted: boolean;
};

/**
 * Assemble the `/status` body. Pure (all live values injected) so the snapshot
 * shape — and its secret-free key set — is unit-testable without booting the
 * daemon. `main.ts` is the only caller, passing live `sandboxState()` etc.
 */
export const buildHealth = (deps: {
  readonly version: string;
  readonly installedVersion: string | null;
  readonly port: number;
  readonly pid: number;
  readonly controlSessionId: string | null;
  readonly sandbox: TSandboxState;
  readonly cloudState: TCloudState;
  readonly keyConfigured: boolean;
  readonly cloudOrigin: string;
  readonly bootAt: number;
  readonly now: number;
  readonly update: TUpdateLease | null;
  readonly relayAdmitted?: boolean;
}): TDaemonHealth => ({
  version: deps.version,
  installed_version: deps.installedVersion,
  port: deps.port,
  pid: deps.pid,
  control_session_id: deps.controlSessionId,
  sandbox: deps.sandbox,
  cloud_state: deps.cloudState,
  key_configured: deps.keyConfigured,
  cloud_origin: deps.cloudOrigin,
  uptime_s: Math.max(0, Math.floor((deps.now - deps.bootAt) / 1000)),
  update: deps.update,
  keychain_spawns: keychainTelemetrySnapshot(),
  refresh_spawns: refreshTelemetrySnapshot(),
  identity_conflict: hasIdentityConflict(),
  relay_admitted: deps.relayAdmitted === true,
});

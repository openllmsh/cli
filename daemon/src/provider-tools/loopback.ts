/**
 * The loopback `/v1/provider-tools/{list,call}` routes (issue #1120 §4):
 * answered by the local daemon for a caller on this machine, placed in
 * `main.ts` BEFORE the generic `/v1/` inference route so they never reach the
 * inference listener.
 *
 * Gates, in order:
 * 1. `resolveLoopbackCallerKey` (credential gate): a bearer that is an
 *    OpenLLM key is the caller's own, a placeholder runs as the saved key, and
 *    no key at all is 401. Never used for tunneled requests.
 * 2. The cached claim (`accountScopeOf`, loopback consumer): the caller's key
 *    must have been admitted `provider_account.use` by the cloud on a recent
 *    plan. No claim is public only.
 * 3. Local or not: when the provider's host and the named account are on this
 *    machine and the claim holds, this daemon serves it. Otherwise the call is
 *    forwarded to the cloud ONCE with the caller's own key; the cloud decides
 *    (permission, apps/teams refused), picks a capable device and tunnels the
 *    call there. A device handling a tunneled call never forwards again.
 *
 * Bun's 255 s idle timeout is covered by the SSE keepalive the handler emits.
 */

import type { TProviderToolProvider } from "@openllmsh/sdk/protocol";
import {
  PROVIDER_TOOL_CALL_MAX_BYTES,
  PROVIDER_TOOL_PROVIDERS,
} from "@openllmsh/sdk/protocol";
import { cloudUrl, fetchPermissionClaim } from "../cloud-client";
import { permissionClaimAudience } from "../config";
import {
  corsHeaders,
  isAllowedRequestOrigin,
  isPreflight,
  preflightResponse,
} from "../cors";
import { resolveLoopbackCallerKey } from "../credential-gate";
import { stripHopByHopResponseHeaders } from "../forward";
import {
  dropLoopbackClaim,
  LOOPBACK_CLAIM_FRESH_MS,
  loopbackClaimDropEpoch,
  loopbackClaimFor,
  loopbackClaimIdentity,
  rememberLoopbackClaim,
} from "../loopback-claim-cache";
import { accountScopeOf, loopbackClaimRevision } from "../permission-claim";
import {
  boundedText,
  handleProviderToolsRequest,
  resolveProviderAccount,
} from "./handler";
import { providerToolHost } from "./host-registry";

/** The cloud path the same two surfaces are served at. */
const CLOUD_PATH: Readonly<Record<string, string>> = {
  "/v1/provider-tools/list": "/api/v1/provider-tools/list",
  "/v1/provider-tools/call": "/api/v1/provider-tools/call",
};

/** Cloud ceiling plus the cloud's own abort (250 s), under Bun's 255 s idle. */
const FORWARD_TIMEOUT_MS = 255_000;

/**
 * Make sure the caller's cached claim is minutes-fresh before it is trusted:
 * re-ask the cloud with the caller's OWN key (a deleted or narrowed key gets
 * no claim) when the entry is missing or older than the freshness bound. A
 * refresh that fails drops an old entry rather than serving it on trust.
 */
const refreshLoopbackClaim = async (
  callerKey: string,
  signal: AbortSignal,
): Promise<void> => {
  const identity = loopbackClaimIdentity(callerKey);
  const entry = loopbackClaimFor(identity);
  if (entry !== null && Date.now() - entry.storedAtMs < LOOPBACK_CLAIM_FRESH_MS)
    return;
  const audience = permissionClaimAudience();
  if (audience === null) return;
  const epochBefore = loopbackClaimDropEpoch();
  const token = await fetchPermissionClaim(
    audience,
    callerKey,
    signal,
    "loopback",
  );
  if (token === null) {
    dropLoopbackClaim(identity);
    return;
  }
  // A drop (a failed refresh or a policy-revision change) landed while this
  // fetch was in flight: its token predates it, so it is never stored.
  if (loopbackClaimDropEpoch() !== epochBefore) return;
  // Stored with its own revision, so the check against the revision the
  // daemon last saw for this caller runs on it like on any cached claim.
  rememberLoopbackClaim(identity, token, await loopbackClaimRevision(token));
};

export type TLoopbackDeps = {
  readonly refreshClaim: (
    callerKey: string,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly canServeLocally: (
    provider: TProviderToolProvider,
    account: string | undefined,
    req: Request,
  ) => Promise<boolean>;
  readonly forward: (
    path: string,
    callerKey: string,
    body: string,
    signal: AbortSignal,
  ) => Promise<Response>;
};

/** Served here only with a host, a signed-in account and an account claim. */
export const canServeLoopbackLocally: TLoopbackDeps["canServeLocally"] = async (
  provider,
  account,
  req,
) =>
  providerToolHost(provider) !== null &&
  resolveProviderAccount(provider, account) !== null &&
  (await accountScopeOf(req)).scope === "account";

const defaultDeps: TLoopbackDeps = {
  refreshClaim: refreshLoopbackClaim,
  canServeLocally: canServeLoopbackLocally,
  forward: (path, callerKey, body, signal) =>
    fetch(cloudUrl(path), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${callerKey}`,
      },
      body,
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      ]),
    }),
};

const jsonError = (
  req: Request,
  status: number,
  type: string,
  message: string,
): Response =>
  new Response(JSON.stringify({ error: { message, type } }), {
    status,
    headers: { "content-type": "application/json", ...corsHeaders(req) },
  });

const withCors = (req: Request, res: Response): Response => {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(corsHeaders(req))) headers.set(k, v);
  return new Response(res.body, { status: res.status, headers });
};

const isProvider = (value: unknown): value is TProviderToolProvider =>
  (PROVIDER_TOOL_PROVIDERS as ReadonlyArray<unknown>).includes(value);

export const handleLoopbackProviderTools = async (
  req: Request,
  deps: TLoopbackDeps = defaultDeps,
): Promise<Response> => {
  if (isPreflight(req)) return preflightResponse(req);
  const path = new URL(req.url).pathname;
  const cloudPath = CLOUD_PATH[path];
  if (cloudPath === undefined || req.method !== "POST") {
    return jsonError(req, 404, "provider_tool_unavailable", "Unknown path.");
  }
  // Browser CSRF: a `no-cors` text/plain POST needs no preflight, so the
  // route itself requires JSON and refuses an Origin the daemon doesn't serve.
  if (!isAllowedRequestOrigin(req)) {
    return jsonError(req, 403, "origin_not_allowed", "Origin not allowed.");
  }
  if (
    !(req.headers.get("content-type") ?? "")
      .toLowerCase()
      .startsWith("application/json")
  ) {
    return jsonError(
      req,
      415,
      "invalid_request_error",
      "content-type must be application/json.",
    );
  }
  const caller = resolveLoopbackCallerKey(req.headers.get("authorization"));
  if (!caller.ok) return jsonError(req, 401, "auth_error", caller.message);

  const text = await boundedText(req, PROVIDER_TOOL_CALL_MAX_BYTES);
  if (text === null) {
    return jsonError(req, 413, "request_too_large", "Larger than 2 MiB.");
  }
  let parsed: { provider?: unknown; account?: unknown } = {};
  try {
    const json: unknown = text.length === 0 ? {} : JSON.parse(text);
    if (typeof json === "object" && json !== null) parsed = json;
  } catch {
    return jsonError(
      req,
      400,
      "invalid_request_error",
      "The body is not JSON.",
    );
  }
  const account =
    typeof parsed.account === "string" ? parsed.account : undefined;
  const requested: ReadonlyArray<TProviderToolProvider> = isProvider(
    parsed.provider,
  )
    ? [parsed.provider]
    : [...PROVIDER_TOOL_PROVIDERS];

  // The caller's own key, not a placeholder, on every onward request.
  const keyed = new Request(req.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${caller.key}`,
    },
    body: text,
    signal: req.signal,
  });
  await deps.refreshClaim(caller.key, req.signal);
  const local = (
    await Promise.all(
      requested.map((p) => deps.canServeLocally(p, account, keyed)),
    )
  ).every(Boolean);

  if (local && path === "/v1/provider-tools/call") {
    return withCors(req, await handleProviderToolsRequest(keyed));
  }
  if (local && path === "/v1/provider-tools/list") {
    // The cloud's shape: one entry per provider.
    const listings = await Promise.all(
      requested.map(async (provider) => {
        const res = await handleProviderToolsRequest(
          new Request(keyed.url, {
            method: "POST",
            headers: keyed.headers,
            body: JSON.stringify({
              provider,
              ...(account === undefined ? {} : { account }),
            }),
            signal: req.signal,
          }),
        );
        if (res.status === 200) return res.json() as Promise<unknown>;
        const type = (
          (await res.json().catch(() => ({}))) as {
            error?: { type?: string };
          }
        ).error?.type;
        return {
          provider,
          status: "unavailable",
          tools: [],
          error: type ?? "provider_tool_unavailable",
        };
      }),
    );
    return withCors(
      req,
      new Response(JSON.stringify({ providers: listings }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  }
  try {
    const forwarded = await deps.forward(
      cloudPath,
      caller.key,
      text,
      req.signal,
    );
    // Bun already decoded the body: drop the encoding / length headers.
    return withCors(req, stripHopByHopResponseHeaders(forwarded));
  } catch {
    return jsonError(
      req,
      502,
      "device_tunnel_failed",
      "The gateway could not be reached.",
    );
  }
};

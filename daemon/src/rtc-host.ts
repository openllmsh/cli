/**
 * Daemon-side WebRTC data-channel host (werift responder).
 *
 * Browser creates the offer + data channel; this module answers, seals a
 * DTLS-fingerprint proof under the daemon's long-lived X25519 key, trickles
 * ICE, and once the data channel opens mounts the same mux OPEN dispatcher
 * that the relay-WS path uses ({@link serveMuxOnStream}), behind the same
 * per-kind gate table ({@link admitStreamKind}).
 *
 * Seed-gated kinds (`agent`) are served on an RTC session only when the offer
 * came from a BROWSER consumer whose nested grant verified with `dpk` equal to
 * this daemon's key. A `consumer:"daemon"` (fleet) offer, or a browser offer
 * whose grant carries no `dpk`, mounts a mux that serves `tunnel`/`realtime`
 * only. No Noise layer here: DTLS is already bound to the daemon key through
 * the sealed fingerprint proof.
 *
 * Signaling frames (`rtc_offer` / `rtc_answer` / `rtc_ice`) ride the control
 * channel through the relay; payload bytes never touch the relay after the
 * data channel is up.
 */
import type {
  TIceServer,
  TRelayFrame,
  TRtcNackReason,
} from "@openllmsh/sdk/protocol";
import { streamOpenKindOf } from "@openllmsh/sdk/protocol";
import {
  decodeJsonPayload,
  MAX_PAYLOAD_BYTES,
} from "@openllmsh/sdk/tunnel/codec";
import type { TMuxChannel } from "@openllmsh/sdk/tunnel/mux";
import { createChannel } from "@openllmsh/sdk/tunnel/mux";
import {
  decodeOfferInner,
  encodeAnswerInner,
  fingerprintFromSdp,
  maxMessageSizeFromSdp,
  negotiateRtcPayloadCap,
  RTC_AUTH_VERSION,
  resolveIceServers,
  sdpFingerprintsMatch,
  weriftIceServers,
} from "@openllmsh/sdk/tunnel/rtc-auth";
import type { TRtcDataChannelLike } from "@openllmsh/sdk/tunnel/rtc-duplex";
import { rtcDuplex } from "@openllmsh/sdk/tunnel/rtc-duplex";
import { preflightIceCandidate } from "@openllmsh/sdk/tunnel/rtc-ice";
import type { RTCDataChannel, RTCIceCandidate } from "werift";
import { RTCPeerConnection } from "werift";
import { daemonUserId } from "./config";
import { AGENT_PIN_REFUSALS, enforceRtcSeedGate } from "./device-access-verify";
import { daemonApiKeyId } from "./env";
import { daemonPublicKey, openSealed, sealTo } from "./keypair";
import { logDebug, logWarn, safeDiagnosticMessage } from "./logger";
import {
  admitStreamKind,
  admitTeamTunnelGrant,
  serveRtcOnStream,
} from "./mux-host";
import { admitChannelTeamGrant } from "./team-grant-admit";
import {
  withChannelConsumer,
  withTeamChannelScope,
} from "./team-request-context";

/** Bound concurrent RTC sessions per daemon process. */
const MAX_CONCURRENT_RTC = 16;

/**
 * Max wait from session insert until the mux mounts on the data channel.
 * Covers a stalled DTLS/ICE handshake after the answer is sent so a half-open
 * session cannot pin a MAX_CONCURRENT_RTC slot forever.
 */
const RTC_HANDSHAKE_TIMEOUT_MS = 30_000;

type TRtcSession = {
  readonly channelId: string;
  readonly pc: RTCPeerConnection;
  mux: TMuxChannel | null;
  /**
   * Seed-gated kinds may be served: browser consumer + verified grant whose
   * `dpk` is this daemon's key. Fixed at offer time.
   */
  readonly seedGated: boolean;
  /** Cross-user RTC session admitted with an end-to-end verified team grant. */
  readonly teamGranted: boolean;
  /** Channel-admission grant; every tunnel OPEN carries a fresh grant. */
  readonly teamGrantToken: string | null;
  readonly consumer: "browser" | "daemon";
  readonly teamScope: {
    readonly consumer: string;
    readonly teamId: string;
    readonly deviceKeyId: string;
  } | null;
  closed: boolean;
  nacked: boolean;
  handshakeTimer: ReturnType<typeof setTimeout> | null;
};

export type TRtcHostOptions = {
  readonly send: (frame: TRelayFrame) => void;
  readonly iceServers?: ReadonlyArray<TIceServer> | null;
  /** Stream handler for mounted RTC muxes; defaults to {@link serveMuxOnStream}. */
  readonly onStream?: typeof serveRtcOnStream;
};

export type TRtcOfferFrame = {
  readonly channel_id: string;
  readonly key_id: string;
  readonly sdp: string;
  readonly fingerprint_proof: string;
  /**
   * Who offered. The relay stamps this from the authenticated socket role
   * (`daemon` vs `browser`); a self-asserted value is not a trust signal.
   * Fleet hops skip the offer-level seedgate — they have no vault DEK — and
   * so never get seed-gated kinds on the mounted mux (parity with mux-host
   * `seedGateOf`).
   */
  readonly consumer?: "browser" | "daemon";
  /** Relay-stamped authenticated offerer id. */
  readonly peer_user_id?: string;
  /** Opaque outer grant retained by the relay registry for routing only. */
  readonly team_grant?: string;
};

export type TRtcIceFrame = {
  readonly channel_id: string;
  readonly candidate: string;
};

export type TRtcHost = {
  /** Wire the control-channel sender (idempotent; re-called on reconnect). */
  readonly configureRtcHost: (options: TRtcHostOptions) => void;
  readonly resetUnmountedRtcSessions: () => void;
  /** Tear down every session this host owns. */
  readonly closeAll: () => void;
  readonly handleRtcOffer: (frame: TRtcOfferFrame) => Promise<void>;
  readonly handleRtcIce: (frame: TRtcIceFrame) => Promise<void>;
  readonly rtcSessionCount: () => number;
};

export type TRtcOfferGate =
  | { readonly mode: "ok"; readonly seedGated: boolean }
  | { readonly mode: "reject"; readonly reason: string };

/**
 * Offer-level seed gate plus the session's seed-gated flag.
 *
 * - `consumer:"daemon"` (fleet): no vault DEK, so no offer gate — but the
 *   session is never seed-gated, so `agent` is refused on its mux.
 * - Browser: a provisioned pin, a v2 offer and a valid nested grant, or the
 *   offer is rejected. The session is seed-gated only when that grant also
 *   carries `dpk` equal to this daemon's key; a dpk-less grant fails
 *   `dpk_missing` BEFORE its nonce is spent, so the retry still admits it as
 *   a tunnel-only session. An unanchored pin (`device_not_anchored`) or a
 *   switched-off device (`device_sessions_disabled`) degrades identically.
 */
const RTC_TUNNEL_ONLY_REASONS: ReadonlySet<string> = new Set([
  "dpk_missing",
  ...AGENT_PIN_REFUSALS,
]);

export const rtcOfferSeedGate = async (
  consumer: "browser" | "daemon" | undefined,
  grant: string | undefined,
  offer: {
    readonly cid: string;
    readonly offerVersion: number;
    /** The offer's sealed browser DTLS fingerprint (`inner.fb`). */
    readonly fingerprint: string;
  },
): Promise<TRtcOfferGate> => {
  if (consumer === "daemon") return { mode: "ok", seedGated: false };
  // An `rtc` grant bound to the sealed fingerprint: sealing to our public key
  // authenticates nothing, so without the binding a relay could wrap a
  // harvested grant in an offer carrying its own DTLS fingerprint.
  const expect = {
    use: "rtc" as const,
    bind: offer.fingerprint,
    keyId: daemonApiKeyId(),
    cid: offer.cid,
    aud: daemonPublicKey(),
    offerVersion: offer.offerVersion,
  };
  const strict = await enforceRtcSeedGate(grant, {
    ...expect,
    requireDpk: true,
  });
  if (strict.mode === "ok") return { mode: "ok", seedGated: true };
  // A dpk-less grant (the browser has not verified this daemon's dpk proof),
  // an UNANCHORED pin (first-use / legacy — the cloud chose it), or a
  // switched-off device still admits a tunnel-only session: those checks run
  // before the nonce is spent. Agent stays refused on that session.
  if (!RTC_TUNNEL_ONLY_REASONS.has(strict.reason)) {
    return strict;
  }
  const relaxed = await enforceRtcSeedGate(grant, expect);
  return relaxed.mode === "ok" ? { mode: "ok", seedGated: false } : relaxed;
};

/**
 * OPEN dispatcher for an RTC-mounted mux: the per-kind gate table
 * ({@link admitStreamKind}) first, then `handler`.
 */
export const createRtcMuxOnStream =
  (options: {
    readonly channelId: string;
    readonly seedGated: boolean;
    readonly teamGranted?: boolean;
    readonly teamGrantToken?: string | null;
    /** Relay-stamped peer role of the offer. */
    readonly consumer?: "browser" | "daemon";
    readonly teamScope?: {
      readonly consumer: string;
      readonly teamId: string;
      readonly deviceKeyId: string;
    } | null;
    readonly handler: typeof serveRtcOnStream;
  }): typeof serveRtcOnStream =>
  (stream, open) => {
    const kind = streamOpenKindOf(decodeJsonPayload(open));
    if (
      !admitStreamKind(stream, kind, {
        transport: "rtc",
        channelId: options.channelId,
        seedGated: options.seedGated,
        teamGranted: options.teamGranted,
      })
    ) {
      return;
    }
    if (
      kind === "tunnel" &&
      !admitTeamTunnelGrant(stream, decodeJsonPayload(open), {
        channelId: options.channelId,
        transport: "rtc",
        teamGranted: options.teamGranted === true,
        teamGrantToken: options.teamGrantToken ?? null,
      })
    ) {
      return;
    }
    const { teamScope } = options;
    withChannelConsumer(options.consumer ?? "browser", () => {
      if (teamScope === undefined || teamScope === null) {
        options.handler(stream, open);
      } else {
        withTeamChannelScope(teamScope, () => options.handler(stream, open));
      }
    });
  };

/**
 * One RTC host with its own sessions and wiring. The daemon runs
 * {@link defaultRtcHost}; anything that needs isolated state builds its own.
 */
export const createRtcHost = (): TRtcHost => {
  let sendFrame: ((frame: TRelayFrame) => void) | null = null;
  /** Cloud-served ICE servers from the daemon's own channel handshake, if any. */
  let handshakeIceServers: ReadonlyArray<TIceServer> | null = null;
  const sessions = new Map<string, TRtcSession>();
  let streamHandler: typeof serveRtcOnStream | null = null;

  /** Wire the control-channel sender (idempotent; re-called on reconnect).
   *  `iceServers` carries the cloud handshake config when present. */
  const configureRtcHost = (options: TRtcHostOptions): void => {
    sendFrame = options.send;
    streamHandler = options.onStream ?? null;
    if (options.iceServers !== undefined) {
      handshakeIceServers = options.iceServers;
    }
  };

  /** ICE-server precedence: local env (`OPENLLM_RTC_ICE_SERVERS`, or the
   *  deprecated `OPENLLM_RTC_STUN` legacy alias) → cloud handshake → default.
   *  Mapped into werift's mutable `RTCIceServer` shape. */
  const iceServers = (): Array<{
    urls: string | string[];
    username?: string;
    credential?: string;
  }> =>
    weriftIceServers(
      resolveIceServers(
        process.env.OPENLLM_RTC_ICE_SERVERS ?? process.env.OPENLLM_RTC_STUN,
        handshakeIceServers,
      ),
    );

  /** Send a non-silent RTC reject to the offerer so it fails fast instead of
   *  waiting out the signaling/ICE timeout. Best-effort — a racing socket close
   *  just drops it. */
  const sendNack = (channelId: string, reason: TRtcNackReason): void => {
    const send = sendFrame;
    if (send === null) return;
    try {
      send({ type: "rtc_nack", channel_id: channelId, reason });
    } catch {
      // control socket racing a close
    }
  };

  /** One handshake_failed nack then close, for any pre-mux failure path. */
  const failUnmountedHandshake = (
    session: TRtcSession,
    closeReason: string,
  ): void => {
    if (session.closed || session.mux !== null) return;
    if (!session.nacked) {
      session.nacked = true;
      sendNack(session.channelId, "handshake_failed");
    }
    closeSession(session.channelId, closeReason);
  };

  /**
   * Adapt werift's channel to the thin {@link TRtcDataChannelLike} surface.
   * werift's `send` only accepts `Buffer | string` (not `ArrayBuffer`); the mux
   * always hands a `Uint8Array`, which is a Buffer-view under Bun/Node.
   */
  const asRtcDataChannelLike = (dc: RTCDataChannel): TRtcDataChannelLike => ({
    get readyState() {
      return dc.readyState;
    },
    get bufferedAmount() {
      return dc.bufferedAmount;
    },
    send: (data) => {
      if (typeof data === "string") {
        dc.send(data);
        return;
      }
      if (Buffer.isBuffer(data)) {
        dc.send(data);
        return;
      }
      if (data instanceof ArrayBuffer) {
        dc.send(Buffer.from(data));
        return;
      }
      // ArrayBufferView (Uint8Array, …) — copy into a Buffer for werift.
      dc.send(
        Buffer.from(
          new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
        ),
      );
    },
    close: () => dc.close(),
    get onmessage() {
      return dc.onmessage as TRtcDataChannelLike["onmessage"];
    },
    set onmessage(value) {
      dc.onmessage = value as RTCDataChannel["onmessage"];
    },
    get onclose() {
      return dc.onclose as TRtcDataChannelLike["onclose"];
    },
    set onclose(value) {
      dc.onclose = value as RTCDataChannel["onclose"];
    },
    get onerror() {
      return dc.onerror as TRtcDataChannelLike["onerror"];
    },
    set onerror(value) {
      dc.onerror = value as RTCDataChannel["onerror"];
    },
  });

  const localFingerprint = (pc: RTCPeerConnection): string | null => {
    const sdp = pc.localDescription?.sdp;
    if (typeof sdp === "string" && sdp.length > 0) {
      const fromSdp = fingerprintFromSdp(sdp);
      if (fromSdp !== null) return fromSdp;
    }
    // Fallback: werift transport API (same value, different shape).
    const fps = pc.dtlsTransports[0]?.localParameters.fingerprints;
    if (fps !== undefined && fps.length > 0) {
      const first = fps[0];
      return `${first.algorithm} ${first.value}`;
    }
    return null;
  };

  const clearHandshakeTimer = (session: TRtcSession): void => {
    if (session.handshakeTimer === null) return;
    clearTimeout(session.handshakeTimer);
    session.handshakeTimer = null;
  };

  const closeSession = (channelId: string, reason: string): void => {
    const session = sessions.get(channelId);
    if (session === undefined || session.closed) return;
    session.closed = true;
    clearHandshakeTimer(session);
    sessions.delete(channelId);
    try {
      session.mux?.close(reason);
    } catch {
      // mux already closed
    }
    session.mux = null;
    void session.pc.close().catch(() => {});
    logDebug("rtc-host", "session closed", { channelId, reason });
  };

  /**
   * Tear down RTC sessions that have not yet mounted a mux. Mounted sessions
   * (live data channel) survive a control-channel reconnect — their peer
   * connection does not ride the relay socket.
   */
  const resetUnmountedRtcSessions = (): void => {
    for (const [channelId, session] of [...sessions.entries()]) {
      if (session.mux !== null) continue;
      closeSession(channelId, "relay_restart");
    }
  };

  /** Tear down every RTC session (identity change). */
  const closeAll = (): void => {
    for (const channelId of [...sessions.keys()]) {
      closeSession(channelId, "relay_restart");
    }
  };

  const attachDataChannel = (
    session: TRtcSession,
    dc: RTCDataChannel,
    maxPayloadBytes: number,
  ): void => {
    const mount = (): void => {
      if (session.closed || session.mux !== null) return;
      clearHandshakeTimer(session);
      const duplex = rtcDuplex(asRtcDataChannelLike(dc));
      session.mux = createChannel({
        duplex,
        side: "daemon",
        maxPayloadBytes,
        onStream: createRtcMuxOnStream({
          channelId: session.channelId,
          seedGated: session.seedGated,
          teamGranted: session.teamGranted,
          teamGrantToken: session.teamGrantToken,
          consumer: session.consumer,
          teamScope: session.teamScope,
          handler: streamHandler ?? serveRtcOnStream,
        }),
        onClose: () => {
          session.mux = null;
          closeSession(session.channelId, "mux_closed");
        },
      });
      logDebug("rtc-host", "mux mounted on data channel", {
        channelId: session.channelId,
        maxPayloadBytes,
      });
    };

    if (dc.readyState === "open") {
      mount();
      return;
    }
    const previous = dc.onopen;
    dc.onopen = () => {
      previous?.();
      mount();
    };
  };

  /**
   * Handle an inbound `rtc_offer`. Rejects silently (no answer) on bad proof /
   * at-cap / duplicate channel_id so a MITM cannot probe.
   */
  const handleRtcOffer = async (frame: TRtcOfferFrame): Promise<void> => {
    const send = sendFrame;
    if (send === null) return;
    if (sessions.has(frame.channel_id)) {
      // A retransmit of an in-flight offer, not a reject — stay silent (a nack
      // would tear the caller's healthy pending attempt).
      logWarn("rtc-host", safeDiagnosticMessage`duplicate rtc_offer`, {
        channelId: frame.channel_id,
      });
      return;
    }

    const opened = await openSealed(frame.fingerprint_proof);
    if (opened === null) {
      logWarn(
        "rtc-host",
        safeDiagnosticMessage`bad fingerprint_proof (open failed)`,
        {
          channelId: frame.channel_id,
        },
      );
      // The sealed proof cannot reveal which key was used. Its failure does tell
      // the offerer to refresh a possibly stale cloud identity pin, so fail fast.
      sendNack(frame.channel_id, "proof_open_failed");
      return;
    }
    const inner = decodeOfferInner(opened);
    if (inner === null) {
      logWarn("rtc-host", safeDiagnosticMessage`outdated fingerprint_proof`, {
        channelId: frame.channel_id,
      });
      sendNack(frame.channel_id, "daemon_outdated");
      return;
    }
    if (
      frame.peer_user_id === undefined ||
      frame.peer_user_id.length === 0 ||
      frame.consumer === undefined
    ) {
      logWarn("rtc-host", "rtc_offer missing relay security stamps", {
        channelId: frame.channel_id,
      });
      sendNack(frame.channel_id, "daemon_outdated");
      return;
    }

    // Bind the sealed browser fingerprint to EVERY effective offer SDP
    // fingerprint. Reject an absent or conflicting set before setting it remote.
    if (!sdpFingerprintsMatch(frame.sdp, inner.fb)) {
      logWarn("rtc-host", safeDiagnosticMessage`offer fingerprint mismatch`, {
        channelId: frame.channel_id,
      });
      return;
    }
    // `rtc1` withdrawn (see `mux-host.ts`): an authenticated stale offer gets a
    // nack so its peer caches the durable posture without exposing it to probes.
    if (process.env.OPENLLM_RTC_DISABLE === "1") {
      logWarn(
        "rtc-host",
        safeDiagnosticMessage`rtc_offer refused: rtc disabled`,
        {
          channelId: frame.channel_id,
        },
      );
      sendNack(frame.channel_id, "disabled");
      return;
    }
    if (sessions.size >= MAX_CONCURRENT_RTC) {
      logWarn("rtc-host", safeDiagnosticMessage`rtc session cap reached`, {
        channelId: frame.channel_id,
        cap: MAX_CONCURRENT_RTC,
      });
      sendNack(frame.channel_id, "overloaded");
      return;
    }

    // Cross-user offers must be team-authorized end-to-end. `peer_user_id` is
    // relay-stamped, but the grant must also be in the sealed inner so a relay
    // cannot substitute an outer grant. These offers never enter the browser
    // seed gate and cannot become a same-user fleet session.
    const ownUserId = daemonUserId();
    if (ownUserId === null || ownUserId.length === 0) {
      sendNack(frame.channel_id, "daemon_outdated");
      return;
    }
    const peerUserId = frame.peer_user_id;
    const crossUser = peerUserId !== ownUserId;
    let teamGranted = false;
    let teamGrantToken: string | null = null;
    let teamScope: {
      readonly consumer: string;
      readonly teamId: string;
      readonly deviceKeyId: string;
    } | null = null;
    let seedGated = false;
    if (crossUser) {
      const sealedGrant = "teamGrant" in inner ? inner.teamGrant : undefined;
      if (
        sealedGrant === undefined ||
        frame.team_grant === undefined ||
        sealedGrant !== frame.team_grant
      ) {
        logWarn(
          "rtc-host",
          "cross-user rtc_offer missing or mismatched team grant",
          {
            channelId: frame.channel_id,
          },
        );
        sendNack(frame.channel_id, "seedgate");
        return;
      }
      const decision = await admitChannelTeamGrant(sealedGrant, peerUserId);
      if (!decision.ok) {
        logWarn("rtc-host", "cross-user rtc_offer team grant refused", {
          channelId: frame.channel_id,
          reason: decision.reason,
        });
        sendNack(frame.channel_id, "seedgate");
        return;
      }
      teamGranted = true;
      teamGrantToken = sealedGrant;
      teamScope = {
        consumer: decision.grant.consumer,
        teamId: decision.grant.team_id,
        deviceKeyId: decision.grant.device_key_id,
      };
    } else {
      // Browser consumers need a provisioned pin + v2 device grant. Fleet
      // daemon→daemon hops skip the offer gate but never get seed-gated kinds.
      const gate = await rtcOfferSeedGate(
        frame.consumer,
        "grant" in inner ? inner.grant : undefined,
        {
          cid: frame.channel_id,
          offerVersion: inner.v,
          fingerprint: inner.fb,
        },
      );
      if (gate.mode === "reject") {
        logWarn("rtc-host", safeDiagnosticMessage`seedgate rejected`, {
          channelId: frame.channel_id,
          reason: gate.reason,
        });
        sendNack(frame.channel_id, "seedgate");
        return;
      }
      seedGated = gate.seedGated;
    }

    const offerSdpMax = maxMessageSizeFromSdp(frame.sdp);
    const maxPayloadBytes = negotiateRtcPayloadCapFromSdp(frame.sdp);
    if (maxPayloadBytes === null) {
      logWarn(
        "rtc-host",
        safeDiagnosticMessage`sctp max-message-size unusable`,
        {
          channelId: frame.channel_id,
          sdpMax: offerSdpMax,
        },
      );
      // Offer authenticated but its SCTP limit can't carry a mux frame — a
      // capability mismatch, not a transient. Nack so the offerer stops probing.
      sendNack(frame.channel_id, "not_capable");
      return;
    }

    let pc: RTCPeerConnection;
    try {
      pc = new RTCPeerConnection({ iceServers: [...iceServers()] });
    } catch (err) {
      logWarn(
        "rtc-host",
        safeDiagnosticMessage`RTCPeerConnection construct failed`,
        {
          err: err instanceof Error ? err.message : String(err),
        },
      );
      sendNack(frame.channel_id, "not_capable");
      return;
    }

    const session: TRtcSession = {
      channelId: frame.channel_id,
      pc,
      mux: null,
      seedGated,
      teamGranted,
      teamGrantToken,
      consumer: frame.consumer === "daemon" ? "daemon" : "browser",
      teamScope,
      closed: false,
      nacked: false,
      handshakeTimer: null,
    };
    sessions.set(frame.channel_id, session);
    session.handshakeTimer = setTimeout(() => {
      failUnmountedHandshake(session, "handshake_timeout");
    }, RTC_HANDSHAKE_TIMEOUT_MS);

    pc.ondatachannel = (ev) => {
      if (session.closed) return;
      attachDataChannel(session, ev.channel, maxPayloadBytes);
    };

    pc.onicecandidate = (ev) => {
      if (session.closed || sendFrame === null) return;
      const candidate = ev.candidate;
      if (candidate === undefined || candidate === null) return;
      // Serialize as RTCIceCandidateInit JSON (protocol contract).
      const init =
        typeof (candidate as RTCIceCandidate).toJSON === "function"
          ? (candidate as RTCIceCandidate).toJSON()
          : candidate;
      try {
        sendFrame({
          type: "rtc_ice",
          channel_id: frame.channel_id,
          candidate: JSON.stringify(init),
        });
      } catch {
        // socket racing a close
      }
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === "failed" && session.mux === null) {
        failUnmountedHandshake(session, "pc_failed");
        return;
      }
      if (
        state === "failed" ||
        state === "closed" ||
        state === "disconnected"
      ) {
        closeSession(frame.channel_id, `pc_${state}`);
      }
    };

    try {
      await pc.setRemoteDescription({ type: "offer", sdp: frame.sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      if (session.closed) return;

      const fd = localFingerprint(pc);
      if (fd === null) {
        failUnmountedHandshake(session, "no_local_fingerprint");
        return;
      }

      let fingerprintProof: string;
      try {
        fingerprintProof = await sealTo(
          inner.epk,
          encodeAnswerInner({
            v: RTC_AUTH_VERSION,
            n: inner.n,
            fb: inner.fb,
            fd,
          }),
        );
      } catch (err) {
        logWarn("rtc-host", safeDiagnosticMessage`seal answer failed`, {
          err: err instanceof Error ? err.message : String(err),
        });
        failUnmountedHandshake(session, "seal_failed");
        return;
      }

      if (session.closed) return;

      const answerSdp = pc.localDescription?.sdp ?? answer.sdp;
      send({
        type: "rtc_answer",
        channel_id: frame.channel_id,
        sdp: answerSdp,
        fingerprint_proof: fingerprintProof,
      });
    } catch (err) {
      logWarn("rtc-host", safeDiagnosticMessage`offer handling failed`, {
        channelId: frame.channel_id,
        err: err instanceof Error ? err.message : String(err),
      });
      failUnmountedHandshake(session, "offer_failed");
    }
  };

  /** Handle an inbound trickle ICE candidate for an established session. */
  const handleRtcIce = async (frame: TRtcIceFrame): Promise<void> => {
    const session = sessions.get(frame.channel_id);
    if (session === undefined || session.closed) return;
    let init: {
      candidate?: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
      usernameFragment?: string | null;
    };
    try {
      const parsed: unknown = JSON.parse(frame.candidate);
      if (parsed === null || typeof parsed !== "object") return;
      init = parsed as typeof init;
    } catch {
      return;
    }
    // Off-LAN, an mDNS `.local` candidate makes werift issue a 10s multicast-DNS
    // query that never resolves, stalling ICE. Preflight it: skip fast when the
    // name doesn't resolve quickly, keep it on a LAN where it does.
    if (!(await preflightIceCandidate(init))) {
      logDebug("rtc-host", "skipping unresolvable mDNS candidate", {
        channelId: frame.channel_id,
      });
      return;
    }
    try {
      await session.pc.addIceCandidate(init);
    } catch (err) {
      logDebug("rtc-host", "addIceCandidate failed", {
        channelId: frame.channel_id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  };

  /** Number of live RTC sessions (status / admission). */
  const rtcSessionCount = (): number => sessions.size;

  return {
    configureRtcHost,
    resetUnmountedRtcSessions,
    closeAll,
    handleRtcOffer,
    handleRtcIce,
    rtcSessionCount,
  };
};

const defaultRtcHost = createRtcHost();

export const {
  configureRtcHost,
  resetUnmountedRtcSessions,
  handleRtcOffer,
  handleRtcIce,
  rtcSessionCount,
} = defaultRtcHost;

/**
 * Negotiated mux maxPayloadBytes for an offer SDP — same computation the
 * answer path applies before ICE. Returns `null` when the SDP's SCTP limit
 * cannot fit a mux DATA frame.
 */
export const negotiateRtcPayloadCapFromSdp = (sdp: string): number | null =>
  negotiateRtcPayloadCap(maxMessageSizeFromSdp(sdp), MAX_PAYLOAD_BYTES);

/**
 * Front door 1: the mux `kind:"agent"` stream handler (browser over RTC or
 * relay mux). Registered through `setAgentStreamHandler` (mux-host), which
 * runs the per-kind seed gate BEFORE this is reached: only a browser channel
 * whose device grant carries `dpk` = this daemon's key gets here, never an
 * origin / fleet (`consumer:"daemon"`) peer. On the relay mux the `stream`
 * handed in is already the Noise_IK-secured wrapper (`serveSecureAgentStream`
 * in mux-host), so everything below reads and writes plaintext while the
 * relay forwards ciphertext; on RTC, DTLS bound to the daemon key is the E2E.
 */
import { parseStreamCtrlPayload } from "@openllmsh/sdk/protocol";
import {
  decodeJsonPayload,
  encodeJsonPayload,
} from "@openllmsh/sdk/tunnel/codec";
import type { TServeAgent } from "@openllmsh/sdk/tunnel/streams";
import {
  acceptAgentStream,
  pumpAgentCommands,
  sendAgentEvent,
} from "@openllmsh/sdk/tunnel/streams";
import { withClaimArrival } from "../permission-claim";
import type { TAgentDispatcher } from "./dispatcher";

const serveAgentStream = (
  dispatcher: TAgentDispatcher,
  stream: Parameters<TServeAgent>[0],
): void => {
  let ended = false;
  const connection = dispatcher.connect({
    send: (event) => sendAgentEvent(stream, event),
    replayDone: () => {
      stream.sendCtrl(encodeJsonPayload({ t: "replay_done" }));
    },
    end: (code) => {
      if (ended) return;
      ended = true;
      if (code === undefined) stream.end();
      else stream.reset(encodeJsonPayload({ code }));
    },
  });
  acceptAgentStream(stream);
  pumpAgentCommands(stream, connection.command, connection.invalid);
  stream.onCtrl((payload) => {
    // Echo consumer heartbeats so its optional liveness timeout sees traffic.
    const ctrl = parseStreamCtrlPayload(decodeJsonPayload(payload));
    if (ctrl?.t === "heartbeat" && !ended) {
      stream.sendCtrl(encodeJsonPayload({ t: "heartbeat" }));
    }
    if (ctrl?.t === "focus") connection.focus();
    if (ctrl?.t === "blur") connection.blur();
  });
  const detach = (): void => {
    ended = true;
    connection.detach();
  };
  stream.onReset(() => {
    detach();
  });
  stream.onEnd(() => {
    // The consumer half-closed: `detach()` on the consumer side. The engine
    // session keeps running for a later attach.
    detach();
    stream.end();
  });
};

export const createAgentStreamHandler =
  (dispatcher: TAgentDispatcher): TServeAgent =>
  (stream, open) =>
    // Only a browser reaches here (the seed gate), so the OPEN's claim is
    // read as a `browser` consumer's: another consumer's claim never verifies.
    //
    // The arrival covers the synchronous setup only. The agent stream's later
    // work runs in frame callbacks the mux fires from outside this context, so
    // a reader there would see no arrival, i.e. a loopback request, which is
    // public only (fail closed). No agent code reads the account scope today;
    // `tests/daemon/agent-claim-readers.test.ts` fails if one starts to.
    withClaimArrival(
      {
        kind: "tunnel",
        consumer: "browser",
        claim: open.permission_claim ?? null,
      },
      () => serveAgentStream(dispatcher, stream),
    );

/**
 * Antigravity ACP conversation identity — the pure half of persistent
 * sessions. The gateway is stateless (the client resends the whole message
 * list), `agy acp` is not: a session keeps its history, so a follow-up should
 * send only what is new. Like the headless path's `deriveConversation`, a
 * conversation is correlated by CONTENT: the hash of everything up to and
 * including the last assistant message, under the model, the account slot's
 * HOME, the sign-in epoch and the caller's tool set. After a turn the session
 * is re-keyed under the hash of the request PLUS the reply it produced, which
 * is exactly the prefix of the client's next request.
 *
 * A key that does not match (an edited or compacted history, another account,
 * a sign-in change, a different model or tool set) starts a fresh session
 * seeded with the full transcript.
 */

import { createHash } from "node:crypto";
import type { TChatCompletionRequest } from "@openllmsh/sdk/protocol";
import { unmarkToolError } from "@openllmsh/sdk/wire/lib/tool-error-marker";
import type { TCursorImage, TCursorTool } from "./cursor-request";
import { cursorRequestOf } from "./cursor-request";

type TMessage = TChatCompletionRequest["messages"][number];

/** What one turn produced — the assistant message the client will resend. */
export type TAntigravityReply = {
  readonly text: string;
  readonly toolCalls: ReadonlyArray<{
    readonly name: string;
    readonly arguments: string;
  }>;
};

export type TAntigravityConversationIdentity = {
  readonly model: string;
  /** The account slot's isolated HOME. */
  readonly home: string;
  /** The account epoch (`antigravityHeadlessEpoch()`). */
  readonly epoch: number;
  readonly tools: ReadonlyArray<TCursorTool>;
};

/** One tool result the client sent back, in the order of its calls. */
export type TAntigravityToolResult = {
  readonly text: string;
  readonly isError: boolean;
  /** The `tool_call_id` it answers. */
  readonly callId: string;
};

export type TAntigravityDelta = {
  /** The new turn(s) as prompt text (a continued session's prompt). */
  readonly promptText: string;
  readonly images: ReadonlyArray<TCursorImage>;
  /** The tool results among them, in message order — what a parked tool
   *  call is answered with instead of a new prompt. */
  readonly toolResults: ReadonlyArray<TAntigravityToolResult>;
  /** Any other text sent with them (e.g. a client's reminder beside a
   *  tool result); empty when there is none. */
  readonly otherText: string;
  /** The delta is tool results (plus context text) that a parked call can
   *  take: no images, which a tool result cannot carry. */
  readonly onlyToolResults: boolean;
};

export type TAntigravityConversationPlan = {
  /** The conversation to continue; null when there is no assistant turn yet. */
  readonly continueKey: string | null;
  /** Only what follows the last assistant turn (user and tool-result turns). */
  readonly delta: TAntigravityDelta;
  /** The key the conversation lands under once `reply` is the assistant turn. */
  readonly nextKey: (reply: TAntigravityReply) => string;
};

const textOf = (content: TMessage["content"]): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) => {
      const p = part as { readonly type?: unknown; readonly text?: unknown };
      return p.type === "text" && typeof p.text === "string" ? [p.text] : [];
    })
    .join("\n");
};

/** Tool-call arguments as the client resends them (a JSON string). */
const normalizedArguments = (args: unknown): string => {
  if (typeof args !== "string") return JSON.stringify(args ?? {});
  try {
    return JSON.stringify(JSON.parse(args));
  } catch {
    return args;
  }
};

const normalizedAssistant = (
  text: string,
  calls: ReadonlyArray<{ readonly name: string; readonly arguments: unknown }>,
): unknown => ({
  role: "assistant",
  // A turn that called tools is known by its calls. Its text is whatever
  // the client's wire made of the turn — the Anthropic encoder mirrors
  // unsigned reasoning into a visible text block when there is no other
  // text, and the client resends it — so keying on our own visible text
  // never matched, and every tool round reseeded a fresh session.
  // Clients trim the reply they resend (same rule as `session-store`).
  text: calls.length > 0 ? "" : text.trimEnd(),
  calls: calls.map((c) => ({
    name: c.name,
    arguments: normalizedArguments(c.arguments),
  })),
});

const normalizedMessage = (message: TMessage, callIndex: number): unknown => {
  if (message.role === "assistant") {
    return normalizedAssistant(
      textOf(message.content),
      (message.tool_calls ?? []).map((call) => ({
        name: call.function.name,
        arguments: call.function.arguments,
      })),
    );
  }
  if (message.role === "tool") {
    return {
      role: "tool",
      text: textOf(message.content),
      // Which call this answers, by position in the preceding assistant turn
      // (ids are per-client noise; the association is not).
      call: callIndex,
    };
  }
  return { role: message.role, content: message.content };
};

/** Identity of the tool set: a session's loopback MCP server lists its tools
 *  once, so a different set is a different conversation. */
const toolsDigestOf = (tools: ReadonlyArray<TCursorTool>): string =>
  createHash("sha256").update(JSON.stringify(tools)).digest("hex");

const keyOf = (
  identity: TAntigravityConversationIdentity,
  system: ReadonlyArray<string>,
  turns: ReadonlyArray<unknown>,
): string =>
  createHash("sha256")
    .update(
      JSON.stringify({
        model: identity.model,
        home: identity.home,
        epoch: identity.epoch,
        tools: toolsDigestOf(identity.tools),
        system,
        turns,
      }),
    )
    .digest("hex");

export const antigravityConversationPlan = (
  canonical: TChatCompletionRequest,
  identity: TAntigravityConversationIdentity,
): TAntigravityConversationPlan => {
  const messages = canonical.messages;
  const lastAssistant = messages.findLastIndex((m) => m.role === "assistant");
  const systemOf = (upTo: number): string[] =>
    messages
      .slice(0, upTo)
      .filter((m) => m.role === "system")
      .map((m) => textOf(m.content));
  const turnsOf = (upTo: number): unknown[] =>
    messages
      .slice(0, upTo)
      .filter((m) => m.role !== "system")
      .map((m, i, all) => {
        if (m.role !== "tool") return normalizedMessage(m, -1);
        const owner = all
          .slice(0, i)
          .findLast(
            (p): p is TMessage & { role: "assistant" } =>
              p.role === "assistant",
          );
        const index =
          owner?.tool_calls?.findIndex((c) => c.id === m.tool_call_id) ?? -1;
        return normalizedMessage(m, index);
      });
  const afterAssistant = messages.slice(lastAssistant + 1);
  // A system/developer message after the last assistant turn cannot be folded
  // into the session's delta: the history diverged, so start fresh.
  const lateSystem = afterAssistant.some((m) => m.role === "system");
  const deltaMessages = afterAssistant.filter((m) => m.role !== "system");
  const delta = cursorRequestOf({ ...canonical, messages: deltaMessages });
  // Results in the order of the calls they answer (held calls are answered
  // by position), whatever order the client sent them in.
  const answered = messages[lastAssistant];
  const callOrder =
    answered?.role === "assistant"
      ? (answered.tool_calls ?? []).map((c) => c.id)
      : [];
  const rank = (id: string | undefined): number => {
    const i = id === undefined ? -1 : callOrder.indexOf(id);
    return i < 0 ? callOrder.length : i;
  };
  const ranked: Array<{ rank: number; result: TAntigravityToolResult }> = [];
  const otherTexts: string[] = [];
  for (const m of deltaMessages) {
    const text = textOf(m.content);
    if (m.role === "tool") {
      const failed = unmarkToolError(text);
      ranked.push({
        rank: rank(m.tool_call_id),
        result:
          failed !== null
            ? { text: failed, isError: true, callId: m.tool_call_id }
            : { text, isError: false, callId: m.tool_call_id },
      });
    } else if (text.length > 0) {
      otherTexts.push(text);
    }
  }
  // Text beside the results is context for them: the delta ends where the
  // next assistant turn starts, so it holds no new request of its own (a
  // client's reminders ride the tool-result turn as their own user message).
  // Images have no place in a tool result.
  const toolResults = ranked
    .sort((a, b) => a.rank - b.rank)
    .map((r) => r.result);
  const onlyToolResults = toolResults.length > 0 && delta.images.length === 0;
  return {
    continueKey:
      lastAssistant >= 0 && deltaMessages.length > 0 && !lateSystem
        ? keyOf(
            identity,
            systemOf(lastAssistant + 1),
            turnsOf(lastAssistant + 1),
          )
        : null,
    delta: {
      promptText: delta.promptText,
      images: delta.images,
      toolResults,
      otherText: otherTexts.join("\n\n"),
      onlyToolResults,
    },
    nextKey: (reply) =>
      keyOf(identity, systemOf(messages.length), [
        ...turnsOf(messages.length),
        normalizedAssistant(reply.text, reply.toolCalls),
      ]),
  };
};

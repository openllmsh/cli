---
name: second-opinion
description: Get an independent critique of an answer, plan, design or piece of code from a different model through the OpenLLM MCP server. Use when the user asks for a second opinion, a sanity check, "what would another model say", or wants a risky conclusion challenged. Sends content to another provider, so it asks first. Not for running the same question on many models (council) or reviewing a diff (code-review-multi).
compatibility: Requires the OpenLLM MCP server (`openllm mcp`, group `openllm`) and a key with inference.use.
---

# Second opinion

Ask one other model to critique your work, then report where it agrees, where it disagrees, and what you verified yourself. OpenLLM has no built-in "second opinion" tool. This skill uses the listed tools `api_v1Models_list` and `api_v1ChatCompletions_chatCompletions`. Your client may prefix names (for example `mcp__openllm__api_v1Models_list`).

## Before you call anything

1. Confirm the tools exist in your tool list. If `api_v1ChatCompletions_chatCompletions` is missing, say the OpenLLM MCP server is not connected or the key lacks inference.use, and stop. Do not substitute a made-up answer.
2. Decide exactly what text will be sent: the question, your draft answer, and the minimum context. Strip secrets (API keys, tokens, passwords, `.env` values, private URLs with credentials) and personal data that the critique does not need. Never read secret files to build the payload.
3. Tell the user, in one short message: which model, which provider, what content goes out (summarize it, quote it if short), and that it may cost money or use subscription limits. Wait for a clear yes. A user who said "get a second opinion on this" has asked for the review, but still confirm if the payload includes more than they showed you (files, logs, code they did not paste).

## Pick the model

Call `api_v1Models_list` with no arguments. Each entry has `id`, `provider`, `provider_type` (`subscription`, `api_key`, `local`), `capabilities` and `context_window`. Choose an entry whose `capabilities` includes `chat` and whose provider differs from the model you are running on, so the critique is actually independent. Prefer `subscription` or `local` entries. An `api_key` entry is metered by that provider: name it and get a yes before using it. The list does not show prices, live reachability or remaining quota; do not claim otherwise. Aliases such as `ultra`, `plus`, `lite` are fallback chains and may invoke API-key providers.

If the user named a model, use that exact `id`.

## Call

`model` and `messages` are required by the API; there is no "auto" model for chat. Arguments go inside `body`:

```json
{
  "body": {
    "model": "<exact id from api_v1Models_list>",
    "messages": [
      {"role": "system", "content": "You are a skeptical reviewer. List concrete errors, unstated assumptions and missing cases. Say plainly if you find nothing wrong. Do not flatter."},
      {"role": "user", "content": "Question:\n...\n\nProposed answer:\n...\n\nCritique it."}
    ],
    "max_tokens": 1200
  }
}
```

Leave `stream` unset. The assistant text is at `choices[0].message.content`. On an HTTP error the tool returns the status and provider message; fix the field it names, or tell the user. Do not loop through other models without asking.

## Report

- Reviewer: model id actually used (the result may say which model served it).
- Points of agreement, points of disagreement, new risks raised.
- For each disagreement, what you checked yourself (read the code, ran the test, re-derived the number) and your conclusion. A second model is not an authority; it can be wrong or sycophantic.
- If you changed your answer, say what changed and why.

## Do not

- Send content before the user agrees.
- Claim the reviewer "confirmed" something it did not say.
- Include secrets or credentials, or print the API key.
- Retry the same payload on more models to shop for agreement.

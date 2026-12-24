---
name: council
description: Put one hard question to two to four different models through the OpenLLM MCP server and synthesize their answers, flagging disagreement. Use when the user asks for a council, panel, "ask several models", a vote, or a high-stakes decision where one model's view is not enough. Multiplies cost and sends content to several providers, so it asks first.
compatibility: Requires the OpenLLM MCP server (`openllm mcp`, group `openllm`) and a key with inference.use.
---

# Council

Ask the same self-contained question to a small set of models and compare. OpenLLM has no council or voting tool; you run one `api_v1ChatCompletions_chatCompletions` call per member and do the synthesis yourself. Your client may prefix tool names (for example `mcp__openllm__`).

## Limits

- 2 to 4 members. Default 3. More adds cost and noise, not accuracy.
- One round by default. A second round (members see anonymized peer answers) only if the user asks for it.
- Members must come from different providers where possible. Two models from one provider is one vote.

## Before you call anything

1. Confirm `api_v1Models_list` and `api_v1ChatCompletions_chatCompletions` are in your tool list. If not, say so and stop.
2. Write the question so it stands alone. Include only the context a stranger needs. Strip secrets, credentials, tokens and personal data. Never read secret files to fill the prompt.
3. Call `api_v1Models_list` (no arguments). Shortlist entries with `chat` in `capabilities`. Prefer `provider_type` of `subscription` or `local`. The list has no prices and does not prove a model is reachable or has quota left.
4. Show the user the plan and get a yes before any member call: member ids and providers, which are metered (`api_key`), the exact question text, the number of calls (members times rounds), and that every call is a separate charge or draw on a subscription limit. If the user already named the models and said go, restate the plan in one line and proceed unless it includes content they did not show you.

## Call each member

```json
{
  "body": {
    "model": "<exact id>",
    "messages": [
      {"role": "system", "content": "Answer the question directly. State your confidence and the main assumption it depends on. Be concise."},
      {"role": "user", "content": "<the same question text for every member>"}
    ],
    "max_tokens": 1000
  }
}
```

Use the identical prompt for every member. Leave `stream` unset. Read `choices[0].message.content`. If a member errors, report it, and do not silently replace it with another model; offer to.

## Synthesize

Produce, in this order:

1. Where members agree (and that agreement is not proof; they share training data).
2. Where they disagree, each side attributed to its model id.
3. Claims you verified yourself and how (code read, test run, source checked). Mark the rest unverified.
4. Your recommendation, with the main uncertainty.

Report calls made and models used. Do not present a majority as correct by default.

## Do not

- Run the council without the plan confirmation above.
- Tell members which model said what, or lead them toward an answer you prefer.
- Put the same payload on more models after seeing answers you dislike.
- Expose API keys or credentials in prompts or in your report.

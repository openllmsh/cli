---
name: remember
description: Save, recall and forget durable user memories with the OpenLLM Memory tools (openllm-memory__memory and openllm-memory__recall). Use when the user says remember this, recall what we decided, what do you know about me or this project, or forget that. Memories are stored in the cloud and may be shared with a matching team, so it saves only with the user's agreement and never stores secrets.
compatibility: Requires the OpenLLM Memory marketplace integration to be on, served by the OpenLLM MCP server (`openllm mcp`, groups `openllm` or `openllm-memory`).
---

# Remember and recall

Tools, as served by the OpenLLM MCP server (your client may add a prefix, for example `mcp__openllm__openllm-memory__recall`):

- `openllm-memory__memory`: save or forget. Fields: `content` (required, up to 200000 characters), `action` (`save` default, or `forget`), `project` (slug, default `default`), `destinations` (list of `{project}` for personal fan-out).
- `openllm-memory__recall`: search. Fields: `query` (required, up to 1000 characters), `limit` (1 to 50, default 10), `project`.
- `openllm-memory__whoAmI`: identity and team memberships. Found on demand through `openllm_api_find`; use only to debug.

If these tools are not in your tool list, the Memory integration is off or the server is not connected. Say so and stop. Do not pretend to remember, and do not write a fake memory file instead without telling the user.

Note: when the integration is on, the CLI may also install hooks that recall before each prompt and save after turns. If you already see an auto-recalled memory block in context, only call `recall` with a different angle.

## Recall

Call `recall` before answering questions about the user's preferences, past decisions or projects, and when they say "like last time". Use a short natural-language query. Narrow with `project` only when you know the slug. Treat results as hints with similarity scores: they can be stale or wrong. Say when you rely on one, and when nothing relevant came back.

## Save

Memories persist in the cloud, and for repositories that match a team the user belongs to, sharing with that team is automatic. So saving is a disclosure.

1. Save when the user asks ("remember that..."). For something you only think is worth keeping (a preference you inferred, a correction), propose the exact text and ask first. Do not save silently.
2. Never save secrets: passwords, API keys, tokens, recovery phrases, private keys, card numbers, government ids, health or financial details. If the user asks, explain the risk and suggest a secret manager. Never save content from files you opened only to look for credentials.
3. Do not save facts about third parties that the user would not want shared with a team, or private conversations, without clear permission.
4. Write one fact per memory, self-contained and dated when time matters: "As of 2026-12-15, the user prefers X because Y." Avoid vague text like "user likes the usual way".
5. Choose `project` deliberately. Default is a personal bucket. Do not try to target a team by id; the tool does not accept it. Use `destinations` only when the user wants the same fact in several personal projects.
6. After saving, tell the user what was stored (the text) and which project. Do not claim it is private to them if the repo may match a team; say team sharing can apply.

```json
{"content": "As of 2026-12-15, the user wants commit messages in plain lowercase imperative.", "action": "save", "project": "default"}
```

## Forget

When a memory is wrong or the user asks to remove it: call `memory` with `action: "forget"` and `content` equal to the saved text (an exact match is tried first, then semantic similarity of 0.85 or higher within the same project). Because the semantic fallback can remove a near match, show the user the text you intend to forget and confirm when the user did not give it verbatim. Report what the tool says was removed. Do not claim removal if it returns an error.

## Do not

- Save without agreement, or store secrets.
- Present recalled text as certain truth.
- Call recall repeatedly with the same query.
- Print API keys or tokens when debugging identity.

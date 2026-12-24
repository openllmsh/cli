---
name: model-picker
description: Recommend which model to use for a task from the live OpenLLM catalog (api_v1Models_list), using real fields such as capabilities, provider_type, context window and default tiers. Use when the user asks which model to use, what is available, which model has vision, long context, reasoning, image, video or transcription support, or how ultra, plus and lite differ. Read-only, so it lists and recommends, it does not switch models or spend anything.
compatibility: Requires the OpenLLM MCP server (`openllm mcp`, group `openllm`) and a key with inference.use. Optional local_auth tools for local subscription logins.
---

# Model picker

Read-only. Tool: `api_v1Models_list` (no arguments; your client may prefix it, for example `mcp__openllm__api_v1Models_list`). It returns an OpenAI-style list whose entries have these real fields:

- `id`, `display_name`, `provider`, `provider_model_id`
- `provider_type`: `subscription`, `api_key` or `local`; `provider_variant`: `oauth`, `local`, `local_key`
- `capabilities`: any of `chat`, `embedding`, `transcription`, `speech`, `image_generation`, `image_editing`, `video_generation`, `realtime`, `vision`, `tools`, `json_mode`, `streaming`, `reasoning`
- `context_window`, `max_input_tokens`, `max_output_tokens` (may be null)
- `default_tiers`: any of `ultra`, `plus`, `lite`, `media`; `tier_rank` (lower ranks earlier in default chains)
- `audio_support`, `dimension_presets`, `settings` for some models

The server lists subscription models first. The list does not include prices, live availability or remaining quota. Say so; do not invent them. Aliases (`ultra`, `plus`, `lite`, or user-defined) are fallback chains, not guarantees that a subscription serves the call.

## Steps

1. Ask for the task only if it is unclear: coding, long document, cheap bulk work, vision, reasoning, image, video, speech to text, text to speech, embeddings. Also note any constraint the user gave (provider, local only, privacy, budget).
2. Call `api_v1Models_list` once. If the tool is missing or errors (401, 403), report that and stop; do not guess a catalog from memory.
3. Filter by `capabilities` for the task. For chat tasks add `tools` when the agent needs function calling, `json_mode` for structured output, `vision` for images, `reasoning` for hard problems. For documents, compare `context_window` or `max_input_tokens` against the size; when null, say the size is unknown.
4. Rank: user constraints first; then `provider_type` `subscription` or `local` before `api_key` (an `api_key` model is metered by its provider); then `tier_rank` ascending; then fit to the task. Skip entries marked deprecated if the field is present.
5. Present 1 to 3 picks as a short table or list: exact `id`, provider, `provider_type`, relevant capabilities and limits, and one sentence on why. Add a cheap or fast fallback if the best pick is metered. Flag every `api_key` pick as potentially costing money.
6. For tier questions: `ultra`, `plus`, `lite` and `media` are default chains; list which entries carry each in `default_tiers`, and state the order is by `tier_rank`.

## Optional: is a subscription actually logged in on this machine

Use the listed read-only tool `local_auth_status` (no arguments needed) to see local provider login state. It needs the local daemon and says nothing about remaining quota. For usage and limits use the quota skill.

## Switching

You cannot change the model of the running session. Give the user the exact `id` and how to use it (for example the client's model command, or pass it as `model` in a tool call). Do not claim the switch happened.

## Do not

- Call any model, generate media or run a test request to "try" a pick without the user asking.
- Quote prices, rate limits or speed that the listing does not contain.
- Recommend a model that lacks the needed capability.
- Expose API keys.

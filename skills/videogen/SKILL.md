---
name: videogen
description: Create short AI videos with the OpenLLM MCP server tool api_v1Videos_videosCreate, then check the job and fetch the result URL. Use when the user asks to generate or animate a video clip from a prompt or a starting image. Video is the most expensive and slowest media call, so it requires explicit confirmation of prompt, length and size, and it never polls in a tight loop.
compatibility: Requires the OpenLLM MCP server (`openllm mcp`, group `openllm`) and a key with inference.use. Video models must be available on the account.
---

# Video generation

Tools (your client may prefix names, for example `mcp__openllm__`):

- `api_v1Videos_videosCreate`: start a job. Listed directly.
- `api_v1Videos_videosRetrieve`: job status. Found on demand.
- `api_v1Videos_videosContent`: final media URL. Found on demand.
- `api_v1Videos_videosDelete`: delete a job. Found on demand. Destructive: only when the user asks.
- `api_v1Models_list`: find models with `video_generation` in `capabilities`.

Found-on-demand tools are reached through `openllm_api_find` (`{"query":"videos retrieve"}`, then the exact name for the schema) and run with `openllm_api_call`:

```json
{"name": "api_v1Videos_videosRetrieve", "arguments": {"video_id": "<id from create>"}}
```

## Consent and cost

A video call goes to an external provider, can take minutes, and is typically the costliest media call. The listing shows no prices. Before creating, show the user: the exact prompt, `seconds`, `size`, any images you will send, whether a model is chosen, and that it may cost money or use subscription limits. Wait for a yes. One job per approval. Never create a second job to "retry" or "try a variation" without asking.

Images (`input_image`, `reference_images`) and voices (`reference_voices`) leave the machine. Use only what the user supplied. `input_image` takes an HTTPS URL or a base64 image data URL. Do not read files from disk to build a data URL unless the user pointed at that exact file and agreed. Never include faces or voices of people without the user confirming they have the right to use them.

## Create

Arguments go inside `body`. Only `prompt` is required. The top level accepts only `body`; the tool rejects other keys (for example `input_reference`).

```json
{"body": {"prompt": "A slow dolly shot through a rainy neon alley at night", "seconds": "8", "size": "1280x720"}}
```

- `seconds` is a numeric string, not a number. Not clamped here; the provider validates what the model accepts.
- `size` is `WIDTHxHEIGHT`, for example `1280x720` or `720x1280`.
- `input_image` is the starting frame. `reference_images` is subject guidance. They are different; do not swap them.
- Omit `model` for automatic selection. Never send `"auto"` or `""`. Do not send empty arrays or dummy values for unused fields.
- On a rejection, fix the rejected field. Do not rerun the same body on another model, and keep the user's constraints.

## Job lifecycle

The response has `id`, `status` (`queued`, `in_progress`, `completed`, `failed`), optional `progress`, `model`, and an `input_receipt` that says which inputs the provider actually used (`mode`, counts of starting images, subject images, voices). Check the receipt: if the user gave a reference image and the receipt shows zero, tell them it was not used.

1. If `status` is `completed` or after you see it complete, call `api_v1Videos_videosContent` with the `video_id`. It returns "Video generated" and a durable URL. Give that URL to the user.
2. Otherwise tell the user the job id and status, and check with `api_v1Videos_videosRetrieve`. Check at sensible intervals (tens of seconds, not a tight loop), and stop after a few checks if it is still running; hand the user the id and how to resume. Do not claim success before `completed`.
3. If `failed`, report the error text as returned. Do not auto-retry.

## Do not

- Start a job without the confirmation above.
- Invent durations, sizes or models the provider has not accepted.
- Describe the video's content as if you watched it.
- Delete jobs or media unless asked.
- Put secrets, API keys, tokens or private data in prompts.

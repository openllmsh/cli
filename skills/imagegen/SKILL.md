---
name: imagegen
description: Generate or edit images with the OpenLLM MCP server tools api_v1Images_imagesGenerations and api_v1Images_imagesEdits. Use when the user asks to create, draw, render, or edit an image, logo, mockup, illustration or icon. Sends the prompt (and any source image URL) to an image provider and may cost money, so it confirms first, sends the smallest request, and returns durable URLs.
compatibility: Requires the OpenLLM MCP server (`openllm mcp`, group `openllm`) and a key with inference.use. Image models must be available on the account.
---

# Image generation

Tools (your client may prefix names, for example `mcp__openllm__`):

- `api_v1Images_imagesGenerations`: text to image.
- `api_v1Images_imagesEdits`: edit existing image(s) from URLs.
- `api_v1Models_list`: find image-capable models when the user wants a specific one.
- `api_media_list`: list images already saved in the user's media library (needs media.read).

## Consent and cost

Image calls send the prompt to an external provider and can be metered. Before the first call, tell the user in one message: the prompt you will send, the count (`n`), and that it may cost money or use a subscription limit; wait for a yes. Ask again before any call that raises the count, or before regenerating "a few more". `n` greater than 1 multiplies cost. If the user already gave an explicit prompt and said to generate it, restate the plan in one line and proceed.

Do not put secrets, personal data, or confidential documents in a prompt. For edits, only send image URLs the user supplied or generated here. Never invent or guess a URL, and do not send a local file path: the edit tool takes URLs, not local files. If the user has only a local file, say so and ask where it can be reached (a URL they control); do not upload it anywhere yourself.

## Generate

Arguments go inside `body`. Only `prompt` is required. The top level accepts nothing but `body`.

```json
{"body": {"prompt": "A matte black coffee mug on a walnut desk, soft morning light, product photo"}}
```

Rules from the tool's own contract:

- Send the smallest request. Optional fields (`n`, `size`, `quality`, `style`, `background`, `output_format`, `output_compression`, `moderation`, `partial_images`, `stream`, `user`, `response_format`) are not a checklist. Add one only when the user asked for that specific thing.
- Known enums: `style` is `vivid` or `natural`; `background` is `transparent`, `opaque` or `auto`; `output_format` is `png`, `jpeg` or `webp`; `moderation` is `low` or `auto`; `partial_images` is 0 to 3. `size` and `quality` are free strings validated by the provider.
- `model` is optional. Omit it for automatic selection. Never send `"auto"` or `""`: `"auto"` is read as a literal model id. Send `model` only when the user named one, using the exact id from `api_v1Models_list` (entries with `image_generation` in `capabilities`).
- Leave `response_format` unset. The tool returns durable URLs, not image bytes, and base64 results may come back with no URL.
- If a field is rejected, fix that field. Do not retry the same body under a different model. Drop options you added yourself; keep every constraint the user gave, and if the provider refuses one of those, report the conflict and the alternatives.

## Edit

```json
{"body": {"prompt": "Replace the background with a plain white studio sweep", "images": [{"url": "https://..."}]}}
```

`prompt` and `images` (at least one `{url}` object) are required. `n`, `size`, `quality`, `response_format`, `model` are optional with the same rules.

## Result

The tool answers with a line such as "Image generated." followed by one or more URLs and possibly a revised prompt, plus the model that served it when known. Give the user the URLs as returned. If it says some images "could not be saved to the media library", say that no URL exists for them and that nothing is retrievable. Do not download, convert or open the image unless the user asks. Do not claim you viewed the image unless you did.

## Do not

- Generate on a vague nudge. Wait for the user's prompt and consent.
- Spend repeated calls "improving" results without asking.
- Include API keys, tokens or private data in prompts.
- Imply the image is licensed, original or safe for commercial use; that is the user's call.

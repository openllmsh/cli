---
name: transcribe
description: Transcribe a local audio or video file to text with the OpenLLM MCP server tool api_v1Audio_transcriptions (path based, run by the openllm CLI). Use when the user gives an audio or video file (voice note, meeting recording, podcast, screen recording) and wants a transcript. Uploads the audio to a speech provider, so it confirms first and checks size limits.
compatibility: Requires the OpenLLM MCP server run by the `openllm` CLI (`openllm mcp`), a key with inference.use, and ffmpeg on PATH for formats that need conversion. The path-based input exists only in the CLI server, not in browser chat.
---

# Transcription

Tool: `api_v1Audio_transcriptions` (your client may prefix it, for example `mcp__openllm__api_v1Audio_transcriptions`). In the CLI MCP server it takes a local file path. Use `api_v1Models_list` (entries with `transcription` in `capabilities`) only if the user wants a specific model.

## Check the tool shape first

Read the tool's input schema in your tool list. The CLI server's schema has `path` (required), optional `model` and `language`, and no other keys. If the schema instead asks for a `body` with a `file` data URL, you are on a surface that does not read local files. Do not base64 the audio yourself. Tell the user this surface cannot transcribe local files and stop.

## Before you call

1. Resolve the path the user gave. Confirm the file exists and is a regular file (`ls -l`). Paths may be absolute or relative to the MCP server's working directory, which may not be yours; prefer absolute.
2. Size: input and converted audio are limited to 25 MiB. If the file is larger, tell the user and ask how to proceed. Do not split, convert or compress it unless they ask. The tool accepts common audio and video containers as they are; never pre-convert.
3. Consent: the audio is uploaded to a speech provider. Tell the user the file name, size, whether the model is chosen or automatic, and that it may cost money or use subscription limits. Wait for a yes. Speech can contain private conversations, other people's voices, or confidential material; if the file looks like that (meeting, call, interview), mention it in the confirmation.
4. If ffmpeg is missing and the tool reports a conversion error, tell the user to install ffmpeg. Do not install software without being asked.

## Call

```json
{"path": "/absolute/path/to/recording.m4a"}
```

Add `language` (a code such as `en`) only if the user said the language. Add `model` only if they named one, using the exact id. Omit `model` otherwise: the tool walks the catalog-ranked chain and falls through on failure. Never send `"auto"`.

Long files take time: up to several minutes, longer when a local subscription provider serves it. Wait for the single result; do not start a second call for the same file.

## Result

The tool returns the provider's response as text (JSON or plain text) with a note of which model served it. Give the user the transcript. State the model if shown. Transcripts can be wrong on names, numbers and overlapping speakers; say so when it matters. Speaker labels, timestamps and summaries are only present if the provider returned them; do not invent them. Save the transcript to a file only if the user asks, and tell them where.

## Do not

- Upload anything before the user agrees.
- Read the audio bytes into the conversation or build base64.
- Use this for files over the limit by quietly trimming them.
- Upload audio the user says contains passwords, credentials or other secrets without a specific, informed yes. Never print the OpenLLM API key.
- Claim you listened to the audio.

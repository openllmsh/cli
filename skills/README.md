# OpenLLM MCP agent skills

Ten installable skills for agents that use the OpenLLM MCP server (`openllm mcp`). Each is a folder with a `SKILL.md` (YAML frontmatter with `name` and `description`, then instructions).

| Skill | What it does | Main tools it uses |
| --- | --- | --- |
| `second-opinion` | One other model critiques an answer, plan or code | `api_v1Models_list`, `api_v1ChatCompletions_chatCompletions` |
| `council` | Same question to 2 to 4 models, then a synthesis | same |
| `code-review-multi` | A diff reviewed by several models, findings verified locally | same |
| `imagegen` | Generate or edit images, return durable URLs | `api_v1Images_imagesGenerations`, `api_v1Images_imagesEdits` |
| `videogen` | Create a video job, check it, fetch the URL | `api_v1Videos_videosCreate`, `..._videosRetrieve`, `..._videosContent` |
| `transcribe` | Transcribe a local audio or video file | `api_v1Audio_transcriptions` (CLI path input) |
| `remember` | Save, recall, forget memories | `openllm-memory__memory`, `openllm-memory__recall` |
| `model-picker` | Recommend a model from the live catalog | `api_v1Models_list` |
| `quota` | Report tier, usage and estimated subscription headroom | `api_user_tier`, `api_stats_usage`, `api_stats_user`, `local_auth_usage` |
| `delegate` | Hand a bounded subtask to another model and review the result | `api_v1ChatCompletions_chatCompletions` |

## Install

Requirements: the OpenLLM CLI signed in, with the MCP server added to your client (`openllm mcp`). Skills do nothing without it, and they say so when a tool is missing.

```sh
npx skills add openllmsh/cli                   # choose skills and agents
npx skills add openllmsh/cli --skill quota     # one skill
npx skills add openllmsh/cli --global          # for every project
```

[`skills`](https://github.com/vercel-labs/skills) installs into Claude Code, Codex, Cursor and other agents. Or copy a folder by hand into your client's skills directory (for Claude Code: `~/.claude/skills/<name>/`). Restart the client session so it discovers the new skills.

## Use

Ask in plain language and the client matches the skill description, for example "get a second opinion on this plan", "review this diff with several models", "generate an image of ...", "transcribe ~/voice-note.m4a", "remember that I prefer ...", "which model has the longest context", "how much have I used this week", "delegate the summary to a cheaper model".

Tool names in the skills are the server's own names. Your client may prefix them (for example `mcp__openllm__api_v1Models_list`). Tools not listed up front (video status, account stats, local provider usage) are reached through `openllm_api_find` and `openllm_api_call`.

## Rules every skill follows

- Consent before sharing: prompts, code, images and audio go to external providers. The skill states what will be sent and to whom, and waits for a yes.
- Consent before cost: it names metered (`api_key`) models, call counts and multipliers. The model list carries no prices or live quota, and skills never invent either.
- No secrets: they strip or refuse credentials, never read secret files to build a payload, and never print the OpenLLM key.
- No false promises: where OpenLLM has no such feature (there is no council tool, no built-in review tool, no remaining-quota meter), the skill says what it does instead and labels estimates as estimates.
- Verify before reporting: other models' output is treated as untrusted and checked.

## Validation

These skills are written in OpenLLM's main repository and copied here on release. A test there (`tests/cli/mcp-skills.test.ts`) checks frontmatter, folder names, the tool names and request fields the skills cite against the real tool definitions and OpenAPI spec, required consent language and secret patterns.

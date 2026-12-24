---
name: code-review-multi
description: Review a code change with two or three different models through the OpenLLM MCP server, each with a distinct lens (correctness, security, tests and edge cases), then merge and verify the findings locally. Use when the user wants a multi-model or independent code review of a diff, branch or set of files. Sends source code to other providers, so it scans for secrets and asks first. For a single reviewer use second-opinion.
compatibility: Requires the OpenLLM MCP server (`openllm mcp`, group `openllm`), a key with inference.use, and a local checkout to verify findings against.
---

# Multi-model code review

Fan a diff out to a few models, each with a different job, then verify every finding against the real code before reporting it. There is no built-in OpenLLM code review tool; this uses `api_v1Models_list` and `api_v1ChatCompletions_chatCompletions`. Your client may prefix tool names (for example `mcp__openllm__`).

## Before anything leaves the machine

1. Confirm both tools are in your tool list. If not, say so and stop.
2. Build the review input yourself, locally: the diff (`git diff` against the base the user names) plus only the surrounding code a reviewer needs. Prefer a diff over whole files. Cap it: if the diff is over roughly 60 KB, ask the user to narrow it (paths, commit range) rather than truncating silently.
3. Exclude by default: `.env*`, key and certificate files (`*.pem`, `*.key`, `id_rsa*`), credential stores, lockfiles, generated and vendored code, binaries, and anything the user marks private. Do not open those files at all.
4. Scan the assembled text for secrets before sending: strings that look like API keys or tokens (`sk-`, `ghp_`, `AKIA`, `xox`, `-----BEGIN ... PRIVATE KEY-----`), `password=`, `secret=`, bearer tokens, connection strings with credentials. If anything matches, remove it (replace with `<redacted>`) or drop the hunk, and tell the user what you removed. If you cannot be confident the text is clean, do not send it.
5. Get explicit consent. State: the repository and range, number of files and approximate size, the models and providers, which are metered (`api_key`), the number of calls, and that source code will be sent to those providers. Wait for a yes. A user's own code is theirs to share, but an employer's or client's code may have restrictions you cannot see; if the repo looks like third-party or proprietary work, say so in the question.

## Pick reviewers

Call `api_v1Models_list`. Take 2 or 3 entries with `chat` in `capabilities` from different providers and enough `context_window` for the input. Prefer `subscription` or `local`. The list shows no prices, no live health and no remaining quota.

## Call

One call per reviewer, one lens each:

- A: correctness and logic bugs, off-by-one, null handling, concurrency, error paths.
- B: security (injection, authz, secrets handling, unsafe deserialization, SSRF, path traversal).
- C: tests and edge cases (what is untested, what breaks on empty, huge or hostile input), plus API compatibility.

```json
{
  "body": {
    "model": "<exact id>",
    "messages": [
      {"role": "system", "content": "You review code. Lens: <lens>. Report only issues you can tie to specific lines in the diff. For each: file, line or hunk, severity (high, medium, low), one-sentence reason, and a suggested fix. If you find no issues, say so. Do not invent issues to seem useful."},
      {"role": "user", "content": "<diff and minimal context>"}
    ],
    "max_tokens": 2000
  }
}
```

Leave `stream` unset. Read `choices[0].message.content`.

## Verify and merge

Reviewer output is a lead, not a finding. For each issue:

1. Open the cited code and confirm it exists and behaves as claimed. Run a test or a small repro when cheap.
2. Drop it if it is wrong, already handled, or not in the changed code. Say how many were dropped.
3. Merge duplicates found by more than one reviewer and note which reviewers raised it.

Report: confirmed issues (severity, file and line, evidence, fix), unconfirmed items worth a human look (labeled as such), and what was not reviewed (excluded files, truncated input). Name the models used.

## Do not

- Send a diff before the secret scan and the user's yes.
- Apply fixes unless the user asks; this skill reports.
- Report reviewer claims you did not check as facts.
- Include credentials or the OpenLLM API key anywhere in prompts or output.

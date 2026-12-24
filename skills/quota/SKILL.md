---
name: quota
description: Report OpenLLM usage, tier and subscription headroom with the real read-only account tools (api_user_tier, api_stats_usage, api_stats_user, local_auth_usage). Use when the user asks how much they have used, what tier or permissions the key has, how close a subscription is to its limit, or what they spent. Labels inferred numbers as inferred, explains permission errors, and never refreshes or changes anything without asking.
compatibility: Requires the OpenLLM MCP server (`openllm mcp`, group `openllm`). stats tools need a key with stats.read; the tier tool needs inference.use; local usage needs the local daemon.
---

# Quota and usage

Everything here is read-only except `local_auth_refresh`, which you do not call unless the user asks. Your client may prefix tool names (for example `mcp__openllm__`). Only `local_auth_status` and `local_auth_login` are listed; the rest are found with `openllm_api_find` and run with `openllm_api_call`:

```json
{"name": "api_stats_usage", "arguments": {"range": "7d"}}
```

## What each tool really gives

- `api_user_tier`: `tier` (`free`, `trial`, `pro`), the key's `permissions` list, and `admin`. Tells you what the key may do, not how much is left.
- `api_stats_usage`: usage over a `range` (`all`, `today`, `7d`, `14d`, `30d`; optional `tz`, `keyId`). Totals for requests and tokens (in, out, cached), `saved_usd`, `api_value` split by `subscription`, `included`, `api`, and time `buckets`.
- `api_stats_user` (the `/stats` summary; optional `keyId`, `tz`): `total_requests`, token totals, `total_cost_usd`, `total_api_equivalent_cost_usd`, `by_model`, `by_client`, `daily`, and `inferred_subscription_usage`.
- `local_auth_usage` (optional `provider`, `account`): usage the local daemon has cached for provider logins on this machine. It does not refresh credentials or quota, so it can be stale. Needs the daemon.
- `api_billing_state` needs `billing.manage`. A key without it gets a permission error; report that and do not try to work around it.

Query values are strings. If a call returns 401 or 403, say which permission it likely needs and stop. Do not try other endpoints to get around a permission.

## Steps

1. Call `api_user_tier` first. Note `tier` and whether `stats.read` is in `permissions`. If it is not, say usage stats are unavailable to this key and offer `local_auth_usage` only.
2. For "how much have I used", call `api_stats_usage` with the range the user means (default `7d`; use `today` for today). For per-model or per-client breakdowns, call `api_stats_user`.
3. For "how close am I to my limit on Claude, ChatGPT and the like", call `local_auth_usage`, and read `inferred_subscription_usage` from `api_stats_user`. Per provider it may show `current_window` (`window_label`, `percent_used`, `used_usd`, `headroom_usd`), `monthly_index`, `plan` and `tightness`. These are inferred from observed traffic, not the vendor's official meter. Say "estimated" and show the window label. If a provider has no data, say there is no data; do not fill in a number.
4. If the user wants fresher numbers than the cache, say that `local_auth_refresh` exists, that it explicitly refreshes usage under the manual refresh policy and is a mutating call, and ask before calling it. Never call `local_auth_login`, `logout`, `add-account` or similar.

## Reporting

Lead with the answer, then the basis: which tool, which range, and whether each number is measured (counted by the gateway) or inferred. Report `total_cost_usd` as what OpenLLM recorded, and `total_api_equivalent_cost_usd` as an equivalent API price for comparison, not a bill. Give a date range and timezone. Mention anything that was not available (no permission, no daemon, no data) in one line.

The model list (`api_v1Models_list`) does not carry quota or live readiness, so do not infer remaining quota from it.

## Do not

- Present inferred headroom as a guarantee that a call will succeed.
- Call credential, key or billing-write tools. Never call `api_credentials_list` or `api_credentials_blob`, and never print an API key, token or account hash.
- Refresh, log in, or change accounts unless the user explicitly asks.
- Poll repeatedly. One read per question is enough.

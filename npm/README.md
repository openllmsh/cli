# @openllmsh/mcp

The OpenLLM MCP server for npx: your models, media tools, memory and the
Marketplace integrations you turned on, inside any MCP client.

Setup guides for Claude Code, Codex, Cursor and VS Code:
[openllm.sh/mcp](https://www.openllm.sh/mcp).

## Set up

Sign in once, in a terminal. This also downloads the server (about 55 MB), so
your client doesn't time out waiting for it:

```sh
npx -y @openllmsh/mcp login
```

Then add it to your client:

```json
{
  "mcpServers": {
    "openllm": {
      "command": "npx",
      "args": ["-y", "@openllmsh/mcp"]
    }
  }
}
```

Signed out, the server lists one tool, `openllm_setup_required`, that says how
to sign in.

## Which binary runs

1. `OPENLLM_BIN`, when set.
2. The one the [OpenLLM installer](https://www.openllm.sh/install) put in
   `~/.openllm/bin`.
3. Otherwise the release pinned in this package, downloaded into
   `~/.openllm/mcp/` and checked against its SHA-256. After an update, the
   release you already have keeps running while the new one downloads for the
   next start.

This package only runs the MCP server. To use your Claude, ChatGPT or other
subscriptions through it, one of your computers needs the full
[OpenLLM install](https://www.openllm.sh/install) running.

## Options

- `--only openllm` or `--only openllm-memory` serves one tool group.
- `OPENLLM_API_KEY` signs in without a browser. Pass it through your client's
  secret storage, never in chat or a committed file.

Runs on macOS and Linux, arm64 and x64, with Node 18.17 or newer.

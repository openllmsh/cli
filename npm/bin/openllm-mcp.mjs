#!/usr/bin/env node
import { main } from "../lib/launcher.mjs";

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(
      `[openllm-mcp] ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  },
);

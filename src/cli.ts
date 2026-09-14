#!/usr/bin/env node
import { maybeHandleControlCLI } from "./lib/launch/cli-control.js";

async function main(): Promise<void> {
  const handled = await maybeHandleControlCLI(process.argv);
  if (!handled) {
    console.log("Usage: runapp <dashboard|list|status|stop> ...");
    process.exit(1);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exit(1);
});

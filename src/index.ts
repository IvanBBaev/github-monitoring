#!/usr/bin/env node
import { main } from "./cli/main.js";

// node:sqlite still announces itself as experimental on Node 22. The notice is noise in a cron
// log, so drop that one warning and pass every other one through. The store loads the module
// lazily, after this filter is in place.
const emitWarning = process.emitWarning.bind(process) as (...args: unknown[]) => void;
process.emitWarning = (warning: string | Error, ...rest: unknown[]) => {
  const text = typeof warning === "string" ? warning : warning.message;
  if (!text.includes("SQLite is an experimental feature")) emitWarning(warning, ...rest);
};

// The first Ctrl-C ends the collection cleanly and releases its lock; a second one kills.
const abort = new AbortController();
for (const name of ["SIGINT", "SIGTERM"] as const) process.once(name, () => abort.abort());

process.exitCode = await main(process.argv.slice(2), {
  env: process.env,
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  interactive: process.stderr.isTTY,
  signal: abort.signal,
});

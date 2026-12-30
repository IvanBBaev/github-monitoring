import { versions } from "node:process";
import { inspectStore } from "../../core/store/inspect.js";
import { EXIT, type Io } from "../io.js";

export function nodeSupported(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > 23 || (major === 23 && minor >= 4) || (major === 22 && minor >= 13);
}

/** Only local checks. A successful result says nothing about GitHub access. */
export function doctorCommand(path: string, io: Io, json: boolean): number {
  const version = versions.node;
  const fix = nodeSupported(version) ? null : "Use Node 22.13 or later in 22.x, or Node 23.4 or newer.";
  const store = inspectStore(path);
  const ok = fix === null && store.fix === null;
  if (json) {
    io.out(JSON.stringify({ offline: true, ok, node: { version, fix }, store: { path, ...store } }, null, 2));
  } else {
    io.out("Offline checks only. GitHub access was not tested.");
    io.out(`Node: ${version}`);
    io.out(`Store: ${path} (schema ${store.schema ?? "unknown"}, expected ${store.expected})`);
    if (fix) io.err(fix);
    if (store.fix) io.err(store.fix);
  }
  return ok ? EXIT.ok : EXIT.problems;
}

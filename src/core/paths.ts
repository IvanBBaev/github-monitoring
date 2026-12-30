import { homedir } from "node:os";
import { join } from "node:path";

/** The CLI and the extension share this default, so that each shows what the other collected. */
export function defaultStorePath(): string {
  return join(homedir(), ".github-monitoring", "data.db");
}

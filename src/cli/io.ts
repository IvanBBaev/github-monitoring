import type { Env } from "../core/auth.js";

/** Everything a command may use of the outside world, so that tests can run it in-process. */
export interface Io {
  env: Env;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Whether a person is watching standard error. Progress is printed only then. */
  interactive?: boolean;
  signal?: AbortSignal;
}

export class UsageError extends Error {}

export const EXIT = { ok: 0, problems: 1, usage: 2, rateLimited: 3, locked: 4 } as const;

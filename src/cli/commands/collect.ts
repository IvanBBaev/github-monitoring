import { findToken } from "../../core/auth.js";
import { AREAS, collect, type Area } from "../../core/collect/collect.js";
import { GitHubClient } from "../../core/github/client.js";
import type { Store } from "../../core/store/store.js";
import { version } from "../../core/version.js";
import { EXIT, UsageError, type Io } from "../io.js";

export interface CollectArgs {
  areas: string | undefined;
  repos: string[] | undefined;
  quiet: boolean;
  json: boolean;
}

export async function collectCommand(store: Store, io: Io, args: CollectArgs): Promise<number> {
  const areas = args.areas === undefined ? undefined : parseAreas(args.areas);
  const baseUrl = io.env["GITHUB_API_URL"] || undefined;
  const token = findToken(io.env, baseUrl);
  if (token === undefined) {
    io.err('No GitHub token. Set GH_TOKEN or GITHUB_TOKEN, or sign in with "gh auth login".');
    return EXIT.problems;
  }

  const client = new GitHubClient({
    token,
    cache: store,
    userAgent: `github-monitoring/${version()}`,
    ...(baseUrl ? { baseUrl } : {}),
    ...(io.signal ? { signal: io.signal } : {}),
  });
  const result = await collect(client, store, {
    source: "cli",
    ...(areas ? { areas } : {}),
    ...(args.repos ? { repos: args.repos } : {}),
    ...(io.signal ? { signal: io.signal } : {}),
    ...(io.interactive && !args.quiet
      ? { onProgress: ({ repo, done, total }) => io.err(`[${done + 1}/${total}] ${repo}`) }
      : {}),
  });

  if (args.json) {
    io.out(JSON.stringify({ ...result, skipped: result.skipped ?? null }, null, 2));
  } else if (!result.skipped && !args.quiet) {
    const untracked = result.repos - result.tracked;
    const note = untracked > 0 ? ` (${untracked} not tracked)` : "";
    io.out(`Collected ${result.collected} of ${result.repos} repositories${note}.`);
    const limit = client.rateLimit;
    const left = limit ? ` Rate limit: ${limit.remaining} of ${limit.limit} left.` : "";
    io.out(`Requests: ${result.requests} (${result.notModified} not modified).${left}`);
  }
  for (const error of result.errors) io.err(`${error.repo} — ${error.area}: ${error.message}`);

  if (result.skipped) {
    io.err("Another process is collecting into this store. Nothing was done.");
    return EXIT.locked;
  }
  if (result.rateLimited) {
    io.err("Stopped early. Run collect again after the reset; what was collected is kept.");
    return EXIT.rateLimited;
  }
  if (result.aborted) {
    io.err("Interrupted; what was collected is kept.");
    return EXIT.problems;
  }
  return result.errors.length > 0 ? EXIT.problems : EXIT.ok;
}

function parseAreas(list: string): Area[] {
  return list.split(",").map((name) => {
    const area = AREAS.find((known) => known === name.trim());
    if (!area) throw new UsageError(`Unknown area "${name}". Known: ${AREAS.join(", ")}.`);
    return area;
  });
}

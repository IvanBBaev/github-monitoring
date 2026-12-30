import { findToken } from "../../core/auth.js";
import { validMonth } from "../../core/collect/backfill.js";
import { AREAS, collect, type Area } from "../../core/collect/collect.js";
import { GitHubClient } from "../../core/github/client.js";
import type { Store } from "../../core/store/store.js";
import { version } from "../../core/version.js";
import { EXIT, UsageError, type Io } from "../io.js";
import { repoNames } from "../report-options.js";

export interface CollectArgs {
  areas: Area[] | undefined;
  repos: string[] | undefined;
  quiet: boolean;
  json: boolean;
  backfill?: { since?: string; budget?: number };
}

interface CollectOptions {
  areas?: string[];
  repo?: string[];
  quiet?: boolean;
  json?: boolean;
}

export function parseCollect(options: CollectOptions): CollectArgs {
  if (options.areas && options.areas.length !== 1) {
    throw new UsageError("Use --areas once with a comma-separated list.");
  }
  const areas = options.areas?.[0];
  const names = repoNames(options.repo);
  return {
    areas: areas === undefined ? undefined : parseAreas(areas),
    repos: names.size ? [...names] : undefined,
    quiet: options.quiet ?? false,
    json: options.json ?? false,
  };
}

export function parseBackfill(
  args: string[],
  options: { since?: string[]; budget?: string[]; repo?: string[]; json?: boolean },
): CollectArgs {
  if (args.length !== 1 || args[0] !== "runs") throw new UsageError("Use: backfill runs.");
  const since = options.since?.[0];
  if (options.since && (options.since.length !== 1 || !since || !validMonth(since))) {
    throw new UsageError("Use --since once with a UTC month in YYYY-MM format.");
  }
  const raw = options.budget?.[0] ?? "";
  if (
    options.budget &&
    (options.budget.length !== 1 || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)))
  ) {
    throw new UsageError("Use --budget once with a positive whole number of requests.");
  }
  const names = repoNames(options.repo);
  return {
    areas: undefined,
    repos: names.size ? [...names] : undefined,
    quiet: false,
    json: options.json ?? false,
    backfill: { since, budget: options.budget ? Number(raw) : undefined },
  };
}

export async function collectCommand(store: Store, io: Io, args: CollectArgs): Promise<number> {
  const baseUrl = io.env["GITHUB_API_URL"] || undefined;
  const token = findToken(io.env, baseUrl);
  if (token === undefined) {
    io.err('No GitHub token. Set GH_TOKEN or GITHUB_TOKEN, or sign in with "gh auth login".');
    return EXIT.problems;
  }

  const client = new GitHubClient({
    token,
    requestBudget: args.backfill?.budget,
    cache: store,
    userAgent: `github-monitoring/${version()}`,
    ...(baseUrl ? { baseUrl } : {}),
    ...(io.signal ? { signal: io.signal } : {}),
  });
  const result = await collect(client, store, {
    source: "cli",
    ...(args.areas ? { areas: args.areas } : {}),
    ...(args.repos ? { repos: args.repos } : {}),
    ...(io.signal ? { signal: io.signal } : {}),
    backfill: args.backfill
      ? {
          since: args.backfill.since,
          onMonth: ({ repo, month, runs }) => io.err(`${repo} — ${month}: ${runs} runs`),
        }
      : undefined,
    ...(io.interactive && !args.quiet && !args.backfill
      ? { onProgress: ({ repo, done, total }) => io.err(`[${done + 1}/${total}] ${repo}`) }
      : {}),
  });

  if (args.json) {
    io.out(JSON.stringify({ ...result, skipped: result.skipped ?? null }, null, 2));
  } else if (!result.skipped && !args.quiet) {
    const untracked = result.repos - result.tracked;
    const note = untracked > 0 ? ` (${untracked} not tracked)` : "";
    const verb = args.backfill ? "Backfilled" : "Collected";
    io.out(`${verb} ${result.collected} of ${result.repos} repositories${note}.`);
    const limit = client.rateLimit;
    const left = limit ? ` Rate limit: ${limit.remaining} of ${limit.limit} left.` : "";
    io.out(`Requests: ${result.requests} (${result.notModified} not modified).${left}`);
  }
  for (const error of result.errors) io.err(`${error.repo} — ${error.area}: ${error.message}`);

  if (result.budgetReached) {
    io.err("Request budget reached. Resume with backfill runs. Incomplete months will restart.");
  }
  if (result.skipped) {
    io.err("Another process is collecting into this store. Nothing was done.");
    return EXIT.locked;
  }
  if (result.rateLimited) {
    const command = args.backfill ? "backfill runs" : "collect";
    io.err(`Stopped early. Run ${command} again after the reset; what was collected is kept.`);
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

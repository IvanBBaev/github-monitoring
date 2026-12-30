import type { CollectionRow, Store } from "../../core/store/store.js";
import { EXIT, type Io } from "../io.js";

export function statusCommand(store: Store, path: string, io: Io, json: boolean): number {
  const { counts, last, login, host, rate } = store.readSnapshot(() => ({
    counts: store.counts(),
    last: store.lastCollection(),
    login: store.getMeta("account_login"),
    host: store.getMeta("account_host")?.replace(/^api\./, ""),
    rate: store.getMeta("rate_limit"),
  }));
  const limit = JSON.parse(rate ?? "null") as {
    limit: number;
    remaining: number;
    resetAt: string;
  } | null;

  if (json) {
    const account = login === undefined ? null : { login, host };
    io.out(
      JSON.stringify(
        { store: path, account, counts, lastCollection: last ?? null, rateLimit: limit },
        null,
        2,
      ),
    );
    return EXIT.ok;
  }

  const range = (first: string | null, end: string | null) => (first ? ` (${first} to ${end})` : "");
  io.out(`Store: ${path}`);
  if (login !== undefined) io.out(`Account: ${login} @ ${host}`);
  io.out(`Repositories: ${counts.tracked} tracked of ${counts.repos}`);
  io.out(
    `Traffic: ${counts.trafficDays} repository-days${range(counts.firstTrafficDay, counts.lastTrafficDay)}`,
  );
  io.out(`Workflow runs: ${counts.runs}${range(counts.firstRunDay, counts.lastRunDay)}`);
  io.out(`Daily snapshots: ${counts.snapshots}`);
  if (!last) {
    io.out("Last collection: never");
    return EXIT.ok;
  }
  io.out(`Last collection: ${last.startedAt} — ${outcome(last)}`);
  for (const error of last.errors) io.out(`  ${error.repo} — ${error.area}: ${error.message}`);
  if (limit) {
    io.out(`Rate limit then: ${limit.remaining} of ${limit.limit} left, reset at ${limit.resetAt}`);
  }
  return EXIT.ok;
}

function outcome(last: CollectionRow): string {
  if (!last.finishedAt) return "did not finish";
  const requests = `${last.requests ?? 0} requests`;
  if (last.rateLimited) return `stopped by the rate limit, ${requests}`;
  return last.errors.length > 0 ? `${last.errors.length} problem(s), ${requests}` : `ok, ${requests}`;
}

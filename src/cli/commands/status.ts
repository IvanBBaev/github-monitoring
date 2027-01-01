import { utcDay } from "../../core/collect/utc-day.js";
import type { CollectionRow, Store } from "../../core/store/store.js";
import { EXIT, collectionProblem, type Io } from "../io.js";

export function statusCommand(store: Store, path: string, io: Io, json: boolean): number {
  const { counts, last, login, host, rate } = store.readSnapshot(() => ({
    counts: store.counts(),
    last: store.lastCollection(),
    login: store.getMeta("account_login"),
    host: store.getMeta("account_host")?.replace(/^api\./, ""),
    rate: store.getMeta("rate_limit_stale") === "1" ? undefined : store.getMeta("rate_limit"),
  }));
  const limit = storedLimit(rate);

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
  for (const error of last.errors) io.out(`  ${collectionProblem(error)}`);
  if (limit) {
    io.out(`Rate limit then: ${limit.remaining} of ${limit.limit} left, reset at ${limit.resetAt}`);
  }
  return EXIT.ok;
}

// A damaged optional snapshot must not hide the rest of the collection journal.
function storedLimit(raw: string | undefined) {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const { limit, remaining, resetAt } = parsed as Record<string, unknown>;
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 0 ||
    typeof remaining !== "number" ||
    !Number.isSafeInteger(remaining) ||
    remaining < 0 ||
    remaining > limit ||
    typeof resetAt !== "string" ||
    !resetAt.includes("T") ||
    !utcDay(resetAt) ||
    Date.parse(resetAt) <= 0
  )
    return null;
  return { limit, remaining, resetAt };
}

function outcome(last: CollectionRow): string {
  if (!last.finishedAt) return "did not finish";
  const requests = `${last.requests ?? 0} requests`;
  if (last.rateLimited) return `stopped by the rate limit, ${requests}`;
  if (last.budgetReached) return `request budget reached, ${requests}`;
  return last.errors.length > 0 ? `${last.errors.length} problem(s), ${requests}` : `ok, ${requests}`;
}

import type { GitHubClient } from "../github/client.js";
import type { ApiPath, ApiReferrer, ApiTrafficDay } from "../github/types.js";
import type { RepoRow, Store, TrafficCount } from "../store/store.js";
import { utcDay } from "./utc-day.js";

/** GitHub keeps traffic this many days, today included. */
const WINDOW_DAYS = 14;
/** Each repository has two independent top-ten lists. */
const RANKING_SIZE = 10;

/** SQLite can coerce malformed counts or turn a missing daily value into a gap to fill. */
function validateCounts(source: string, rows: readonly Pick<TrafficCount, "count" | "uniques">[]): void {
  for (const row of rows) {
    for (const field of ["count", "uniques"] as const) {
      if (!Number.isSafeInteger(row[field]) || row[field] < 0) {
        throw new Error(`Invalid traffic ${field} in ${source}.`);
      }
    }
    if (row.uniques > row.count) {
      throw new Error(`Invalid traffic uniques in ${source}.`);
    }
  }
}

// An empty string iterates like an empty ranking. SQLite also accepts numeric labels as text.
function validateRankings(referrers: ApiReferrer[], paths: ApiPath[]): void {
  if (!Array.isArray(referrers) || !Array.isArray(paths)) {
    throw new Error("Invalid traffic rankings. Expected lists of referrers and paths.");
  }
  if (referrers.length > RANKING_SIZE || paths.length > RANKING_SIZE) {
    throw new Error(`Invalid traffic rankings. Expected at most ${RANKING_SIZE} entries per list.`);
  }
  for (const row of referrers) {
    if (typeof row?.referrer !== "string" || !row.referrer.trim()) {
      throw new Error("Invalid traffic referrer.");
    }
  }
  for (const row of paths) {
    if (typeof row?.path !== "string" || !row.path.trim() || typeof row.title !== "string") {
      throw new Error("Invalid traffic path or title.");
    }
  }
}

function daily(rows: ApiTrafficDay[]): TrafficCount[] {
  const seen = new Set<string>();
  return rows.map(({ timestamp, count, uniques }) => {
    const day = utcDay(timestamp);
    if (!day) throw new Error("Invalid traffic timestamp.");
    if (seen.has(day)) throw new Error("Duplicate UTC day in traffic response.");
    seen.add(day);
    return { day, count, uniques };
  });
}

export async function collectTraffic(
  client: GitHubClient,
  store: Store,
  repo: RepoRow,
  today: string,
  checkActive: () => void,
): Promise<void> {
  const base = `/repos/${repo.fullName}/traffic`;
  const views = await client.get<{ views: ApiTrafficDay[] }>(`${base}/views`);
  checkActive();
  const clones = await client.get<{ clones: ApiTrafficDay[] }>(`${base}/clones`);
  checkActive();
  const referrers = await client.get<ApiReferrer[]>(`${base}/popular/referrers`);
  checkActive();
  const paths = await client.get<ApiPath[]>(`${base}/popular/paths`);

  store.transaction(() => {
    checkActive();
    validateCounts("views", views.views);
    validateCounts("clones", clones.clones);
    validateRankings(referrers, paths);
    validateCounts("referrers", referrers);
    validateCounts("paths", paths);
    store.putViews(repo.id, daily(views.views));
    store.putClones(repo.id, daily(clones.clones));
    store.fillTrafficGaps(repo.id, finishedDays(today));
    store.putReferrers(repo.id, today, referrers);
    store.putPaths(repo.id, today, paths);
    store.recordTrafficDay(repo.id, today);
  });
}

/** The days of the window that are over. Today is not: no visits yet is not the same as none. */
function finishedDays(today: string): string[] {
  const midnight = Date.parse(`${today}T00:00:00Z`);
  return Array.from({ length: WINDOW_DAYS - 1 }, (_, index) =>
    new Date(midnight - (index + 1) * 86_400_000).toISOString().slice(0, 10),
  );
}

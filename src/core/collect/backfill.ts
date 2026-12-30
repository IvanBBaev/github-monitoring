import type { GitHubClient } from "../github/client.js";
import type { ApiRun } from "../github/types.js";
import type { RepoRow, RunInput, Store } from "../store/store.js";
import { toRow } from "./runs.js";
import { utcDay } from "./utc-day.js";

const DAY = 86_400_000;

export interface BackfillOptions {
  /** Earliest UTC month to include, in YYYY-MM form. */
  since?: string;
  onMonth?: (progress: { repo: string; month: string; runs: number }) => void;
}

export function validMonth(value: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

function previousDay(month: string): string {
  return new Date(Date.parse(`${month}-01`) - DAY).toISOString().slice(0, 10);
}

/** A filtered list can end before total_count. Retry shorter, disjoint UTC windows. */
async function readWindow(
  client: GitHubClient,
  repo: RepoRow,
  start: string,
  end: string,
  checkActive: () => void,
  observations: RunInput[],
): Promise<Set<number>> {
  const created = `${start}..${end}`;
  const ids = new Set<number>();
  let total: number | undefined;
  for await (const page of client.pages<ApiRun>(`/repos/${repo.fullName}/actions/runs`, {
    itemsKey: "workflow_runs",
    query: { created },
    onTotalCount: (value) => {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new Error(`Invalid workflow run count for ${created}.`);
      }
      if (total !== undefined && total !== value) {
        throw new Error(`Workflow history changed during ${created}. Retry the month.`);
      }
      total = value;
    },
  })) {
    checkActive();
    for (const item of page) {
      const day = utcDay(item.created_at);
      if (!day) throw new Error(`Invalid workflow run creation date for ${created}.`);
      if (day < start || day > end) throw new Error(`Workflow run outside requested range ${created}.`);
      ids.add(item.id);
      observations.push(toRow(repo.id, item));
    }
  }
  if (ids.size === total) return ids;
  if (start === end || total === undefined || ids.size > total) {
    throw new Error(`Incomplete workflow history for ${created}. Month not saved.`);
  }

  const from = Date.parse(start);
  const middle = from + Math.floor((Date.parse(end) - from) / (2 * DAY)) * DAY;
  const leftEnd = new Date(middle).toISOString().slice(0, 10);
  const rightStart = new Date(middle + DAY).toISOString().slice(0, 10);
  const newer = await readWindow(client, repo, rightStart, end, checkActive, observations);
  const older = await readWindow(client, repo, start, leftEnd, checkActive, observations);
  const combined = new Set([...newer, ...older]);
  // Equal totals can hide a run removed and replaced between requests.
  const missing = [...ids].some((id) => !combined.has(id));
  if (combined.size !== total || newer.size + older.size !== total || missing) {
    throw new Error(`Workflow history changed during ${created}. Retry the month.`);
  }
  return combined;
}

/** Resume at the month before the last complete page walk, even after a repository rename. */
export async function backfillRuns(
  client: GitHubClient,
  store: Store,
  repo: RepoRow,
  createdAt: string | undefined,
  today: string,
  options: BackfillOptions,
  checkActive: () => void,
): Promise<void> {
  const created = utcDay(createdAt);
  if (!created) {
    throw new Error("Missing or invalid repository creation date. Cannot determine the start of history.");
  }
  const first = created.slice(0, 7);
  const key = `backfill.runs.${repo.id}`;
  const marker = store.getMeta(key);
  if (marker !== undefined && (!validMonth(marker) || marker < first || marker > today.slice(0, 7))) {
    throw new Error("Invalid workflow history checkpoint.");
  }
  let end = marker ? previousDay(marker) : today;
  while (end >= created && end.slice(0, 7) >= (options.since ?? first)) {
    checkActive();
    const month = end.slice(0, 7);
    const start = month === first ? created : `${month}-01`;
    // Count distinct IDs but let the store choose the freshest attempt across overlapping
    // pages and split windows. A later page may contain an older observation.
    const observations: RunInput[] = [];
    const ids = await readWindow(client, repo, start, end, checkActive, observations);
    // Saving partial pages would make an interrupted month look complete on retry.
    store.transaction(() => {
      checkActive();
      for (const run of observations) if (!store.hasRun(run)) store.putRun(run);
      store.setMeta(key, month);
    });
    options.onMonth?.({ repo: repo.fullName, month, runs: ids.size });
    end = previousDay(month);
  }
}

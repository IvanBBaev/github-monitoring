import type { GitHubClient } from "../github/client.js";
import type { ApiRun } from "../github/types.js";
import type { RepoRow, RunInput, Store } from "../store/store.js";
import { toRow } from "./runs.js";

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

function utcDay(value: string | undefined): string | undefined {
  const timestamp = /^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;
  if (!value || !timestamp.test(value)) return undefined;
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return undefined;
  // Validate the written calendar date before converting an offset across midnight.
  const day = value.slice(0, 10);
  if (new Date(day).toISOString().slice(0, 10) !== day) return undefined;
  return new Date(instant).toISOString().slice(0, 10);
}

/** A filtered list can end before total_count. Retry shorter, disjoint UTC windows. */
async function readWindow(
  client: GitHubClient,
  repo: RepoRow,
  start: string,
  end: string,
  checkActive: () => void,
): Promise<RunInput[]> {
  const created = `${start}..${end}`;
  const runs = new Map<number, RunInput>();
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
      runs.set(item.id, toRow(repo.id, item));
    }
  }
  if (runs.size === total) return [...runs.values()];
  if (start === end || total === undefined || runs.size > total) {
    throw new Error(`Incomplete workflow history for ${created}. Month not saved.`);
  }

  const from = Date.parse(start);
  const middle = from + Math.floor((Date.parse(end) - from) / (2 * DAY)) * DAY;
  const leftEnd = new Date(middle).toISOString().slice(0, 10);
  const rightStart = new Date(middle + DAY).toISOString().slice(0, 10);
  const newer = await readWindow(client, repo, rightStart, end, checkActive);
  const older = await readWindow(client, repo, start, leftEnd, checkActive);
  const combined = newer.concat(older);
  const ids = new Set(combined.map((run) => run.id));
  // Equal totals can hide a run removed and replaced between requests.
  if (ids.size !== total || combined.length !== total || [...runs.keys()].some((id) => !ids.has(id))) {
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
    const runs = await readWindow(client, repo, start, end, checkActive);
    // Saving partial pages would make an interrupted month look complete on retry.
    store.transaction(() => {
      checkActive();
      for (const run of runs) if (!store.hasRun(run)) store.putRun(run);
      store.setMeta(key, month);
    });
    options.onMonth?.({ repo: repo.fullName, month, runs: runs.length });
    end = previousDay(month);
  }
}

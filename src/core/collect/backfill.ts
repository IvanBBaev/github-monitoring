import type { GitHubClient } from "../github/client.js";
import type { ApiRun } from "../github/types.js";
import type { RepoRow, RunInput, Store } from "../store/store.js";
import { toRow } from "./runs.js";

export interface BackfillOptions {
  /** Earliest UTC month to include, in YYYY-MM form. */
  since?: string;
  onMonth?: (progress: { repo: string; month: string; runs: number }) => void;
}

export function validMonth(value: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

function previousDay(month: string): string {
  return new Date(Date.parse(`${month}-01`) - 86_400_000).toISOString().slice(0, 10);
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
  if (!createdAt || !Number.isFinite(Date.parse(createdAt))) {
    throw new Error("Missing repository creation date. Cannot determine the start of history.");
  }
  const created = new Date(createdAt).toISOString().slice(0, 10);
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
    const runs: RunInput[] = [];
    for await (const page of client.pages<ApiRun>(`/repos/${repo.fullName}/actions/runs`, {
      itemsKey: "workflow_runs",
      query: { created: `${start}..${end}` },
    })) {
      checkActive();
      for (const item of page) runs.push(toRow(repo.id, item));
    }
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

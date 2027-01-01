import type { GitHubClient } from "../github/client.js";
import type { ApiRun } from "../github/types.js";
import type { RepoRow, RunInput, Store } from "../store/store.js";
import { compareInstants, instantMillis, utcDay } from "./utc-day.js";

const DAY = 86_400_000;

export async function collectRuns(
  client: GitHubClient,
  store: Store,
  repo: RepoRow,
  maxPages: number,
  today: string,
  checkActive: () => void,
): Promise<void> {
  const marker = `runs.deep.${repo.id}`;
  const midnight = Date.parse(today);
  const elapsed = midnight - Date.parse(store.getMeta(marker) ?? "");
  const deep = !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= 7 * DAY;
  const from = midnight - 29 * DAY;
  const fetched: RunInput[] = [];
  let pages = 0;
  let total: number | undefined;
  let stoppedEarly = false;
  for await (const page of client.pages<ApiRun>(`/repos/${repo.fullName}/actions/runs`, {
    itemsKey: "workflow_runs",
    probeIncompleteEnd: true,
    onTotalCount: (value) => {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new Error("Invalid workflow run count in the response.");
      }
      if (total !== undefined && total !== value) {
        throw new Error("Workflow run count changed during collection. Retry the refresh.");
      }
      total = value;
    },
  })) {
    checkActive();
    if (!page.length) break;
    const runs = page.map((run) => toRow(repo.id, run));
    fetched.push(...runs);
    // Re-runs keep their original creation time. Once a week, look past unchanged
    // pages until the newest-first walk crosses the first of the last 30 UTC days.
    const recent = deep && instantMillis(runs.at(-1)!.createdAt) >= from;
    if (++pages >= maxPages || (!recent && runs.every((run) => store.hasRun(run)))) {
      stoppedEarly = true;
      break;
    }
  }
  // Only a deliberate stop may leave older IDs unread. A missing next link
  // must not postpone the retry of an incomplete weekly pass by seven days.
  const distinct = new Set(fetched.map((run) => run.id)).size;
  if (total === undefined || distinct > total || (!stoppedEarly && distinct < total)) {
    throw new Error("Incomplete workflow run list. Retry the refresh.");
  }
  // Written only once the walk is over. Storing page by page would leave a hole when a later page
  // fails: the next collection would find page one unchanged and never look further.
  store.transaction(() => {
    checkActive();
    for (const run of fetched) if (!store.hasRun(run)) store.putRun(run);
    if (deep) store.setMeta(marker, today);
  });
}

export function toRow(repoId: number, run: ApiRun): RunInput {
  // A coerced ID can replace an unrelated run. An oversized attempt would
  // outrank every later correction to the same run in the store.
  const attempt = run.run_attempt === undefined ? 1 : run.run_attempt;
  for (const [field, value] of [
    ["id", run.id],
    ["workflow_id", run.workflow_id],
    ["run_attempt", attempt],
  ] as const) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid workflow run field ${field}.`);
  }
  // Keep unfamiliar states and nullable fields. A revision must be present
  // from the first observation so later attempts can be matched against it.
  // SQLite would coerce numeric names and links to text, replacing valid
  // display data even on a correction with an unchanged update time.
  if (run.name !== null && typeof run.name !== "string") throw new Error("Invalid workflow run field name.");
  const fields = ["status", "conclusion", "head_branch", "head_sha", "event", "html_url"] as const;
  for (const field of fields) {
    const value = run[field];
    if (value === null && (field === "status" || field === "conclusion" || field === "head_branch")) {
      continue;
    }
    if (typeof value !== "string" || !value || [...value].some((ch) => ch <= " " || ch === "\x7f")) {
      throw new Error(`Invalid workflow run field ${field}.`);
    }
  }
  // Creation time bounds the page walk. Update time orders observations within an attempt.
  for (const field of ["created_at", "updated_at"] as const) {
    if (!utcDay(run[field])) throw new Error(`Invalid workflow run field ${field}.`);
  }
  if (compareInstants(run.updated_at, run.created_at) < 0) {
    throw new Error("Invalid workflow run field updated_at. Update precedes creation.");
  }
  const started = run.run_started_at;
  if (
    started !== undefined &&
    started !== null &&
    (!utcDay(started) ||
      compareInstants(started, run.created_at) < 0 ||
      compareInstants(started, run.updated_at) > 0)
  ) {
    throw new Error("Invalid workflow run field run_started_at.");
  }
  return {
    id: run.id,
    repoId,
    workflowId: run.workflow_id,
    name: run.name,
    headBranch: run.head_branch,
    headSha: run.head_sha,
    event: run.event,
    status: run.status,
    conclusion: run.conclusion,
    runAttempt: attempt,
    createdAt: run.created_at,
    runStartedAt: run.run_started_at ?? null,
    updatedAt: run.updated_at,
    htmlUrl: run.html_url,
  };
}

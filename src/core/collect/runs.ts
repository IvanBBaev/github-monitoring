import type { GitHubClient } from "../github/client.js";
import type { ApiRun } from "../github/types.js";
import type { RepoRow, RunInput, Store } from "../store/store.js";

export async function collectRuns(
  client: GitHubClient,
  store: Store,
  repo: RepoRow,
  maxPages: number,
): Promise<void> {
  const fetched: RunInput[] = [];
  let pages = 0;
  for await (const page of client.pages<ApiRun>(`/repos/${repo.fullName}/actions/runs`, {
    itemsKey: "workflow_runs",
  })) {
    const runs = page.map((run) => toRow(repo.id, run));
    fetched.push(...runs);
    // Runs come newest first. A page with nothing new means everything older is stored already.
    if (runs.every((run) => store.hasRun(run)) || ++pages >= maxPages) break;
  }
  // Written only once the walk is over. Storing page by page would leave a hole when a later page
  // fails: the next collection would find page one unchanged and never look further.
  store.transaction(() => {
    for (const run of fetched) if (!store.hasRun(run)) store.putRun(run);
  });
}

function toRow(repoId: number, run: ApiRun): RunInput {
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
    runAttempt: run.run_attempt ?? 1,
    createdAt: run.created_at,
    runStartedAt: run.run_started_at ?? null,
    updatedAt: run.updated_at,
    htmlUrl: run.html_url,
  };
}

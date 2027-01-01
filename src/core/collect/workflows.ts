import type { GitHubClient } from "../github/client.js";
import type { ApiWorkflow } from "../github/types.js";
import type { RepoRow, Store } from "../store/store.js";

export async function collectWorkflows(
  client: GitHubClient,
  store: Store,
  repo: RepoRow,
  checkActive: () => void,
): Promise<void> {
  const workflows: ApiWorkflow[] = [];
  let total: number | undefined;
  for await (const page of client.pages<ApiWorkflow>(`/repos/${repo.fullName}/actions/workflows`, {
    itemsKey: "workflows",
    probeIncompleteEnd: true,
    onTotalCount: (value) => {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new Error("Invalid workflow count in the response.");
      }
      if (total !== undefined && total !== value) {
        throw new Error("Workflow count changed during collection. Retry the refresh.");
      }
      total = value;
    },
  })) {
    checkActive();
    for (const workflow of page) {
      if (
        !Number.isSafeInteger(workflow.id) ||
        workflow.id <= 0 ||
        typeof workflow.name !== "string" ||
        typeof workflow.path !== "string" ||
        typeof workflow.state !== "string"
      ) {
        throw new Error("invalid workflow in the response");
      }
      workflows.push(workflow);
    }
  }
  // The store replaces this repository's entire list, including any rows missing here.
  if (workflows.length !== total) throw new Error("Incomplete workflow list. Retry the refresh.");
  store.transaction(() => {
    checkActive();
    store.putWorkflows(repo.id, workflows);
  });
}

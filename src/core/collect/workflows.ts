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
  for await (const page of client.pages<ApiWorkflow>(`/repos/${repo.fullName}/actions/workflows`, {
    itemsKey: "workflows",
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
  store.transaction(() => {
    checkActive();
    store.putWorkflows(repo.id, workflows);
  });
}

import type { GitHubClient } from "../github/client.js";
import { isRepoName } from "../github/repo-name.js";
import type { ApiRepo } from "../github/types.js";
import type { Store } from "../store/store.js";

/** Refreshes the list of repositories and writes today's snapshot of every tracked one. */
export async function collectRepos(
  client: GitHubClient,
  store: Store,
  stamp: string,
  checkActive: () => void,
  creationDates?: Map<number, string>,
): Promise<void> {
  const listed: ApiRepo[] = [];
  const ids = new Set<number>();
  const names = new Set<string>();
  for await (const page of client.pages<ApiRepo>("/user/repos", {
    query: { affiliation: "owner,collaborator,organization_member", sort: "full_name" },
  })) {
    checkActive();
    for (const repo of page) {
      // SQLite would coerce a numeric string to an existing ID or assign a new ID to null.
      if (!Number.isSafeInteger(repo.id) || repo.id <= 0) throw new Error("Invalid repository ID.");
      if (!isRepoName(repo.full_name)) throw new Error("Invalid repository full_name.");
      // Missing visibility must never be stored as public, even on an untracked repository.
      for (const field of ["private", "fork", "archived"] as const) {
        if (typeof repo[field] !== "boolean") throw new Error(`Invalid repository flag ${field}.`);
      }
      // Both CI and overview compare the branch verbatim. Keep the last usable name on a bad page.
      const branch = repo.default_branch;
      if (typeof branch !== "string" || !branch || [...branch].some((ch) => ch <= " " || ch === "\x7f")) {
        throw new Error("Invalid repository default_branch.");
      }
      // When entries move between pages, an overlap can hide a repository that is still present.
      const name = repo.full_name.toLowerCase();
      if (ids.has(repo.id) || names.has(name)) {
        throw new Error("Duplicate repository ID or name in the listing. Retry the collection.");
      }
      ids.add(repo.id);
      names.add(name);
      listed.push(repo);
    }
  }
  // Written only after the whole list arrived: a half-read list must not mark repositories gone.
  store.transaction(() => {
    checkActive();
    for (const repo of listed) {
      store.upsertRepo(
        {
          id: repo.id,
          fullName: repo.full_name,
          private: repo.private,
          fork: repo.fork,
          archived: repo.archived,
          defaultBranch: repo.default_branch,
          canPush: repo.permissions?.push === true,
          canAdmin: repo.permissions?.admin === true,
          description: repo.description,
          homepage: repo.homepage,
          topics: repo.topics ?? [],
          pushedAt: repo.pushed_at,
        },
        stamp,
      );
    }
    store.markGone([...ids]);
    const tracked = new Set(store.listRepos().flatMap((repo) => (repo.tracked ? [repo.id] : [])));
    for (const repo of listed) {
      if (!tracked.has(repo.id)) continue;
      for (const field of ["stargazers_count", "forks_count", "open_issues_count", "size"] as const) {
        if (!Number.isSafeInteger(repo[field]) || repo[field] < 0) {
          throw new Error(`Invalid repository snapshot field ${field}.`);
        }
      }
      store.putSnapshot(repo.id, stamp.slice(0, 10), {
        stars: repo.stargazers_count,
        forks: repo.forks_count,
        openIssues: repo.open_issues_count,
        sizeKb: repo.size,
      });
    }
  });
  if (creationDates) {
    for (const repo of listed) creationDates.set(repo.id, repo.created_at);
  }
}

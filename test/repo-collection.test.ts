import assert from "node:assert/strict";
import { test } from "node:test";
import { collectRepos } from "../src/core/collect/repos.js";
import { GitHubClient } from "../src/core/github/client.js";
import type { ApiRepo } from "../src/core/github/types.js";
import { Store } from "../src/core/store/store.js";

const app: ApiRepo = {
  id: 1,
  full_name: "me/app",
  created_at: "2026-01-01T00:00:00Z",
  private: false,
  fork: false,
  archived: false,
  default_branch: "main",
  description: null,
  homepage: null,
  pushed_at: null,
  stargazers_count: 7,
  forks_count: 3,
  open_issues_count: 1,
  size: 12,
};

function refresh(store: Store, rows: unknown[], dates?: Map<number, string>) {
  const client = new GitHubClient({
    token: "<unused>",
    fetch: () => Promise.resolve(new Response(JSON.stringify(rows))),
  });
  return collectRepos(client, store, "2026-12-30T12:00:00Z", () => {}, dates);
}

test("a malformed repository ID cannot replace a known repository or hide another one", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  await refresh(store, [app, { ...app, id: 2, full_name: "me/other" }]);
  store.setTracked(["me/app"], false);
  const before = store.listRepos();
  for (const id of ["1", null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(refresh(store, [{ ...app, id, full_name: "me/new" }]), /Invalid repository ID/);
    assert.deepEqual(store.listRepos(), before);
  }
  await refresh(store, [{ ...app, full_name: "me/renamed" }]);
  assert.equal(store.listRepos().find((row) => row.id === 1)?.tracked, false);
  assert.equal(store.listRepos().find((row) => row.id === 2)?.gone, true);
});

test("invalid snapshot counts preserve the complete listing and same-day history until retry", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const other = { ...app, id: 2, full_name: "me/other" };
  await refresh(store, [app, other]);
  const dates = new Map<number, string>();
  const snapshots = () => store.query("SELECT * FROM repo_snapshots ORDER BY repo_id");
  const before = snapshots();
  const renamed = { ...app, full_name: "me/renamed", stargazers_count: 0 };
  for (const bad of [
    { stargazers_count: "4" },
    { forks_count: -1 },
    { open_issues_count: 0.5 },
    { size: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const invalid = { ...other, ...bad };
    await assert.rejects(refresh(store, [renamed, invalid], dates), /Invalid repository snapshot/);
    assert.equal(dates.size, 0);
    assert.deepEqual(snapshots(), before);
    assert.equal(store.listRepos().find((row) => row.id === 1)?.fullName, app.full_name);
  }
  await refresh(store, [renamed, other], dates);
  assert.equal(dates.get(1), app.created_at);
  assert.equal(snapshots()[0]?.["stars"], 0);
});

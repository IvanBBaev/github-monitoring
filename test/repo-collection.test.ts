import assert from "node:assert/strict";
import { test } from "node:test";
import { collect } from "../src/core/collect/collect.js";
import { collectRepos } from "../src/core/collect/repos.js";
import { GitHubClient } from "../src/core/github/client.js";
import type { ApiRepo } from "../src/core/github/types.js";
import { ciReport } from "../src/core/metrics/ci.js";
import { overviewRows } from "../src/core/store/overview.js";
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

test("an incomplete account cannot bind the store or hide repositories before a valid retry", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const discover = (account: unknown, repos: ApiRepo[]) => {
    const responses = [account, repos];
    const client = new GitHubClient({
      token: "<unused>",
      fetch: () => Promise.resolve(new Response(JSON.stringify(responses.shift()))),
    });
    return collect(client, store, { source: "cli", areas: [], now: () => new Date("2026-12-30T12:00:00Z") });
  };
  for (const id of [undefined, null, "1", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const result = await discover({ id, login: "me" }, [app]);
    assert.equal(result.errors[0]?.area, "account");
    assert.match(result.errors[0].message, /Invalid account ID/);
    assert.equal(result.requests, 1);
    assert.equal(store.getMeta("account_id"), undefined);
    assert.equal(store.getMeta("account_host"), undefined);
    assert.equal(store.getMeta("account_login"), undefined);
    assert.equal(store.counts().repos, 0);
  }
  assert.deepEqual((await discover({ id: 1, login: "me" }, [app])).errors, []);
  const before = store.listRepos();
  for (const account of [
    null,
    { id: "1", login: "replacement" },
    ...[undefined, null, 1, "", "me ", "a\tb", "me\x7f"].map((login) => ({ id: 1, login })),
  ]) {
    const result = await discover(account, []);
    assert.equal(result.errors[0]?.area, "account");
    assert.equal(result.requests, 1);
    assert.equal(store.getMeta("account_login"), "me");
    assert.deepEqual(store.listRepos(), before);
  }
  const next = { ...app, id: 2, full_name: "team/new" };
  const result = await discover({ id: 1, login: "me-renamed" }, [app, next]);
  assert.deepEqual(result.errors, []);
  assert.equal(result.tracked, 2);
  assert.equal(store.getMeta("account_login"), "me-renamed");
  assert.equal(store.counts().snapshots, 2);
});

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

test("a missing or mistyped flag cannot reclassify a repository, even when untracked", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const other = { ...app, id: 2, full_name: "me/other", private: true, archived: true };
  await refresh(store, [app, other]);
  store.setTracked([other.full_name], false);
  const before = store.listRepos();
  const renamed = { ...app, full_name: "me/new" };
  const dates = new Map<number, string>();
  for (const bad of [{ private: undefined }, { private: null }, { fork: "false" }, { archived: 0 }]) {
    await assert.rejects(refresh(store, [renamed, { ...other, ...bad }], dates), /Invalid repository flag/);
    assert.deepEqual(store.listRepos(), before);
    assert.equal(dates.size, 0);
  }
  await refresh(store, [renamed, { ...other, private: false, fork: true, archived: false }], dates);
  const restored = store.listRepos().find((row) => row.id === other.id);
  assert.equal(restored?.private, false);
  assert.equal(restored?.fork, true);
  assert.equal(restored?.archived, false);
  assert.equal(restored?.tracked, false);
  assert.equal(dates.get(other.id), other.created_at);
});

test("a broken default branch cannot hide a failure in stored CI and overview reports", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const other = { ...app, id: 2, full_name: "me/other" };
  await refresh(store, [app, other]);
  const now = new Date("2026-12-30T12:00:00Z");
  store.putRun({
    id: 8,
    repoId: app.id,
    workflowId: 10,
    name: "Build",
    headBranch: "main",
    headSha: "abc",
    event: "push",
    status: "completed",
    conclusion: "failure",
    runAttempt: 1,
    createdAt: "2026-12-29T12:00:00Z",
    runStartedAt: null,
    updatedAt: "2026-12-29T12:05:00Z",
    htmlUrl: "https://example.invalid/runs/8",
  });
  const report = () => ciReport(store.completedRuns([app.id]), store.listRepos(), "14d", "branch", now);
  const before = store.listRepos();
  for (const default_branch of ["", " ", "main ", "mai\tn", "main\x7f", null, 1, undefined]) {
    await assert.rejects(refresh(store, [{ ...app, default_branch }]), /Invalid repository default_branch/);
    assert.deepEqual(store.listRepos(), before);
    assert.equal(report().red.length, 1);
    assert.equal(report().groups[0]?.label, "default");
    assert.equal(overviewRows(store, [app.id], null, now)[0]?.lastConclusion, "failure");
  }
  await refresh(store, [{ ...app, default_branch: "release/next" }, other]);
  assert.equal(report().red.length, 0);
  assert.equal(report().groups[0]?.label, "other");
  assert.equal(overviewRows(store, [app.id], null, now)[0]?.lastConclusion, null);
});

test("a malformed rename cannot replace a selectable name or mark other repositories gone", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  await refresh(store, [app, { ...app, id: 2, full_name: "me/other" }]);
  const before = store.listRepos();
  const dates = new Map<number, string>();
  for (const full_name of [null, 1, "", "app", "/app", "me/", "me/..", "me/a/b", "me/app ", "me/app?x"]) {
    await assert.rejects(refresh(store, [{ ...app, full_name }], dates), /Invalid repository full_name/);
    assert.deepEqual(store.listRepos(), before);
    assert.equal(dates.size, 0);
  }
  await refresh(store, [{ ...app, full_name: "Me-Team/.github" }], dates);
  assert.equal(store.listRepos().find((row) => row.id === app.id)?.fullName, "Me-Team/.github");
  assert.equal(dates.get(app.id), app.created_at);
});

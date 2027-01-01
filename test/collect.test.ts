import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { collect } from "../src/core/collect/collect.js";
import { CollectionLock } from "../src/core/store/lock.js";
import { GitHubClient } from "../src/core/github/client.js";
import { Store } from "../src/core/store/store.js";
import { FakeGitHub, type FakeRun } from "./fake-github/server.js";

const github = new FakeGitHub();
let store: Store;
before(() => github.start());
after(() => github.stop());
beforeEach(() => {
  store = new Store(":memory:");
  github.log = [];
  github.remaining = 5000;
  github.failures.clear();
  github.failRepoPage = undefined;
  github.truncateRunPages = false;
  github.user = { id: 1, login: "me" };
  github.repos = [
    {
      id: 1,
      full_name: "me/app",
      stars: 12,
      views: [
        { timestamp: "2026-12-28T00:00:00Z", count: 10, uniques: 4 },
        { timestamp: "2026-12-29T00:00:00Z", count: 6, uniques: 3 },
      ],
      clones: [{ timestamp: "2026-12-29T00:00:00Z", count: 2, uniques: 1 }],
      referrers: [{ referrer: "google.com", count: 5, uniques: 2 }],
      paths: [{ path: "/me/app", title: "me/app", count: 9, uniques: 4 }],
      runs: [
        { id: 101, created_at: "2026-12-28T10:00:00Z" },
        { id: 102, created_at: "2026-12-29T10:00:00Z", conclusion: "failure" },
      ],
    },
    { id: 2, full_name: "org/shared", push: false, runs: [{ id: 201, created_at: "2026-12-29T09:00:00Z" }] },
  ];
});

const now = () => new Date("2026-12-30T08:00:00Z");
const run = (options: object = {}, reserve = 100) =>
  collect(new GitHubClient({ token: "test-token", baseUrl: github.url, cache: store, reserve }), store, {
    source: "cli",
    now,
    ...options,
  });

test("backfill includes leap day and the creation day, crosses empty months and resumes by id", async () => {
  const repo = github.repos[0]!;
  repo.created_at = "2024-01-21T00:00:00Z";
  repo.runs = [
    { id: 1, created_at: "2024-01-21T00:00:00Z" },
    { id: 2, created_at: "2024-03-01T10:00:00Z" },
  ];
  const options = { now: () => new Date("2024-03-02T00:00:00Z"), repos: ["me/app"] };
  const result = await run({ ...options, backfill: { since: "2024-02" } });
  assert.deepEqual(result.errors, []);
  assert.equal(github.requestsTo("created=2024-03-01..2024-03-02"), 1);
  assert.equal(github.requestsTo("created=2024-02-01..2024-02-29"), 1);
  assert.equal(github.requestsTo("/actions/runs"), 2);
  assert.equal(github.requestsTo("/traffic"), 0);
  assert.equal(github.requestsTo("/actions/workflows"), 0);
  assert.equal(store.getMeta("backfill.runs.1"), "2024-02");
  assert.equal(store.getMeta("runs.deep.1"), undefined);
  assert.equal(store.counts().runs, 1);

  repo.full_name = "me/renamed";
  const resume = { ...options, repos: ["me/renamed"], backfill: {} };
  assert.deepEqual((await run(resume)).errors, []);
  assert.equal(github.requestsTo("created=2024-01-21..2024-01-31"), 1);
  assert.equal(store.getMeta("backfill.runs.1"), "2024-01");
  assert.equal(store.counts().runs, 2);
  assert.deepEqual((await run(resume)).errors, []);
  assert.equal(github.requestsTo("/actions/runs"), 3, "nothing left to resume");
});

test("an interrupted backfill keeps complete months and retries every page of the next one", async () => {
  const repo = github.repos[0]!;
  repo.runs!.push(
    ...Array.from({ length: 101 }, (_, i) => ({
      id: 500 + i,
      created_at: "2026-11-15T00:00:00Z",
    })),
  );
  const options = { repos: ["me/app"], backfill: { since: "2026-11" }, maxRunPages: 1 };
  github.remaining = 4;
  assert.equal((await run(options, 0)).rateLimited, true);
  assert.equal(store.getMeta("backfill.runs.1"), "2026-12");
  assert.equal(store.counts().runs, 2);
  github.remaining = 5000;
  assert.deepEqual((await run(options)).errors, []);
  assert.equal(store.counts().runs, 103);
  assert.equal(store.getMeta("backfill.runs.1"), "2026-11");
  assert.equal(github.requestsTo("created=2026-12"), 1);
  assert.equal(github.requestsTo("created=2026-11"), 3);
});

test("backfill isolates a missing creation date and a corrupt marker without guessing a range", async () => {
  github.repos[0]!.created_at = "invalid";
  store.setMeta("backfill.runs.2", "2026-13");
  const result = await run({ backfill: {} });
  assert.match(result.errors[0]?.message ?? "", /creation date/);
  assert.match(result.errors[1]?.message ?? "", /checkpoint/);
  assert.equal(github.requestsTo("/actions/runs"), 0);
});

test("backfill refuses an impossible repository date before requesting history", async () => {
  github.repos[0]!.created_at = "2026-02-30T00:00:00Z";
  const result = await run({ repos: ["me/app"], backfill: { since: "2026-12" } });
  assert.match(result.errors[0]?.message ?? "", /creation date/);
  assert.equal(github.requestsTo("/actions/runs"), 0);
  assert.equal(store.getMeta("backfill.runs.1"), undefined);
});

test("a foreign workflow run rolls back the page and leaves both collection checkpoints due", async () => {
  assert.deepEqual((await run({ areas: ["runs"], repos: ["me/app"] })).errors, []);
  const before = store.completedRuns([1]);
  const foreign = github.repos[0]!.runs![1]!;
  const incoming = { id: 202, created_at: "2026-12-30T00:00:00Z" };
  const other = github.repos[1]!;
  const options = { areas: ["runs"], repos: [other.full_name] };
  other.runs = [incoming, foreign];
  const weekly = await run(options);
  assert.match(weekly.errors[0]?.message ?? "", /another repository/);
  assert.equal(store.getMeta("runs.deep.2"), undefined);
  assert.deepEqual(store.completedRuns([2]), []);

  const backfill = { ...options, backfill: { since: "2026-12" } };
  other.runs = [incoming, { ...foreign, run_attempt: 2, conclusion: "success" }];
  const history = await run(backfill);
  assert.match(history.errors[0]?.message ?? "", /another repository/);
  assert.equal(store.getMeta("backfill.runs.2"), undefined);
  assert.deepEqual(store.completedRuns([1]), before);
  assert.deepEqual(store.completedRuns([2]), []);

  other.runs = [incoming];
  assert.deepEqual((await run(backfill)).errors, []);
  assert.equal(store.getMeta("backfill.runs.2"), "2026-12");
  assert.equal(store.completedRuns([2])[0]?.id, incoming.id);
});

test("repository and run timestamps with offsets use their UTC day across a month boundary", async () => {
  const repo = github.repos[0]!;
  repo.created_at = "2026-03-01T00:30:00+02:00";
  repo.runWindows = {
    "2026-02-28..2026-02-28": { total: 1, runs: [{ id: 11, created_at: "2026-03-01T00:45:00+02:00" }] },
  };
  const result = await run({
    now: () => new Date("2026-02-28T23:59:59Z"),
    repos: ["me/app"],
    backfill: {},
  });
  assert.deepEqual(result.errors, []);
  assert.equal(store.counts().runs, 1);
  assert.equal(store.getMeta("backfill.runs.1"), "2026-02");
});

test("an out-of-window UTC instant or invalid run timestamp preserves the previous checkpoint", async () => {
  const repo = github.repos[0]!;
  repo.created_at = "2026-02-28T00:00:00Z";
  store.setMeta("backfill.runs.1", "2026-03");
  for (const created_at of ["2026-02-28T23:59:59-01:00", "2026-02-28T24:00:00Z"]) {
    repo.runWindows = { "2026-02-28..2026-02-28": { total: 1, runs: [{ id: 11, created_at }] } };
    const result = await run({ repos: ["me/app"], backfill: {} });
    assert.match(result.errors[0]?.message ?? "", /outside requested range|Invalid workflow run creation/);
    assert.equal(store.getMeta("backfill.runs.1"), "2026-03");
    assert.equal(store.counts().runs, 0);
  }
});

test("backfill stops after a lock takeover without touching the next month", async () => {
  const onMonth = () => store.setMeta("lock", JSON.stringify({ owner: "replacement" }));
  const result = await run({ backfill: { onMonth }, repos: ["me/app"] });
  assert.equal(result.aborted, true);
  assert.match(result.errors[0]?.message ?? "", /took over/);
  assert.equal(store.getMeta("lock"), JSON.stringify({ owner: "replacement" }));
  assert.equal(store.getMeta("backfill.runs.1"), "2026-12");
  assert.equal(github.requestsTo("/actions/runs"), 1);
});

test("backfill recovers a truncated month by splitting it at adjacent UTC days", async () => {
  github.truncateRunPages = true;
  github.repos[0]!.runs = Array.from({ length: 101 }, (_, i) => ({
    id: i + 1,
    created_at: i < 50 ? "2026-12-15T23:59:59Z" : "2026-12-16T00:00:00Z",
  }));
  const result = await run({ repos: ["me/app"], backfill: { since: "2026-12" } });
  assert.deepEqual(result.errors, []);
  assert.equal(github.requestsTo("created=2026-12-16..2026-12-30"), 1);
  assert.equal(github.requestsTo("created=2026-12-01..2026-12-15"), 1);
  assert.equal(store.counts().runs, 101);
  assert.equal(store.getMeta("backfill.runs.1"), "2026-12");
});

test("backfill counts a repeated run once and keeps its completed attempt", async () => {
  const repo = github.repos[0]!;
  const latest = { id: 11, created_at: "2026-12-30T00:00:00Z", run_attempt: 2 };
  repo.created_at = latest.created_at;
  repo.runWindows = {
    "2026-12-30..2026-12-30": {
      total: 1,
      runs: [latest, { ...latest, status: "queued", conclusion: null }],
    },
  };
  const counts: number[] = [];
  const onMonth = ({ runs }: { runs: number }) => counts.push(runs);
  const result = await run({ repos: ["me/app"], backfill: { onMonth } });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(counts, [1]);
  assert.equal(store.completedRuns([1])[0]?.runAttempt, 2);
});

test("a stale split window cannot discard a newer attempt seen in the original month", async () => {
  const repo = github.repos[0]!;
  const older = "2026-12-29T00:00:00Z";
  const current = { id: 11, created_at: "2026-12-30T00:00:00Z" };
  repo.created_at = older;
  repo.runWindows = {
    "2026-12-29..2026-12-30": { total: 2, runs: [{ ...current, run_attempt: 2 }] },
    "2026-12-30..2026-12-30": { total: 1, runs: [{ ...current, conclusion: "failure" }] },
    "2026-12-29..2026-12-29": { total: 1, runs: [{ id: 13, created_at: older }] },
  };
  const counts: number[] = [];
  const onMonth = ({ runs }: { runs: number }) => counts.push(runs);
  const result = await run({ repos: ["me/app"], backfill: { onMonth } });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(counts, [2]);
  assert.equal(store.counts().runs, 2);
  assert.deepEqual(store.query("SELECT run_attempt, conclusion FROM workflow_runs WHERE id = 11"), [
    { run_attempt: 2, conclusion: "success" },
  ]);
  assert.equal(store.getMeta("backfill.runs.1"), "2026-12");
});

test("backfill rejects a replaced run even when the split counts still add up", async () => {
  const repo = github.repos[0]!;
  const older = "2026-12-29T00:00:00Z";
  const newer = "2026-12-30T00:00:00Z";
  repo.created_at = older;
  repo.runWindows = {
    "2026-12-29..2026-12-30": { total: 2, runs: [{ id: 11, created_at: newer }] },
    "2026-12-30..2026-12-30": { total: 1, runs: [{ id: 12, created_at: newer }] },
    "2026-12-29..2026-12-29": { total: 1, runs: [{ id: 13, created_at: older }] },
  };
  const result = await run({ repos: ["me/app"], backfill: {} });
  assert.match(result.errors[0]?.message ?? "", /Workflow history changed/);
  assert.equal(github.requestsTo("/actions/runs"), 3);
  assert.equal(store.getMeta("backfill.runs.1"), undefined);
  assert.equal(store.counts().runs, 0);
});

test("a truncated single day leaves the whole month pending", async () => {
  github.truncateRunPages = true;
  github.repos[0]!.runs = Array.from({ length: 101 }, (_, i) => ({
    id: i + 1,
    created_at: "2026-12-01T10:00:00Z",
  }));
  const result = await run({ repos: ["me/app"], backfill: { since: "2026-12" } });
  assert.match(result.errors[0]?.message ?? "", /Incomplete workflow history for 2026-12-01\.\.2026-12-01/);
  assert.equal(store.getMeta("backfill.runs.1"), undefined);
  assert.equal(store.counts().runs, 0);
});

test("a collection stores repositories, snapshots, traffic and workflow runs", async () => {
  const result = await run();
  assert.deepEqual(result.errors, []);
  assert.equal(result.repos, 2);
  assert.equal(result.tracked, 2);

  assert.deepEqual(
    store.query(
      "SELECT day, views, view_uniques, clones FROM traffic_daily WHERE day >= '2026-12-27' ORDER BY day",
    ),
    [
      { day: "2026-12-27", views: 0, view_uniques: 0, clones: 0 },
      { day: "2026-12-28", views: 10, view_uniques: 4, clones: 0 },
      { day: "2026-12-29", views: 6, view_uniques: 3, clones: 2 },
    ],
  );
  assert.deepEqual(store.query("SELECT day, referrer, count FROM traffic_referrers"), [
    { day: "2026-12-30", referrer: "google.com", count: 5 },
  ]);
  assert.deepEqual(store.query("SELECT repo_id, day, stars FROM repo_snapshots ORDER BY repo_id"), [
    { repo_id: 1, day: "2026-12-30", stars: 12 },
    { repo_id: 2, day: "2026-12-30", stars: 0 },
  ]);
  assert.deepEqual(store.query("SELECT id, conclusion FROM workflow_runs ORDER BY id"), [
    { id: 101, conclusion: "success" },
    { id: 102, conclusion: "failure" },
    { id: 201, conclusion: "success" },
  ]);
});

test("traffic is not requested for a repository without push access", async () => {
  await run();
  assert.equal(github.requestsTo("/repos/org/shared/traffic"), 0);
  assert.equal(github.requestsTo("/repos/me/app/traffic"), 4);
});

test("views and clones use the same UTC day across opposite timestamp offsets", async () => {
  const repo = github.repos[0]!;
  repo.views = [{ timestamp: "2026-12-29T00:30:00+02:00", count: 10, uniques: 4 }];
  repo.clones = [{ timestamp: "2026-12-27T23:30:00-01:00", count: 2, uniques: 1 }];
  assert.deepEqual((await run({ areas: ["traffic"] })).errors, []);
  const { daily } = store.trafficRows([1], "2026-12-27", "2026-12-29");
  assert.deepEqual(daily, [
    { repoId: 1, day: "2026-12-27", views: 0, viewUniques: 0, clones: 0, cloneUniques: 0 },
    { repoId: 1, day: "2026-12-28", views: 10, viewUniques: 4, clones: 2, cloneUniques: 1 },
    { repoId: 1, day: "2026-12-29", views: 0, viewUniques: 0, clones: 0, cloneUniques: 0 },
  ]);
});

test("invalid or duplicate UTC days in clones preserve the entire previous traffic snapshot", async () => {
  const options = { areas: ["traffic"] };
  assert.deepEqual((await run(options)).errors, []);
  const saved = () => store.trafficRows([1], "", "2026-12-31");
  const before = saved();
  const repo = github.repos[0]!;
  repo.views = [{ timestamp: "2026-12-29T00:00:00Z", count: 99, uniques: 12 }];
  repo.paths = [];
  for (const timestamp of [
    "2026-02-30T00:00:00Z",
    "0000-01-01T00:00:00+01:00",
    "9999-12-31T23:59:59-01:00",
    "2026-12-28T23:00:00-01:00",
  ]) {
    repo.clones = [
      { timestamp: "2026-12-29T00:00:00Z", count: 8, uniques: 4 },
      { timestamp, count: 6, uniques: 2 },
    ];
    const result = await run({ ...options, now: () => new Date("2026-12-31T08:00:00Z") });
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]?.area, "traffic");
    assert.match(result.errors[0]?.message ?? "", /Invalid traffic timestamp|Duplicate UTC day/);
    assert.deepEqual(saved(), before);
  }
});

test("malformed traffic counts preserve the snapshot and its day until a valid retry", async () => {
  assert.deepEqual((await run({ areas: ["traffic"] })).errors, []);
  const saved = () => store.trafficRows([1], "", "2026-12-31");
  const before = saved();
  const repo = github.repos[0]!;
  const options = { areas: ["traffic"], now: () => new Date("2026-12-31T08:00:00Z") };
  repo.views![0]!.count = 27;
  for (const [source, field, invalid] of [
    ["views", "count", NaN], // JSON null must not become a measured zero.
    ["clones", "uniques", -1],
    ["referrers", "count", 1.5],
    ["paths", "uniques", Number.MAX_SAFE_INTEGER + 1],
    ["views", "uniques", repo.views![0]!.count + 1],
    ["clones", "uniques", repo.clones![0]!.count + 1],
    ["referrers", "uniques", repo.referrers![0]!.count + 1],
    ["paths", "uniques", repo.paths![0]!.count + 1],
  ] as const) {
    const row = repo[source]![0]!;
    const original = row[field];
    row[field] = invalid;
    const result = await run(options);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]?.area, "traffic");
    assert.equal(result.errors[0]?.message, `Invalid traffic ${field} in ${source}.`);
    assert.deepEqual(saved(), before);
    row[field] = original;
  }

  Object.assign(repo.views![0]!, { count: 0, uniques: 1 });
  const inconsistent = await run(options);
  assert.equal(inconsistent.errors[0]?.message, "Invalid traffic uniques in views.");
  assert.deepEqual(saved(), before);

  repo.views![0]!.uniques = 0;
  repo.clones![0]!.uniques = repo.clones![0]!.count;
  assert.deepEqual((await run(options)).errors, []);
  const after = saved();
  assert.equal(after.daily.find((row) => row.day === "2026-12-28")?.views, 0);
  assert.deepEqual(after.collections, [{ repoId: 1, day: "2026-12-31" }]);
});

test("malformed rankings cannot clear the latest traffic snapshot or advance its day", async () => {
  const options = { areas: ["traffic"] };
  assert.deepEqual((await run(options)).errors, []);
  const saved = () => store.trafficRows([1], "", "2026-12-31");
  const before = saved();
  const repo = github.repos[0]!;
  const original = { referrers: repo.referrers, paths: repo.paths };
  const next = { ...options, now: () => new Date("2026-12-31T08:00:00Z") };
  const counts = { count: 6, uniques: 1 };
  const referrers = Array.from({ length: 11 }, (_, i) => ({ ...counts, referrer: `source-${i}` }));
  const paths = Array.from({ length: 11 }, (_, i) => ({ ...counts, path: `/page-${i}`, title: "Page" }));
  repo.views![0]!.count = 27;
  for (const invalid of [
    { referrers: "" },
    { paths: "" },
    { referrers },
    { paths },
    { referrers: [{ ...counts, referrer: 12 }] },
    { referrers: [{ ...counts, referrer: " " }] },
    { paths: [{ ...counts, path: 12, title: "Page" }] },
    { paths: [{ ...counts, path: "", title: "Page" }] },
    { paths: [{ ...counts, path: "/app", title: 12 }] },
  ]) {
    Object.assign(repo, original, invalid);
    for (const attempt of [options, next]) {
      const result = await run(attempt);
      assert.equal(result.errors.length, 1);
      assert.equal(result.errors[0]?.area, "traffic");
      assert.match(result.errors[0]?.message ?? "", /Invalid traffic (rankings|referrer|path)/);
      assert.deepEqual(saved(), before);
    }
  }

  const full = { referrers: referrers.slice(0, 10), paths: paths.slice(0, 10) };
  Object.assign(repo, full);
  Object.assign(github.repos[1]!, full, { push: true });
  assert.deepEqual((await run(next)).errors, []);
  for (const id of [1, 2]) {
    const rows = store.trafficRows([id], "2026-12-31", "2026-12-31");
    assert.equal(rows.referrers.length, 10);
    assert.equal(rows.paths.length, 10);
    assert.deepEqual(rows.collections, [{ repoId: id, day: "2026-12-31" }]);
  }

  repo.referrers = [];
  repo.paths = [{ ...counts, path: "/app", title: "" }];
  assert.deepEqual((await run(next)).errors, []);
  const after = saved();
  assert.equal(after.daily.find((row) => row.day === "2026-12-28")?.views, 27);
  assert.deepEqual(after.collections, [{ repoId: 1, day: "2026-12-31" }]);
  assert.equal(
    after.referrers.some((row) => row.day === "2026-12-31"),
    false,
  );
  assert.equal(after.paths.find((row) => row.day === "2026-12-31")?.title, "");
});

test("successful traffic collection records the snapshot day even with no ranked rows", async () => {
  github.repos[0]!.referrers = [];
  github.repos[0]!.paths = [];
  const result = await run();
  assert.deepEqual(result.errors, []);
  const rows = store.trafficRows([1, 2], "", "2026-12-30");
  assert.deepEqual(rows.collections, [{ repoId: 1, day: "2026-12-30" }]);
  assert.deepEqual(rows.referrers, []);
  assert.deepEqual(rows.paths, []);
});

test("a second collection on the same day adds no rows and is answered from the cache", async () => {
  await run();
  const before = store.counts();
  const second = await run();
  assert.deepEqual(store.counts(), before);
  assert.equal(second.notModified, second.requests, "every request came back as 304");
});

test("today's partial traffic count is replaced by the later, larger one", async () => {
  await run();
  github.repos[0]!.views![1] = { timestamp: "2026-12-29T00:00:00Z", count: 15, uniques: 7 };
  await run();
  assert.deepEqual(store.query("SELECT views FROM traffic_daily WHERE day = '2026-12-29'"), [{ views: 15 }]);
});

test("an untracked repository is listed but not collected, and stays untracked", async () => {
  await run();
  assert.deepEqual(store.setTracked(["org/shared"], false), []);
  github.log = [];
  const result = await run();
  assert.equal(result.tracked, 1);
  assert.equal(github.requestsTo("/repos/org/shared"), 0);
  assert.equal(store.listRepos().find((repo) => repo.fullName === "org/shared")?.tracked, false);
});

test("with auto-tracking off, a new repository waits for the user to pick it", async () => {
  store.trackNew = false;
  const result = await run();
  assert.equal(result.repos, 2);
  assert.equal(result.tracked, 0);
  assert.equal(store.counts().snapshots, 0);
});

const workflow = (id: number) => ({
  id,
  name: `Workflow ${id}`,
  path: `.github/workflows/${id}.yml`,
  state: "active",
});

test("workflow refresh replaces only the selected list and keeps the original run names", async () => {
  github.repos[0]!.workflows = [workflow(1), workflow(2)];
  github.repos[1]!.workflows = [workflow(3)];
  assert.deepEqual((await run()).errors, []);
  assert.equal(store.completedRuns([1])[0]?.name, "Workflow 1");
  assert.equal(store.completedRuns([2])[0]?.name, "CI", "a workflow name belongs to one repository");

  const selected = { areas: ["workflows"], repos: ["me/app"] };
  const renamed = { ...workflow(1), name: "Build", state: "disabled_manually" };
  github.repos[0]!.workflows = [renamed];
  assert.deepEqual((await run(selected)).errors, []);
  assert.deepEqual(store.query("SELECT * FROM workflows ORDER BY id"), [
    { repo_id: 1, ...renamed },
    { repo_id: 2, ...workflow(3) },
  ]);
  assert.equal(store.completedRuns([1])[0]?.name, "Build");
  github.repos[0]!.workflows = [];
  assert.deepEqual((await run(selected)).errors, []);
  assert.equal(store.completedRuns([1])[0]?.name, "CI");
  assert.equal(store.counts().runs, 3);
});

test("a blank workflow label leaves the run name visible without changing the saved list", async () => {
  const app = github.repos[0]!;
  const blank = " \t\u00a0";
  app.workflows = [{ ...workflow(1), name: blank }];
  assert.deepEqual((await run()).errors, []);
  assert.equal(store.completedRuns([1])[0]?.name, "CI");
  assert.deepEqual(store.query("SELECT name FROM workflows WHERE id = 1"), [{ name: blank }]);

  app.workflows[0]!.name = "  Build CI  ";
  assert.deepEqual((await run({ areas: ["workflows"] })).errors, []);
  assert.equal(store.completedRuns([1])[0]?.name, "  Build CI  ");
});

test("a blocked second workflow page leaves the previous complete list until a retry", async () => {
  const selected = { areas: ["workflows"], repos: ["me/app"] };
  github.repos[0]!.workflows = [workflow(900)];
  await run(selected);
  github.repos[0]!.workflows = Array.from({ length: 101 }, (_, index) => workflow(index + 1));
  github.remaining = 1; // account and repositories are cached, only the first page fits
  const stopped = await run(selected, 0);
  assert.equal(stopped.rateLimited, true);
  assert.equal(stopped.errors[0]?.area, "workflows");
  assert.deepEqual(store.query("SELECT id FROM workflows"), [{ id: 900 }]);

  github.remaining = 5000;
  assert.deepEqual((await run(selected)).errors, []);
  const repeated = await run(selected);
  assert.equal(repeated.notModified, repeated.requests);
  const rows = store.query("SELECT COUNT(*) AS n, MAX(id) AS last FROM workflows");
  assert.deepEqual(rows, [{ n: 101, last: 101 }]);
});

test("a cached workflow page without Link can recover the complete list on retry", async () => {
  const selected = { areas: ["workflows"], repos: ["me/app"] };
  const key = github.url + "/repos/me/app/actions/workflows?per_page=100";
  for (const size of [100, 101]) {
    github.repos[0]!.workflows = Array.from({ length: size }, (_, i) => workflow(i + 1));
    assert.deepEqual((await run(selected)).errors, []);
    // Simulate a previous response cached without its next link. The server
    // returns 304 without Link as long as the contents of page one match.
    const cached = store.getCached(key);
    assert.ok(cached);
    store.putCached(key, { etag: cached.etag, body: cached.body });
    store.putWorkflows(1, [workflow(900)]);
    github.log = [];
    const result = await run(selected);
    assert.deepEqual(result.errors, []);
    assert.equal(result.notModified, result.requests);
    assert.equal(github.requestsTo("/actions/workflows"), size === 100 ? 1 : 2);
    assert.deepEqual(store.query("SELECT COUNT(*) AS n, MAX(id) AS last FROM workflows"), [
      { n: size, last: size },
    ]);
  }
});

test("a workflow permission failure leaves other areas and read-only repositories available", async () => {
  github.failures.set("/repos/me/app/actions/workflows", { status: 404, body: "{}" });
  github.repos[1]!.workflows = [workflow(9)];
  const result = await run();
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0]?.area, "workflows");
  assert.match(result.errors[0]?.message ?? "", /Actions: read/);
  assert.deepEqual(store.query("SELECT repo_id FROM workflows"), [{ repo_id: 2 }]);
  assert.equal(store.counts().runs, 3);
});

test("a missing or inconsistent workflow count cannot erase the last complete list", async () => {
  const selected = { areas: ["workflows"], repos: ["me/app"] };
  github.repos[0]!.workflows = [workflow(4)];
  await run(selected);
  for (const total_count of [undefined, "1", -1, 0, 2]) {
    github.failures.set("/repos/me/app/actions/workflows", {
      status: 200,
      body: JSON.stringify({ total_count, workflows: [workflow(1)] }),
    });
    const result = await run(selected);
    assert.equal(result.errors[0]?.area, "workflows");
    assert.match(result.errors[0]?.message ?? "", /Invalid workflow count|Incomplete workflow list/);
    assert.deepEqual(store.query("SELECT id FROM workflows"), [{ id: 4 }]);
  }
});

test("a changed workflow count rejects the refresh even if the last page's total matches", async () => {
  const selected = { areas: ["workflows"], repos: ["me/app"] };
  github.repos[0]!.workflows = [workflow(4)];
  await run(selected);
  github.failures.set("/repos/me/app/actions/workflows", {
    status: 200,
    body: JSON.stringify({ total_count: 3, workflows: [workflow(1)] }),
    headers: { link: `<${github.url}/second>; rel="next"` },
  });
  github.failures.set("/second", {
    status: 200,
    body: JSON.stringify({ total_count: 2, workflows: [workflow(2)] }),
  });
  const result = await run(selected);
  assert.match(result.errors[0]?.message ?? "", /Workflow count changed/);
  assert.deepEqual(store.query("SELECT id FROM workflows"), [{ id: 4 }]);
});

test("invalid or duplicate workflows cannot replace a good list", async () => {
  const selected = { areas: ["workflows"], repos: ["me/app"] };
  github.repos[0]!.workflows = [workflow(4)];
  await run(selected);
  for (const invalid of [workflow(0), workflow(1)]) {
    github.repos[0]!.workflows = [workflow(1), invalid];
    assert.equal((await run(selected)).errors[0]?.area, "workflows");
    assert.deepEqual(store.query("SELECT id FROM workflows"), [{ id: 4 }]);
  }
});

test("paging through runs stops at the first page with nothing new", async () => {
  const runs: FakeRun[] = Array.from({ length: 250 }, (_, index) => ({
    id: 1000 + index,
    created_at: new Date(Date.UTC(2026, 10, 1, 0, index)).toISOString(),
  }));
  github.repos = [{ id: 1, full_name: "me/app", runs }];
  await run();
  assert.equal(store.counts().runs, 250);
  assert.equal(github.requestsTo("/actions/runs"), 3);

  runs.push({ id: 5000, created_at: "2026-12-29T00:00:00Z" });
  github.log = [];
  await run();
  assert.equal(store.counts().runs, 251);
  assert.equal(github.requestsTo("/actions/runs"), 2, "page 1 had the new run, page 2 had nothing new");
});

test("the first collection of a busy repository is capped", async () => {
  github.repos = [
    {
      id: 1,
      full_name: "me/app",
      runs: Array.from({ length: 250 }, (_, index) => ({
        id: 1000 + index,
        created_at: new Date(Date.UTC(2026, 10, 1, 0, index)).toISOString(),
      })),
    },
  ];
  await run({ maxRunPages: 1 });
  assert.equal(store.counts().runs, 100);
});

function runHistory(count: number, day = 1): FakeRun[] {
  const runs = Array.from({ length: count }, (_, index) => ({
    id: 1000 + index,
    created_at: new Date(Date.UTC(2026, 11, day, 0, index)).toISOString(),
  }));
  github.repos = [{ id: 1, full_name: "me/app", runs }];
  return runs;
}

const firstPass = { areas: ["runs"], now: () => new Date("2026-12-23T23:59:00Z") };

test("a daily refresh stops at equivalent run times but follows a fractional correction", async () => {
  const runs = runHistory(101);
  const recent = runs[100]!;
  assert.deepEqual((await run(firstPass)).errors, []);
  const times = () => store.query("SELECT updated_at, run_started_at FROM workflow_runs WHERE id = 1100");
  const original = times();
  assert.deepEqual(original, [{ updated_at: recent.created_at, run_started_at: recent.created_at }]);

  const refresh = async (pages: number) => {
    github.log = [];
    assert.deepEqual((await run({ areas: ["runs"], now: () => new Date("2026-12-24T12:00Z") })).errors, []);
    assert.equal(github.requestsTo("/actions/runs"), pages);
  };
  const equivalent = "2026-12-01T02:40:00.0000+01:00";
  recent.updated_at = equivalent;
  await refresh(1);
  assert.deepEqual(times(), original);
  recent.updated_at = recent.created_at;
  recent.run_started_at = equivalent;
  await refresh(1);
  assert.deepEqual(times(), original);
  recent.run_started_at = null;
  await refresh(1);
  assert.deepEqual(times(), original);

  recent.updated_at = "2026-12-01T01:40:00.0001Z";
  await refresh(2);
  assert.deepEqual(times(), [{ updated_at: recent.updated_at, run_started_at: recent.created_at }]);
  recent.run_started_at = recent.updated_at;
  await refresh(2);
  assert.deepEqual(times(), [{ updated_at: recent.updated_at, run_started_at: recent.updated_at }]);
});

test("the seventh UTC day finds a late re-run on the oldest included day", async () => {
  const runs = runHistory(101);
  await run(firstPass);
  runs[0]!.run_attempt = 2;
  const attempt = () => store.query("SELECT run_attempt FROM workflow_runs WHERE id = 1000");

  github.log = [];
  await run({ areas: ["runs"], now: () => new Date("2026-12-29T23:59:00Z") });
  assert.equal(github.requestsTo("/actions/runs"), 1);
  assert.deepEqual(attempt(), [{ run_attempt: 1 }]);

  github.log = [];
  assert.deepEqual((await run({ areas: ["runs"] })).errors, []);
  assert.equal(github.requestsTo("/actions/runs"), 2);
  assert.deepEqual(attempt(), [{ run_attempt: 2 }]);
  github.log = [];
  await run({ areas: ["runs"] });
  assert.equal(github.requestsTo("/actions/runs"), 1);
});

test("an interrupted deep pass stays due and retries from cached pages", async () => {
  const runs = runHistory(201);
  await run(firstPass);
  runs[100]!.run_attempt = 2;
  github.remaining = 1; // page one is unchanged, page two costs the last request
  const stopped = await run({ areas: ["runs"] }, 0);
  assert.equal(stopped.rateLimited, true);
  assert.equal(store.getMeta("runs.deep.1"), "2026-12-23");
  const attempt = () => store.query("SELECT run_attempt FROM workflow_runs WHERE id = 1100");
  assert.deepEqual(attempt(), [{ run_attempt: 1 }]);

  github.remaining = 5000;
  github.log = [];
  assert.deepEqual((await run({ areas: ["runs"] })).errors, []);
  assert.equal(github.requestsTo("/actions/runs"), 3);
  assert.equal(store.getMeta("runs.deep.1"), "2026-12-30");
  assert.deepEqual(attempt(), [{ run_attempt: 2 }]);
});

test("a missing next link or repeated ID cannot hide a late retry for another week", async () => {
  const runs = runHistory(101);
  assert.deepEqual((await run(firstPass)).errors, []);
  const saved = store.completedRuns([1]);
  runs[0]!.run_attempt = 2; // The oldest run belongs on the second page.
  runs[100]!.run_attempt = 2;
  const first = runs.slice(1).reverse();
  const repo = github.repos[0]!;
  for (const partial of [[], [...first, first[0]!], first]) {
    repo.runWindows = { "": { total: 101, runs: partial } };
    const result = await run({ areas: ["runs"] });
    assert.match(result.errors[0]!.message, /Incomplete workflow run list/);
    assert.deepEqual(store.completedRuns([1]), saved);
    assert.equal(store.getMeta("runs.deep.1"), "2026-12-23");
  }
  // The full first page has the same ETag after recovery. Its 304 omits Link,
  // and the cached 200 had none either, so only total_count reveals page two.
  delete repo.runWindows;
  github.log = [];
  assert.deepEqual((await run({ areas: ["runs"] })).errors, []);
  assert.equal(github.requestsTo("/actions/runs"), 2);
  assert.equal(store.getMeta("runs.deep.1"), "2026-12-30");
  assert.equal(store.completedRuns([1]).filter((row) => row.runAttempt === 2).length, 2);
});

test("a full cached last page needs no probe when the run count is complete", async () => {
  const runs = runHistory(100);
  assert.deepEqual((await run(firstPass)).errors, []);
  github.log = [];
  assert.deepEqual((await run({ areas: ["runs"] })).errors, []);
  assert.equal(github.requestsTo("/actions/runs"), 1);
  const retry = { ...runs[0]!, run_attempt: 2 };
  github.repos[0]!.runWindows = { "": { total: 0, runs: [retry] } };
  const daily = await run({ areas: ["runs"] });
  assert.match(daily.errors[0]!.message, /Incomplete workflow run list/);
  assert.equal(store.completedRuns([1]).find((row) => row.id === retry.id)?.runAttempt, 1);
});

test("invalid or changing totals leave a weekly pass due even when the final count fits", async () => {
  runHistory(101);
  assert.deepEqual((await run(firstPass)).errors, []);
  const path = "/repos/me/app/actions/runs";
  const cached = store.getCached(`${github.url}${path}?per_page=100`)!;
  for (const total_count of [undefined, "0", -1, 0.5]) {
    github.failures.set(path, { status: 200, body: JSON.stringify({ total_count, workflow_runs: [] }) });
    const result = await run({ areas: ["runs"] });
    assert.match(result.errors[0]!.message, /Invalid workflow run count/);
    assert.equal(store.getMeta("runs.deep.1"), "2026-12-23");
  }
  github.failures.set(path, {
    status: 200,
    body: cached.body,
    headers: { link: `<${github.url}/second>; rel="next"` },
  });
  github.failures.set("/second", {
    status: 200,
    body: JSON.stringify({ total_count: 100, workflow_runs: [] }),
  });
  const result = await run({ areas: ["runs"] });
  assert.match(result.errors[0]!.message, /Workflow run count changed/);
  assert.equal(store.getMeta("runs.deep.1"), "2026-12-23");
});

test("a weekly pass stops at unchanged history outside the 30 UTC days", async () => {
  runHistory(201, 0); // November 30
  await run(firstPass);
  github.log = [];
  await run({ areas: ["runs"] });
  assert.equal(github.requestsTo("/actions/runs"), 1);
});

test("weekly passes respect the page cap and are scheduled separately per repository", async () => {
  runHistory(201);
  github.repos.push({ id: 2, full_name: "me/other" });
  await run({ ...firstPass, repos: ["me/app"] });
  await run({ areas: ["runs"], repos: ["me/other"] });
  assert.equal(store.getMeta("runs.deep.1"), "2026-12-23");
  assert.equal(store.getMeta("runs.deep.2"), "2026-12-30");
  github.log = [];
  await run({ areas: ["runs"], repos: ["me/app"], maxRunPages: 2 });
  assert.equal(github.requestsTo("/actions/runs"), 2);
  assert.equal(store.getMeta("runs.deep.1"), "2026-12-30");
});

test("a re-run of an old workflow run updates the stored row", async () => {
  await run();
  Object.assign(github.repos[0]!.runs![1]!, {
    conclusion: "success",
    run_attempt: 2,
    updated_at: "2026-12-30T07:00:00Z",
  });
  await run();
  assert.deepEqual(store.query("SELECT conclusion, run_attempt FROM workflow_runs WHERE id = 102"), [
    { conclusion: "success", run_attempt: 2 },
  ]);
});

test("a failure in one repository is recorded and the others are still collected", async () => {
  github.failures.set("/repos/me/app/actions/runs", { status: 404, body: '{"message":"Not Found"}' });
  const result = await run();
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0]?.repo, "me/app");
  assert.equal(result.errors[0]?.area, "runs");
  assert.equal(result.rateLimited, false);
  assert.equal(store.counts().runs, 1, "org/shared was collected");
  assert.equal(store.counts().trafficDays, 13, "traffic of me/app was collected");
  assert.equal(store.lastCollection()?.errors.length, 1);
});

test("a 429 without Retry-After stops collection even with primary quota left", async () => {
  github.failures.set("/repos/me/app/actions/runs", { status: 429, body: '{"message":"slow down"}' });
  const result = await run();
  assert.ok(github.remaining > 100);
  assert.equal(result.rateLimited, true);
  assert.deepEqual(result.errors, [{ repo: "me/app", area: "runs", message: "the rate limit ran out" }]);
  assert.equal(github.requestsTo("/repos/me/app/actions/runs"), 1);
  assert.equal(github.requestsTo("/repos/me/app/actions/workflows"), 0);
  assert.equal(github.requestsTo("/repos/org/shared"), 0);
  const last = store.lastCollection();
  assert.equal(last?.rateLimited, true);
  assert.deepEqual(last?.errors, result.errors);
});

test("a malformed Retry-After still records a stopped collection without a guessed deadline", async () => {
  github.failures.set("/repos/me/app/actions/runs", {
    status: 429,
    body: '{"message":"slow down"}',
    headers: { "retry-after": "later" },
  });
  const result = await run();
  assert.equal(result.rateLimited, true);
  assert.deepEqual(result.errors, [{ repo: "me/app", area: "runs", message: "the rate limit ran out" }]);
  assert.equal(github.requestsTo("/repos/org/shared"), 0);
  const last = store.lastCollection();
  assert.equal(last?.rateLimited, true);
  assert.deepEqual(last?.errors, result.errors);
});

test("a repository that disappears is marked gone and keeps its history", async () => {
  await run();
  github.repos.pop();
  const result = await run({ now: () => new Date("2026-12-30T09:00:00Z") });
  assert.equal(result.repos, 1);
  assert.equal(store.listRepos().find((repo) => repo.fullName === "org/shared")?.gone, true);
  assert.equal(store.query("SELECT COUNT(*) AS n FROM workflow_runs WHERE repo_id = 2")[0]?.["n"], 1);
});

test("complete listings at one instant hide missing repositories and preserve their history", async () => {
  assert.deepEqual((await run()).errors, []);
  const saved = store.query("SELECT id, seen_at FROM repos ORDER BY id");
  const shared = github.repos.pop()!;
  github.log = [];
  const smaller = await run();
  assert.deepEqual(smaller.errors, []);
  assert.equal(smaller.repos, 1);
  assert.equal(smaller.tracked, 1);
  assert.equal(github.requestsTo("/repos/org/shared"), 0);

  github.repos = [];
  github.log = [];
  const empty = await run();
  assert.deepEqual(empty.errors, []);
  assert.equal(empty.repos, 0);
  assert.equal(empty.tracked, 0);
  assert.equal(github.requestsTo("/repos/"), 0);
  assert.deepEqual(store.query("SELECT id, seen_at FROM repos ORDER BY id"), saved);
  assert.equal(store.counts().runs, 3);

  github.repos.push(shared);
  const restored = await run();
  assert.deepEqual(restored.errors, []);
  assert.equal(restored.repos, 1);
  assert.equal(restored.tracked, 1);
  assert.equal(store.listRepos().find((repo) => !repo.gone)?.id, shared.id);
});

test("running out of rate limit stops the collection and says so", async () => {
  github.remaining = 4; // the account, the repository list, then two of the four traffic calls
  const result = await run({}, 0);
  assert.equal(result.rateLimited, true);
  assert.equal(result.errors.length, 1);
  assert.equal(github.requestsTo("/repos/org/shared"), 0, "nothing was asked after the limit hit");
  assert.equal(store.counts().trafficDays, 0, "a half-read traffic set is not stored");
  assert.deepEqual(store.trafficRows([1], "", "2026-12-30").collections, []);
  assert.equal(store.lastCollection()?.rateLimited, true);
});

test("a day without visits is a measured zero, but today is left open", async () => {
  await run();
  const days = store.query("SELECT day, views FROM traffic_daily ORDER BY day");
  assert.equal(days[0]?.["day"], "2026-12-17", "the window starts 13 days before today");
  assert.equal(days.at(-1)?.["day"], "2026-12-29", "nothing is claimed about today yet");
});

test("a day stored earlier is not zeroed when GitHub stops returning it", async () => {
  await run();
  github.repos[0]!.views = [];
  await run();
  assert.deepEqual(store.query("SELECT views FROM traffic_daily WHERE day = '2026-12-28'"), [{ views: 10 }]);
});

test("a walk through runs that fails half-way leaves no hole behind", async () => {
  const runs: FakeRun[] = Array.from({ length: 250 }, (_, index) => ({
    id: 1000 + index,
    created_at: new Date(Date.UTC(2026, 10, 1, 0, index)).toISOString(),
  }));
  github.repos = [{ id: 1, full_name: "me/app", push: false, runs }];
  github.remaining = 3; // the account, the list, and the first page of runs
  assert.equal((await run({}, 0)).rateLimited, true);
  assert.equal(store.counts().runs, 0);

  github.remaining = 5000;
  assert.deepEqual((await run()).errors, []);
  assert.equal(store.counts().runs, 250);
});

test("a cached full page cannot hide a new last repository or bypass the request budget", async () => {
  github.repos = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, full_name: `me/r${i + 1}` }));
  assert.equal((await run({ areas: [] })).repos, 100);
  const saved = store.listRepos();
  github.repos.push({ id: 101, full_name: "me/z" });
  const client = new GitHubClient({
    token: "test-token",
    baseUrl: github.url,
    cache: store,
    requestBudget: 2,
  });
  const options = { areas: [], now: () => new Date("2026-12-31T08:00:00Z") };
  const cut = await collect(client, store, { source: "cli", ...options });
  assert.equal(cut.budgetReached, true);
  assert.equal(cut.requests, 2);
  assert.equal(cut.notModified, 2);
  assert.deepEqual(store.listRepos(), saved);
  assert.equal(store.counts().snapshots, 100);

  github.log = [];
  const grown = await run(options);
  assert.deepEqual(grown.errors, []);
  assert.equal(grown.repos, 101);
  assert.equal(grown.notModified, 2);
  assert.equal(github.requestsTo("&page=2"), 1);
  assert.equal(store.counts().snapshots, 201);
  const unchanged = await run(options);
  assert.equal(unchanged.notModified, 3);
  assert.equal(unchanged.requests, 3);
});

test("an empty page behind a cached next link hides the missing repo but keeps its history", async () => {
  github.repos = Array.from({ length: 101 }, (_, i) => ({ id: i + 1, full_name: `me/r${i + 1}` }));
  assert.equal((await run({ areas: [] })).repos, 101);
  github.repos.pop();
  const smaller = await run({ areas: [] });
  assert.deepEqual(smaller.errors, []);
  assert.equal(smaller.notModified, 2);
  assert.equal(smaller.repos, 100);
  assert.equal(store.listRepos().find((repo) => repo.id === 101)?.gone, true);
  assert.equal(store.counts().snapshots, 101);
});

test("a repository list that fails half-way marks nothing as gone and stops the collection", async () => {
  github.repos = Array.from({ length: 150 }, (_, index) => ({ id: index + 1, full_name: `me/r${index}` }));
  await run({ areas: [] });
  github.repos[0]!.stars = 5; // so that page one is not simply served from the cache
  github.failRepoPage = 2;
  github.log = [];
  const result = await run();
  assert.match(result.errors[0]?.message ?? "", /500/);
  assert.equal(store.counts().repos, 150);
  assert.equal(github.requestsTo("/repos/me/"), 0);
});

test("overlapping repository pages preserve the last complete listing and its snapshots", async () => {
  github.repos = Array.from({ length: 101 }, (_, index) => ({
    id: index + 1,
    full_name: `me/r${String(index + 1).padStart(3, "0")}`,
  }));
  assert.deepEqual((await run({ areas: [] })).errors, []);
  const saved = store.listRepos();
  const last = github.repos[100]!;
  github.repos[0]!.stars = 5;
  const options = { now: () => new Date("2026-12-30T09:00:00Z"), areas: ["runs"], repos: ["me/r001"] };
  for (const overlap of [
    { id: 100, full_name: "me/renamed" },
    { id: 102, full_name: "ME/R100" },
  ]) {
    github.repos[100] = overlap;
    github.log = [];
    const result = await run(options);
    assert.equal(result.errors[0]?.area, "repos");
    assert.match(result.errors[0]?.message ?? "", /Duplicate repository/);
    assert.equal(github.requestsTo("/user/repos"), 2);
    assert.equal(github.requestsTo("/actions/runs"), 0);
    assert.deepEqual(store.listRepos(), saved);
    assert.deepEqual(store.query("SELECT stars FROM repo_snapshots WHERE repo_id = 1"), [{ stars: 0 }]);
  }

  github.repos[100] = last;
  assert.deepEqual((await run(options)).errors, []);
  assert.deepEqual(store.query("SELECT stars FROM repo_snapshots WHERE repo_id = 1"), [{ stars: 5 }]);
});

test("a repository that comes back is no longer gone", async () => {
  await run();
  const shared = github.repos.pop()!;
  await run({ now: () => new Date("2026-12-30T09:00:00Z") });
  github.repos.push(shared);
  const result = await run({ now: () => new Date("2026-12-30T10:00:00Z") });
  assert.equal(result.repos, 2);
});

test("a renamed repository keeps its history", async () => {
  await run();
  github.repos[0]!.full_name = "me/renamed";
  await run();
  assert.equal(store.listRepos().find((repo) => repo.id === 1)?.fullName, "me/renamed");
  assert.equal(store.query("SELECT COUNT(*) AS n FROM workflow_runs WHERE repo_id = 1")[0]?.["n"], 2);
});

test("another account is refused and changes nothing; a renamed login is not another account", async () => {
  await run();
  github.user = { id: 1, login: "me-renamed" };
  assert.deepEqual((await run()).errors, []);

  github.user = { id: 2, login: "someone-else" };
  github.repos = [];
  const result = await run();
  assert.match(result.errors[0]?.message ?? "", /belongs to me-renamed .* token is for someone-else/);
  assert.equal(store.counts().repos, 2);
});

test("only the requested areas and repositories are collected", async () => {
  await run({ areas: ["runs"], repos: ["ME/app"] });
  assert.equal(github.requestsTo("/traffic"), 0);
  assert.equal(github.requestsTo("/repos/org/shared"), 0);
  assert.equal(store.counts().runs, 2);

  const result = await run({ repos: ["me/typo"] });
  assert.deepEqual(result.errors, [{ repo: "me/typo", area: "repos", message: "not found, or not tracked" }]);
});

test("a collector that wakes up after a takeover cannot start a newer journal entry", async () => {
  const result = await run({
    now: () => {
      store.setMeta("lock", JSON.stringify({ owner: "replacement" }));
      store.startCollection(now().toISOString(), "extension", ["repos"]);
      return now();
    },
  });
  assert.equal(result.aborted, true);
  assert.equal(github.log.length, 0);
  assert.equal(store.lastCollection()?.source, "extension");
  assert.equal(store.getMeta("rate_limit_stale"), undefined);
});

test("a late response on a shared client cannot supply the new lock owner's quota", async () => {
  const account = JSON.stringify({ id: 1, login: "example" });
  const headers = (remaining: number) => ({
    "x-ratelimit-limit": "5000",
    "x-ratelimit-remaining": String(remaining),
    "x-ratelimit-reset": "1800000000",
  });
  const snapshot = (remaining: number) =>
    JSON.stringify({ limit: 5000, remaining, resetAt: new Date(1_800_000_000_000).toISOString() });

  for (const fresh of [false, true]) {
    store.setMeta("rate_limit", snapshot(4500));
    let release!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const client: GitHubClient = new GitHubClient({
      token: "test-token",
      fetch: async () => {
        calls++;
        if (calls === 1) return pending;
        if (calls === 2) return new Response(account, { headers: fresh ? headers(4200) : {} });
        // The new owner is fetching /user/repos when the first /user response arrives.
        release(new Response(account, { headers: headers(4300) }));
        await previous;
        return new Response("[]", { headers: fresh ? headers(5001) : {} });
      },
    });
    const previous = collect(client, store, { source: "cli", now });
    const lock = JSON.parse(store.getMeta("lock")!) as Record<string, unknown>;
    store.setMeta("lock", JSON.stringify({ ...lock, heartbeatAt: "2000-01-01T00:00:00Z" }));
    const current = await collect(client, store, { source: "extension", now });
    assert.equal((await previous).aborted, true);
    assert.deepEqual(current.errors, []);
    assert.equal(current.aborted, false);
    assert.equal(calls, 3);
    assert.equal(client.rateLimit?.remaining, 4300);
    assert.equal(store.getMeta("rate_limit"), snapshot(fresh ? 4200 : 4500));
    assert.equal(store.getMeta("rate_limit_stale"), fresh ? undefined : "1");
    assert.equal(store.lastCollection()?.source, "extension");
  }
});

test("a takeover before the next area stops requests and preserves the new owner's metadata", async () => {
  const onProgress = () => {
    store.setMeta("lock", JSON.stringify({ owner: "replacement" }));
    store.setMeta("rate_limit", "replacement");
    store.deleteMeta("rate_limit_stale");
  };
  const result = await run({ onProgress });
  assert.equal(result.aborted, true);
  assert.equal(result.collected, 0);
  assert.match(result.errors[0]?.message ?? "", /took over/);
  assert.equal(github.requestsTo("/repos/me/app"), 0);
  assert.equal(store.getMeta("rate_limit"), "replacement");
  assert.equal(store.getMeta("rate_limit_stale"), undefined);
  assert.equal(store.lastCollection()?.finishedAt, null);
});

test("a takeover during the last traffic request cannot replace a newer snapshot", async () => {
  const client = new GitHubClient({
    token: "test-token",
    baseUrl: github.url,
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (response.url.endsWith("/traffic/popular/paths")) {
        store.setMeta("lock", JSON.stringify({ owner: "replacement" }));
        store.putViews(1, [{ day: "2026-12-29", count: 99, uniques: 9 }]);
      }
      return response;
    },
  });
  const result = await collect(client, store, { source: "cli", now });
  assert.equal(result.aborted, true);
  assert.equal(result.errors[0]?.area, "traffic");
  assert.equal(github.requestsTo("/actions/runs"), 0);
  assert.deepEqual(store.query("SELECT views FROM traffic_daily"), [{ views: 99 }]);
  assert.equal(store.getMeta("lock"), JSON.stringify({ owner: "replacement" }));
});

test("a second collector is turned away while the first one is alive", async () => {
  const other = new CollectionLock(store);
  assert.equal(other.take(), true);
  const result = await run();
  assert.equal(result.skipped, "locked");
  assert.equal(github.log.length, 0);
  other.release();
  assert.equal((await run()).skipped, undefined);
});

test("a lock with an old heartbeat is taken over, and its former owner notices", () => {
  let time = Date.now();
  const sleeper = new CollectionLock(store, () => time);
  sleeper.take();
  time += 60_000;
  assert.equal(sleeper.heartbeat(), true);
  const other = new CollectionLock(store, () => time);
  assert.equal(other.take(), false);
  time += 121_000;
  assert.equal(other.take(), true);
  assert.equal(sleeper.heartbeat(), false);
  sleeper.release();
  assert.equal(other.heartbeat(), true, "the former owner cannot release a lock that is not its own");
});

test("the lock of a crashed process is taken over at once", () => {
  new CollectionLock(store).take();
  const held = JSON.parse(store.getMeta("lock")!) as object;
  store.setMeta("lock", JSON.stringify({ ...held, pid: 2 ** 30 }));
  assert.equal(new CollectionLock(store).take(), true);
});

test("an aborted collection stops, reads as unfinished and frees the lock", async () => {
  const abort = new AbortController();
  const result = await run({ signal: abort.signal, onProgress: () => abort.abort() });
  assert.equal(result.aborted, true);
  assert.deepEqual(result.errors, []);
  assert.equal(github.requestsTo("/repos/me/app"), 0);
  assert.equal(store.lastCollection()?.finishedAt, null);
  assert.equal(new CollectionLock(store).take(), true);
});

test("a missing permission is explained", async () => {
  github.failures.set("/repos/me/app/traffic/views", {
    status: 403,
    body: '{"message":"Resource not accessible by personal access token"}',
  });
  github.failures.set("/repos/org/shared/actions/runs", {
    status: 403,
    body: '{"message":"Resource protected by organization SAML enforcement"}',
    headers: { "x-github-sso": "required; url=https://github.com/orgs/org/sso?token=1" },
  });
  const messages = (await run()).errors.map((error) => error.message);
  assert.match(messages[0] ?? "", /lacks a permission, probably "Administration: read"/);
  assert.match(messages[1] ?? "", /authorise the token at https:\/\/github\.com\/orgs\/org\/sso/);
});

test("an invalid workflow identity or attempt cannot overwrite runs or mark a deep pass complete", async () => {
  const repo = github.repos[0]!;
  const options = { areas: ["runs"], repos: [repo.full_name] };
  assert.deepEqual((await run({ ...firstPass, ...options })).errors, []);
  const saved = store.completedRuns([repo.id]);
  const original = repo.runs![1]!;
  for (const bad of [
    { id: 0 },
    { id: Number.MAX_SAFE_INTEGER + 1 },
    { id: "102" },
    { workflow_id: -1 },
    { run_attempt: 1.5 },
    { run_attempt: null },
    { run_attempt: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    repo.runs = [
      { id: 999, created_at: "2026-12-30T06:00:00Z" },
      Object.assign({ ...original, conclusion: "success", run_attempt: 2 }, bad),
    ];
    const result = await run(options);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0]!.message, /Invalid workflow run field (id|workflow_id|run_attempt)/);
    assert.deepEqual(store.completedRuns([repo.id]), saved);
    assert.equal(store.getMeta("runs.deep.1"), "2026-12-23");
  }
  repo.runs = [{ ...original, conclusion: "success", run_attempt: 2 }];
  assert.deepEqual((await run(options)).errors, []);
  assert.equal(store.completedRuns([repo.id]).find((row) => row.id === original.id)?.runAttempt, 2);
  assert.equal(store.getMeta("runs.deep.1"), "2026-12-30");
});

test("backfill retries a malformed run attempt without checkpointing partial history", async () => {
  const repo = github.repos[0]!;
  const options = { backfill: { since: "2026-12" }, repos: [repo.full_name] };
  const entry = repo.runs![0]!;
  entry.run_attempt = 0;
  assert.match((await run(options)).errors[0]!.message, /Invalid workflow run field run_attempt/);
  assert.equal(store.getMeta("backfill.runs.1"), undefined);
  assert.equal(store.counts().runs, 0);
  delete entry.run_attempt;
  assert.deepEqual((await run(options)).errors, []);
  assert.equal(store.getMeta("backfill.runs.1"), "2026-12");
  assert.equal(store.completedRuns([repo.id]).find((row) => row.id === entry.id)?.runAttempt, 1);
});

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { collect } from "../src/core/collect/collect.js";
import { GitHubClient } from "../src/core/github/client.js";
import { ciReport } from "../src/core/metrics/ci.js";
import { overviewRows } from "../src/core/store/overview.js";
import { Store } from "../src/core/store/store.js";
import { FakeGitHub, type FakeRun } from "./fake-github/server.js";

async function setup(t: TestContext) {
  const github = new FakeGitHub();
  const baseUrl = await github.start();
  t.after(() => github.stop());
  const store = new Store(":memory:");
  t.after(() => store.close());
  const runs: FakeRun[] = [{ id: 8, created_at: "2026-12-20T08:00:00Z", conclusion: "failure" }];
  github.repos = [{ id: 1, full_name: "me/app", runs }];
  const refresh = (day: string, backfill = false) =>
    collect(new GitHubClient({ baseUrl, token: "test-token" }), store, {
      source: "cli",
      now: () => new Date(`${day}T08:00:00Z`),
      areas: ["runs"],
      backfill: backfill ? { since: "2026-12" } : undefined,
    });
  return { github, store, runs, refresh };
}

test("a late start time repairs an unchanged run without leaking across attempts", async (t) => {
  const { store, runs, refresh } = await setup(t);
  const run = runs[0]!;
  const start = () => store.completedRuns([1])[0]!.runStartedAt;
  run.updated_at = "2026-12-20T08:13:00Z";
  run.run_started_at = null;
  assert.deepEqual((await refresh("2026-12-23")).errors, []);
  assert.equal(start(), null);

  const actual = "2026-12-20T08:10:00Z";
  run.run_started_at = actual;
  assert.deepEqual((await refresh("2026-12-24")).errors, []);
  assert.equal(start(), actual);
  run.run_started_at = "2026-02-29T08:10:00Z";
  assert.match((await refresh("2026-12-25")).errors[0]!.message, /run_started_at/);
  assert.equal(start(), actual);

  run.run_started_at = null;
  run.updated_at = "2026-12-20T08:14:00Z";
  assert.deepEqual((await refresh("2026-12-26")).errors, []);
  assert.equal(start(), actual);
  run.run_attempt = 2;
  assert.deepEqual((await refresh("2026-12-27")).errors, []);
  assert.equal(start(), null);
  run.run_started_at = "2026-12-20T08:13:30Z";
  assert.deepEqual((await refresh("2026-12-28", true)).errors, []);
  assert.equal(start(), run.run_started_at);
});

for (const backfill of [false, true]) {
  test(`${backfill ? "backfill" : "refresh"} protects run links and labels across corrections`, async (t) => {
    const { store, runs, refresh } = await setup(t);
    const original = {
      ...runs[0]!,
      name: "Build CI",
      html_url: "https://example.invalid/old/actions/runs/8",
      updated_at: "2026-12-20T08:04:00.0004Z",
    };
    runs[0] = original;
    assert.deepEqual((await refresh("2026-12-23")).errors, []);
    const before = store.completedRuns([1]);
    for (const invalid of [
      { name: 12 },
      { html_url: 12 },
      { html_url: null },
      { html_url: "" },
      { html_url: " " },
      { html_url: "bad link", updated_at: "2026-12-20T08:04:00.0005Z" },
    ]) {
      const malformed = { ...original };
      Object.assign(malformed, invalid);
      runs[0] = malformed;
      const result = await refresh("2026-12-30", backfill);
      assert.match(result.errors[0]!.message, /Invalid workflow run field (name|html_url)/);
      assert.deepEqual(store.completedRuns([1]), before);
      assert.equal(store.getMeta("runs.deep.1"), "2026-12-23");
      assert.equal(store.getMeta("backfill.runs.1"), undefined);
    }

    const newer = {
      ...original,
      name: "Build and test",
      html_url: "https://example.invalid/new/actions/runs/8",
      updated_at: "2026-12-20T09:04:00.0005+01:00",
    };
    runs[0] = newer;
    assert.deepEqual((await refresh("2026-12-30", backfill)).errors, []);
    runs[0] = { ...original, updated_at: "2026-12-20T08:04:00.00049Z" };
    assert.deepEqual((await refresh("2026-12-31")).errors, []);
    assert.deepEqual(store.completedRuns([1]), [
      { ...before[0], name: newer.name, htmlUrl: newer.html_url, updatedAt: newer.updated_at },
    ]);
  });

  for (const field of ["name", "html_url"] as const) {
    test(`${backfill ? "backfill" : "refresh"} picks up a change to ${field} alone`, async (t) => {
      const { store, runs, refresh } = await setup(t);
      const run = runs[0]!;
      const now = new Date("2026-12-30T08:00:00Z");
      const red = () => ciReport(store.completedRuns([1]), store.listRepos(), "14d", "workflow", now).red;
      run.name = null;
      run.html_url = "https://example.invalid/old/actions/runs/8";
      run.updated_at = "2026-12-20T08:04:00Z";
      assert.deepEqual((await refresh("2026-12-23")).errors, []);
      assert.equal(red()[0]?.workflow, "Workflow #1");
      assert.equal(red()[0]?.url, run.html_url);

      const corrected = field === "name" ? "Build" : "https://example.invalid/new/actions/runs/8";
      run[field] = corrected;
      assert.deepEqual((await refresh("2026-12-24", backfill)).errors, []);
      const latest = red();
      assert.equal(latest.length, 1);
      assert.equal(latest[0]?.workflow, run.name ?? "Workflow #1");
      assert.equal(latest[0]?.url, run.html_url);

      run[field] = "stale";
      run.updated_at = "2026-12-20T08:03:59Z";
      assert.deepEqual((await refresh("2026-12-25")).errors, []);
      assert.deepEqual(red(), latest);
    });
  }

  test(`${backfill ? "backfill" : "refresh"} applies a correction to the event alone`, async (t) => {
    const { store, runs, refresh } = await setup(t);
    const run = runs[0]!;
    const now = new Date("2026-12-30T08:00:00Z");
    function check(event: string) {
      const completed = store.completedRuns([1]);
      assert.equal(completed.length, 1);
      const group = ciReport(completed, store.listRepos(), "14d", "workflow", now).groups[0]!;
      const day = group.buckets.find((bucket) => bucket.start === "2026-12-20")!;
      for (const stats of [group.totals, day.stats!]) {
        assert.equal(stats.failure, 1);
        assert.equal(stats.activity[event], 1);
        assert.equal(stats.activity[event === "schedule" ? "other" : "schedule"], 0);
      }
    }
    run.updated_at = "2026-12-20T08:04:00Z";
    run.event = "future_trigger";
    assert.deepEqual((await refresh("2026-12-23")).errors, []);
    check("other");

    run.event = "schedule ";
    assert.match((await refresh("2026-12-24", backfill)).errors[0]!.message, /field event/);
    assert.equal(store.getMeta("backfill.runs.1"), undefined);
    check("other");
    run.event = "schedule";
    assert.deepEqual((await refresh("2026-12-25", backfill)).errors, []);
    check("schedule");
    run.event = "push";
    run.updated_at = "2026-12-20T08:03:59Z";
    assert.deepEqual((await refresh("2026-12-26")).errors, []);
    check("schedule");
  });

  test(`${backfill ? "backfill" : "refresh"} applies a late branch to both CI reports`, async (t) => {
    const { store, runs, refresh } = await setup(t);
    const run = runs[0]!;
    const now = new Date("2026-12-30T08:00:00Z");
    const report = () => ciReport(store.completedRuns([1]), store.listRepos(), "14d", "branch", now);
    const latest = () => overviewRows(store, [1], null, now)[0]?.lastConclusion;
    run.updated_at = "2026-12-20T08:04:00Z";
    run.head_branch = null;
    assert.deepEqual((await refresh("2026-12-23")).errors, []);
    assert.equal(report().groups[0]?.label, "other");
    assert.equal(report().red.length, 0);

    run.head_branch = "main";
    assert.deepEqual((await refresh("2026-12-24", backfill)).errors, []);
    assert.equal(report().groups[0]?.label, "default");
    assert.equal(report().red.length, 1);
    assert.equal(latest(), "failure");

    // A stale page cannot hide a known default-branch failure.
    run.head_branch = "feature";
    run.updated_at = "2026-12-20T08:03:59Z";
    assert.deepEqual((await refresh("2026-12-25")).errors, []);
    assert.equal(latest(), "failure");
    run.updated_at = "2026-12-20T08:04:00Z";
    assert.deepEqual((await refresh("2026-12-26")).errors, []);
    assert.equal(report().red.length, 0);
    assert.equal(report().groups[0]?.label, "other");
    assert.equal(latest(), null);
    assert.equal(store.counts().runs, 1);
  });

  test(`${backfill ? "backfill" : "refresh"} keeps a tied start without reopening a completed run`, async (t) => {
    const { github, store, runs, refresh } = await setup(t);
    const actual = "2026-12-20T08:10:00Z";
    const finished = {
      ...runs[0]!,
      run_attempt: 2,
      run_started_at: null,
      updated_at: "2026-12-20T08:13:00Z",
    };
    const active = {
      ...finished,
      status: "in_progress",
      conclusion: null,
      run_started_at: actual,
      updated_at: "2026-12-20T09:13:00+01:00",
    };
    github.repos[0]!.runWindows = {
      [backfill ? "2026-12-01..2026-12-30" : ""]: {
        total: 5,
        runs: [
          finished,
          active,
          { ...active, id: 9 },
          { ...finished, id: 9 },
          { ...finished, id: 10 },
          { ...active, id: 10, run_attempt: 1 },
          { ...finished, id: 11 },
          { ...active, id: 11, updated_at: "2026-12-20T08:12:59Z" },
          { ...finished, id: 12, run_started_at: "2026-12-20T08:12:00Z" },
          { ...active, id: 12 },
        ],
      },
    };
    assert.deepEqual((await refresh("2026-12-30", backfill)).errors, []);
    assert.deepEqual(
      store.completedRuns([1]).map((row) => [row.id, row.runAttempt, row.conclusion, row.runStartedAt]),
      [
        [8, 2, "failure", actual],
        [9, 2, "failure", actual],
        [10, 2, "failure", null],
        [11, 2, "failure", null],
        [12, 2, "failure", "2026-12-20T08:12:00Z"],
      ],
    );
  });
}

test("an impossible start cannot replace a known duration or advance a checkpoint", async (t) => {
  const { store, runs, refresh } = await setup(t);
  const run = runs[0]!;
  run.updated_at = "2026-12-20T08:13:00Z";
  run.run_started_at = "2026-12-20T09:10:00+01:00";
  assert.deepEqual((await refresh("2026-12-23")).errors, []);
  const before = store.completedRuns([1]);
  for (const invalid of [
    "2026-12-20T08:59:59+01:00",
    "2026-12-20T08:13:00.001Z",
    "2026-12-20T08:13:00.0009Z",
  ]) {
    run.run_started_at = invalid;
    for (const backfill of [false, true]) {
      assert.match((await refresh("2026-12-30", backfill)).errors[0]!.message, /run_started_at/);
      assert.deepEqual(store.completedRuns([1]), before);
      assert.equal(store.getMeta("runs.deep.1"), "2026-12-23");
      assert.equal(store.getMeta("backfill.runs.1"), undefined);
    }
  }
});

test("extra fractional digits cannot turn an older observation into a newer one", async (t) => {
  const { store, runs, refresh } = await setup(t);
  const run = runs[0]!;
  run.updated_at = "2026-12-20T08:04:00.020Z";
  assert.deepEqual((await refresh("2026-12-23")).errors, []);
  run.head_branch = "feature";
  run.updated_at = "2026-12-20T08:04:00.0100000000Z";
  assert.deepEqual((await refresh("2026-12-24")).errors, []);
  assert.equal(store.completedRuns([1])[0]?.headBranch, "main");
  run.updated_at = "2026-12-20T09:04:00.0200000001+01:00";
  assert.deepEqual((await refresh("2026-12-25")).errors, []);
  assert.equal(store.completedRuns([1])[0]?.headBranch, "feature");
});

test("a stale fraction of a millisecond cannot alter the branch or supply a tied start", async (t) => {
  const { store, runs, refresh } = await setup(t);
  const run = runs[0]!;
  run.run_started_at = null;
  run.updated_at = "2026-12-20T08:04:00.0004Z";
  assert.deepEqual((await refresh("2026-12-23")).errors, []);
  const before = store.completedRuns([1]);

  run.head_branch = "feature";
  run.updated_at = "2026-12-20T08:04:00.0001Z";
  run.run_started_at = run.created_at;
  assert.deepEqual((await refresh("2026-12-24")).errors, []);
  assert.deepEqual(store.completedRuns([1]), before);
  run.status = "in_progress";
  run.conclusion = null;
  assert.deepEqual((await refresh("2026-12-25")).errors, []);
  assert.deepEqual(store.completedRuns([1]), before);

  run.updated_at = "2026-12-20T09:04:00.000400+01:00";
  assert.deepEqual((await refresh("2026-12-26")).errors, []);
  assert.deepEqual(store.completedRuns([1]), [{ ...before[0], runStartedAt: run.created_at }]);
});

test("a run cannot move to another workflow during refresh or backfill", async (t) => {
  const { store, runs, refresh } = await setup(t);
  assert.deepEqual((await refresh("2026-12-23")).errors, []);
  const before = store.completedRuns([1]);
  const now = new Date("2026-12-30T08:00:00Z");
  const report = () => ciReport(store.completedRuns([1]), store.listRepos(), "14d", "workflow", now);

  // An otherwise identical run must not count as an unchanged page.
  runs[0]!.workflow_id = 2;
  assert.match((await refresh("2026-12-24")).errors[0]!.message, /another workflow/);

  // The fake server returns the valid newer run first. A conflict must roll it back too.
  runs.push({ id: 9, created_at: "2026-12-28T08:00:00Z", workflow_id: 2 });
  runs[0] = { ...runs[0]!, run_attempt: 2, conclusion: "success", updated_at: "2026-12-29T08:00:00Z" };
  for (const backfill of [false, true]) {
    const result = await refresh("2026-12-30", backfill);
    assert.match(result.errors[0]!.message, /another workflow/);
    assert.deepEqual(store.completedRuns([1]), before);
    assert.equal(store.getMeta("runs.deep.1"), "2026-12-23");
    assert.equal(store.getMeta("backfill.runs.1"), undefined);
    assert.equal(report().red.length, 1);
    assert.equal(overviewRows(store, [1], null, now)[0]?.lastConclusion, "failure");
  }
  runs[0] = { ...runs[0], workflow_id: 1, name: "Renamed CI" };
  assert.deepEqual((await refresh("2026-12-30", true)).errors, []);
  assert.equal(store.getMeta("backfill.runs.1"), "2026-12");
  assert.equal(store.completedRuns([1]).find((run) => run.id === 8)?.name, "Renamed CI");
  assert.equal(store.counts().runs, 2);
  assert.equal(report().red.length, 0);
});

test("a retry cannot move an old revision ahead of a newer failure", async (t) => {
  const { store, runs, refresh } = await setup(t);
  const created = runs[0]!.created_at;
  const newer = "2026-12-22T08:00:00Z";
  runs[0]!.updated_at = "2026-12-20T08:04:00Z";
  runs.push({ id: 9, created_at: newer, conclusion: "failure" });
  assert.deepEqual((await refresh("2026-12-23")).errors, []);
  const before = store.completedRuns([1]);
  const now = new Date("2026-12-30T08:00:00Z");
  const report = () => ciReport(store.completedRuns([1]), store.listRepos(), "14d", "workflow", now);

  // The other fields still match. The unchanged-page shortcut must not hide this shift.
  runs[0]!.created_at = "2026-12-20T08:00:00.001Z";
  assert.match((await refresh("2026-12-24")).errors[0]!.message, /creation time changed/);
  assert.deepEqual(store.completedRuns([1]), before);

  // The first row in the response is valid. The conflicting retry must roll it back too.
  runs.push({ id: 10, created_at: "2026-12-30T06:00:00Z", workflow_id: 2 });
  runs[0] = {
    ...runs[0]!,
    run_attempt: 2,
    conclusion: "success",
    created_at: "2026-12-29T08:00:00Z",
    updated_at: "2026-12-29T08:04:00Z",
  };
  for (const backfill of [false, true]) {
    const result = await refresh("2026-12-30", backfill);
    assert.match(result.errors[0]!.message, /creation time changed/);
    assert.deepEqual(store.completedRuns([1]), before);
    assert.equal(store.getMeta("runs.deep.1"), "2026-12-23");
    assert.equal(store.getMeta("backfill.runs.1"), undefined);
    assert.equal(report().red[0]?.latest, newer);
    assert.equal(overviewRows(store, [1], null, now)[0]?.lastConclusion, "failure");
  }

  // A different local date can still denote the original instant.
  runs[0].created_at = "2026-12-19T23:00:00-09:00";
  assert.deepEqual((await refresh("2026-12-30", true)).errors, []);
  const retry = store.completedRuns([1]).find((run) => run.id === 8)!;
  assert.equal(retry.createdAt, created);
  assert.equal(retry.runAttempt, 2);
  assert.equal(retry.conclusion, "success");
  assert.ok(store.hasRun({ ...retry, createdAt: runs[0].created_at }));
  assert.equal(store.getMeta("backfill.runs.1"), "2026-12");
  assert.equal(report().red[0]?.latest, newer);
});

test("a success on another revision cannot clear a failure or count as a flaky run", async (t) => {
  const { store, runs, refresh } = await setup(t);
  runs[0]!.head_sha = "abc";
  assert.deepEqual((await refresh("2026-12-23")).errors, []);
  const before = store.completedRuns([1]);
  const now = new Date("2026-12-30T08:00:00Z");
  const report = () => ciReport(store.completedRuns([1]), store.listRepos(), "14d", "workflow", now);

  // Only the revision differs. The daily page must not be classified as unchanged.
  runs[0]!.head_sha = "def";
  assert.equal(store.hasRun({ ...before[0]!, headSha: "def" }), false);
  assert.match((await refresh("2026-12-24")).errors[0]!.message, /revision changed/);

  // Roll back the newer workflow encountered first in the same response.
  runs.push({ id: 9, created_at: "2026-12-28T08:00:00Z", workflow_id: 2 });
  runs[0] = { ...runs[0]!, run_attempt: 2, conclusion: "success", updated_at: "2026-12-27T08:00:00Z" };
  for (const backfill of [false, true]) {
    const result = await refresh("2026-12-30", backfill);
    assert.match(result.errors[0]!.message, /revision changed/);
    assert.deepEqual(store.completedRuns([1]), before);
    assert.equal(store.getMeta("runs.deep.1"), "2026-12-23");
    assert.equal(store.getMeta("backfill.runs.1"), undefined);
    assert.equal(report().red.length, 1);
    assert.equal(report().groups[0]?.totals.flaky, 0);
    assert.equal(overviewRows(store, [1], null, now)[0]?.lastConclusion, "failure");
  }

  runs[0].head_sha = "ABC";
  assert.deepEqual((await refresh("2026-12-30", true)).errors, []);
  const retry = store.completedRuns([1]).find((run) => run.id === 8)!;
  assert.equal(retry.headSha, "abc");
  assert.ok(store.hasRun({ ...retry, headSha: "ABC" }));
  assert.equal(store.getMeta("backfill.runs.1"), "2026-12");
  assert.equal(report().red.length, 0);
  assert.equal(report().groups[0]?.totals.flaky, 1);
});

test("a conflicting revision on overlapping pages rolls back in either attempt order", async (t) => {
  const { github, store, runs, refresh } = await setup(t);
  const original = {
    ...runs[0]!,
    workflow_id: 1,
    name: "CI",
    head_branch: "main",
    head_sha: "abc",
    event: "push",
    status: "completed",
    run_attempt: 1,
    updated_at: runs[0]!.created_at,
    html_url: "https://example.invalid/runs/8",
  };
  const retry = { ...original, run_attempt: 2, conclusion: "success", head_sha: "def" };
  const pages = (first: FakeRun, second: FakeRun) => {
    github.failures.set("/repos/me/app/actions/runs", {
      status: 200,
      body: JSON.stringify({ total_count: 2, workflow_runs: [{ ...original, id: 9 }, first] }),
      headers: { link: `<${github.url}/second>; rel="next"` },
    });
    github.failures.set("/second", {
      status: 200,
      body: JSON.stringify({ total_count: 2, workflow_runs: [second] }),
    });
  };
  for (const [first, second] of [
    [retry, original],
    [original, retry],
  ] as const) {
    pages(first, second);
    for (const backfill of [false, true]) {
      assert.match((await refresh("2026-12-30", backfill)).errors[0]!.message, /revision changed/);
      assert.equal(store.counts().runs, 0);
      assert.equal(store.getMeta("runs.deep.1"), undefined);
      assert.equal(store.getMeta("backfill.runs.1"), undefined);
    }
  }

  pages({ ...retry, head_sha: "ABC" }, original);
  assert.deepEqual((await refresh("2026-12-30", true)).errors, []);
  assert.equal(store.counts().runs, 2);
  assert.equal(store.completedRuns([1]).find((run) => run.id === 8)?.runAttempt, 2);
  assert.equal(store.getMeta("backfill.runs.1"), "2026-12");
});

test("an unreadable revision cannot become the baseline for a new run", async (t) => {
  const { store, runs, refresh } = await setup(t);
  for (const head_sha of [null, 123, "", "ab c", "abc\x00def"]) {
    Object.assign(runs[0]!, { head_sha });
    const result = await refresh("2026-12-30", true);
    assert.match(result.errors[0]!.message, /Invalid workflow run field head_sha/);
    assert.equal(store.getMeta("backfill.runs.1"), undefined);
    assert.equal(store.counts().runs, 0);
  }
});

test("malformed retry states cannot clear a known failure in CI or overview", async (t) => {
  const { store, runs, refresh } = await setup(t);
  assert.deepEqual((await refresh("2026-12-23")).errors, []);
  const now = new Date("2026-12-30T08:00:00Z");
  const report = () => ciReport(store.completedRuns([1]), store.listRepos(), "14d", "workflow", now);
  const retry = { ...runs[0]!, run_attempt: 2, updated_at: "2026-12-29T09:00:00Z" };
  for (const bad of [
    { status: "completed " },
    { status: "" },
    { conclusion: "fail\ture" },
    { conclusion: "failure\x7f" },
    { conclusion: "" },
    { head_branch: "main " },
    { head_branch: "ma\tin" },
    { head_branch: "" },
  ]) {
    runs[0] = { ...retry, ...bad };
    const result = await refresh("2026-12-30");
    assert.match(result.errors[0]!.message, /Invalid workflow run field (status|conclusion|head_branch)/);
    assert.equal(store.getMeta("runs.deep.1"), "2026-12-23");
    assert.equal(report().red.length, 1);
    assert.equal(overviewRows(store, [1], null, now)[0]?.lastConclusion, "failure");
  }
  runs[0] = { ...retry, conclusion: "success" };
  assert.deepEqual((await refresh("2026-12-30")).errors, []);
  assert.equal(report().red.length, 0);
  assert.equal(report().groups[0]?.totals.flaky, 1);
});

test("backfill retries a malformed conclusion but accepts pending runs and new outcomes", async (t) => {
  const { store, runs, refresh } = await setup(t);
  runs.push({ id: 9, created_at: "2026-12-28T08:00:00Z", status: "queued", conclusion: null });
  Object.assign(runs[1]!, { head_branch: null });
  Object.assign(runs[0]!, { conclusion: 1 });
  const result = await refresh("2026-12-30", true);
  assert.match(result.errors[0]!.message, /Invalid workflow run field conclusion/);
  assert.equal(store.getMeta("backfill.runs.1"), undefined);
  assert.equal(store.counts().runs, 0);
  runs[0]!.conclusion = "new_outcome";
  assert.deepEqual((await refresh("2026-12-30", true)).errors, []);
  assert.equal(store.getMeta("backfill.runs.1"), "2026-12");
  assert.equal(store.counts().runs, 2);
  assert.equal(store.completedRuns([1])[0]?.conclusion, "new_outcome");
});

test("invalid retry dates preserve the known failure and keep the weekly pass due", async (t) => {
  const { store, runs, refresh } = await setup(t);
  assert.deepEqual((await refresh("2026-12-23")).errors, []);
  const before = store.completedRuns([1]);
  const retry = { ...runs[0]!, run_attempt: 2, conclusion: "success" };
  runs.push({ id: 9, created_at: "2026-12-28T08:00:00Z" });
  for (const bad of [
    { created_at: "2026-02-29T08:00:00Z" },
    { created_at: "2026-12-20T08:00:00" },
    { updated_at: "2026-12-29T24:00:00Z" },
    { updated_at: "2026-12-20T08:30:00+01:00" },
  ]) {
    runs[0] = { ...retry, ...bad };
    const result = await refresh("2026-12-30");
    assert.match(result.errors[0]!.message, /Invalid workflow run field (created_at|updated_at)/);
    assert.deepEqual(store.completedRuns([1]), before);
    assert.equal(store.getMeta("runs.deep.1"), "2026-12-23");
  }
  runs[0] = { ...retry, updated_at: "2026-12-29T23:30:00-01:00" };
  assert.deepEqual((await refresh("2026-12-30")).errors, []);
  assert.equal(store.getMeta("runs.deep.1"), "2026-12-30");
  assert.equal(store.counts().runs, 2);
  assert.equal(store.completedRuns([1]).find((row) => row.id === 8)?.conclusion, "success");
});

test("backfill keeps the month pending when an update time is ambiguous", async (t) => {
  const { store, runs, refresh } = await setup(t);
  runs[0]!.updated_at = "2026-12-20T08:02:00";
  const result = await refresh("2026-12-30", true);
  assert.match(result.errors[0]!.message, /Invalid workflow run field updated_at/);
  assert.equal(store.getMeta("backfill.runs.1"), undefined);
  assert.equal(store.counts().runs, 0);
  // An earlier wall-clock reading can still be a later instant.
  runs[0]!.updated_at = "2026-12-20T07:02:00-01:00";
  assert.deepEqual((await refresh("2026-12-30", true)).errors, []);
  assert.equal(store.getMeta("backfill.runs.1"), "2026-12");
  assert.equal(store.counts().runs, 1);
});

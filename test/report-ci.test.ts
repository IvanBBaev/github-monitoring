import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { parseReport, reportCommand } from "../src/cli/commands/report.js";
import { main } from "../src/cli/main.js";
import { ciReport } from "../src/core/metrics/ci.js";
import { overviewReport, overviewStart } from "../src/core/metrics/overview.js";
import { trafficReport } from "../src/core/metrics/traffic.js";
import { overviewRows } from "../src/core/store/overview.js";
import { Store, type RepoInput, type RunInput } from "../src/core/store/store.js";

const directory = mkdtempSync(join(tmpdir(), "github-monitoring-ci-"));
let db: string;
let counter = 0;
beforeEach(() => {
  db = join(directory, `report-${++counter}.db`);
});
after(() => rmSync(directory, { recursive: true, force: true }));

async function cli(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, {
    env: { GITHUB_MONITORING_DB: db, PATH: "", LANG: "en_US.UTF-8" },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const repo: RepoInput = {
  id: 1,
  fullName: "me/App",
  private: false,
  fork: false,
  archived: false,
  defaultBranch: "trunk",
  canPush: false,
  canAdmin: false,
  description: null,
  homepage: null,
  topics: [],
  pushedAt: null,
};

function run(id: number, daysAgo: number, changes: Partial<RunInput> = {}): RunInput {
  const date = new Date(Date.now() - daysAgo * 86_400_000);
  date.setUTCHours(9, 0, 0, 0);
  return {
    id,
    repoId: 1,
    workflowId: 10,
    name: "Build",
    headBranch: "trunk",
    headSha: "abc",
    event: "push",
    status: "completed",
    conclusion: "success",
    runAttempt: 1,
    createdAt: date.toISOString(),
    runStartedAt: date.toISOString(),
    updatedAt: new Date(date.getTime() + 1200).toISOString(),
    htmlUrl: `https://example.invalid/runs/${id}`,
    ...changes,
  };
}

function seed(...runs: RunInput[]) {
  const store = new Store(db);
  try {
    store.upsertRepo({ ...repo, id: 3, fullName: "me/gone" }, "past");
    store.upsertRepo(repo, "current");
    store.upsertRepo({ ...repo, id: 2, fullName: "me/other" }, "current");
    store.markGone([1, 2]);
    store.setTracked(["me/other"], false);
    for (const item of runs) store.putRun(item);
  } finally {
    store.close();
  }
}

test("the store returns only completed attempts for the selected repositories, with all run fields", () => {
  const final = run(1, 400, { runAttempt: 2, name: null, headBranch: null, runStartedAt: null });
  const second = run(2, 1, { repoId: 2 });
  seed(run(1, 400), final, second, run(3, 1, { status: "in_progress", conclusion: null }));
  const store = new Store(db);
  try {
    assert.deepEqual(store.completedRuns([]), []);
    assert.deepEqual(store.completedRuns([1]), [final]);
    assert.deepEqual(store.completedRuns([1, 2, 1]), [final, second]);
  } finally {
    store.close();
  }
});

test("an older result cannot replace a re-run, even with a later update timestamp", () => {
  const latest = run(1, 2, { runAttempt: 2 });
  seed(latest);
  const store = new Store(db);
  try {
    store.putRun(run(1, 1, { conclusion: "failure" }));
    assert.deepEqual(store.completedRuns([1]), [latest]);
    const queued = { ...latest, runAttempt: 3, status: "queued", conclusion: null };
    store.putRun(queued);
    assert.ok(store.hasRun(queued));
    assert.deepEqual(store.completedRuns([1]), []);
  } finally {
    store.close();
  }
});

test("a run cannot change repositories and clear the original CI failure", async () => {
  const failure = run(1, 2, { conclusion: "failure" });
  seed(failure);
  const store = new Store(db);
  try {
    const misplaced = { ...failure, repoId: 2 };
    assert.equal(store.hasRun(misplaced), false);
    assert.throws(
      () => store.putRun({ ...misplaced, runAttempt: 2, conclusion: "success" }),
      /another repository/,
    );
    assert.deepEqual(store.completedRuns([1]), [failure]);
    assert.deepEqual(store.completedRuns([2]), []);
  } finally {
    store.close();
  }
  const result = await cli("report", "ci", "--by=repo", "--json");
  assert.equal(result.code, 1);
  const report = JSON.parse(result.out) as ReturnType<typeof ciReport>;
  assert.equal(report.red[0]?.repo, repo.fullName);
  assert.equal(report.groups[0]?.totals.failure, 1);
});

test("updates to one attempt use UTC instants and preserve completion on a tie", () => {
  const final = run(1, 1, {
    createdAt: "2026-02-28T23:00:00Z",
    runStartedAt: "2026-02-28T23:02:00Z",
    updatedAt: "2026-02-28T23:30:00-01:00",
  });
  const active = { ...final, status: "in_progress", conclusion: null };
  seed(active, final);
  const store = new Store(db);
  try {
    store.putRun({ ...final, updatedAt: "2026-03-01T00:15:00Z", conclusion: "failure" });
    assert.ok(store.hasRun(final));
    store.putRun({ ...active, updatedAt: "2026-03-01T00:30:00Z" });
    assert.ok(store.hasRun(final));
  } finally {
    store.close();
  }
});

test("the default JSON report matches the metric, including a red workflow before the range", async () => {
  const old = run(1, 45, { conclusion: "failure" });
  const active = run(2, 1, { workflowId: 20, runAttempt: 2 });
  seed(
    old,
    active,
    run(3, 1, { status: "queued", conclusion: null }),
    run(4, 1, { repoId: 2, conclusion: "failure" }),
    run(5, 1, { repoId: 3, conclusion: "failure" }),
  );
  const result = await cli("report", "ci", "--json");
  assert.equal(result.code, 1);
  assert.equal(result.err, "");
  const tracked = { ...repo, tracked: true, gone: false };
  const expected = ciReport([old, active], [tracked], "30d", "workflow", new Date());
  assert.deepEqual(JSON.parse(result.out), expected);
  assert.equal(expected.red.length, 1);
  assert.equal(expected.groups[0]?.totals.flaky, 1);
  const nonBlocking = await cli("report", "ci", "--json", "--no-fail");
  assert.equal(nonBlocking.code, 0);
  assert.equal(nonBlocking.out, result.out);
});

test("a reused name cannot inherit a red CI result from a listing at the same instant", async () => {
  const store = new Store(db);
  const stamp = "2026-12-30T08:00:00Z";
  const replacement = { ...repo, id: 2 };
  const green = run(2, 1, { repoId: 2 });
  try {
    store.upsertRepo(repo, stamp);
    store.markGone([1]);
    store.putRun(run(1, 1, { conclusion: "failure" }));
    store.upsertRepo(replacement, stamp);
    store.markGone([2]);
    store.putRun(green);
  } finally {
    store.close();
  }
  const result = await cli("report", "ci", "--repo=me/app", "--json");
  assert.equal(result.code, 0);
  const current = { ...replacement, tracked: true, gone: false };
  assert.deepEqual(JSON.parse(result.out), ciReport([green], [current], "30d", "workflow", new Date()));
});

test("explicit names match once regardless of case, including an untracked repository", async () => {
  seed(run(1, 1), run(2, 1, { repoId: 2, conclusion: "failure" }), run(3, 1, { repoId: 3 }));
  const result = await cli(
    "report",
    "ci",
    "--by=repo",
    "--range=14d",
    "--repo=ME/APP",
    "--repo=me/App",
    "--repo=me/other",
  );
  assert.equal(result.code, 1);
  assert.match(result.out, /CI by repo, 14d \(day, UTC\)/);
  assert.match(result.out, /me\/App\t1\t1\t0\t0\t0\t0\t100\.0%.*█/);
  assert.match(result.out, /100\.0% \(1 of 1\)\t0\.0% \(0 of 1\)/);
  assert.match(result.out, /me\/other\t1\t0\t1/);
  assert.doesNotMatch(result.out, /gone/);
  assert.match(result.out, /Red on default branches: 1/);
  assert.match(result.out, /me\/other \/ Build since .*example\.invalid\/runs\/2/);
  const active = await cli("report", "ci", "--repo=me/app", "--range=90d", "--by=branch");
  assert.equal(active.code, 0);
  assert.match(active.out, /CI by branch, 90d \(week, UTC\)/);
  assert.match(active.out, /default\t1\t1/);
  assert.doesNotMatch(active.out, /me\/other/);
});

test("CI rate trends use a fixed scale and keep each denominator's gaps", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-03-16T12:00:00Z") });
  seed(
    run(1, 4, { runAttempt: 2, conclusion: "failure" }),
    run(2, 3, { conclusion: "cancelled" }),
    run(3, 2, { status: "queued", conclusion: null }),
    run(4, 1, { runAttempt: 2 }),
    run(5, 1, { conclusion: "failure" }),
    run(6, 1, { conclusion: "neutral" }),
    run(7, 0),
  );
  const table = await cli("report", "ci", "--range=14d");
  assert.equal(table.code, 0, table.err);
  assert.match(table.out, /\tSuccess trend\tFlaky trend$/m);
  const row = table.out.split("\n").find((line) => line.startsWith("me/App / Build (10)\t"));
  // The mixed bucket has one success in two decisive runs and one flaky run in three completions.
  assert.deepEqual(row?.split("\t").slice(-2), ["         ·  ▅█", "         ·· ▃·"]);
});

test("duration trends share one scale per group and separate zeros from short samples", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-03-16T12:00:00Z") });
  const rows: RunInput[] = [];
  for (let i = 1; i <= 10; i++) {
    const zero = run(i, 4);
    rows.push({ ...zero, updatedAt: zero.createdAt });
    // Ten completions but only nine valid intervals, followed by a day without any runs.
    rows.push(run(10 + i, 3, i === 1 ? { runStartedAt: null } : {}));
    const timed = run(20 + i, 1);
    rows.push({ ...timed, updatedAt: new Date(Date.parse(timed.createdAt) + i * 1000).toISOString() });
    rows.push(run(30 + i, 1, { workflowId: 20, name: "Test\nCI" }));
    rows.push({ ...zero, id: 40 + i, workflowId: 30, updatedAt: zero.createdAt });
  }
  seed(...rows);
  const args = ["report", "ci", "--range=14d"];
  const table = await cli(...args);
  assert.equal(table.code, 0, table.err);
  assert.match(table.out, /Group\tPeak P95 ms\tPercentile\tDuration trend/);
  const lines = table.out.split("\n").filter((line) => line.startsWith("me/App / Build (10)\t9550\t"));
  assert.deepEqual(lines, [
    "me/App / Build (10)\t9550\tP25\t         ·  ▃ ",
    "me/App / Build (10)\t9550\tMedian\t         ·  ▅ ",
    "me/App / Build (10)\t9550\tP75\t         ·  ▇ ",
    "me/App / Build (10)\t9550\tP95\t         ·  █ ",
  ]);
  assert.match(table.out, /^me\/App \/ Test CI \(20\)\t1200\tMedian\t {12}█ $/m);
  assert.match(table.out, /^me\/App \/ Build \(30\)\t0\tMedian\t {9}· {4}$/m);

  const ascii: string[] = [];
  const code = await main(args, {
    env: { GITHUB_MONITORING_DB: db, PATH: "", LANG: "C" },
    out: (line) => ascii.push(line),
    err: (message) => assert.fail(message),
  });
  assert.equal(code, 0);
  assert.match(ascii.join("\n"), /Median ms/);
  assert.doesNotMatch(ascii.join("\n"), /Success trend|Flaky trend|Duration trend|█|·/);
});

test("the CI table, JSON and CSV agree on P95 at a half millisecond", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-03-16T12:00:00Z") });
  const rows = Array.from({ length: 10 }, (_, i) => {
    const item = run(i + 1, 1);
    const duration = i === 9 ? 2010 : 1000;
    return { ...item, updatedAt: new Date(Date.parse(item.createdAt) + duration).toISOString() };
  });
  seed(...rows);
  const args = ["report", "ci", "--range=14d"];
  const table = await cli(...args);
  assert.equal(table.code, 0, table.err);
  assert.match(table.out, /\t1000\t1000\t1000\t1556\t/);
  assert.match(table.out, /\t1556\tP95\t/);
  const json = await cli(...args, "--json");
  assert.equal(json.code, 0, json.err);
  const report = JSON.parse(json.out) as ReturnType<typeof ciReport>;
  assert.equal(report.groups[0]?.totals.durationMs?.p95, 1556);
  const csv = await cli(...args, "--csv");
  assert.equal(csv.code, 0, csv.err);
  assert.match(csv.out, /^total,.*,1000,1000,1000,1556,/m);
  assert.match(csv.out, /^bucket,.*,2026-03-15,.*,1000,1000,1000,1556,/m);
});

test("a report-wide duration sample does not fill sparse daily buckets", async () => {
  seed(...Array.from({ length: 10 }, (_, i) => run(i + 1, i + 1)));
  const table = await cli("report", "ci", "--range=14d");
  assert.equal(table.code, 0, table.err);
  assert.match(table.out, /\t1200\t1200\t1200\t1200\t/);
  assert.doesNotMatch(table.out, /Duration trend/);
});

test("outcome trends compare failures and cancellations against the same group peak", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-03-16T12:00:00Z") });
  seed(
    run(1, 3, { conclusion: "timed_out" }),
    run(2, 3, { conclusion: "startup_failure" }),
    run(3, 3, { conclusion: "cancelled" }),
    run(4, 3, { conclusion: "neutral" }),
    run(5, 2, { status: "queued", conclusion: null }),
    run(6, 1, { runAttempt: 2 }),
    run(7, 0, { workflowId: 20, name: "Test\nCI" }),
  );
  const result = await cli("report", "ci", "--range=14d");
  assert.equal(result.code, 0, result.err);
  const lines = result.out.split("\n").filter((line) => /\(\d+\)\t\d+\t[a-z]+\t/.test(line));
  assert.deepEqual(lines, [
    "me/App / Build (10)\t4\tsuccess\t          · ▃ ",
    "me/App / Build (10)\t4\tfailure\t          ▅ · ",
    "me/App / Build (10)\t4\tcancelled\t          ▃ · ",
    "me/App / Build (10)\t4\tother\t          ▃ · ",
    "me/App / Test CI (20)\t1\tsuccess\t             █",
  ]);
});

test("CSV preserves gaps, quotes labels and makes formula-like workflow names literal", async () => {
  const name = '=A,"quoted"';
  const failed = run(1, 1, { name, conclusion: "timed_out" });
  seed(failed);
  const result = await cli("report", "ci", "--range", "14d", "--csv");
  assert.equal(result.code, 1);
  assert.equal(result.err, "");
  const rows = result.out.split("\n");
  assert.equal(rows.length, 17);
  assert.match(rows[0]!, /^kind,range,by,bucket,group,start,completed,success,failure,/);
  assert.ok(rows[1]!.startsWith('total,14d,workflow,day,"me/App / =A,""quoted"" (10)",,1,0,1,0,0,0,0,0,'));
  assert.match(rows[2]!, /^bucket,.*,[\d-]{10},+$/);
  assert.ok(rows[16]!.startsWith("red,14d,workflow,day,"));
  assert.ok(
    rows[16]!.endsWith(
      `me/App,"'=A,""quoted""",10,${failed.createdAt},${failed.createdAt},${failed.htmlUrl}`,
    ),
  );
});

test("human output keeps workflow control characters out of terminal lines", async () => {
  seed(run(1, 2, { name: "Build\n\u001b[31mred", conclusion: "cancelled" }));
  const result = await cli("report", "ci", "--range", "1y");
  assert.equal(result.code, 0);
  assert.equal(result.out.includes("\u001b"), false);
  assert.match(result.out, /Build {2}\[31mred.*\t1\t0\t0\t1\t0\t0\t-\t/);
});

test("empty reports succeed and unknown or gone names cannot silently pass a gate", async () => {
  const empty = await cli("report", "ci", "--range=all");
  assert.equal(empty.code, 0);
  assert.match(empty.out, /No completed runs/);
  seed(run(1, 1));
  const result = await cli(
    "report",
    "ci",
    "--repo=me/app",
    "--repo=me/gone",
    "--repo=me/unknown",
    "--no-fail",
  );
  assert.equal(result.code, 1);
  assert.equal(result.out, "");
  assert.equal(result.err, "Not found: me/gone\nNot found: me/unknown");
});

test("invalid report arguments and misplaced options fail before creating the store", async () => {
  for (const args of [
    ["report"],
    ["report", "unknown"],
    ["report", "ci", "extra"],
    ["report", "ci", "--json", "--csv"],
    ["report", "ci", "--by=owner"],
    ["report", "ci", "--range=7d"],
    ["report", "ci", "--range=30d", "--range=all"],
    ["report", "ci", "--by=repo", "--by=branch"],
    ["report", "ci", "--repo=bad"],
    ["report", "ci", "--repo=me/name/more"],
    ["report", "ci", "--repo=me/.."],
    ["report", "ci", "--repo="],
    ["status", "--csv"],
    ["collect", "--no-fail"],
    ["repos", "--by=workflow"],
  ]) {
    const result = await cli(...args);
    assert.equal(result.code, 2, args.join(" "));
    assert.equal(result.out, "");
    assert.match(result.err, /--help/);
  }
  assert.equal(existsSync(db), false);
});

test("overview orders red default branches first and keeps a failing conclusion while a replacement runs", async () => {
  seed(
    run(1, 60, { repoId: 2, conclusion: "timed_out" }),
    run(2, 1, { repoId: 2, status: "queued", conclusion: null }),
    run(3, 1, { repoId: 2, workflowId: 11, conclusion: "startup_failure" }),
    run(4, 1, { headBranch: "topic", conclusion: "failure" }),
    run(5, 1, { status: "in_progress", conclusion: null }),
    run(6, -2, { conclusion: "failure" }),
  );
  const result = await cli("report", "overview", "--repo", "ME/other", "--repo", "me/App", "--json");
  assert.equal(result.code, 0);
  const report = JSON.parse(result.out) as ReturnType<typeof overviewReport>;
  assert.equal(report.range, "30d");
  assert.deepEqual(
    report.repositories.map(({ repo, ci, redWorkflows }) => [repo, ci, redWorkflows]),
    [
      ["me/other", "red", 2],
      ["me/App", "running", 0],
    ],
  );
  assert.equal(report.repositories[0]?.starChange, null);
  assert.equal(report.repositories[1]?.views, null);
});

test("the overview table shows the default-branch workflow count used by --sort red", async () => {
  seed(
    run(1, 2, { repoId: 2, conclusion: "failure" }),
    run(2, 1, { repoId: 2, workflowId: 11, conclusion: "timed_out" }),
    run(3, 1, { repoId: 2, status: "queued", conclusion: null }),
    run(4, 1, { headBranch: "topic", conclusion: "failure" }),
  );
  const result = await cli(
    "report",
    "overview",
    "--repo",
    "me/App",
    "--repo",
    "me/other",
    "--sort",
    "red",
    "--order",
    "desc",
  );
  assert.equal(result.code, 0);
  const [header, ...rows] = result.out
    .split("\n")
    .slice(1)
    .map((line) => line.split("\t"));
  assert.equal(header?.at(-1), "Red workflows");
  assert.deepEqual(
    rows.map((row) => [row[0], row.at(-1)]),
    [
      ["me/other", "2"],
      ["me/App", "0"],
    ],
  );
});

test("overview matches CI on tied run times and does not treat cancelled results as a success", async () => {
  seed(run(5, 2, { conclusion: "failure" }), run(6, 2), run(7, 2, { repoId: 2, conclusion: "cancelled" }));
  const result = await cli("report", "overview", "--csv");
  assert.equal(result.code, 0);
  assert.deepEqual(result.out.split("\n").slice(1), ["me/App,green,0,,,,,,,"]);
  const other = await cli("report", "overview", "--repo", "me/other");
  assert.match(other.out, /Issues \+ pull requests/);
  assert.match(other.out, /me\/other\tnone/);
});

test("overview counts each day's views once across workflows and uses the previous UTC day for star change", () => {
  seed();
  const store = new Store(db);
  const now = new Date("2026-03-01T04:30:00Z");
  try {
    store.upsertRepo({ ...repo, pushedAt: "2026-02-28T04:30:00Z" }, "current");
    for (const id of [1, 2]) {
      store.putRun(run(id, 1, { workflowId: id, createdAt: "2026-02-17T00:00:00Z" }));
    }
    const snapshot = (day: string, stars: number) =>
      store.putSnapshot(1, day, { stars, openIssues: 7, forks: 3, sizeKb: 50 });
    snapshot("2025-11-01", 10);
    snapshot("2026-02-15", 18);
    snapshot("2026-02-16", 15);
    snapshot("2026-03-01", 16);
    snapshot("2026-03-02", 99);
    store.putViews(1, [
      { day: "2026-02-15", count: 100, uniques: 10 },
      { day: "2026-02-16", count: 3, uniques: 2 },
      { day: "2026-03-01", count: 5, uniques: 2 },
      { day: "2026-03-02", count: 100, uniques: 10 },
    ]);
    const repos = store.listRepos().filter((row) => row.id === 1);
    const from = overviewStart("14d", now);
    assert.equal(from, "2026-02-16");
    const rows = overviewRows(store, [1], from, now);
    assert.equal(rows.length, 2);
    const result = overviewReport(rows, repos, "14d", now);
    assert.deepEqual(result.repositories, [
      {
        repo: "me/App",
        ci: "green",
        redWorkflows: 0,
        pushedAt: "2026-02-28T04:30:00Z",
        pushAgeSeconds: 86400,
        snapshotDay: "2026-03-01",
        issuesAndPullRequests: 7,
        stars: 16,
        starChange: -2,
        views: 8,
      },
    ]);
    const all = overviewReport(overviewRows(store, [1], null, now), repos, "all", now);
    assert.equal(all.from, null);
    assert.equal(all.repositories[0]?.starChange, 6);
    assert.equal(all.repositories[0]?.views, 108);
  } finally {
    store.close();
  }
});

test("overview keeps push order and elapsed seconds across fractions of a millisecond", () => {
  const now = new Date("2026-03-16T00:30:00.010Z");
  const repos = [
    ["z", "2026-03-16T00:29:00.0108Z"],
    ["a", "2026-03-16T00:29:00.0100000000Z"],
    ["b", "2026-03-16T01:29:00.01080+01:00"],
    ["future", "2026-03-16T00:30:00.0101Z"],
  ].map(([name, pushedAt], id) => ({
    ...repo,
    id,
    fullName: `me/${name}`,
    pushedAt: pushedAt!,
    tracked: true,
    gone: false,
  }));
  const rows = overviewReport([], repos, "all", now, "pushed", "desc").repositories;
  assert.deepEqual(
    rows.map((row) => [row.repo, row.pushAgeSeconds]),
    [
      ["me/b", 59],
      ["me/z", 59],
      ["me/a", 60],
      ["me/future", null],
    ],
  );
  assert.equal(rows[3]?.pushedAt, null);
});

test("overview keeps impossible push dates out of ages and last-push sorting", () => {
  const now = new Date("2025-03-01T04:30:00Z");
  const sample = (id: number, fullName: string, pushedAt: string | null) => ({
    ...repo,
    id,
    fullName,
    pushedAt,
    tracked: true,
    gone: false,
  });
  const offset = "2025-02-28T23:30:00-01:00";
  const leap = "2024-02-29T04:30:00Z";
  const repos = [
    sample(1, "me/invalid", "2025-02-29T04:00:00Z"),
    sample(2, "me/recent", offset),
    sample(3, "me/older", leap),
    sample(4, "me/absent", null),
    sample(5, "me/future", "2025-03-01T04:30:01Z"),
  ];

  const descending = overviewReport([], repos, "all", now, "pushed", "desc");
  assert.deepEqual(
    descending.repositories.map((row) => [row.repo, row.pushedAt, row.pushAgeSeconds]),
    [
      ["me/recent", offset, 4 * 3600],
      ["me/older", leap, 366 * 86400],
      ["me/absent", null, null],
      ["me/future", null, null],
      ["me/invalid", null, null],
    ],
  );
  const ascending = overviewReport([], repos, "all", now, "pushed", "asc");
  assert.deepEqual(
    ascending.repositories.map((row) => row.repo),
    ["me/older", "me/recent", "me/absent", "me/future", "me/invalid"],
  );
});

test("overview ignores impossible stored days for views and both star snapshots", () => {
  seed();
  const store = new Store(db);
  try {
    const now = new Date("2024-03-01T04:30:00Z");
    const repos = store.listRepos().filter((row) => row.id === 1);
    for (const [day, stars] of [
      ["2023-02-29", 90],
      ["2024-02-28", 10],
      ["2024-02-29", 12],
      ["2024-02-30", 99],
    ] as const) {
      store.putSnapshot(1, day, { stars, openIssues: 1, forks: 0, sizeKb: 10 });
      store.putViews(1, [{ day, count: stars, uniques: 1 }]);
    }

    const rows = overviewRows(store, [1], null, now);
    const overview = overviewReport(rows, repos, "all", now).repositories[0]!;
    const traffic = trafficReport(store.trafficRows([1], "", "2024-03-01"), repos, "all", now);
    assert.equal(overview.snapshotDay, "2024-02-29");
    assert.equal(overview.stars, 12);
    assert.equal(overview.starChange, 2);
    assert.equal(overview.views, 22);
    assert.equal(overview.views, traffic.totals.views);
  } finally {
    store.close();
  }
});

test("overview leaves gaps when a selected period contains only invalid days", () => {
  seed();
  const store = new Store(db);
  try {
    const now = new Date("2025-03-01T04:30:00Z");
    const repos = store.listRepos().filter((row) => row.id === 1);
    store.putSnapshot(1, "2025-02-29", { stars: 0, openIssues: 1, forks: 0, sizeKb: 10 });
    store.putViews(1, [{ day: "2025-02-29", count: 0, uniques: 0 }]);
    const rows = overviewRows(store, [1], overviewStart("14d", now), now);
    const overview = overviewReport(rows, repos, "14d", now).repositories[0]!;
    assert.equal(overview.snapshotDay, null);
    assert.equal(overview.stars, null);
    assert.equal(overview.views, null);
  } finally {
    store.close();
  }
});

test("overview preserves measured zeros without inventing a baseline or a push date", async () => {
  seed();
  const store = new Store(db);
  try {
    store.putSnapshot(1, "2025-04-03", { stars: 0, openIssues: 0, forks: 0, sizeKb: 1 });
    store.putViews(1, [{ day: "2025-04-03", count: 0, uniques: 0 }]);
  } finally {
    store.close();
  }
  const report = await cli("report", "overview", "--range", "all");
  assert.match(report.out, /me\/App\tnone\t-\t0\t0\t-\t0\t2025-04-03/);
});

test("overview rejects CI-only options before store creation and renders an empty selection", async () => {
  for (const option of ["--by=repo", "--no-fail"]) {
    assert.equal((await cli("report", "overview", option)).code, 2);
    assert.equal(existsSync(db), false);
  }
  assert.match((await cli("report", "overview")).out, /No repositories selected/);
  const absent = await cli("report", "overview", "--repo", "me/unknown");
  assert.equal(absent.code, 1);
  assert.equal(absent.out, "");
});

test("an impossible run date cannot clear a real default-branch failure in CI or overview", async () => {
  const failure = run(1, 1, { createdAt: "2024-02-29T23:30:00-01:00", conclusion: "failure" });
  seed(failure, run(2, 1, { createdAt: "2025-02-29T00:30:00+01:00" }));

  const ci = await cli("report", "ci", "--range=all", "--json");
  assert.equal(ci.code, 1);
  const report = JSON.parse(ci.out) as ReturnType<typeof ciReport>;
  assert.equal(report.groups[0]?.totals.completed, 1);
  assert.equal(report.red[0]?.since, failure.createdAt);
  assert.equal(report.red[0]?.url, failure.htmlUrl);

  const overview = await cli("report", "overview", "--csv");
  assert.equal(overview.code, 0);
  assert.match(overview.out, /me\/App,red,1,/);
});

test("a success without an explicit time zone cannot clear a failure in overview or CI", async () => {
  const failure = run(1, 1, { createdAt: "2025-03-01T04:00:00+01:00", conclusion: "failure" });
  seed(
    failure,
    run(2, 1, { createdAt: "2025-03-01T05:00:00" }),
    run(3, 1, { createdAt: "2025-03-01T06:00:00.500" }),
  );
  const ci = await cli("report", "ci", "--range=all", "--json");
  assert.equal(ci.code, 1);
  const report = JSON.parse(ci.out) as ReturnType<typeof ciReport>;
  assert.equal(report.groups[0]?.totals.completed, 1);
  assert.equal(report.red[0]?.latest, failure.createdAt);
  const overview = await cli("report", "overview", "--csv");
  assert.equal(overview.code, 0);
  assert.match(overview.out, /me\/App,red,1,/);
});

test("overview orders equivalent UTC timestamp formats by instant before id", async () => {
  seed(
    run(10, 2, { createdAt: "2025-02-01T04:00:00Z", conclusion: "failure" }),
    run(9, 2, { createdAt: "2025-02-01T04:00:00.500Z" }),
  );
  const report = await cli("report", "overview", "--csv");
  assert.match(report.out, /me\/App,green,0,/);
});

test("CI and overview order different runs by exact creation time before ID", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  store.upsertRepo(repo, "current");
  function add(id: number, workflowId: number, createdAt: string, conclusion: string | null) {
    store.putRun(
      run(id, 1, {
        workflowId,
        createdAt,
        runStartedAt: createdAt,
        updatedAt: createdAt,
        status: conclusion === null ? "in_progress" : "completed",
        conclusion,
      }),
    );
  }

  // Legacy input that crosses out of the four-digit UTC year range.
  add(7, 9, "0000-01-01T00:30:00+01:00", "failure");
  // The newer failure has a lower ID. Neither truncation nor rounding gives the right order.
  add(9, 10, "2026-12-20T08:04:00.0001Z", "success");
  add(8, 10, "2026-12-20T08:04:00.0009Z", "failure");
  add(12, 11, "2026-12-20T08:04:00.0002Z", "success");
  add(11, 11, "2026-12-20T07:04:00.0003-01:00", "failure");
  add(10, 11, "2026-12-20T08:04:00.0004Z", null);
  // Equal instants still use the higher ID, including across midnight.
  add(13, 12, "2026-12-20T00:00:00.1000Z", "failure");
  add(14, 12, "2026-12-19T23:00:00.1-01:00", "success");

  const now = new Date("2026-12-20T08:04:00.001Z");
  const report = ciReport(store.completedRuns([1]), store.listRepos(), "14d", "workflow", now);
  assert.deepEqual(
    report.red.map((row) => row.workflowId),
    [10, 11],
  );
  assert.equal(report.red[0]?.since, "2026-12-20T08:04:00.0009Z");
  const rows = overviewRows(store, [1], null, now);
  assert.equal(
    rows.some((row) => row.workflowId === 9),
    false,
  );
  assert.equal(rows.find((row) => row.workflowId === 10)?.lastConclusion, "failure");
  assert.equal(rows.find((row) => row.workflowId === 11)?.lastConclusion, "failure");
  assert.equal(rows.find((row) => row.workflowId === 11)?.latestStatus, "in_progress");
  assert.equal(rows.find((row) => row.workflowId === 12)?.lastConclusion, "success");
});

test("a success a fraction past the report clock cannot clear a failure exactly at the cutoff", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  store.upsertRepo(repo, "current");
  const now = new Date("2026-12-20T08:04:00.120Z");
  const failure = "2026-12-20T09:04:00.120000+01:00";
  const future = "2026-12-20T08:04:00.120001Z";
  store.putRun(
    run(1, 1, { createdAt: failure, runStartedAt: failure, updatedAt: failure, conclusion: "failure" }),
  );
  store.putRun(run(2, 1, { createdAt: future, runStartedAt: future, updatedAt: future }));
  const report = ciReport(store.completedRuns([1]), store.listRepos(), "14d", "workflow", now);
  assert.equal(report.red[0]?.latest, failure);
  assert.equal(report.groups[0]?.totals.completed, 1);
  assert.equal(overviewRows(store, [1], null, now)[0]?.lastConclusion, "failure");
});

test("CI does not combine a previous repository name with runs from a new collection", () => {
  seed(run(1, 3, { conclusion: "failure" }));
  const reader = new Store(db);
  const writer = new Store(db);
  try {
    const list = reader.listRepos.bind(reader);
    reader.listRepos = () => {
      const repos = list();
      writer.upsertRepo({ ...repo, fullName: "me/new" }, "later");
      writer.putRun(run(2, 1));
      return repos;
    };
    const out: string[] = [];
    const result = reportCommand(
      reader,
      { env: {}, out: (line) => out.push(line), err: (message) => assert.fail(message) },
      parseReport(["ci"], { json: true }),
    );
    assert.equal(result, 1);
    const report = JSON.parse(out.join("\n")) as ReturnType<typeof ciReport>;
    assert.equal(report.red[0]?.repo, "me/App");
    assert.equal(reader.counts().runs, 2);
  } finally {
    writer.close();
    reader.close();
  }
});

test("overview selects the repository name and branch from the same collection", () => {
  seed(run(1, 3, { conclusion: "failure" }));
  const reader = new Store(db);
  const writer = new Store(db);
  try {
    const list = reader.listRepos.bind(reader);
    reader.listRepos = () => {
      const repos = list();
      writer.upsertRepo({ ...repo, fullName: "me/new", defaultBranch: "next" }, "later");
      return repos;
    };
    const out: string[] = [];
    const result = reportCommand(
      reader,
      { env: {}, out: (line) => out.push(line), err: (message) => assert.fail(message) },
      parseReport(["overview"], { csv: true }),
    );
    assert.equal(result, 0);
    assert.match(out.join("\n"), /me\/App,red,1,/);
    assert.ok(list().some((row) => row.fullName === "me/new"));
  } finally {
    writer.close();
    reader.close();
  }
});

test("overview does not attribute star changes across a gap before the requested period", () => {
  seed();
  const store = new Store(db);
  try {
    const now = new Date("2026-03-01T04:30:00Z");
    const repos = store.listRepos().filter((row) => row.id === 1);
    const snapshot = { stars: 18, openIssues: 1, forks: 0, sizeKb: 10 };
    store.putSnapshot(1, "2026-02-14", { ...snapshot, stars: 10 });
    store.putSnapshot(1, "2026-03-01", snapshot);
    const rows = overviewRows(store, [1], overviewStart("14d", now), now);
    const report = overviewReport(rows, repos, "14d", now);
    assert.equal(report.repositories[0]?.stars, 18);
    assert.equal(report.repositories[0]?.starChange, null);
  } finally {
    store.close();
  }
});

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { main } from "../src/cli/main.js";
import { ciReport } from "../src/core/metrics/ci.js";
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
    store.markGone("current");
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

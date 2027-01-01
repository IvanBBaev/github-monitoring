import assert from "node:assert/strict";
import { test } from "node:test";
import { ciReport } from "../src/core/metrics/ci.js";
import type { RepoRow, RunInput } from "../src/core/store/store.js";

const now = new Date("2026-12-30T12:00:00Z");
const repo: RepoRow = {
  id: 1,
  fullName: "team/reader",
  defaultBranch: "main",
  tracked: true,
  gone: false,
  private: false,
  fork: false,
  archived: false,
  canPush: true,
  canAdmin: true,
  description: null,
  homepage: null,
  topics: [],
  pushedAt: null,
};
const second = { ...repo, id: 2, fullName: "team/writer", defaultBranch: "stable" };

function run(id: number, patch: Partial<RunInput> = {}): RunInput {
  return {
    id,
    repoId: 1,
    workflowId: 10,
    name: "check",
    headBranch: "main",
    headSha: "example",
    event: "push",
    status: "completed",
    conclusion: "success",
    runAttempt: 1,
    createdAt: "2026-12-29T10:00:00Z",
    runStartedAt: "2026-12-29T10:00:00Z",
    updatedAt: "2026-12-29T10:00:10Z",
    htmlUrl: `https://example.invalid/runs/${id}`,
    ...patch,
  };
}

test("no data, invalid timestamps, pending runs and unselected repositories give no observations", () => {
  const report = ciReport(
    [
      run(1, { status: "queued" }),
      run(2, { repoId: 2 }),
      run(3, { createdAt: "invalid" }),
      run(4, { createdAt: "2026-12-30T13:00:00Z" }),
    ],
    [repo],
    "30d",
    "workflow",
    now,
  );
  assert.deepEqual(report.groups, []);
  assert.deepEqual(report.red, []);
  assert.deepEqual(ciReport([], [repo], "all", "repo", now).groups, []);
});

test("CI groups and failing workflows use the same fallback for a blank run name", () => {
  for (const name of [null, "", " \t\u00a0", "Build package"]) {
    const failed = run(1, { name, conclusion: "failure" });
    const report = ciReport([failed], [repo], "14d", "workflow", now);
    const expected = name === "Build package" ? name : "Workflow #10";
    assert.equal(report.groups[0]?.label, `team/reader / ${expected} (10)`);
    assert.equal(report.red[0]?.workflow, expected);
    assert.equal(report.red[0]?.url, failed.htmlUrl);
  }
});

test("cancelled and skipped do not dilute success, and reruns count only on success", () => {
  const rows = [
    "success",
    "failure",
    "timed_out",
    "startup_failure",
    "cancelled",
    "skipped",
    "stale",
    null,
  ].map((conclusion, id) =>
    run(id, { conclusion, runAttempt: 2, event: id === 0 ? "pull_request" : "other-event" }),
  );
  const result = ciReport(rows, [repo], "14d", "repo", now).groups[0]!;
  assert.equal(result.totals.successRate, 0.25);
  assert.equal(result.totals.cancelled, 1);
  assert.equal(result.totals.other, 3);
  assert.equal(result.totals.flakyRate, 1 / 8);
  assert.equal(result.totals.durationMs, null);
  assert.deepEqual(result.totals.activity, {
    push: 0,
    pull_request: 1,
    schedule: 0,
    workflow_dispatch: 0,
    other: 7,
  });
  assert.equal(ciReport(rows.slice(4), [repo], "30d", "repo", now).groups[0]?.totals.successRate, null);
});

test("UTC intervals include the first day and leave missing buckets empty", () => {
  const rows = [run(1, { createdAt: "2026-11-30T23:59:59Z" }), run(2, { createdAt: "2026-12-01T00:00:00Z" })];
  const result = ciReport(rows, [repo], "30d", "repo", now).groups[0]!;
  assert.equal(result.totals.completed, 1);
  assert.equal(result.buckets.length, 30);
  assert.equal(result.buckets[0]?.stats?.success, 1);
  assert.equal(result.buckets.at(-1)?.stats, null);
});

test("ISO weeks start on Monday and long histories use calendar months", () => {
  const rows = [run(1, { createdAt: "2026-12-27T23:59:59Z" }), run(2, { createdAt: "2026-12-28T00:00:00Z" })];
  const result = ciReport(rows, [repo], "90d", "repo", now);
  assert.equal(result.bucket, "week");
  assert.deepEqual(
    result.groups[0]!.buckets.slice(-2).map((b) => [b.start, b.stats?.success]),
    [
      ["2026-12-21", 1],
      ["2026-12-28", 1],
    ],
  );
  const long = ciReport([...rows, run(3, { createdAt: "2025-11-30T23:59:59Z" })], [repo], "all", "repo", now);
  assert.equal(long.bucket, "month");
  assert.equal(long.groups[0]?.buckets.length, 14);
  assert.equal(long.groups[0]?.buckets[1]?.stats, null);
});

test("branch classes weight individual runs and workflow IDs are scoped to a repository", () => {
  const rows = [
    run(1),
    run(2),
    run(3),
    run(4, { repoId: 2, headBranch: "stable", conclusion: "failure" }),
    run(5, { headBranch: "topic" }),
  ];
  const result = ciReport(rows, [repo, second], "1y", "branch", now);
  assert.deepEqual(
    result.groups.map((g) => [g.label, g.totals.successRate]),
    [
      ["default", 0.75],
      ["other", 1],
    ],
  );
  const workflows = ciReport(rows, [repo, second], "30d", "workflow", now);
  assert.equal(workflows.groups.length, 2);
  assert.equal(workflows.red[0]?.repo, second.fullName);
});

test("rank workflows by flaky rate with deterministic names for tied rates", () => {
  const rows = [
    run(1, { name: "Build" }),
    run(2, { workflowId: 20, name: "Test", runAttempt: 2 }),
    run(3, { workflowId: 30, name: "Audit" }),
  ];
  const report = ciReport(rows, [repo], "30d", "workflow", now);
  assert.deepEqual(
    report.groups.map((group) => group.label),
    ["team/reader / Test (20)", "team/reader / Audit (30)", "team/reader / Build (10)"],
  );
});

test("the red streak uses the last success even before the chart starts", () => {
  const rows = [
    run(1, { createdAt: "2026-09-10T00:00:00Z", conclusion: "failure" }),
    run(2, { createdAt: "2026-09-11T00:00:00Z" }),
    run(3, { createdAt: "2026-09-12T00:00:00Z", conclusion: "timed_out" }),
    run(4, { createdAt: "2026-09-13T00:00:00Z", conclusion: "cancelled" }),
    run(5, { createdAt: "2026-09-14T00:00:00Z", conclusion: "startup_failure" }),
    run(6, { headBranch: "topic" }),
    run(7, { status: "in_progress" }),
  ];
  const result = ciReport([...rows].reverse(), [repo], "14d", "workflow", now);
  assert.equal(result.red.length, 1);
  assert.equal(result.red[0]?.since, rows[2]?.createdAt);
  assert.equal(result.red[0]?.latest, rows[4]?.createdAt);
  assert.equal(result.red[0]?.url, rows[4]?.htmlUrl);
  assert.deepEqual(ciReport([...rows, run(8)], [repo], "14d", "workflow", now).red, []);
});

test("percentiles need ten valid durations and ignore missing or negative intervals", () => {
  const rows = Array.from({ length: 10 }, (_, i) =>
    run(i, { updatedAt: new Date(Date.UTC(2026, 11, 29, 10, 0, i + 1)).toISOString() }),
  );
  rows.unshift(run(99, { runStartedAt: null }), run(100, { runStartedAt: "2026-12-30T00:00:00Z" }));
  const summary = (r: RunInput[]) => ciReport(r, [repo], "30d", "repo", now).groups[0]!.totals;
  assert.equal(summary(rows.slice(0, -1)).durationMs, null);
  assert.deepEqual(summary(rows).durationMs, { p25: 3250, median: 5500, p75: 7750, p95: 9550 });
});

test("duration percentiles round exact half milliseconds up in totals and daily buckets", () => {
  const start = Date.parse("2026-12-29T10:00:00Z");
  const rows = Array.from({ length: 10 }, (_, i) =>
    run(i, { updatedAt: new Date(start + i * 10).toISOString() }),
  );
  const group = ciReport(rows.reverse(), [repo], "14d", "workflow", now).groups[0]!;
  // Interpolation gives 22.5, 45, 67.5 and 85.5 ms.
  const expected = { p25: 23, median: 45, p75: 68, p95: 86 };
  assert.deepEqual(group.totals.durationMs, expected);
  assert.deepEqual(group.buckets.at(-2)?.stats?.durationMs, expected);
});

test("duration percentiles subtract fractional endpoints before rounding", () => {
  for (const [start, end, ms] of [
    ["0009", "0011", 0],
    ["0001", "0009", 1],
  ] as const) {
    const rows = Array.from({ length: 10 }, (_, i) =>
      run(i, {
        runStartedAt: `2026-12-29T11:00:00.${start}+01:00`,
        updatedAt: `2026-12-29T10:00:00.${end}Z`,
      }),
    );
    const group = ciReport(rows, [repo], "14d", "workflow", now).groups[0]!;
    const expected = { p25: ms, median: ms, p75: ms, p95: ms };
    assert.deepEqual(group.totals.durationMs, expected);
    assert.deepEqual(group.buckets.at(-2)?.stats?.durationMs, expected);
  }
});

test("fractional samples keep an exact half distinct from a median just below it", () => {
  // Five 0.2 ms samples and five at or just below 0.8 ms. Rounding
  // individual samples first would produce the same median in both cases.
  for (const [tail, median] of [
    ["0008", 1],
    ["0007999999999999999999999", 0],
  ] as const) {
    const rows = Array.from({ length: 10 }, (_, i) =>
      run(i, { updatedAt: `2026-12-29T10:00:00.${i % 2 ? tail : "0002"}Z` }),
    );
    const group = ciReport(rows, [repo], "14d", "workflow", now).groups[0]!;
    assert.deepEqual(group.totals.durationMs, { p25: 0, median, p75: 1, p95: 1 });
    assert.deepEqual(group.buckets.at(-2)?.stats?.durationMs, group.totals.durationMs);
  }
});

test("impossible interval dates leave the completed count intact but cannot unlock percentiles", () => {
  const rows = Array.from({ length: 9 }, (_, i) => run(i));
  rows.push(
    run(10, { runStartedAt: "2026-02-29T10:00:00Z" }),
    run(11, { runStartedAt: "2026-02-28T10:00:00Z", updatedAt: "2026-02-29T10:00:00Z" }),
  );
  const totals = ciReport(rows, [repo], "30d", "repo", now).groups[0]!.totals;
  assert.equal(totals.completed, 11);
  assert.equal(totals.durationMs, null);
});

test("sub-millisecond inversions do not provide the tenth duration sample", () => {
  const rows = Array.from({ length: 9 }, (_, i) => run(i));
  rows.push(
    run(10, { createdAt: "2026-12-29T10:00:00.0001Z" }),
    run(11, { runStartedAt: "2026-12-29T10:00:10.0001Z" }),
    run(12, { updatedAt: "2026-12-30T07:00:00.0001-05:00" }),
  );
  const summary = () => ciReport(rows, [repo], "30d", "workflow", now).groups[0]!.totals;
  assert.equal(summary().completed, 12);
  assert.equal(summary().durationMs, null);
  rows.push(
    run(13, { runStartedAt: "2026-12-29T10:00:00.0100000000Z", updatedAt: "2026-12-29T10:00:00.020Z" }),
  );
  assert.equal(summary().durationMs?.median, 10000);
});

test("duration samples fit between creation and the report clock, including offset retries", () => {
  const rows = Array.from({ length: 9 }, (_, i) => run(i));
  rows.push(
    run(10, { runStartedAt: "2026-12-29T11:59:59+02:00", conclusion: "failure" }),
    run(11, { updatedAt: "2026-12-30T07:00:00.001-05:00" }),
  );
  const report = () => ciReport(rows, [repo], "30d", "workflow", now).groups[0]!;
  const before = report();
  assert.equal(before.totals.completed, 11);
  assert.equal(before.totals.failure, 1);
  assert.equal(before.totals.durationMs, null);
  assert.equal(before.buckets.at(-2)?.stats?.durationMs, null);

  rows.push(
    run(12, {
      runAttempt: 2,
      runStartedAt: "2026-12-30T13:59:50+02:00",
      updatedAt: "2026-12-30T07:00:00-05:00",
    }),
  );
  const after = report();
  const expected = { p25: 10000, median: 10000, p75: 10000, p95: 10000 };
  assert.deepEqual(after.totals.durationMs, expected);
  assert.deepEqual(after.buckets.at(-2)?.stats?.durationMs, expected);
  assert.equal(after.totals.flaky, 1);
});

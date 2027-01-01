import assert from "node:assert/strict";
import { test } from "node:test";
import { trafficGaps, trafficReport } from "../src/core/metrics/traffic.js";
import type { TrafficRows } from "../src/core/store/store.js";

const now = new Date("2026-03-16T08:30:00Z");
const repos = [
  { id: 1, fullName: "me/app" },
  { id: 2, fullName: "org/lib" },
];
const empty: TrafficRows = { daily: [], paths: [], referrers: [], collections: [] };
const visit = (day: string, views: number, repoId = 1) => ({
  day,
  repoId,
  views,
  viewUniques: Math.min(1, views),
  clones: null,
  cloneUniques: null,
});
const source = (day: string, count: number, repoId = 1, referrer = "search") => ({
  day,
  repoId,
  referrer,
  count,
  uniques: 1,
});

test("the 14-day window includes today, respects the UTC boundary and keeps unknowns distinct from zero", () => {
  const daily = [
    visit("2026-03-02", 50),
    visit("2026-03-03", 0),
    visit("2026-03-10", 50, 3),
    visit("2026-03-16", 4),
    visit("2026-03-17", 50),
  ];
  const report = trafficReport({ ...empty, daily }, repos, "14d", now);
  assert.equal(report.from, "2026-03-03");
  assert.equal(report.through, "2026-03-16");
  assert.equal(report.todayPartial, true);
  assert.deepEqual(report.totals, { views: 4, clones: null });
  assert.equal(report.buckets.length, 14);
  assert.equal(report.buckets[0]?.views, 0);
  assert.equal(report.buckets[1]?.views, null);
  assert.equal(report.buckets.at(-1)?.views, 4);
});

test("views and clones add across repositories while unique counts stay separate for each day and repository", () => {
  const daily = [
    visit("2026-03-15", 2),
    visit("2026-03-16", 4),
    { ...visit("2026-03-16", 3, 2), clones: 5, cloneUniques: 2 },
  ];
  const report = trafficReport({ ...empty, daily }, repos, "30d", now);
  assert.equal(report.bucket, "day");
  assert.deepEqual(report.totals, { views: 9, clones: 5 });
  assert.deepEqual(report.buckets.at(-1), {
    start: "2026-03-16",
    views: 7,
    clones: 5,
    uniques: [
      { repo: "me/app", visitors: 1, cloners: null },
      { repo: "org/lib", visitors: 1, cloners: 2 },
    ],
  });
});

test("traffic gaps count completed UTC days separately, even inside partial weeks", () => {
  const daily = [
    visit("2026-03-16", 4),
    visit("2026-03-15", 0),
    { ...visit("2026-03-14", 1), clones: 0, cloneUniques: 0 },
    { ...visit("2026-03-12", 0), views: null, viewUniques: null, clones: 2, cloneUniques: 1 },
    visit("2026-03-15", 5, 3),
    visit("2026-02-29", 8),
    visit("2026-03-17", 4),
    visit("2025-11-15", 4),
  ];
  const report = trafficReport({ ...empty, daily }, repos, "90d", now);
  assert.deepEqual(trafficGaps(daily, repos, report), [
    { repo: "me/app", days: 89, viewDays: 2, cloneDays: 2 },
    { repo: "org/lib", days: 89, viewDays: 0, cloneDays: 0 },
  ]);
  assert.deepEqual(report.totals, { views: 5, clones: 2 });
});

test("a partial today alone does not trigger a coverage warning", () => {
  const daily = [{ ...visit("2026-03-15", 0), clones: 0, cloneUniques: 0 }, visit("2026-03-16", 4)];
  const selected = repos.slice(0, 1);
  const report = trafficReport({ ...empty, daily }, selected, "all", now);
  assert.deepEqual(trafficGaps(daily, selected, report), []);
  assert.deepEqual(trafficGaps([], repos, trafficReport(empty, repos, "all", now)), []);
});

test("weeks begin on Monday UTC and neither weekly nor yearly ranges sum daily uniques", () => {
  const daily = [visit("2026-03-09", 2), visit("2026-03-15", 5), visit("2026-03-16", 1)];
  for (const range of ["90d", "1y"] as const) {
    const report = trafficReport({ ...empty, daily }, repos, range, now);
    assert.equal(report.bucket, "week");
    assert.deepEqual(report.buckets.slice(-2), [
      { start: "2026-03-09", views: 7, clones: null, uniques: [] },
      { start: "2026-03-16", views: 1, clones: null, uniques: [] },
    ]);
  }
});

test("all starts at the first valid selected observation and uses calendar months beyond a year", () => {
  const daily = [
    visit("2023-02-29", 90),
    visit("2023-03-01", 88, 3),
    visit("2024-12-31", 1),
    visit("2025-01-01", 2),
    visit("2025-01-31", 3),
  ];
  const report = trafficReport({ ...empty, daily }, repos, "all", now);
  assert.equal(report.from, "2024-12-31");
  assert.equal(report.bucket, "month");
  assert.deepEqual(report.buckets.slice(0, 3), [
    { start: "2024-12-01", views: 1, clones: null, uniques: [] },
    { start: "2025-01-01", views: 5, clones: null, uniques: [] },
    { start: "2025-02-01", views: null, clones: null, uniques: [] },
  ]);
});

test("different repositories can have different latest snapshots and overlapping referrer windows never add up", () => {
  const referrers = [
    source("2026-03-12", 8),
    source("2026-03-15", 2),
    source("2026-03-13", 3, 2),
    source("2026-03-15", 6, 1, "other"),
    source("2026-03-02", 42),
    source("2026-03-16", 50, 3),
  ];
  const report = trafficReport({ ...empty, referrers }, repos, "14d", now);
  assert.deepEqual(
    report.referrers.map(({ repo, count }) => [repo, count]),
    [
      ["me/app", 6],
      ["org/lib", 3],
      ["me/app", 2],
    ],
  );
  assert.deepEqual(
    report.referrerTrend.filter((p) => p.repo === "me/app" && p.referrer === "search"),
    [
      { day: "2026-03-12", repo: "me/app", referrer: "search", count: 8 },
      { day: "2026-03-15", repo: "me/app", referrer: "search", count: 2 },
    ],
  );
  assert.equal(report.rollingDays, 14);
  assert.equal(report.topLimitPerRepo, 10);
});

test("a newer page snapshot supersedes older referrers and a later empty collection supersedes both", () => {
  const rows = {
    ...empty,
    referrers: [source("2026-03-12", 5)],
    paths: [{ repoId: 1, day: "2026-03-13", path: "/a", title: "A", count: 3, uniques: 1 }],
  };
  const legacy = trafficReport(rows, repos, "all", now);
  assert.equal(legacy.from, "2026-03-12");
  assert.deepEqual(legacy.referrers, []);
  assert.equal(legacy.pages[0]?.path, "/a");
  const collections = [{ repoId: 1, day: "2026-03-14" }];
  const current = trafficReport({ ...rows, collections }, repos, "all", now);
  assert.deepEqual(current.snapshotDays, [{ repo: "me/app", day: "2026-03-14" }]);
  assert.deepEqual(current.pages, []);
  assert.deepEqual(current.referrers, []);
  assert.equal(current.referrerTrend.length, 1);
  assert.deepEqual(current.pageTrend, [{ repo: "me/app", day: "2026-03-13", path: "/a", count: 3 }]);
});

test("page history keeps each rolling count by path without filling gaps or mixing repositories", () => {
  const page = { repoId: 1, title: "Current", path: "/a", day: "2026-03-16", count: 3, uniques: 1 };
  const paths = [
    page,
    { ...page, day: "2026-03-14", title: "Earlier", count: 10 },
    { ...page, day: "2026-03-15", repoId: 2, count: 7 },
    { ...page, day: "2026-03-02" },
    { ...page, day: "2026-03-17" },
    { ...page, repoId: 3 },
  ];
  const report = trafficReport({ ...empty, paths }, repos, "14d", now);
  assert.deepEqual(report.pageTrend, [
    { repo: "me/app", day: "2026-03-14", path: "/a", count: 10 },
    { repo: "org/lib", day: "2026-03-15", path: "/a", count: 7 },
    { repo: "me/app", day: "2026-03-16", path: "/a", count: 3 },
  ]);
  assert.deepEqual(
    report.pages.map((item) => item.count),
    [7, 3],
  );
  assert.equal(report.totals.views, null);
});

test("an empty selection has neither inferred counts nor ranked observations", () => {
  const report = trafficReport({ ...empty, daily: [visit("2026-03-01", 1)] }, [], "all", now);
  assert.deepEqual(report.totals, { views: null, clones: null });
  assert.deepEqual(report.buckets, [{ start: "2026-03-16", views: null, clones: null, uniques: [] }]);
  assert.deepEqual(report.snapshotDays, []);
});

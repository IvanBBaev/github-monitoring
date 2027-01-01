import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { parseReport, reportCommand } from "../src/cli/commands/report.js";
import { main } from "../src/cli/main.js";
import type { trafficReport } from "../src/core/metrics/traffic.js";
import { Store, type RepoInput } from "../src/core/store/store.js";

const directory = mkdtempSync(join(tmpdir(), "github-monitoring-traffic-"));
let db: string;
let counter = 0;
beforeEach(() => {
  db = join(directory, `report-${++counter}.db`);
});
after(() => rmSync(directory, { recursive: true, force: true }));

async function cli(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["report", "traffic", ...args], {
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
  defaultBranch: "main",
  canPush: true,
  canAdmin: false,
  description: null,
  homepage: null,
  topics: [],
  pushedAt: null,
};

const anchor = Date.now();
const day = (ago: number) => new Date(anchor - ago * 86_400_000).toISOString().slice(0, 10);

function seed() {
  const store = new Store(db);
  try {
    store.upsertRepo({ ...repo, id: 3, fullName: "me/gone" }, "past");
    store.upsertRepo(repo, "current");
    store.upsertRepo({ ...repo, id: 2, fullName: "me/other" }, "current");
    store.markGone([1, 2]);
    store.setTracked(["me/other"], false);
    store.putViews(1, [
      { day: day(20), count: 10, uniques: 4 },
      { day: day(1), count: 7, uniques: 2 },
      { day: day(-2), count: 99, uniques: 2 },
    ]);
    store.putClones(1, [{ day: day(2), count: 4, uniques: 3 }]);
    store.putViews(2, [{ day: day(1), count: 9, uniques: 4 }]);
    store.putViews(3, [{ day: day(1), count: 50, uniques: 7 }]);
    store.fillTrafficGaps(1, [day(3)]);
    store.putReferrers(1, day(2), [{ referrer: "old", count: 50, uniques: 10 }]);
    store.putReferrers(1, day(1), [{ referrer: "=source", count: 6, uniques: 1 }]);
    store.putPaths(1, day(1), [{ path: "/a", title: 'One, "two"\u001b[31m', count: 3, uniques: 2 }]);
    store.recordTrafficDay(1, day(1));
  } finally {
    store.close();
  }
}

test("stored dates are inclusive, duplicate ids do not duplicate observations and empty filters return nothing", () => {
  seed();
  const store = new Store(db);
  try {
    assert.deepEqual(store.trafficRows([], "", day(1)), {
      daily: [],
      referrers: [],
      paths: [],
      collections: [],
    });
    const rows = store.trafficRows([1, 1], day(2), day(1));
    assert.deepEqual(rows.daily, [
      { repoId: 1, day: day(2), views: null, viewUniques: null, clones: 4, cloneUniques: 3 },
      { repoId: 1, day: day(1), views: 7, viewUniques: 2, clones: null, cloneUniques: null },
    ]);
    assert.deepEqual(rows.collections, [{ repoId: 1, day: day(1) }]);
    assert.equal(rows.paths.length, 1);
    assert.equal(rows.referrers.length, 2);
    assert.deepEqual(store.trafficRows([1], "", day(2)).collections, []);
  } finally {
    store.close();
  }
});

test("traffic reads repository names and measurements from the same collection", () => {
  seed();
  const reader = new Store(db);
  const writer = new Store(db);
  try {
    const list = reader.listRepos.bind(reader);
    reader.listRepos = () => {
      const repos = list();
      writer.upsertRepo({ ...repo, fullName: "me/new" }, "later");
      writer.putViews(1, [{ day: day(1), count: 42, uniques: 4 }]);
      return repos;
    };
    const out: string[] = [];
    const result = reportCommand(
      reader,
      { env: {}, out: (line) => out.push(line), err: (message) => assert.fail(message) },
      parseReport(["traffic"], { json: true }),
    );
    assert.equal(result, 0);
    const report = JSON.parse(out.join("\n")) as ReturnType<typeof trafficReport>;
    assert.equal(report.totals.views, 7);
    assert.equal(reader.trafficRows([1], day(1), day(1)).daily[0]?.views, 42);
  } finally {
    writer.close();
    reader.close();
  }
});

test("offline JSON selects tracked repositories and the last 14 days by default", async () => {
  seed();
  const result = await cli("--json");
  assert.equal(result.code, 0);
  assert.equal(result.err, "");
  const report = JSON.parse(result.out) as ReturnType<typeof trafficReport>;
  assert.equal(report.range, "14d");
  assert.deepEqual(report.totals, { views: 7, clones: 4 });
  assert.equal(report.buckets.length, 14);
  assert.deepEqual(report.buckets.find((b) => b.start === day(3))?.uniques, [
    { repo: "me/App", visitors: 0, cloners: 0 },
  ]);
  assert.deepEqual(report.referrers, [
    { repo: "me/App", day: day(1), referrer: "=source", count: 6, uniques: 1 },
  ]);
  assert.equal(report.pages[0]?.title, 'One, "two"\u001b[31m');
  assert.deepEqual(
    report.referrerTrend.map((point) => point.count),
    [50, 6],
  );
  assert.deepEqual(report.pageTrend, [{ repo: "me/App", path: "/a", day: day(1), count: 3 }]);
});

test("explicit filters are case-insensitive, include untracked data once and reject gone or unknown names", async () => {
  seed();
  const result = await cli("--repo=me/app", "--repo=Me/OTHER", "--repo=me/other", "--range=all", "--json");
  assert.equal(result.code, 0);
  const report = JSON.parse(result.out) as ReturnType<typeof trafficReport>;
  assert.equal(report.from, day(20));
  assert.deepEqual(report.totals, { views: 26, clones: 4 });
  const missing = await cli("--repo=me/app", "--repo=me/gone", "--repo=me/missing");
  assert.equal(missing.code, 1);
  assert.equal(missing.out, "");
  assert.equal(missing.err, "Not found: me/gone\nNot found: me/missing");
});

test("CSV distinguishes measurements, gaps and rolling values and escapes spreadsheet labels", async () => {
  seed();
  const result = await cli("--csv");
  assert.equal(result.code, 0);
  const rows = result.out.split("\n");
  assert.ok(rows[0]!.startsWith("kind,range,bucket,start,repo,views,clones,visitors,cloners,"));
  assert.ok(rows[1]!.startsWith("total,14d,,,,7,4,"));
  assert.ok(rows.some((line) => line.startsWith(`bucket,14d,day,${day(3)},,0,0,`)));
  assert.ok(rows.some((line) => /^bucket,14d,day,[\d-]{10},+$/.test(line)));
  assert.ok(rows.some((line) => line.startsWith(`uniques,14d,day,${day(2)},me/App,,,,3,`)));
  assert.ok(rows.some((line) => line.startsWith("referrer,") && line.endsWith("'=source,,,6,1")));
  assert.ok(rows.some((line) => line.startsWith("page,") && line.includes('/a,"One, ""two""')));
  assert.equal(rows.filter((line) => line.startsWith("referrer-trend,")).length, 2);
  assert.ok(rows.includes(`page-trend,14d,,${day(1)},me/App,,,,,,/a,,3,`));
});

test("text states collection limits, shows sparklines and strips terminal controls", async () => {
  seed();
  const result = await cli();
  assert.equal(result.code, 0);
  assert.match(result.out, /Today is partial/);
  assert.match(result.out, /Total views: 7\tTotal clones: 4/);
  assert.match(result.out, /Views {2}[ ·▁-█]*█/);
  assert.match(result.out, /daily per repository and cannot be summed/);
  assert.match(result.out, /Top 10 .*rolling 14-day totals/);
  assert.ok(result.out.includes(`Latest snapshot: me/App ${day(1)}`));
  assert.ok(
    result.out.includes(`Snapshot\tRepository\tPath\tRolling 14-day count\n${day(1)}\tme/App\t/a\t3`),
  );
  assert.equal(result.out.includes("\u001b"), false);
  const weekly = await cli("--range=90d");
  assert.match(weekly.out, /week, UTC/);
  assert.doesNotMatch(weekly.out, /Day\tRepository\tUnique visitors/);
});

test("a renamed repository keeps its coverage and cannot hide another repository's gaps", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: anchor });
  const store = new Store(db);
  try {
    store.upsertRepo(repo, "initial");
    store.fillTrafficGaps(1, [day(2), day(1)]);
    store.upsertRepo({ ...repo, fullName: "me/renamed" }, "current");
    store.upsertRepo({ ...repo, id: 2, fullName: "me/other" }, "current");
    store.putViews(2, [{ day: day(1), count: 0, uniques: 0 }]);
    store.putClones(2, [{ day: day(0), count: 4, uniques: 2 }]);
  } finally {
    store.close();
  }
  const all = await cli("--range=all");
  assert.equal(all.code, 0, all.err);
  assert.match(all.out, /Total views: 0\tTotal clones: 4/);
  assert.match(all.out, /Incomplete coverage before today/);
  assert.match(all.out, /^me\/other\t1\/2\t0\/2$/m);
  assert.doesNotMatch(all.out, /^me\/renamed\t/m);
  const weekly = await cli("--range=90d");
  assert.equal(weekly.code, 0, weekly.err);
  assert.match(weekly.out, /^me\/renamed\t2\/89\t2\/89$/m);
  assert.match(weekly.out, /^me\/other\t1\/89\t0\/89$/m);
  const selected = await cli("--range=all", "--repo=me/renamed");
  assert.equal(selected.code, 0, selected.err);
  assert.doesNotMatch(selected.out, /Incomplete coverage/);
});

test("traffic trends distinguish missing buckets, measured zeros and small positive counts", async () => {
  const store = new Store(db);
  try {
    store.upsertRepo(repo, "current");
    store.fillTrafficGaps(1, [day(4)]);
    const counts = [
      { day: day(3), count: 1, uniques: 1 },
      { day: day(1), count: 100, uniques: 5 },
    ];
    store.putViews(1, counts);
    store.putClones(1, counts);
  } finally {
    store.close();
  }
  const result = await cli();
  assert.equal(result.code, 0);
  assert.match(result.out, /Traffic trends .*· means zero, blank means no data/);
  assert.match(result.out, /^Views +·▁ █/m);
  assert.match(result.out, /^Clones +·▁ █/m);
});

test("daily unique trends share the matching traffic scale and stay separate by repository", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: anchor });
  const store = new Store(db);
  try {
    store.upsertRepo(repo, "current");
    store.upsertRepo({ ...repo, id: 2, fullName: "me/other\nrepo" }, "current");
    store.putViews(1, [
      { day: day(3), count: 2, uniques: 1 },
      { day: day(1), count: 4, uniques: 2 },
    ]);
    store.putViews(2, [
      { day: day(3), count: 5, uniques: 5 },
      { day: day(2), count: 0, uniques: 0 },
    ]);
    store.putClones(1, [
      { day: day(3), count: 0, uniques: 0 },
      { day: day(1), count: 2, uniques: 1 },
      { day: day(0), count: 4, uniques: 4 },
    ]);
  } finally {
    store.close();
  }
  const table = await cli();
  assert.equal(table.code, 0, table.err);
  const lines = table.out.split("\n");
  const start = lines.indexOf("Daily unique visitors by repository (same scale as views, peak 7)");
  assert.ok(start >= 0);
  const gap = " ".repeat(10);
  assert.deepEqual(lines.slice(start + 1, start + 7), [
    `Views  ${gap}█·▅ `,
    `Unique ${gap}▂ ▃ \tme/App`,
    `Unique ${gap}▆·  \tme/other repo`,
    "Daily unique cloners by repository (same scale as clones, peak 4)",
    `Clones ${gap}· ▅█`,
    `Unique ${gap}· ▃█\tme/App`,
  ]);
  assert.equal(lines.filter((line) => line.endsWith("\tme/other repo")).length, 1);
  const weekly = await cli("--range=90d");
  assert.equal(weekly.code, 0, weekly.err);
  assert.doesNotMatch(weekly.out, /Daily unique/);
});

test("unique trends retain measured zeros and leave non-Unicode output alone", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: anchor });
  const store = new Store(db);
  try {
    store.upsertRepo(repo, "current");
    store.putViews(1, [{ day: day(1), count: 0, uniques: 0 }]);
  } finally {
    store.close();
  }
  const table = await cli();
  assert.equal(table.code, 0, table.err);
  assert.match(table.out, /Daily unique visitors .*peak 0\)\nViews +· \nUnique +· \tme\/App/);
  assert.doesNotMatch(table.out, /Daily unique cloners/);
  const lines: string[] = [];
  const code = await main(["report", "traffic"], {
    env: { GITHUB_MONITORING_DB: db, PATH: "", LANG: "C" },
    out: (line) => lines.push(line),
    err: (message) => assert.fail(message),
  });
  assert.equal(code, 0);
  assert.match(lines.join("\n"), /Day\tRepository\tUnique visitors\tUnique cloners/);
  assert.doesNotMatch(lines.join("\n"), /Daily unique|Traffic trends|·/);
});

test("ranking bars use each current table's peak and omit superseded snapshots", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: anchor });
  const store = new Store(db);
  try {
    store.upsertRepo(repo, "initial");
    store.upsertRepo({ ...repo, id: 2, fullName: "me/other" }, "initial");
    store.upsertRepo({ ...repo, id: 3, fullName: "me/empty" }, "initial");
    store.putPaths(1, day(2), [{ path: "/docs", title: "Old", count: 800, uniques: 4 }]);
    store.upsertRepo({ ...repo, fullName: "me/renamed" }, "current");
    store.putPaths(1, day(1), [{ path: "/docs", title: "New\tpage", count: 50, uniques: 2 }]);
    store.putReferrers(1, day(1), [{ referrer: "site", count: 0, uniques: 0 }]);
    store.putPaths(2, day(0), [
      { path: "/small", title: "Small", count: 1, uniques: 1 },
      { path: "/docs", title: "Other", count: 100, uniques: 3 },
    ]);
    store.putPaths(3, day(1), [{ path: "/past", title: "Past", count: 900, uniques: 5 }]);
    store.recordTrafficDay(3, day(0));
  } finally {
    store.close();
  }
  const table = await cli("--range=90d");
  assert.equal(table.code, 0, table.err);
  const lines = table.out.split("\n");
  const start = lines.indexOf("Count bar (peak 0)\tRepository\tReferrer\tCount\tUniques");
  assert.ok(start >= 0);
  assert.deepEqual(lines.slice(start + 1, start + 7), [
    `${"·".padEnd(16)}\tme/renamed\tsite\t0\t0`,
    "Count bar (peak 100)\tRepository\tPath\tTitle\tCount\tUniques",
    `${"█".repeat(16)}\tme/other\t/docs\tOther\t100\t3`,
    `${"█".repeat(8).padEnd(16)}\tme/renamed\t/docs\tNew page\t50\t2`,
    `${"█".padEnd(16)}\tme/other\t/small\tSmall\t1\t1`,
    "Snapshot\tRepository\tReferrer\tRolling 14-day count",
  ]);
  assert.ok(lines.includes(`${day(1)}\tme/empty\t/past\t900`));
});

test("daily ranking trends keep separate rolling counts even without daily traffic", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: anchor });
  const store = new Store(db);
  try {
    store.upsertRepo(repo, "current");
    store.upsertRepo({ ...repo, id: 2, fullName: "me/other" }, "current");
    store.putReferrers(1, day(3), [{ referrer: "site\tA", count: 4, uniques: 1 }]);
    store.putReferrers(1, day(2), [{ referrer: "site\tA", count: 2, uniques: 1 }]);
    store.putReferrers(1, day(0), [{ referrer: "site\tA", count: 0, uniques: 0 }]);
    store.putReferrers(2, day(1), [{ referrer: "site\tA", count: 9, uniques: 1 }]);
    store.putPaths(1, day(3), [{ path: "/docs", title: "First", count: 1, uniques: 1 }]);
    store.putPaths(1, day(1), [{ path: "/docs", title: "Updated", count: 4, uniques: 2 }]);
    store.putPaths(2, day(3), [{ path: "/docs", title: "Other", count: 0, uniques: 0 }]);
  } finally {
    store.close();
  }
  const table = await cli("--range=all");
  assert.equal(table.code, 0, table.err);
  assert.match(table.out, /No daily traffic/);
  assert.match(table.out, /Daily snapshots of rolling 14-day counts .*blank means no data/);
  const lines = table.out.split("\n");
  const header = lines.indexOf("Trend\tPeak\tRepository\tRanking\tSource");
  assert.ok(header >= 0);
  assert.deepEqual(lines.slice(header + 1), [
    "█▅ ·\t4\tme/App\tReferrer\tsite A",
    "  █ \t9\tme/other\tReferrer\tsite A",
    "▃ █ \t4\tme/App\tPath\t/docs",
    "·   \t0\tme/other\tPath\t/docs",
  ]);
  const weekly = await cli("--range=90d");
  assert.match(weekly.out, /Snapshot\tRepository\tPath\tRolling 14-day count/);
  assert.doesNotMatch(weekly.out, /Daily snapshots/);
});

test("ASCII traffic reports keep the exact snapshots without ranking trends", async () => {
  seed();
  const output: string[] = [];
  const code = await main(["report", "traffic"], {
    env: { GITHUB_MONITORING_DB: db, PATH: "", LANG: "C" },
    out: (line) => output.push(line),
    err: (message) => assert.fail(message),
  });
  assert.equal(code, 0);
  assert.ok(output.includes(`${day(1)}\tme/App\t/a\t3`));
  assert.ok(output.includes("Repository\tReferrer\tCount\tUniques"));
  assert.ok(output.includes("me/App\t=source\t6\t1"));
  assert.doesNotMatch(output.join("\n"), /Daily snapshots|Count bar|█|·/);
});

test("an empty store reports missing history without inventing traffic", async () => {
  const result = await cli("--range=all");
  assert.equal(result.code, 0);
  assert.match(result.out, /No daily traffic/);
  assert.match(result.out, /Total views: -\tTotal clones: -/);
  assert.doesNotMatch(result.out, /Daily snapshots|Count bar/);
});

test("CI-only flags, contradictory formats and invalid traffic ranges fail before opening a database", async () => {
  for (const flags of [
    ["--by=repo"],
    ["--no-fail"],
    ["--csv", "--json"],
    ["--range=3d"],
    ["--range=14d", "--range=all"],
    ["--repo=bad"],
    ["extra"],
  ]) {
    const result = await cli(...flags);
    assert.equal(result.code, 2, flags.join(" "));
    assert.equal(result.out, "");
    assert.match(result.err, /--help/);
    assert.equal(existsSync(db), false);
  }
});

test("traffic reads keep one snapshot when collection completes between queries", () => {
  seed();
  const reader = new Store(db);
  const writer = new Store(db);
  try {
    const query = reader.query.bind(reader);
    let collected = false;
    reader.query = (sql, ...args) => {
      const rows = query(sql, ...args);
      if (!collected) {
        collected = true;
        writer.transaction(() => {
          writer.putViews(1, [{ day: day(0), count: 8, uniques: 4 }]);
          writer.putReferrers(1, day(0), [{ referrer: "new", count: 8, uniques: 4 }]);
          writer.recordTrafficDay(1, day(0));
        });
      }
      return rows;
    };
    const previous = reader.trafficRows([1], day(1), day(0));
    assert.deepEqual(previous.collections, [{ repoId: 1, day: day(1) }]);
    assert.equal(previous.referrers.length, 1);
    const current = reader.transaction(() => reader.trafficRows([1], day(1), day(0)));
    assert.deepEqual(current.collections, [{ repoId: 1, day: day(0) }]);
    assert.equal(current.daily.length, 2);
    assert.equal(current.referrers.length, 2);
  } finally {
    writer.close();
    reader.close();
  }
});

test("a failed traffic read releases its savepoint", () => {
  const store = new Store(db);
  try {
    const query = store.query.bind(store);
    store.query = () => {
      throw new Error("interrupted");
    };
    assert.throws(() => store.trafficRows([1], "", day(0)), /interrupted/);
    store.query = query;
    store.transaction(() => store.recordTrafficDay(1, day(0)));
    assert.equal(store.trafficRows([1], "", day(0)).collections.length, 1);
  } finally {
    store.close();
  }
});

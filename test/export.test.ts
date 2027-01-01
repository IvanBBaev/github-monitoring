import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { exportCommand, parseExport } from "../src/cli/commands/export.js";
import { main } from "../src/cli/main.js";
import { Store, type RepoInput } from "../src/core/store/store.js";

const directory = mkdtempSync(join(tmpdir(), "ghmon-export-"));
let db: string;
let counter = 0;
beforeEach(() => {
  db = join(directory, `export-${++counter}.db`);
});
after(() => rmSync(directory, { recursive: true, force: true }));

async function cli(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["export", ...args], {
    env: { GITHUB_MONITORING_DB: db, PATH: "" },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const repo: RepoInput = {
  id: 1,
  fullName: "me/One",
  private: true,
  fork: false,
  archived: false,
  defaultBranch: "main",
  canPush: true,
  canAdmin: false,
  description: "Test",
  homepage: null,
  topics: ["test"],
  pushedAt: null,
};
const day = "2024-02-29";

function seed(created: Record<number, string> = {}) {
  const store = new Store(db);
  try {
    store.upsertRepo({ ...repo, id: 3, fullName: "me/gone" }, "2024-02-28");
    store.upsertRepo(repo, day);
    store.upsertRepo({ ...repo, id: 2, fullName: "me/two" }, day);
    store.markGone([1, 2]);
    store.setTracked(["me/two"], false);
    store.putSnapshot(1, day, { stars: 2, forks: 3, openIssues: 1, sizeKb: 10 });
    store.putViews(1, [
      { day, count: 0, uniques: 0 },
      { day: "2024-02-28", count: 20, uniques: 5 },
    ]);
    store.putViews(2, [{ day, count: 3, uniques: 1 }]);
    store.putViews(3, [{ day, count: 7, uniques: 3 }]);
    store.putReferrers(1, day, [{ referrer: " =SUM(A1)", count: 2, uniques: 1 }]);
    store.putPaths(1, day, [{ path: "/a", title: 'a, "b"\nc', count: 1, uniques: 1 }]);
    for (const id of new Set([3, 1, 2, ...Object.keys(created).map(Number)])) {
      store.putRun({
        id,
        repoId: 1,
        workflowId: 42,
        name: "test",
        headBranch: "main",
        headSha: "abc",
        event: "push",
        status: "queued",
        conclusion: null,
        runAttempt: 1,
        createdAt: created[id] ?? (id === 2 ? "2024-02-28T23:59:59Z" : "2024-02-29T00:00:00Z"),
        runStartedAt: null,
        updatedAt: "2024-03-01T10:00:00Z",
        htmlUrl: "https://example.test/run",
      });
    }
  } finally {
    store.close();
  }
}

test("export rejects internal tables, malformed days and conflicting options before opening a database", async () => {
  for (const args of [
    [],
    ["http_cache"],
    ["meta"],
    ["collections"],
    ["constructor"],
    ["repos", "other"],
    ["repos", "--repo", "owner"],
    ["repos", "--format", "xml"],
    ["repos", "--format", "json", "--csv"],
    ["repos", "--since", "2024-01-03", "--since", "2024-02-20"],
    ["repos", "--since", "2023-02-29"],
    ["repos", "--since", "2024-13-01"],
    ["repos", "--since", "2024-2-1"],
    ["repos", "--range", "30d"],
  ]) {
    const result = await cli(...args);
    assert.equal(result.code, 2, args.join(" "));
    assert.equal(result.out, "");
    assert.equal(existsSync(db), false);
  }
});

test("workflows export rejects date filters before opening the store", async () => {
  const result = await cli("workflows", "--since", day);
  assert.equal(result.code, 2);
  assert.match(result.err, /workflow_runs with --since/);
  assert.equal(existsSync(db), false);
});

test("workflows export lists current definitions even without runs and respects selection", async () => {
  seed();
  const store = new Store(db);
  const workflow = { name: "Build", path: ".github/workflows/build.yml", state: "active" };
  try {
    store.putWorkflows(1, [
      { ...workflow, id: 20 },
      { ...workflow, id: 10, name: "=Check", path: "check.yml", state: "disabled_manually" },
    ]);
    store.putWorkflows(2, [{ ...workflow, id: 30 }]);
    store.putWorkflows(3, [{ ...workflow, id: 40 }]);
  } finally {
    store.close();
  }
  const csv = await cli("workflows");
  assert.equal(csv.code, 0);
  assert.deepEqual(csv.out.split("\n"), [
    "id,repo_id,name,path,state",
    "10,1,'=Check,check.yml,disabled_manually",
    "20,1,Build,.github/workflows/build.yml,active",
  ]);
  const json = await cli("workflows", "--json", "--repo=ME/two");
  assert.equal(json.code, 0);
  assert.deepEqual(JSON.parse(json.out), [{ id: 30, repo_id: 2, ...workflow }]);
});

test("export keeps headers or an empty JSON array when nothing has been collected", async () => {
  assert.deepEqual(await cli("repo_snapshots"), {
    code: 0,
    err: "",
    out: "repo_id,day,stars,forks,open_issues,size_kb",
  });
  assert.equal((await cli("repos", "--json")).out, "[]");
});

test("default selection is tracked, explicit names are case insensitive and unknown names stop the export", async () => {
  seed();
  const values = JSON.parse((await cli("repos", "--json")).out) as { id: number; topics: string }[];
  assert.deepEqual(
    values.map((row) => row.id),
    [1],
  );
  assert.equal(values[0]?.topics, '["test"]');
  assert.equal((await cli("repos", "--since", "2024-03-01")).out.split("\n").length, 1);
  const two = await cli("traffic_daily", "--repo", "ME/two", "--repo", "me/TWO", "--csv");
  assert.deepEqual(two.out.split("\n").slice(1), ["2,2024-02-29,3,1,,"]);
  const gone = await cli("repos", "--repo", "me/one", "--repo", "me/gone");
  assert.equal(gone.code, 1);
  assert.equal(gone.out, "");
  assert.match(gone.err, /me\/gone/);
});

test("export keeps the selected repository name even if discovery renames it mid-read", () => {
  seed();
  const reader = new Store(db);
  const writer = new Store(db);
  try {
    const list = reader.listRepos.bind(reader);
    reader.listRepos = () => {
      const repos = list();
      writer.upsertRepo({ ...repo, fullName: "me/renamed" }, day);
      return repos;
    };
    const out: string[] = [];
    const result = exportCommand(
      reader,
      { env: {}, out: (line) => out.push(line), err: (message) => assert.fail(message) },
      parseExport(["repos"], { repo: ["me/one"], json: true }),
    );
    assert.equal(result, 0);
    const rows = JSON.parse(out.join("\n")) as { full_name: string }[];
    assert.deepEqual(
      rows.map((row) => row.full_name),
      ["me/One"],
    );
    assert.ok(list().some((row) => row.fullName === "me/renamed"));
  } finally {
    writer.close();
    reader.close();
  }
});

test("calendar filter includes its first day and preserves zeros and nulls", async () => {
  seed();
  const rows = await cli("traffic_daily", "--format", "json", "--since", day);
  assert.deepEqual(JSON.parse(rows.out), [
    { repo_id: 1, day, views: 0, view_uniques: 0, clones: null, clone_uniques: null },
  ]);
  const snapshots = await cli("repo_snapshots", "--since", day);
  assert.equal(snapshots.out.split("\n")[1], "1,2024-02-29,2,3,1,10");
});

test("a dated export excludes malformed snapshot days while a raw export keeps them", async () => {
  const days = [day, "2024-02-31", "2024-03-01", "2024-03-02T00:00:00Z", "bad"];
  const store = new Store(db);
  try {
    store.upsertRepo(repo, day);
    for (const date of days) {
      store.putSnapshot(1, date, { stars: 2, forks: 3, openIssues: 1, sizeKb: 10 });
      store.putViews(1, [{ day: date, count: 2, uniques: 1 }]);
      store.putReferrers(1, date, [{ referrer: "search", count: 2, uniques: 1 }]);
      store.putPaths(1, date, [{ path: "/a", title: "Test", count: 2, uniques: 1 }]);
    }
  } finally {
    store.close();
  }
  async function exportedDays(table: string, ...args: string[]) {
    const result = await cli(table, "--json", ...args);
    assert.equal(result.code, 0, result.err);
    const rows = JSON.parse(result.out) as { day: string }[];
    return rows.map((row) => row.day);
  }
  for (const table of ["repo_snapshots", "traffic_daily", "traffic_referrers", "traffic_paths"]) {
    assert.deepEqual(await exportedDays(table, "--since", day), [day, "2024-03-01"], table);
    assert.deepEqual(await exportedDays(table), days, table);
  }
});

test("CSV protects spreadsheet cells and quotes embedded newlines while JSON keeps original strings", async () => {
  seed();
  const source = await cli("traffic_referrers", "--format", "csv");
  assert.equal(source.out.split("\n")[1], "1,2024-02-29,' =SUM(A1),2,1");
  const referrers = JSON.parse((await cli("traffic_referrers", "--json")).out) as { referrer: string }[];
  assert.equal(referrers[0]?.referrer, " =SUM(A1)");
  assert.ok((await cli("traffic_paths")).out.endsWith('1,2024-02-29,/a,"a, ""b""\nc",1,1'));
});

test("repository exports filter discovery by UTC day and keep the original timestamps", async () => {
  const timestamps = [
    "2024-02-29T00:30:00+01:00",
    "2024-02-28T23:30:00-01:00",
    day,
    "2024-04-31T12:00:00Z",
    "bad",
    "2024-03-01T04:30:00.500Z",
    "2024-02-29T24:15:00Z",
    "2024-02-29T24:00:00+01:00",
    "2024-02-29T 24:15:00Z",
    "2024-02-29TT24:00:00+01:00",
    "2024-03-01T04:30:00",
    "2024-03-01T04:30:00.500",
    "2024-03-01T04:30Z",
    "2024-03-01 04:30:00Z",
    "2024-03-01T04:30:00 Z",
  ];
  const store = new Store(db);
  try {
    for (const [index, stamp] of timestamps.entries()) {
      store.upsertRepo({ ...repo, id: index + 1, fullName: `me/test-${index}` }, stamp);
    }
  } finally {
    store.close();
  }

  async function discoveryTimes(...args: string[]) {
    const result = await cli("repos", "--json", ...args);
    assert.equal(result.code, 0, result.err);
    return (JSON.parse(result.out) as { seen_at: string }[]).map((row) => row.seen_at);
  }
  assert.deepEqual(await discoveryTimes("--since", day), [timestamps[1], day, timestamps[5]]);
  assert.deepEqual(await discoveryTimes(), timestamps);
  const csv = await cli("repos", "--since", day, "--csv");
  assert.equal(csv.code, 0, csv.err);
  assert.deepEqual(
    csv.out
      .split("\n")
      .slice(1)
      .map((row) => row.split(",")[0]),
    ["2", "3", "6"],
  );
});

test("workflow exports filter and order by UTC instant while retaining the original timestamps", async () => {
  seed({
    1: "2024-02-29T00:30:00+01:00",
    2: "2024-02-28T23:30:00-01:00",
    3: "2024-02-29T00:15:00Z",
  });
  const result = await cli("workflow_runs", "--json", "--since", day);
  const rows = JSON.parse(result.out) as { id: number; created_at: string }[];
  assert.deepEqual(
    rows.map((row) => row.id),
    [3, 2],
  );
  assert.equal(rows[1]?.created_at, "2024-02-28T23:30:00-01:00");
  const all = JSON.parse((await cli("workflow_runs", "--json")).out) as { id: number }[];
  assert.deepEqual(
    all.map((row) => row.id),
    [1, 3, 2],
  );
});

test("workflow exports order fractions within a millisecond before breaking exact ties by id", async () => {
  const created = {
    1: "2024-02-29T00:00:00.0004Z",
    2: "2024-02-28T23:00:00.00001-01:00",
    3: "2024-02-29T02:00:00.000100+02:00",
    4: "2024-02-29T00:00:00.0001Z",
    5: day,
    6: "2024-02-29T00:00:00.000000Z",
  };
  seed(created);
  const expected = [5, 6, 2, 3, 4, 1];
  const json = await cli("workflow_runs", "--json");
  assert.equal(json.code, 0, json.err);
  const rows = JSON.parse(json.out) as { id: number; created_at: string }[];
  assert.deepEqual(
    rows.map((row) => row.id),
    expected,
  );
  assert.equal(rows[2]?.created_at, created[2]);
  const csv = await cli("workflow_runs", "--csv", "--since", day);
  assert.equal(csv.code, 0, csv.err);
  assert.deepEqual(
    csv.out
      .split("\n")
      .slice(1)
      .map((row) => Number(row.split(",")[0])),
    expected,
  );
});

test("hour 24 is excluded from workflow date filters and ranges but preserved in raw exports", async () => {
  seed({
    1: "2024-03-01T24:15:00Z",
    2: "2024-03-01T24:00:00+01:00",
    3: "2024-02-28T23:59:59.999-01:00",
    4: "2024-03-01T 24:15:00Z",
    5: "2024-03-01TT24:00:00+01:00",
  });
  const store = new Store(db);
  try {
    const counts = store.counts();
    assert.equal(counts.runs, 5);
    assert.equal(counts.firstRunDay, day);
    assert.equal(counts.lastRunDay, day);
  } finally {
    store.close();
  }
  const dated = await cli("workflow_runs", "--json", "--since", day);
  assert.deepEqual(
    (JSON.parse(dated.out) as { id: number }[]).map((row) => row.id),
    [3],
  );
  const raw = await cli("workflow_runs", "--json");
  assert.equal((JSON.parse(raw.out) as unknown[]).length, 5);
});

test("zone-less workflow times stay in the raw export but outside dated reports", async () => {
  seed({
    1: "2024-03-01T00:15:00",
    2: "2024-03-01T00:15:00.500+01:00",
    3: day,
  });
  const store = new Store(db);
  try {
    const counts = store.counts();
    assert.equal(counts.runs, 3);
    assert.equal(counts.lastRunDay, day);
  } finally {
    store.close();
  }
  const dated = await cli("workflow_runs", "--json", "--since", day);
  assert.deepEqual(
    (JSON.parse(dated.out) as { id: number }[]).map((row) => row.id),
    [3, 2],
  );
  const raw = await cli("workflow_runs", "--json");
  assert.equal((JSON.parse(raw.out) as unknown[]).length, 3);
});

test("the workflow date range for status uses UTC days across month boundaries", () => {
  seed({ 1: "2024-03-01T00:30:00+01:00", 2: "2024-02-28T23:30:00-01:00" });
  const store = new Store(db);
  try {
    const counts = store.counts();
    assert.equal(counts.firstRunDay, day);
    assert.equal(counts.lastRunDay, day);
  } finally {
    store.close();
  }
});

test("impossible run dates stay in raw exports and row counts but not UTC date ranges", async () => {
  seed({
    1: "2023-02-29T12:00:00Z",
    2: "2024-03-01T00:15:00+01:00",
    3: "2024-04-31T23:00:00Z",
  });
  const store = new Store(db);
  try {
    const counts = store.counts();
    assert.equal(counts.runs, 3);
    assert.equal(counts.firstRunDay, day);
    assert.equal(counts.lastRunDay, day);
  } finally {
    store.close();
  }
  const dated = await cli("workflow_runs", "--json", "--since", "2023-01-01");
  const rows = JSON.parse(dated.out) as { id: number }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.id, 2);
  const raw = await cli("workflow_runs", "--json");
  assert.equal((JSON.parse(raw.out) as unknown[]).length, 3);
});

test("runs use creation time, include in-flight attempts and sort ties by id", async () => {
  seed();
  const result = await cli("workflow_runs", "--json", "--since", day);
  const rows = JSON.parse(result.out) as { id: number; status: string; conclusion: string | null }[];
  assert.deepEqual(
    rows.map((row) => row.id),
    [1, 3],
  );
  assert.equal(rows[0]?.status, "queued");
  assert.equal(rows[0]?.conclusion, null);
});

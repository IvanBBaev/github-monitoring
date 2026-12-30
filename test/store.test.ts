import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { MIGRATIONS } from "../src/core/store/migrations.js";
import { Store, type RepoInput } from "../src/core/store/store.js";

const directory = mkdtempSync(join(tmpdir(), "github-monitoring-store-"));
after(() => rmSync(directory, { recursive: true, force: true }));

const repo: RepoInput = {
  id: 1,
  fullName: "me/App",
  private: false,
  fork: false,
  archived: false,
  defaultBranch: "main",
  canPush: true,
  canAdmin: true,
  description: null,
  homepage: null,
  topics: ["a", "b"],
  pushedAt: null,
};

test("a new file gets the current schema, and reopening it keeps the data", () => {
  const path = join(directory, "new.db");
  const first = new Store(path);
  assert.equal(first.version, MIGRATIONS.length);
  first.upsertRepo(repo, "t1");
  first.close();
  const second = new Store(path);
  assert.deepEqual(second.listRepos()[0]?.topics, ["a", "b"]);
  second.close();
});

test("the workflows migration preserves existing run history in a schema 1 store", () => {
  const path = join(directory, "schema-1.db");
  const db = new DatabaseSync(path);
  db.exec(MIGRATIONS[0]!);
  db.exec(`PRAGMA user_version = 1;
    INSERT INTO workflow_runs (id, repo_id, workflow_id, name, head_sha, event, status, run_attempt,
      created_at, updated_at, html_url)
    VALUES (45, 1, 21, 'Legacy', 'abc', 'push', 'completed', 1,
      '2026-12-01T00:00:00Z', '2026-12-01T00:01:00Z', 'https://example.test/45');`);
  db.close();
  const store = new Store(path);
  try {
    assert.equal(store.version, MIGRATIONS.length);
    assert.deepEqual(store.query("SELECT * FROM workflows"), []);
    assert.equal(store.completedRuns([1])[0]?.name, "Legacy");
  } finally {
    store.close();
  }
});

test("a store written by a newer version is refused", () => {
  const path = join(directory, "newer.db");
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
  db.close();
  assert.throws(() => new Store(path), /newer version/);
});

test("refreshing a repository never changes the user's choice to untrack it", () => {
  const store = new Store(":memory:");
  store.upsertRepo(repo, "t1");
  store.setTracked(["me/App"], false);
  store.upsertRepo({ ...repo, archived: true }, "t2");
  assert.equal(store.listRepos()[0]?.tracked, false);
  assert.equal(store.listRepos()[0]?.archived, true);
});

test("setTracked ignores case and returns the names it does not know", () => {
  const store = new Store(":memory:");
  store.upsertRepo(repo, "t1");
  assert.deepEqual(store.setTracked(["ME/app", "me/nope"], false), ["me/nope"]);
  assert.equal(store.listRepos()[0]?.tracked, false);
});

test("tracking a reused name preserves the original repository's choice when it returns", () => {
  const store = new Store(":memory:");
  try {
    store.trackNew = false;
    store.upsertRepo(repo, "first");
    store.upsertRepo({ ...repo, id: 2, fullName: "me/old" }, "first");
    const replacement = { ...repo, id: 3, fullName: "me/app" };
    store.upsertRepo(replacement, "second");
    store.markGone("second");

    assert.deepEqual(store.setTracked(["ME/APP", "Me/Old"], true), ["Me/Old"]);
    store.upsertRepo({ ...repo, fullName: "me/renamed" }, "third");
    store.upsertRepo(replacement, "third");
    store.markGone("third");
    const tracked = new Map(store.listRepos().map((row) => [row.id, row.tracked]));
    assert.equal(tracked.get(1), false);
    assert.equal(tracked.get(2), false);
    assert.equal(tracked.get(3), true);
  } finally {
    store.close();
  }
});

test("views and clones do not overwrite each other, and an uncollected value stays NULL", () => {
  const store = new Store(":memory:");
  store.putViews(1, [{ day: "2026-12-01", count: 5, uniques: 2 }]);
  const row = () => store.query("SELECT views, clones FROM traffic_daily")[0];
  assert.deepEqual({ ...row() }, { views: 5, clones: null });
  store.putClones(1, [{ day: "2026-12-01", count: 3, uniques: 1 }]);
  assert.deepEqual({ ...row() }, { views: 5, clones: 3 });
});

test("a failing transaction leaves no rows", () => {
  const store = new Store(":memory:");
  assert.throws(() =>
    store.transaction(() => {
      store.upsertRepo(repo, "t1");
      throw new Error("boom");
    }),
  );
  assert.equal(store.listRepos().length, 0);
});

test("cached responses survive the round trip and are pruned once unused", () => {
  const store = new Store(":memory:");
  const entry = { etag: '"1"', body: '{"name":"имé"}', next: undefined };
  store.putCached("u", entry);
  assert.deepEqual(store.getCached("u"), entry);
  assert.equal(store.pruneCache("2000-01-01"), 0);
  assert.equal(store.pruneCache("2999-01-01"), 1);
  assert.equal(store.getCached("u"), undefined);
});

test("status keeps raw row counts but ignores impossible traffic dates at both ends", () => {
  const store = new Store(":memory:");
  try {
    const put = (day: string) => store.putViews(1, [{ day, count: 3, uniques: 1 }]);
    put("2023-02-29");
    put("not-a-day");
    const invalid = store.counts();
    assert.equal(invalid.trafficDays, 2);
    assert.equal(invalid.firstTrafficDay, null);
    assert.equal(invalid.lastTrafficDay, null);
    put("2024-02-29");
    put("2024-03-01");
    put("2024-03-02T00:00:00Z");
    const mixed = store.counts();
    assert.equal(mixed.trafficDays, 5);
    assert.equal(mixed.firstTrafficDay, "2024-02-29");
    assert.equal(mixed.lastTrafficDay, "2024-03-01");
  } finally {
    store.close();
  }
});

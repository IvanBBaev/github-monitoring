import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Store } from "../src/core/store/store.js";
import { main } from "../src/cli/main.js";

async function repos(db: string, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["repos", ...args], {
    env: { GITHUB_MONITORING_DB: db },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out, err };
}

test("invalid repository commands leave the database directory untouched", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "repos-options-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const parent = join(dir, "missing");
  for (const args of [
    ["auto", "off", "extra"],
    ["auto", "maybe"],
    ["track", "me/App", "--all"],
    ["track", "app"],
    ["track", "me/app/extra"],
    ["untrack", "me/App", "me/..", "--json"],
    ["untrack"],
    ["--all"],
    ["rename"],
  ]) {
    const result = await repos(join(parent, "data.db"), ...args);
    assert.equal(result.code, 2);
    assert.deepEqual(result.out, []);
    assert.match(result.err[0]!, /--help/);
    assert.equal(existsSync(parent), false);
  }
});

test("tracking emits one JSON receipt for distinct case-insensitive targets and applies known names", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "repos-actions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, "data.db");
  const store = new Store(db);
  try {
    store.upsertRepo(
      {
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
      },
      "2026-03-10T00:00:00Z",
    );
    const invalid = await repos(db, "untrack", "me/App", "me/", "--json");
    assert.equal(invalid.code, 2);
    assert.deepEqual(invalid.out, []);
    assert.equal(store.listRepos()[0]!.tracked, true);
    const partial = await repos(db, "untrack", "ME/app", "me/App", "Me/Missing", "me/missing", "--json");
    assert.equal(partial.code, 1);
    assert.deepEqual(partial.err, ["Not found: Me/Missing"]);
    assert.equal(partial.out.length, 1);
    assert.deepEqual(JSON.parse(partial.out[0]!), {
      action: "untrack",
      names: ["ME/app", "Me/Missing"],
      missing: ["Me/Missing"],
    });
    assert.equal(store.listRepos()[0]!.tracked, false);
    assert.deepEqual((await repos(db, "track", "me/App", "ME/APP")).out, ["Tracking 1 repository."]);
    assert.equal(store.listRepos()[0]!.tracked, true);
    const all = await repos(db, "untrack", "--all", "--json");
    assert.equal(all.code, 0);
    assert.deepEqual(JSON.parse(all.out[0]!), { action: "untrack", names: "all", missing: [] });
    assert.equal(store.listRepos()[0]!.tracked, false);
  } finally {
    store.close();
  }
});

test("automatic tracking emits the new default as JSON", async () => {
  const result = await repos(":memory:", "auto", "off", "--json");
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.out[0]!), { action: "auto", trackNew: false });
});

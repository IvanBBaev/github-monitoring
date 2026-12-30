import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli/main.js";
import { Store } from "../src/core/store/store.js";

async function cli(db: string, ...args: string[]) {
  const out: string[] = [];
  const code = await main(["report", ...args], {
    env: { GITHUB_MONITORING_DB: db },
    out: (line) => out.push(line),
    err: () => {},
  });
  return { code, out: out.join("\n") };
}

test("overview orders numeric columns, ties and gaps identically across formats", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "overview-sort-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, "data.db");
  const store = new Store(db);
  try {
    const day = "2026-03-10";
    const rows = [
      ["zero", 0],
      ["tiny", 2],
      ["none", null],
      ["big", 10],
      ["also", 10],
    ] as const;
    for (const [index, [name, stars]] of rows.entries()) {
      const id = index + 1;
      store.upsertRepo(
        {
          id,
          fullName: "me/" + name,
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
        day + "T00:00:00Z",
      );
      if (stars !== null) store.putSnapshot(id, day, { stars, forks: 0, openIssues: 0, sizeKb: 0 });
    }
  } finally {
    store.close();
  }
  const args = ["overview", "--range", "all", "--sort", "stars", "--order", "desc"];
  const data = await cli(db, ...args, "--json");
  assert.equal(data.code, 0);
  const names = ["me/also", "me/big", "me/tiny", "me/zero", "me/none"];
  assert.deepEqual(
    (JSON.parse(data.out) as { repositories: { repo: string }[] }).repositories.map((row) => row.repo),
    names,
  );
  const csv = await cli(db, ...args, "--csv");
  assert.deepEqual(
    csv.out
      .split("\n")
      .slice(1)
      .map((row) => row.split(",")[0]),
    names,
  );
  const text = await cli(db, ...args);
  assert.deepEqual(
    text.out
      .split("\n")
      .slice(2)
      .map((row) => row.split("\t")[0]),
    names,
  );
  const asc = await cli(db, "overview", "--sort", "stars", "--csv");
  assert.deepEqual(
    asc.out
      .split("\n")
      .slice(1)
      .map((row) => row.split(",")[0]),
    ["me/zero", "me/tiny", "me/also", "me/big", "me/none"],
  );
});

test("invalid or misplaced overview flags leave the store untouched", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "overview-invalid-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, "absent.db");
  for (const args of [
    ["ci", "--sort", "stars"],
    ["traffic", "--order", "asc"],
    ["overview", "--sort", "other"],
    ["overview", "--order", "first"],
    ["overview", "--sort", "stars", "--sort", "repo"],
  ]) {
    assert.equal((await cli(db, ...args)).code, 2);
  }
  assert.equal(existsSync(db), false);
});

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { nodeSupported } from "../src/cli/commands/doctor.js";
import { main } from "../src/cli/main.js";
import { MIGRATIONS } from "../src/core/store/migrations.js";
import { Store } from "../src/core/store/store.js";

const directory = mkdtempSync(join(tmpdir(), "monitor-doctor-"));
after(() => rmSync(directory, { recursive: true, force: true }));

async function doctor(path: string, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["doctor", ...args], {
    env: { GITHUB_MONITORING_DB: path, PATH: "" },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("doctor follows the package runtime ranges including the early Node 23 gap", () => {
  for (const version of ["21.15.0", "22.12.0", "23.3.9"]) assert.equal(nodeSupported(version), false);
  for (const version of ["22.13.0", "23.4.0", "24.0.0"]) assert.equal(nodeSupported(version), true);
});

test("doctor reports a current schema without reading stored account data", async () => {
  const path = join(directory, "current.db");
  const store = new Store(path);
  store.setMeta("account_login", "synthetic-login");
  store.close();
  const result = await doctor("unused", "--db", path, "--json");
  assert.equal(result.code, 0);
  assert.equal(result.err, "");
  assert.doesNotMatch(result.out, /synthetic-login/);
  const n = MIGRATIONS.length;
  assert.deepEqual(JSON.parse(result.out), {
    offline: true,
    ok: true,
    node: { version: process.versions.node, fix: null },
    store: { path, schema: n, expected: n, fix: null },
  });
});

test("a missing store produces a fix without creating a directory or a database", async () => {
  const missing = join(directory, "absent");
  const path = join(missing, "missing.db");
  const result = await doctor(path);
  assert.equal(result.code, 1);
  assert.match(result.out, /Offline checks only/);
  assert.match(result.err, /Check --db/);
  assert.equal((await doctor(path, "--repo", "me/app")).code, 2);
  assert.equal((await doctor(path, "extra")).code, 2);
  assert.equal(existsSync(missing), false);
});

test("doctor does not create a missing store in an existing writable directory", async () => {
  const path = join(directory, "not-created.db");
  assert.equal(existsSync(directory), true);
  const result = await doctor(path, "--json");
  assert.equal(result.code, 1);
  assert.match(result.out, /"schema":\s*null/);
  assert.equal(existsSync(path), false);
});

test("an older store is diagnosed without migration", async () => {
  const path = join(directory, "older.db");
  const db = new DatabaseSync(path);
  db.exec(MIGRATIONS[0]!);
  db.exec("PRAGMA user_version = 1");
  db.close();
  const bytes = readFileSync(path);
  const result = await doctor(path);
  assert.equal(result.code, 1);
  assert.match(result.out, /schema 1,/);
  assert.match(result.err, /Back up/);
  assert.deepEqual(readFileSync(path), bytes);
});

test("doctor distinguishes a future schema, missing tables and uninitialized files", async () => {
  for (const [schema, reason] of [
    [MIGRATIONS.length + 1, /Update github-monitoring/],
    [MIGRATIONS.length, /Missing tables/],
    [1, /Missing tables/],
    [0, /initialized/],
  ] as const) {
    const path = join(directory, `foreign-${schema}.db`);
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version = ${schema}`);
    db.close();
    const result = await doctor(path, "--json");
    assert.equal(result.code, 1);
    assert.equal(result.err, "");
    assert.match(result.out, reason);
  }
});

test("a damaged store gives a local fix without dumping its contents", async () => {
  const path = join(directory, "broken.db");
  writeFileSync(path, "synthetic invalid file");
  const result = await doctor(path);
  assert.equal(result.code, 1);
  assert.match(result.err, /SQLite store/);
  assert.doesNotMatch(result.out + result.err, /synthetic invalid file/);
});

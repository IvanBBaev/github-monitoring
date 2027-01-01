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

test("doctor finds missing columns before accepting a store or recommending migration", async () => {
  for (const [version, table, field] of [
    [1, "collections", "finished_at"],
    [MIGRATIONS.length, "workflows", "state"],
    [MIGRATIONS.length, "traffic_daily", "clones"],
  ] as const) {
    const path = join(directory, `missing-${field}.db`);
    const db = new DatabaseSync(path);
    for (const sql of MIGRATIONS.slice(0, version)) db.exec(sql);
    db.exec(`PRAGMA user_version = ${version}`);
    db.exec(`ALTER TABLE ${table} RENAME COLUMN ${field} TO unrelated_field`);
    db.close();
    const bytes = readFileSync(path);
    const result = await doctor(path, "--json");
    assert.equal(result.code, 1);
    assert.equal(result.err, "");
    assert.ok(result.out.includes(`Missing column ${table}.${field}`));
    assert.doesNotMatch(result.out, /unrelated_field|run status to migrate/);
    assert.deepEqual(readFileSync(path), bytes);
  }
});

function copyWithoutKeys(db: DatabaseSync, table: string) {
  db.exec(`ALTER TABLE ${table} RENAME TO original`);
  db.exec(`CREATE TABLE ${table} AS SELECT * FROM original`);
  db.exec("DROP TABLE original");
}

test("doctor catches copied tables that lost a key for upserts or replacement lists", async () => {
  for (const [version, table, key] of [
    [1, "repo_snapshots", "repo_id, day"],
    [1, "traffic_referrers", "repo_id, day, referrer"],
    [MIGRATIONS.length, "traffic_paths", "repo_id, day, path"],
    [MIGRATIONS.length, "traffic_daily", "repo_id, day"],
    [MIGRATIONS.length, "workflows", "id"],
    [MIGRATIONS.length, "workflow_runs", "id"],
  ] as const) {
    const path = join(directory, `copied-${table}.db`);
    const db = new DatabaseSync(path);
    for (const sql of MIGRATIONS.slice(0, version)) db.exec(sql);
    db.exec(`PRAGMA user_version = ${version}`);
    copyWithoutKeys(db, table);
    db.exec(`CREATE UNIQUE INDEX partial_key ON ${table} (${key}) WHERE repo_id = 1`);
    db.exec(`CREATE INDEX ordinary_key ON ${table} (${key})`);
    db.exec(`CREATE UNIQUE INDEX wrong_key ON ${table} (repo_id)`);
    db.close();
    const bytes = readFileSync(path);
    const result = await doctor(path, "--json");
    assert.equal(result.code, 1);
    assert.ok(result.out.includes(`Missing unique key on ${table} (${key})`));
    assert.doesNotMatch(result.out, /partial_key|ordinary_key|wrong_key|run status to migrate/);
    assert.deepEqual(readFileSync(path), bytes);
  }
});

test("doctor identifies a lost workflow key without printing or modifying duplicate rows", async () => {
  const path = join(directory, "duplicate-workflows.db");
  new Store(path).close();
  const db = new DatabaseSync(path);
  copyWithoutKeys(db, "workflows");
  db.exec("INSERT INTO workflows VALUES (7, 1, 'synthetic-name', 'file.yml', 'active')");
  db.exec("INSERT INTO workflows SELECT * FROM workflows");
  db.close();
  const bytes = readFileSync(path);
  const result = await doctor(path);
  assert.equal(result.code, 1);
  assert.match(result.err, /Missing unique key on workflows \(id\)/);
  assert.doesNotMatch(result.out + result.err, /synthetic-name|file\.yml/);
  assert.deepEqual(readFileSync(path), bytes);
});

test("doctor accepts restored workflow and ranking keys in full unique indexes", async () => {
  const path = join(directory, "restored-lists.db");
  new Store(path).close();
  const db = new DatabaseSync(path);
  for (const [table, key] of [
    ["workflows", "id"],
    ["traffic_referrers", "referrer, repo_id, day"],
    ["traffic_paths", "day, path, repo_id"],
  ] as const) {
    copyWithoutKeys(db, table);
    db.exec(`CREATE UNIQUE INDEX restored_${table} ON ${table} (${key})`);
  }
  db.close();
  const bytes = readFileSync(path);
  const result = await doctor(path, "--json");
  assert.equal(result.code, 0, result.out);
  assert.equal((JSON.parse(result.out) as { ok: boolean }).ok, true);
  assert.deepEqual(readFileSync(path), bytes);
});

test("doctor checks that a restored collection ID still follows the inserted rowid", async () => {
  for (const [label, declaration, suffix, ok] of [
    ["copy", "INT UNIQUE", "", false],
    ["int-key", "INT PRIMARY KEY", "", false],
    ["desc", "INTEGER PRIMARY KEY DESC", "", false],
    ["without", "INTEGER PRIMARY KEY", " WITHOUT ROWID", false],
    ["alias", "INTEGER PRIMARY KEY", "", true],
  ] as const) {
    const path = join(directory, `journal-${label}.db`);
    const db = new DatabaseSync(path);
    for (const sql of MIGRATIONS) db.exec(sql);
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    db.exec("DROP TABLE collections");
    db.exec(`CREATE TABLE collections (
      id ${declaration}, started_at TEXT, finished_at TEXT, source TEXT, areas TEXT,
      requests INTEGER, not_modified INTEGER, rate_limited INTEGER, errors TEXT
    )${suffix}`);
    db.close();
    const bytes = readFileSync(path);
    const result = await doctor(path, "--json");
    assert.equal(result.code, ok ? 0 : 1, label);
    if (!ok) assert.match(result.out, /collections\.id must be an INTEGER PRIMARY KEY/);
    assert.deepEqual(readFileSync(path), bytes);
  }
});

test("doctor accepts an equivalent full unique index after a restore", async () => {
  const path = join(directory, "indexed.db");
  new Store(path).close();
  const db = new DatabaseSync(path);
  copyWithoutKeys(db, "traffic_daily");
  db.exec("CREATE UNIQUE INDEX restored_key ON traffic_daily (day, repo_id)");
  db.close();
  const result = await doctor(path);
  assert.equal(result.code, 0);
  assert.equal(result.err, "");
});

test("doctor reports extra mandatory columns that would stop collection without exposing their names", async () => {
  for (const [table, version] of [
    ["repos", 1],
    ["collections", MIGRATIONS.length],
  ] as const) {
    const path = join(directory, `required-${table}.db`);
    const db = new DatabaseSync(path);
    for (const sql of MIGRATIONS.slice(0, version)) db.exec(sql);
    db.exec(`PRAGMA user_version = ${version}`);
    db.exec(`ALTER TABLE ${table} ADD COLUMN private_label TEXT NOT NULL`);
    db.close();

    const bytes = readFileSync(path);
    const result = await doctor(path, "--json");
    assert.equal(result.code, 1);
    assert.ok(result.out.includes(`An extra required column in ${table}`));
    assert.doesNotMatch(result.out, /private_label|run status to migrate/);
    assert.deepEqual(readFileSync(path), bytes);
  }
});

test("doctor checks known fields left out of at least one collector insert", async () => {
  for (const [table, column, type] of [
    ["repos", "gone", "INTEGER"],
    ["traffic_daily", "views", "INTEGER"],
    ["traffic_daily", "clone_uniques", "INTEGER"],
    ["collections", "finished_at", "TEXT"],
  ] as const) {
    const path = join(directory, `omitted-${column}.db`);
    new Store(path).close();
    const db = new DatabaseSync(path);
    db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type} NOT NULL`);
    db.close();

    const bytes = readFileSync(path);
    const result = await doctor(path, "--json");
    assert.equal(result.code, 1);
    assert.ok(result.out.includes(`Required column ${table}.${column} has no default`));
    assert.deepEqual(readFileSync(path), bytes);
  }
});

test("extra columns do not make a compatible store fail inspection", async () => {
  const path = join(directory, "extra.db");
  new Store(path).close();
  const db = new DatabaseSync(path);
  db.exec("ALTER TABLE repos ADD COLUMN optional_field TEXT");
  db.exec("ALTER TABLE repos ADD COLUMN defaulted_field TEXT NOT NULL DEFAULT 'local'");
  db.close();
  const result = await doctor(path);
  assert.equal(result.code, 0);
  assert.equal(result.err, "");
  assert.doesNotMatch(result.out, /optional_field/);
});

test("a damaged store gives a local fix without dumping its contents", async () => {
  const path = join(directory, "broken.db");
  writeFileSync(path, "synthetic invalid file");
  const result = await doctor(path);
  assert.equal(result.code, 1);
  assert.match(result.err, /SQLite store/);
  assert.doesNotMatch(result.out + result.err, /synthetic invalid file/);
});

test("doctor recognizes a restored store with mixed-case table identifiers", async () => {
  const path = join(directory, "mixed-case.db");
  new Store(path).close();
  const db = new DatabaseSync(path);
  db.exec("ALTER TABLE traffic_daily RENAME TO temp_daily");
  db.exec("ALTER TABLE temp_daily RENAME TO Traffic_Daily");
  db.close();
  const bytes = readFileSync(path);
  const result = await doctor(path, "--json");
  assert.equal(result.code, 0);
  assert.equal(result.err, "");
  assert.equal((JSON.parse(result.out) as { ok: boolean }).ok, true);
  assert.deepEqual(readFileSync(path), bytes);
});

import { exportFields, exportTables } from "./export.js";
import { MIGRATIONS } from "./migrations.js";

// Upserts need a matching key. Replacing a whole list also relies on its key
// to reject duplicate entries before they can inflate the reports.
const requiredKeys = new Map<string, string[]>([
  ["meta", ["key"]],
  ["http_cache", ["url"]],
  ["repos", ["id"]],
  ["repo_snapshots", ["repo_id", "day"]],
  ["traffic_daily", ["repo_id", "day"]],
  ["traffic_referrers", ["repo_id", "day", "referrer"]],
  ["traffic_paths", ["repo_id", "day", "path"]],
  ["workflows", ["id"]],
  ["workflow_runs", ["id"]],
]);

// Even known fields may be absent from an INSERT. A repo starts with gone
// defaulted, views and clones arrive separately, and a collection starts
// before its result is known. The journal's rowid is checked separately.
const omittedOnInsert = new Set([
  "repos.gone",
  "traffic_daily.views",
  "traffic_daily.view_uniques",
  "traffic_daily.clones",
  "traffic_daily.clone_uniques",
  "collections.finished_at",
  "collections.requests",
  "collections.not_modified",
  "collections.rate_limited",
  "collections.errors",
]);

export interface StoreInspection {
  schema: number | null;
  expected: number;
  fix: string | null;
}

/** Inspect the file before any writable Store constructor can create or migrate it. */
export function inspectStore(path: string): StoreInspection {
  const expected = MIGRATIONS.length;
  let schema: number | null = null;
  try {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      // Pin the schema and table list to one snapshot during a concurrent migration.
      db.exec("BEGIN");
      schema = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      if (schema > expected) {
        return { schema, expected, fix: "Update github-monitoring to read this newer store." };
      }
      if (schema < 1) {
        return { schema, expected, fix: "Choose an initialized github-monitoring store with --db." };
      }
      // An unrelated database can have the same user_version. Check the catalog only.
      const tables = db.prepare("SELECT lower(name) AS name FROM sqlite_schema WHERE type = 'table'").all();
      const names = new Set(tables.map((row) => row["name"]));
      const required = new Map<string, string[]>([
        ["meta", ["key", "value"]],
        ["http_cache", ["url", "etag", "body", "next", "used_at"]],
        [
          "collections",
          "id started_at finished_at source areas requests not_modified rate_limited errors".split(" "),
        ],
      ]);
      for (const table of exportTables) {
        if (table !== "workflows" || schema >= 2) required.set(table, exportFields(table));
      }
      if ([...required.keys()].some((name) => !names.has(name))) {
        return { schema, expected, fix: "Missing tables. Check --db or restore a complete backup." };
      }
      // Check the columns of the declared schema before suggesting a migration.
      // SQLite matches ASCII identifiers case-insensitively. Report only known names.
      const columns = db.prepare(
        `SELECT lower(name) AS name, upper(type) AS type, pk, "notnull" AS required,
                dflt_value AS fallback FROM pragma_table_info(?)`,
      );
      const indexes = db.prepare(
        'SELECT name, origin FROM pragma_index_list(?) WHERE "unique" = 1 AND partial = 0',
      );
      const indexed = db.prepare("SELECT lower(name) AS name FROM pragma_index_info(?)");
      for (const [table, fields] of required) {
        const info = columns.all(table);
        const found = new Set(info.map((row) => row["name"]));
        const missing = fields.find((field) => !found.has(field));
        if (missing) {
          const fix = `Missing column ${table}.${missing}. Check --db or restore a complete backup.`;
          return { schema, expected, fix };
        }
        // The collector names the columns it writes. A restored table can have
        // every expected field and still reject inserts into that column list.
        for (const row of info) {
          if (!row["required"]) continue;
          const name = String(row["name"]);
          const known = fields.includes(name);
          if (known && !omittedOnInsert.has(`${table}.${name}`)) continue;
          const fallback = row["fallback"];
          if (typeof fallback === "string" && fallback.trim().toUpperCase() !== "NULL") continue;
          // SQLite supplies an omitted INTEGER PRIMARY KEY when it aliases rowid.
          const integerKey = row["type"] === "INTEGER" && row["pk"] === 1;
          if (integerKey && !indexes.all(table).some((i) => i["origin"] === "pk")) continue;
          const field = known ? `Required column ${table}.${name}` : `An extra required column in ${table}`;
          const fix = `${field} has no default. Restore a compatible backup.`;
          return { schema, expected, fix };
        }
        if (table === "collections") {
          // startCollection returns lastInsertRowid and finishCollection updates by id.
          // A separate primary key index (including WITHOUT ROWID) breaks that link.
          const id = info.find((row) => row["name"] === "id");
          const separate = indexes.all(table).some((index) => index["origin"] === "pk");
          if (id?.["type"] !== "INTEGER" || id["pk"] !== 1 || separate) {
            const fix = "collections.id must be an INTEGER PRIMARY KEY alias for rowid. Restore a backup.";
            return { schema, expected, fix };
          }
        }
        const key = requiredKeys.get(table);
        if (!key) continue;
        // An INTEGER PRIMARY KEY can alias the rowid and have no separate index.
        const matches = (cols: unknown[]) => cols.length === key.length && key.every((k) => cols.includes(k));
        const primary = info.flatMap((row) => (row["pk"] ? [row["name"]] : []));
        if (matches(primary)) continue;
        const unique = indexes.all(table).some((row) => {
          const index = row["name"];
          return typeof index === "string" && matches(indexed.all(index).map((item) => item["name"]));
        });
        if (!unique) {
          const fix = `Missing unique key on ${table} (${key.join(", ")}). Check --db or restore a backup.`;
          return { schema, expected, fix };
        }
      }
      if (schema < expected) {
        return { schema, expected, fix: "Back up the store, then run status to migrate it." };
      }
      return { schema, expected, fix: null };
    } finally {
      db.close();
    }
  } catch {
    return { schema, expected, fix: "Check --db, file permissions and whether the file is a SQLite store." };
  }
}

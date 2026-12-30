import { exportFields, exportTables } from "./export.js";
import { MIGRATIONS } from "./migrations.js";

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
      const columns = db.prepare("SELECT lower(name) AS name FROM pragma_table_info(?)");
      for (const [table, fields] of required) {
        const found = new Set(columns.all(table).map((row) => row["name"]));
        const missing = fields.find((field) => !found.has(field));
        if (missing) {
          const fix = `Missing column ${table}.${missing}. Check --db or restore a complete backup.`;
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

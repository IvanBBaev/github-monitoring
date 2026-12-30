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
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
      const names = new Set(tables.map((row) => row["name"]));
      const required = [
        "meta",
        "http_cache",
        "repos",
        "repo_snapshots",
        "traffic_daily",
        "traffic_referrers",
        "traffic_paths",
        "workflow_runs",
        "collections",
      ];
      if (schema >= 2) required.push("workflows");
      if (required.some((name) => !names.has(name))) {
        return { schema, expected, fix: "Missing tables. Check --db or restore a complete backup." };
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

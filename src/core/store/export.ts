import { runDaySql, runInstantSql, seenDaySql, type Store } from "./store.js";

// Keep the exported schema stable and internal collection data out of the result.
const tables = {
  repos: {
    columns:
      "id full_name private fork archived default_branch can_push can_admin description homepage topics pushed_at tracked gone seen_at",
    date: seenDaySql,
    order: "id",
  },
  repo_snapshots: {
    columns: "repo_id day stars forks open_issues size_kb",
    date: "day",
    order: "day, repo_id",
  },
  traffic_daily: {
    columns: "repo_id day views view_uniques clones clone_uniques",
    date: "day",
    order: "day, repo_id",
  },
  traffic_referrers: {
    columns: "repo_id day referrer count uniques",
    date: "day",
    order: "day, repo_id, referrer",
  },
  traffic_paths: {
    columns: "repo_id day path title count uniques",
    date: "day",
    order: "day, repo_id, path",
  },
  workflows: {
    columns: "id repo_id name path state",
    date: null,
    order: "repo_id, id",
  },
  workflow_runs: {
    columns:
      "id repo_id workflow_id name head_branch head_sha event status conclusion run_attempt created_at run_started_at updated_at html_url",
    date: runDaySql,
    order: `${runInstantSql}, repo_id, id`,
  },
};

export const exportTables = Object.keys(tables) as (keyof typeof tables)[];

export function exportFields(table: keyof typeof tables) {
  return tables[table].columns.split(" ");
}

export function exportRows(store: Store, table: keyof typeof tables, ids: number[], since: string) {
  const { date, order } = tables[table];
  if (since && date === null) throw new RangeError("The workflow list has no date column.");
  const fields = exportFields(table);
  const key = table === "repos" ? "id" : "repo_id";
  let filter = since ? `AND ${date} >= ?` : "";
  if (since && date === "day") {
    // Keep raw exports intact, but only compare calendar days in a dated export.
    filter += " AND length(day) = 10 AND day = date(day, '+0 days')";
  }
  const rows = store.query(
    `SELECT ${fields.join(", ")} FROM ${table}
     WHERE ${key} IN (SELECT value FROM json_each(?)) ${filter}
     ORDER BY ${order}`,
    JSON.stringify(ids),
    ...(since ? [since] : []),
  );
  return { fields, rows };
}

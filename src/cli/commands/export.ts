import { exportRows, exportTables } from "../../core/store/export.js";
import type { Store } from "../../core/store/store.js";
import { EXIT, UsageError, type Io } from "../io.js";
import { csvCell, repoNames, selectRepos } from "../report-options.js";

interface Options {
  format?: string[];
  since?: string[];
  repo?: string[];
  csv?: boolean;
  json?: boolean;
}

export function parseExport(args: string[], options: Options) {
  const table = exportTables.find((name) => name === args[0]);
  if (args.length !== 1 || !table)
    throw new UsageError(`Use: export <table>. Tables: ${exportTables.join(", ")}.`);
  const formats = [...(options.format ?? [])];
  if (options.csv) formats.push("csv");
  if (options.json) formats.push("json");
  const format = formats[0] ?? "csv";
  if (formats.length > 1 || (format !== "json" && format !== "csv")) {
    throw new UsageError("Choose one output format: --format csv, --format json, --csv or --json.");
  }
  if (table === "workflows" && options.since) {
    throw new UsageError("The current workflow list has no dates. Use export workflow_runs with --since.");
  }
  const since = options.since?.[0] ?? "";
  if (
    options.since &&
    (options.since.length !== 1 ||
      !/^\d{4}-\d{2}-\d{2}$/.test(since) ||
      !Number.isFinite(Date.parse(since)) ||
      new Date(since).toISOString().slice(0, 10) !== since)
  ) {
    throw new UsageError("Use --since once with a UTC day in YYYY-MM-DD format.");
  }
  return { table, since, names: repoNames(options.repo), format };
}

export function exportCommand(store: Store, io: Io, args: ReturnType<typeof parseExport>) {
  const selection = store.readSnapshot(() => {
    const repos = selectRepos(store, io, args.names);
    if (!repos) return undefined;
    const ids = repos.map((repo) => repo.id);
    return exportRows(store, args.table, ids, args.since);
  });
  if (!selection) return EXIT.problems;
  const { fields, rows } = selection;
  if (args.format === "json") io.out(JSON.stringify(rows));
  else {
    io.out(fields.join(","));
    for (const row of rows) {
      io.out(fields.map((column) => csvCell(row[column] as string | number | null)).join(","));
    }
  }
  return EXIT.ok;
}

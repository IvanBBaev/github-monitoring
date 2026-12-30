import { ciReport, type Stats } from "../../core/metrics/ci.js";
import type { Store } from "../../core/store/store.js";
import { EXIT, UsageError, type Io } from "../io.js";

type Report = ReturnType<typeof ciReport>;
type Group = Report["groups"][number];

interface Options {
  range?: string[];
  by?: string[];
  repo?: string[];
  csv?: boolean;
  json?: boolean;
  "no-fail"?: boolean;
}

/** Validate before opening or creating a store. Only --repo can have multiple values. */
export function parseReport(args: string[], options: Options) {
  if (args.length !== 1 || args[0] !== "ci") throw new UsageError("Use: report ci");
  if (options.csv && options.json) throw new UsageError("Choose either --csv or --json.");
  const range = choice("range", options.range, ["30d", "14d", "90d", "1y", "all"]);
  const by = choice("by", options.by, ["workflow", "repo", "branch"]);
  const names = new Set<string>();
  for (const name of options.repo ?? []) {
    if (!/^[a-z0-9][\w-]*\/(?!\.{1,2}$)[\w.-]+$/i.test(name)) {
      throw new UsageError("Use --repo owner/name.");
    }
    names.add(name.toLowerCase());
  }
  return { range, by, names, csv: options.csv, json: options.json, noFail: options["no-fail"] };
}

function choice<T extends string>(option: string, values: string[] | undefined, choices: [T, ...T[]]): T {
  if (!values) return choices[0];
  const match = choices.find((value) => value === values[0]);
  if (!match || values.length !== 1) {
    throw new UsageError(`Use --${option} once with one of: ${choices.join(", ")}.`);
  }
  return match;
}

export function reportCommand(store: Store, io: Io, args: ReturnType<typeof parseReport>): number {
  const { names, range, by } = args;
  const repos = store.listRepos().filter((repo) => {
    if (repo.gone) return false;
    return names.size ? names.has(repo.fullName.toLowerCase()) : repo.tracked;
  });
  if (names.size) {
    const found = new Set(repos.map((repo) => repo.fullName.toLowerCase()));
    const missing = [...names].filter((name) => !found.has(name));
    if (missing.length) {
      for (const name of missing) io.err(`Not found: ${name}`);
      return EXIT.problems;
    }
  }
  const runs = store.completedRuns(repos.map((repo) => repo.id));
  const report = ciReport(runs, repos, range, by, new Date());
  if (args.json) io.out(JSON.stringify(report, null, 2));
  else if (args.csv) writeCsv(io, report);
  else writeTable(io, report);
  return report.red.length && !args.noFail ? EXIT.problems : EXIT.ok;
}

// Repository and workflow labels come from outside the terminal.
function plain(text: string): string {
  return text.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, " ");
}

function trend(group: Group): string {
  return group.buckets
    .map(({ stats }) => {
      const rate = stats?.successRate;
      return rate == null ? " " : "▁▂▃▄▅▆▇█"[Math.round(rate * 7)];
    })
    .join("");
}

function percent(rate: number | null, count: number, total: number): string {
  if (rate === null) return "-";
  const value = `${(rate * 100).toFixed(1)}%`;
  return total < 5 ? `${value} (${count} of ${total})` : value;
}

function writeTable(io: Io, report: Report) {
  const utf8 = /utf-?8/i.test(io.env.LC_ALL || io.env.LC_CTYPE || io.env.LANG || "");
  io.out(`CI by ${report.by}, ${report.range} (${report.bucket}, UTC) from stored workflow runs`);
  if (!report.groups.length) io.out("No completed runs in this range.");
  else {
    const header =
      "Group\tCompleted\tSuccess\tFailure\tCancelled\tOther\tFlaky\tSuccess rate\tFlaky rate\tMedian ms\tP25 ms\tP75 ms\tP95 ms";
    io.out(header + (utf8 ? "\tSuccess trend" : ""));
  }
  for (const group of report.groups) {
    const s = group.totals;
    const columns = [
      plain(group.label),
      s.completed,
      s.success,
      s.failure,
      s.cancelled,
      s.other,
      s.flaky,
      percent(s.successRate, s.success, s.success + s.failure),
      percent(s.flakyRate, s.flaky, s.completed),
      s.durationMs?.median ?? "-",
      s.durationMs?.p25 ?? "-",
      s.durationMs?.p75 ?? "-",
      s.durationMs?.p95 ?? "-",
    ];
    if (utf8) columns.push(trend(group));
    io.out(columns.join("\t"));
  }
  io.out(`Red on default branches: ${report.red.length}`);
  for (const red of report.red) {
    io.out(plain(`${red.repo} / ${red.workflow} since ${red.since}, latest ${red.latest} ${red.url}`));
  }
}

function csvCell(value: string | number | null | undefined): string {
  if (typeof value !== "string") return String(value ?? "");
  // CSV quoting alone does not stop spreadsheets from evaluating formula-like names.
  const text = /^\s*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function writeCsv(io: Io, report: Report) {
  const columns = [
    "kind",
    "range",
    "by",
    "bucket",
    "group",
    "start",
    "completed",
    "success",
    "failure",
    "cancelled",
    "other",
    "flaky",
    "successRate",
    "flakyRate",
    "p25Ms",
    "medianMs",
    "p75Ms",
    "p95Ms",
    "activity",
    "repo",
    "workflow",
    "workflowId",
    "since",
    "latest",
    "url",
  ] as const;
  type Fields = Partial<Record<(typeof columns)[number], string | number | null>>;
  const row = (fields: Fields) => {
    const values: Fields = { range: report.range, by: report.by, bucket: report.bucket, ...fields };
    io.out(columns.map((key) => csvCell(values[key])).join(","));
  };
  io.out(columns.join(","));
  for (const group of report.groups) {
    const emit = (kind: string, start: string, stats: Stats | null) => {
      row({
        kind,
        group: group.label,
        start,
        completed: stats?.completed,
        success: stats?.success,
        failure: stats?.failure,
        cancelled: stats?.cancelled,
        other: stats?.other,
        flaky: stats?.flaky,
        successRate: stats?.successRate,
        flakyRate: stats?.flakyRate,
        p25Ms: stats?.durationMs?.p25,
        medianMs: stats?.durationMs?.median,
        p75Ms: stats?.durationMs?.p75,
        p95Ms: stats?.durationMs?.p95,
        activity: stats ? JSON.stringify(stats.activity) : "",
      });
    };
    emit("total", "", group.totals);
    for (const bucket of group.buckets) emit("bucket", bucket.start, bucket.stats);
  }
  for (const red of report.red) row({ kind: "red", ...red });
}

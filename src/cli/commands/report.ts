import { csvCell, repoNames, selectRepos } from "../report-options.js";
import { elapsedSeconds } from "../../core/collect/utc-day.js";
import { ciReport, type Stats } from "../../core/metrics/ci.js";
import { overviewColumns, overviewReport, overviewStart } from "../../core/metrics/overview.js";
import { overviewRows } from "../../core/store/overview.js";
import { reportWindow } from "../../core/metrics/range.js";
import { trafficGaps, trafficReport } from "../../core/metrics/traffic.js";
import type { Store } from "../../core/store/store.js";
import { EXIT, UsageError, plain, type Io } from "../io.js";

type Report = ReturnType<typeof ciReport>;
type Traffic = ReturnType<typeof trafficReport>;
type Group = Report["groups"][number];

interface Options {
  range?: string[];
  by?: string[];
  sort?: string[];
  order?: string[];
  repo?: string[];
  csv?: boolean;
  json?: boolean;
  "no-fail"?: boolean;
}

/** Validate before opening or creating a store. Only --repo can have multiple values. */
export function parseReport(args: string[], options: Options) {
  const kind = args[0];
  if (args.length !== 1 || (kind !== "ci" && kind !== "traffic" && kind !== "overview"))
    throw new UsageError("Use: report overview | ci | traffic");
  if (kind !== "ci" && (options.by || options["no-fail"])) {
    throw new UsageError("--by and --no-fail apply only to report ci.");
  }
  if (options.csv && options.json) throw new UsageError("Choose either --csv or --json.");
  const range = choice("range", options.range ?? [kind === "traffic" ? "14d" : "30d"], [
    "30d",
    "14d",
    "90d",
    "1y",
    "all",
  ]);
  const by = choice("by", options.by, ["workflow", "repo", "branch"]);
  if (kind !== "overview" && (options.sort || options.order)) {
    throw new UsageError("--sort and --order apply only to report overview.");
  }
  const sort = choice("sort", options.sort, [...overviewColumns]);
  const order = choice("order", options.order, ["asc", "desc"]);
  const names = repoNames(options.repo);
  return {
    kind,
    range,
    by,
    sort,
    order,
    names,
    csv: options.csv,
    json: options.json,
    noFail: options["no-fail"],
  };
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
  const now = new Date();
  const selection = store.readSnapshot(() => {
    const repos = selectRepos(store, io, names);
    if (!repos) return undefined;
    const ids = repos.map((repo) => repo.id);
    if (args.kind === "overview") {
      const rows = overviewRows(store, ids, overviewStart(range, now), now);
      return { kind: "overview" as const, repos, rows };
    }
    if (args.kind === "traffic") {
      const from = range === "all" ? "" : new Date(reportWindow(range, now).from).toISOString().slice(0, 10);
      const rows = store.trafficRows(ids, from, now.toISOString().slice(0, 10));
      return { kind: "traffic" as const, repos, rows };
    }
    return { kind: "ci" as const, repos, rows: store.completedRuns(ids) };
  });
  if (!selection) return EXIT.problems;
  if (selection.kind === "overview") {
    const report = overviewReport(selection.rows, selection.repos, range, now, args.sort, args.order);
    if (args.json) io.out(JSON.stringify(report, null, 2));
    else writeOverview(io, report, args.csv ?? false);
    return EXIT.ok;
  }
  if (selection.kind === "traffic") {
    const traffic = trafficReport(selection.rows, selection.repos, range, now);
    if (args.json) io.out(JSON.stringify(traffic, null, 2));
    else if (args.csv) writeTrafficCsv(io, traffic);
    else writeTraffic(io, traffic, trafficGaps(selection.rows.daily, selection.repos, traffic));
    return EXIT.ok;
  }
  const report = ciReport(selection.rows, selection.repos, range, by, now);
  if (args.json) io.out(JSON.stringify(report, null, 2));
  else if (args.csv) writeCsv(io, report);
  else writeTable(io, report, now);
  return report.red.length && !args.noFail ? EXIT.problems : EXIT.ok;
}

function rateTrend(group: Group, key: "successRate" | "flakyRate"): string {
  const rates = group.buckets.map(({ stats }) => stats?.[key] ?? null);
  return sparkline(rates, 1);
}

function percent(count: number, total: number): string {
  if (total === 0) return "-";
  // Scale the count before dividing. (23 / 80) * 100 falls just below 28.75.
  const tenths = Math.round((count * 1000) / total);
  const value = `${(tenths / 10).toFixed(1)}%`;
  return total < 5 ? `${value} (${count} of ${total})` : value;
}

function writeTable(io: Io, report: Report, now: Date) {
  const utf8 = /utf-?8/i.test(io.env.LC_ALL || io.env.LC_CTYPE || io.env.LANG || "");
  io.out(`CI by ${report.by}, ${report.range} (${report.bucket}, UTC) from stored workflow runs`);
  if (!report.groups.length) io.out("No completed runs in this range.");
  else {
    const header =
      "Group\tCompleted\tSuccess\tFailure\tCancelled\tOther\tFlaky\tSuccess rate\tFlaky rate\tMedian ms\tP25 ms\tP75 ms\tP95 ms";
    io.out(header + (utf8 ? "\tSuccess trend\tFlaky trend" : ""));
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
      percent(s.success, s.success + s.failure),
      percent(s.flaky, s.completed),
      s.durationMs?.median ?? "-",
      s.durationMs?.p25 ?? "-",
      s.durationMs?.p75 ?? "-",
      s.durationMs?.p95 ?? "-",
    ];
    if (utf8) columns.push(rateTrend(group, "successRate"), rateTrend(group, "flakyRate"));
    io.out(columns.join("\t"));
  }
  if (report.groups.length) writeActivity(io, report.groups, utf8);
  if (utf8 && report.groups.length) {
    writeOutcomeTrends(io, report.groups);
    writeDurationTrends(io, report.groups);
  }
  io.out(`Red on default branches: ${report.red.length}`);
  for (const red of report.red) {
    const age = elapsedTime(elapsedSeconds(red.since, now));
    const label = `${red.repo} / ${red.workflow} since ${red.since} (red for ${age})`;
    io.out(plain(`${label}, latest ${red.latest} ${red.url}`));
  }
}

const sparklineLegend = " (each row scaled separately, · means zero, blank means no data)";

function writeActivity(io: Io, groups: Group[], utf8: boolean) {
  io.out("Completed runs by event" + (utf8 ? sparklineLegend : ""));
  io.out("Group\tEvent\tRuns" + (utf8 ? "\tActivity trend" : ""));
  for (const group of groups) {
    for (const [event, count] of Object.entries(group.totals.activity)) {
      if (!count) continue;
      const columns = [plain(group.label), event, String(count)];
      if (utf8) {
        const values = group.buckets.map(({ stats }) => stats?.activity[event] ?? null);
        columns.push(sparkline(values));
      }
      io.out(columns.join("\t"));
    }
  }
}

function writeOutcomeTrends(io: Io, groups: Group[]) {
  io.out("Completed runs by outcome (one scale per group, · means zero, blank means no completed runs)");
  io.out("Group\tPeak completed\tOutcome\tOutcome trend");
  for (const group of groups) {
    const peak = group.buckets.reduce((max, { stats }) => Math.max(max, stats?.completed ?? 0), 0);
    for (const key of ["success", "failure", "cancelled", "other"] as const) {
      if (!group.totals[key]) continue;
      const values = group.buckets.map(({ stats }) => stats?.[key] ?? null);
      io.out([plain(group.label), peak, key, sparkline(values, peak)].join("\t"));
    }
  }
}

function writeDurationTrends(io: Io, groups: Group[]) {
  let heading = false;
  for (const group of groups) {
    const samples = group.buckets.map(({ stats }) => stats?.durationMs ?? null);
    if (!samples.some((sample) => sample !== null)) continue;
    if (!heading) {
      io.out("Run durations (one scale per group, · means 0 ms, blank means fewer than 10 valid intervals)");
      io.out("Group\tPeak P95 ms\tPercentile\tDuration trend");
      heading = true;
    }
    // Keep the distance between the median and the tail visible on the same scale.
    const peak = samples.reduce((max, sample) => Math.max(max, sample?.p95 ?? 0), 0);
    for (const key of ["p25", "median", "p75", "p95"] as const) {
      const label = key === "median" ? "Median" : key.toUpperCase();
      const values = samples.map((sample) => sample?.[key] ?? null);
      io.out([plain(group.label), peak, label, sparkline(values, peak)].join("\t"));
    }
  }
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

function sparkline(values: (number | null)[], scale?: number): string {
  const peak = scale ?? values.reduce<number>((max, value) => Math.max(max, value ?? 0), 1);
  return values
    .map((value) => {
      if (value === null) return " ";
      return value === 0 ? "·" : "▁▂▃▄▅▆▇█"[Math.round((7 * value) / peak)];
    })
    .join("");
}

function writeTrafficTrends(io: Io, report: Traffic) {
  const legend = report.bucket === "day" ? " (· means zero, blank means no data)" : sparklineLegend;
  io.out("Traffic trends" + legend);
  for (const [label, total, unique] of [
    ["Views  ", "views", "visitors"],
    ["Clones ", "clones", "cloners"],
  ] as const) {
    const counts = report.buckets.map((bucket) => bucket[total]);
    let peak = counts.reduce<number>((max, value) => Math.max(max, value ?? 0), 0);
    // Only daily buckets carry unique counts. Never add them across repositories.
    const series = new Map<string, (number | null)[]>();
    for (const [index, bucket] of report.buckets.entries()) {
      for (const item of bucket.uniques) {
        const value = item[unique];
        if (value === null) continue;
        const row = series.get(item.repo) ?? Array<number | null>(counts.length).fill(null);
        row[index] = value;
        series.set(item.repo, row);
        peak = Math.max(peak, value);
      }
    }
    if (series.size) io.out(`Daily unique ${unique} by repository (same scale as ${total}, peak ${peak})`);
    io.out(label + sparkline(counts, peak));
    // Keep every day's column aligned even when repository names differ in length.
    for (const [repo, row] of series) io.out(`Unique ${sparkline(row, peak)}\t${plain(repo)}`);
  }
}

function writeRankingTrends(io: Io, report: Traffic) {
  // Each snapshot is already a rolling total. A missing day may simply mean
  // the source fell out of the top ten. Never sum or carry a count forward.
  if (report.bucket !== "day" || !(report.referrerTrend.length || report.pageTrend.length)) return;
  const days = new Map(report.buckets.map(({ start }, index) => [start, index]));
  io.out(`Daily snapshots of rolling ${report.rollingDays}-day counts` + sparklineLegend);
  io.out("Trend\tPeak\tRepository\tRanking\tSource");
  for (const [kind, points] of [
    ["Referrer", report.referrerTrend],
    ["Path", report.pageTrend],
  ] as const) {
    const series = new Map<string, Map<string, (number | null)[]>>();
    for (const point of points) {
      const label = "path" in point ? point.path : point.referrer;
      const sources = series.get(point.repo) ?? new Map<string, (number | null)[]>();
      const row = sources.get(label) ?? Array<number | null>(days.size).fill(null);
      row[days.get(point.day)!] = point.count;
      sources.set(label, row);
      series.set(point.repo, sources);
    }
    for (const [repo, sources] of series) {
      for (const [label, row] of sources) {
        const peak = row.reduce<number>((max, value) => Math.max(max, value ?? 0), 0);
        io.out([sparkline(row, peak), peak, plain(repo), kind, plain(label)].join("\t"));
      }
    }
  }
}

function writeRanking(io: Io, rows: Traffic["referrers"] | Traffic["pages"], utf8: boolean) {
  const first = rows[0];
  if (!first) return;
  // The metric ranks current snapshots by count. Historical peaks belong only to the trends.
  const peak = first.count;
  const source = "path" in first ? "Path\tTitle" : "Referrer";
  const header = `Repository\t${source}\tCount\tUniques`;
  io.out(utf8 ? `Count bar (peak ${peak})\t${header}` : header);
  for (const row of rows) {
    const labels = "path" in row ? [row.path, row.title] : [row.referrer];
    const fields = [plain(row.repo), ...labels.map(plain), row.count, row.uniques];
    if (utf8) {
      const bar = row.count === 0 ? "·" : "█".repeat(Math.max(1, Math.round((row.count / peak) * 16)));
      fields.unshift(bar.padEnd(16));
    }
    io.out(fields.join("\t"));
  }
}

function writeTraffic(io: Io, report: Traffic, gaps: ReturnType<typeof trafficGaps>) {
  const utf8 = /utf-?8/i.test(io.env.LC_ALL || io.env.LC_CTYPE || io.env.LANG || "");
  io.out(`Traffic from stored GitHub data, ${report.from} to ${report.through} (${report.bucket}, UTC)`);
  io.out(
    "Today is partial. History starts up to 14 days before first collection. A dash means not collected.",
  );
  io.out(`Total views: ${report.totals.views ?? "-"}\tTotal clones: ${report.totals.clones ?? "-"}`);
  if (gaps.length) {
    io.out("Incomplete coverage before today. Totals include only recorded counts.");
    io.out("Repository\tDays with view counts\tDays with clone counts");
    for (const item of gaps) {
      io.out(`${plain(item.repo)}\t${item.viewDays}/${item.days}\t${item.cloneDays}/${item.days}`);
    }
  }
  if (report.totals.views === null && report.totals.clones === null)
    io.out("No daily traffic in this range.");
  else {
    io.out("Start\tViews\tClones");
    for (const point of report.buckets)
      io.out(`${point.start}\t${point.views ?? "-"}\t${point.clones ?? "-"}`);
    if (utf8) writeTrafficTrends(io, report);
    io.out("Unique visitors and cloners are daily per repository and cannot be summed.");
    if (report.bucket === "day") {
      io.out("Day\tRepository\tUnique visitors\tUnique cloners");
      for (const point of report.buckets) {
        for (const item of point.uniques) {
          io.out(`${point.start}\t${plain(item.repo)}\t${item.visitors ?? "-"}\t${item.cloners ?? "-"}`);
        }
      }
    }
  }
  io.out(
    `Top ${report.topLimitPerRepo} referrers and pages per repository, rolling ${report.rollingDays}-day totals at each snapshot.`,
  );
  for (const item of report.snapshotDays) io.out(`Latest snapshot: ${plain(item.repo)} ${item.day}`);
  writeRanking(io, report.referrers, utf8);
  writeRanking(io, report.pages, utf8);
  if (report.referrerTrend.length) io.out("Snapshot\tRepository\tReferrer\tRolling 14-day count");
  for (const point of report.referrerTrend) {
    io.out(`${point.day}\t${plain(point.repo)}\t${plain(point.referrer)}\t${point.count}`);
  }
  if (report.pageTrend.length) io.out("Snapshot\tRepository\tPath\tRolling 14-day count");
  for (const point of report.pageTrend) {
    io.out(`${point.day}\t${plain(point.repo)}\t${plain(point.path)}\t${point.count}`);
  }
  if (utf8) writeRankingTrends(io, report);
}

function writeTrafficCsv(io: Io, report: Traffic) {
  const columns = [
    "kind",
    "range",
    "bucket",
    "start",
    "repo",
    "views",
    "clones",
    "visitors",
    "cloners",
    "referrer",
    "path",
    "title",
    "count14d",
    "uniques14d",
  ] as const;
  type Fields = Partial<Record<(typeof columns)[number], string | number | null>>;
  const row = (fields: Fields) => {
    const values: Fields = { range: report.range, ...fields };
    io.out(columns.map((key) => csvCell(values[key])).join(","));
  };
  io.out(columns.join(","));
  row({ kind: "total", ...report.totals });
  for (const point of report.buckets) {
    row({
      kind: "bucket",
      bucket: report.bucket,
      start: point.start,
      views: point.views,
      clones: point.clones,
    });
    for (const item of point.uniques) row({ kind: "uniques", bucket: "day", start: point.start, ...item });
  }
  for (const item of report.snapshotDays) row({ kind: "snapshot", start: item.day, repo: item.repo });
  for (const item of report.referrers) {
    row({
      kind: "referrer",
      repo: item.repo,
      start: item.day,
      referrer: item.referrer,
      count14d: item.count,
      uniques14d: item.uniques,
    });
  }
  for (const item of report.pages) {
    row({
      kind: "page",
      repo: item.repo,
      start: item.day,
      path: item.path,
      title: item.title,
      count14d: item.count,
      uniques14d: item.uniques,
    });
  }
  for (const item of report.referrerTrend) {
    row({
      kind: "referrer-trend",
      repo: item.repo,
      start: item.day,
      referrer: item.referrer,
      count14d: item.count,
    });
  }
  for (const item of report.pageTrend) {
    row({
      kind: "page-trend",
      repo: item.repo,
      start: item.day,
      path: item.path,
      count14d: item.count,
    });
  }
}

function elapsedTime(seconds: number | null): string {
  if (seconds === null) return "-";
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function writeOverview(io: Io, report: ReturnType<typeof overviewReport>, csv: boolean) {
  if (csv) {
    const columns = [
      "repo",
      "ci",
      "redWorkflows",
      "pushedAt",
      "pushAgeSeconds",
      "snapshotDay",
      "issuesAndPullRequests",
      "stars",
      "starChange",
      "views",
    ] as const;
    io.out(columns.join(","));
    for (const repo of report.repositories) io.out(columns.map((key) => csvCell(repo[key])).join(","));
    return;
  }
  io.out(`Repository overview, ${report.from ?? "first collection"} to ${report.through} (UTC)`);
  if (!report.repositories.length) {
    io.out("No repositories selected.");
    return;
  }
  io.out("Repository\tCI\tLast push\tIssues + pull requests\tStars\tChange\tViews\tSnapshot\tRed workflows");
  for (const repo of report.repositories) {
    const delta = repo.starChange;
    io.out(
      [
        plain(repo.repo),
        repo.ci,
        elapsedTime(repo.pushAgeSeconds),
        repo.issuesAndPullRequests ?? "-",
        repo.stars ?? "-",
        delta === null ? "-" : delta > 0 ? `+${delta}` : delta,
        repo.views ?? "-",
        repo.snapshotDay ?? "-",
        repo.redWorkflows,
      ].join("\t"),
    );
  }
}

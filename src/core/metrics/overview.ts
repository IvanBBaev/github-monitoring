import { utcDay } from "../collect/utc-day.js";
import type { RepoRow } from "../store/store.js";
import type { OverviewRow } from "../store/overview.js";
import { isFailure } from "./ci.js";
import { reportWindow, type ReportRange } from "./range.js";

const running = new Set(["requested", "queued", "pending", "waiting", "in_progress"]);
const priority = { red: 0, running: 1, green: 2, none: 3 };
export const overviewColumns = [
  "ci",
  "repo",
  "red",
  "pushed",
  "issues",
  "stars",
  "change",
  "views",
  "snapshot",
] as const;
type OverviewColumn = (typeof overviewColumns)[number];
type Direction = "asc" | "desc";

export function overviewStart(range: ReportRange, now: Date) {
  return range === "all" ? null : new Date(reportWindow(range, now).from).toISOString().slice(0, 10);
}

export function overviewReport(
  rows: readonly OverviewRow[],
  repos: readonly RepoRow[],
  range: ReportRange,
  now: Date,
  sort: OverviewColumn = "ci",
  order: Direction = "asc",
) {
  const grouped = new Map<number, OverviewRow[]>();
  for (const row of rows) {
    const group = grouped.get(row.repoId) ?? [];
    group.push(row);
    grouped.set(row.repoId, group);
  }
  const repositories = repos.map((repo) => {
    const group = grouped.get(repo.id) ?? [];
    const latest = group[0];
    const stars = latest?.stars ?? null;
    const baseline = latest?.previousStars ?? null;
    const timestamp = repo.pushedAt ?? "";
    const pushed = utcDay(timestamp) === undefined ? NaN : Date.parse(timestamp);
    const age = now.getTime() - pushed;
    const red = group.filter((row) => isFailure(row.lastConclusion)).length;
    let ci: keyof typeof priority = "none";
    if (red) ci = "red";
    else if (group.some((row) => running.has(row.latestStatus ?? ""))) ci = "running";
    else if (group.some((row) => row.lastConclusion === "success")) ci = "green";
    return {
      repo: repo.fullName,
      ci,
      redWorkflows: red,
      pushedAt: Number.isFinite(age) && age >= 0 ? repo.pushedAt : null,
      pushAgeSeconds: Number.isFinite(age) && age >= 0 ? Math.floor(age / 1000) : null,
      snapshotDay: latest?.snapshotDay ?? null,
      issuesAndPullRequests: latest?.openIssues ?? null,
      stars,
      starChange: stars === null || baseline === null ? null : stars - baseline,
      views: latest?.views ?? null,
    };
  });
  type Row = (typeof repositories)[number];
  const column: Record<OverviewColumn, (row: Row) => string | number | null> = {
    ci: (row) => priority[row.ci],
    repo: (row) => row.repo,
    red: (row) => row.redWorkflows,
    pushed: (row) => (row.pushedAt === null ? null : Date.parse(row.pushedAt)),
    issues: (row) => row.issuesAndPullRequests,
    stars: (row) => row.stars,
    change: (row) => row.starChange,
    views: (row) => row.views,
    snapshot: (row) => row.snapshotDay,
  };
  const key = column[sort];
  repositories.sort((a, b) => {
    const left = key(a);
    const right = key(b);
    // Keep missing observations last and break ties by name in either direction.
    if (left === null && right !== null) return 1;
    if (right === null && left !== null) return -1;
    const comparison =
      typeof left === "number" && typeof right === "number"
        ? left - right
        : String(left).localeCompare(String(right), "en");
    return (order === "desc" ? -comparison : comparison) || a.repo.localeCompare(b.repo, "en");
  });
  return { range, from: overviewStart(range, now), through: now.toISOString().slice(0, 10), repositories };
}

import type { RepoRow, TrafficRows } from "../store/store.js";
import { next, reportWindow, startOf, type ReportRange } from "./range.js";

type Daily = TrafficRows["daily"][number];
type Repository = Pick<RepoRow, "id" | "fullName">;
const dayOf = (time: number) => new Date(time).toISOString().slice(0, 10);

function validDay(day: string, from: string, through: string) {
  if (day < from || day > through) return false;
  const time = Date.parse(day);
  return Number.isFinite(time) && dayOf(time) === day;
}

/** An aggregate can hide an unobserved repository or a gap within a week or month. */
export function trafficGaps(
  daily: readonly Daily[],
  repos: readonly Repository[],
  { from, through }: { from: string; through: string },
) {
  // Exclude today from both sides. A partial day is not a missed collection.
  const days = (Date.parse(through) - Date.parse(from)) / 86_400_000;
  const coverage = new Map(
    repos.map(({ id, fullName }) => [id, { repo: fullName, days, viewDays: 0, cloneDays: 0 }]),
  );
  // The store has one row per repository and UTC day. Each side can be missing independently.
  for (const row of daily) {
    const item = coverage.get(row.repoId);
    if (!item || row.day === through || !validDay(row.day, from, through)) continue;
    if (row.views !== null) item.viewDays++;
    if (row.clones !== null) item.cloneDays++;
  }
  return [...coverage.values()].filter((item) => item.viewDays < days || item.cloneDays < days);
}

function counts(rows: readonly Daily[]) {
  let views: number | null = null;
  let clones: number | null = null;
  for (const row of rows) {
    if (row.views !== null) views = (views ?? 0) + row.views;
    if (row.clones !== null) clones = (clones ?? 0) + row.clones;
  }
  return { views, clones };
}

/** GitHub reports unique counts per repository and day. Never sum them across either dimension. */
export function trafficReport(
  rows: TrafficRows,
  repos: readonly Repository[],
  range: ReportRange,
  now: Date,
) {
  const names = new Map(repos.map((repo) => [repo.id, repo.fullName]));
  const through = dayOf(now.getTime());
  const floor = range === "all" ? "" : dayOf(reportWindow(range, now).from);
  let earliest = through;
  const included = ({ repoId, day }: { repoId: number; day: string }) => {
    if (!names.has(repoId) || !validDay(day, floor, through)) return false;
    if (day < earliest) earliest = day;
    return true;
  };
  const daily = rows.daily.filter(included);
  const referrers = rows.referrers.filter(included);
  const paths = rows.paths.filter(included);
  const latest = new Map<number, string>();
  const note = ({ repoId, day }: { repoId: number; day: string }) => {
    if (day > (latest.get(repoId) ?? "")) latest.set(repoId, day);
  };
  // Older stores have no collection marker. Use the latest stored top-ten snapshot
  // in that case, never the date of the most recent visit inside the window.
  rows.collections.filter(included).forEach(note);
  referrers.forEach(note);
  paths.forEach(note);

  const { today, from, bucket } = reportWindow(range, now, Date.parse(earliest));
  const slots = new Map<number, Daily[]>();
  for (const row of daily) {
    const time = startOf(Date.parse(row.day), bucket);
    const items = slots.get(time) ?? [];
    items.push(row);
    slots.set(time, items);
  }
  const buckets = [];
  for (let time = startOf(from, bucket); time <= today; time = next(time, bucket)) {
    const items = slots.get(time) ?? [];
    const uniques =
      bucket === "day"
        ? items.map((item) => ({
            repo: names.get(item.repoId)!,
            visitors: item.viewUniques,
            cloners: item.cloneUniques,
          }))
        : [];
    buckets.push({ start: dayOf(time), ...counts(items), uniques });
  }

  const current = ({ repoId, day }: { repoId: number; day: string }) => day === latest.get(repoId);
  const ranked = (a: { count: number }, b: { count: number }) => b.count - a.count;
  return {
    range,
    from: dayOf(from),
    through,
    bucket,
    todayPartial: true,
    rollingDays: 14,
    topLimitPerRepo: 10,
    totals: counts(daily),
    buckets,
    snapshotDays: [...latest].map(([id, day]) => ({ repo: names.get(id)!, day })),
    referrers: referrers
      .filter(current)
      .sort(ranked)
      .map(({ repoId, ...source }) => ({
        repo: names.get(repoId)!,
        ...source,
      })),
    pages: paths
      .filter(current)
      .sort(ranked)
      .map(({ repoId, ...page }) => ({
        repo: names.get(repoId)!,
        ...page,
      })),
    // A missing source may have fallen out of the top ten. Never insert a zero or
    // add overlapping 14-day measurements together.
    referrerTrend: referrers
      .sort((a, b) => a.day.localeCompare(b.day))
      .map(({ repoId, day, referrer, count }) => ({ repo: names.get(repoId)!, day, referrer, count })),
    // A title can change between collections. Identify each page by repository and path.
    pageTrend: paths
      .sort((a, b) => a.day.localeCompare(b.day))
      .map(({ repoId, day, path, count }) => ({ repo: names.get(repoId)!, day, path, count })),
  };
}

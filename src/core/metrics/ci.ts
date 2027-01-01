import { compareInstants, instantMillis, utcDay } from "../collect/utc-day.js";
import type { RepoRow, RunInput } from "../store/store.js";
import { next, reportWindow, startOf, type ReportRange } from "./range.js";

export type CiRange = ReportRange;
export type CiGrouping = "workflow" | "repo" | "branch";
type Point = { run: RunInput; repo: RepoRow; timestamp: number };
const failures = new Set(["failure", "startup_failure", "timed_out"]);
export function isFailure(conclusion: string | null): boolean {
  return failures.has(conclusion ?? "");
}
const events = new Set(["push", "pull_request", "schedule", "workflow_dispatch"]);

// Date.parse alone silently rolls a non-leap February 29 into March.
function runTime(value: string): number {
  return utcDay(value) === undefined ? NaN : instantMillis(value);
}

// The timestamps have already been validated. Subtract their fractional
// tails as decimal digits so crossing a millisecond boundary does not add
// a full millisecond. Ordinary GitHub timestamps have no such tail.
function interval(whole: number, start: string, end: string) {
  const from = /\.\d{3}(\d+)/.exec(start)?.[1] ?? "";
  const to = /\.\d{3}(\d+)/.exec(end)?.[1] ?? "";
  let fraction = "";
  let borrow = 0;
  for (let i = Math.max(from.length, to.length) - 1; i >= 0; i--) {
    const digit = Number(to[i] ?? 0) - Number(from[i] ?? 0) - borrow;
    borrow = digit < 0 ? 1 : 0;
    fraction = String(digit + 10 * borrow) + fraction;
  }
  return { ms: whole - borrow, fraction };
}

function durations(rows: Point[], cutoff: number) {
  const samples: ReturnType<typeof interval>[] = [];
  for (const { run, timestamp } of rows) {
    if (!run.runStartedAt) continue;
    const start = runTime(run.runStartedAt);
    const end = runTime(run.updatedAt);
    // A retry can start long after creation, but the whole interval must
    // fit between the creation instant and the report clock.
    if (!(timestamp <= start && start <= end && end <= cutoff)) continue;
    if (timestamp === start && compareInstants(run.createdAt, run.runStartedAt) > 0) continue;
    if (start === end && compareInstants(run.runStartedAt, run.updatedAt) > 0) continue;
    if (end === cutoff && compareInstants(run.updatedAt, new Date(cutoff).toISOString()) > 0) continue;
    samples.push(interval(end - start, run.runStartedAt, run.updatedAt));
  }
  if (samples.length < 10) return null;
  samples.sort((a, b) => a.ms - b.ms || (a.fraction < b.fraction ? -1 : a.fraction > b.fraction ? 1 : 0));
  // Keep the rank in hundredths. At P95, 9 * 0.95 lands just below 8.55
  // and can round an exact half millisecond down.
  const quantile = (percent: number) => {
    const rank = (samples.length - 1) * percent;
    const left = samples[Math.floor(rank / 100)]!;
    const right = samples[Math.ceil(rank / 100)]!;
    const weight = rank % 100;
    // Carry whole hundredths from the weighted tails. Only that carry
    // can move the result across the half-millisecond rounding boundary.
    let carry = 0;
    for (let i = Math.max(left.fraction.length, right.fraction.length) - 1; i >= 0; i--) {
      const a = Number(left.fraction[i] ?? 0);
      const b = Number(right.fraction[i] ?? 0);
      carry = Math.floor(((100 - weight) * a + weight * b + carry) / 10);
    }
    const offset = BigInt(right.ms - left.ms) * BigInt(weight) + BigInt(carry);
    return left.ms + Number((offset + 50n) / 100n);
  };
  return { p25: quantile(25), median: quantile(50), p75: quantile(75), p95: quantile(95) };
}

function summarize(rows: Point[], cutoff: number) {
  let success = 0,
    failure = 0,
    cancelled = 0,
    flaky = 0;
  const activity: Record<string, number> = {
    push: 0,
    pull_request: 0,
    schedule: 0,
    workflow_dispatch: 0,
    other: 0,
  };
  for (const { run } of rows) {
    if (run.conclusion === "success") {
      success++;
      if (run.runAttempt > 1) flaky++;
    } else if (isFailure(run.conclusion)) failure++;
    else if (run.conclusion === "cancelled") cancelled++;
    const event = events.has(run.event) ? run.event : "other";
    activity[event] = activity[event]! + 1;
  }
  const completed = rows.length;
  return {
    completed,
    success,
    failure,
    cancelled,
    other: completed - success - failure - cancelled,
    flaky,
    successRate: success + failure ? success / (success + failure) : null,
    flakyRate: completed ? flaky / completed : null,
    durationMs: durations(rows, cutoff),
    activity,
  };
}

export type Stats = ReturnType<typeof summarize>;

function workflowKey({ run }: Point) {
  return `${run.repoId}/${run.workflowId}`;
}

function workflowName({ run }: Point) {
  return run.name?.trim() ? run.name : `Workflow #${run.workflowId}`;
}

function creationOrder(a: Point, b: Point) {
  // Only parse the timestamps again when the cached milliseconds tie.
  const delta = a.timestamp - b.timestamp;
  return delta || compareInstants(a.run.createdAt, b.run.createdAt) || a.run.id - b.run.id;
}

// An older failing run still matters when the selected chart range is empty.
// Compare completed runs in creation order, so retrying an older revision
// cannot override the result of a more recent run on the same branch.
function redWorkflows(points: Point[]) {
  const last = new Map<string, Point>();
  const firstFailure = new Map<string, string>();
  for (const point of points) {
    const { run, repo } = point;
    if (run.headBranch !== repo.defaultBranch) continue;
    const key = workflowKey(point);
    last.set(key, point);
    if (run.conclusion === "success") firstFailure.delete(key);
    else if (isFailure(run.conclusion) && !firstFailure.has(key)) firstFailure.set(key, run.createdAt);
  }
  return [...last.values()]
    .filter(({ run }) => isFailure(run.conclusion))
    .sort((a, b) => creationOrder(b, a))
    .map((point) => ({
      repo: point.repo.fullName,
      workflow: workflowName(point),
      workflowId: point.run.workflowId,
      since: firstFailure.get(workflowKey(point))!,
      latest: point.run.createdAt,
      url: point.run.htmlUrl,
    }));
}

export function ciReport(
  runs: readonly RunInput[],
  repos: readonly RepoRow[],
  range: CiRange,
  by: CiGrouping,
  now: Date,
) {
  const repoById = new Map(repos.map((repo) => [repo.id, repo]));
  const cutoff = now.getTime();
  const points: Point[] = [];
  for (const run of runs) {
    const repo = repoById.get(run.repoId);
    if (!repo || run.status !== "completed") continue;
    const timestamp = runTime(run.createdAt);
    if (!(Number.isFinite(timestamp) && timestamp <= cutoff)) continue;
    if (timestamp === cutoff && compareInstants(run.createdAt, now.toISOString()) > 0) continue;
    points.push({ run, repo, timestamp });
  }
  points.sort(creationOrder);
  const { from, today, bucket } = reportWindow(range, now, points[0]?.timestamp);
  const grouped = new Map<string, Point[]>();
  for (const point of points) {
    if (point.timestamp < from) continue;
    const { run, repo } = point;
    const key =
      by === "workflow"
        ? workflowKey(point)
        : by === "repo"
          ? repo.fullName
          : run.headBranch === repo.defaultBranch
            ? "default"
            : "other";
    const rows = grouped.get(key) ?? [];
    rows.push(point);
    grouped.set(key, rows);
  }
  const groups = [...grouped]
    .map(([key, rows]) => {
      const latest = rows[rows.length - 1]!;
      const label =
        by === "workflow"
          ? `${latest.repo.fullName} / ${workflowName(latest)} (${latest.run.workflowId})`
          : key;
      const slots = new Map<number, Point[]>();
      for (const row of rows) {
        const t = startOf(row.timestamp, bucket);
        const slot = slots.get(t) ?? [];
        slot.push(row);
        slots.set(t, slot);
      }
      const buckets: { start: string; stats: Stats | null }[] = [];
      for (let t = startOf(from, bucket); t <= today; t = next(t, bucket)) {
        const slot = slots.get(t);
        const stats = slot ? summarize(slot, cutoff) : null;
        buckets.push({ start: new Date(t).toISOString().slice(0, 10), stats });
      }
      return { label, totals: summarize(rows, cutoff), buckets };
    })
    .sort((a, b) => {
      if (by === "workflow") {
        const byRate = (b.totals.flakyRate ?? 0) - (a.totals.flakyRate ?? 0);
        if (byRate) return byRate;
      }
      return a.label.localeCompare(b.label, "en");
    });
  return { range, by, bucket, groups, red: redWorkflows(points) };
}

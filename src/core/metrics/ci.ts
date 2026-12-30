import type { RepoRow, RunInput } from "../store/store.js";

export type CiRange = "14d" | "30d" | "90d" | "1y" | "all";
export type CiGrouping = "workflow" | "repo" | "branch";
type Bucket = "day" | "week" | "month";
type Point = { run: RunInput; repo: RepoRow; timestamp: number };
const DAY = 86_400_000;
const failures = new Set(["failure", "startup_failure", "timed_out"]);
const events = new Set(["push", "pull_request", "schedule", "workflow_dispatch"]);

function startOf(timestamp: number, bucket: Bucket): number {
  const d = new Date(timestamp);
  if (bucket === "month") d.setUTCDate(1);
  if (bucket === "week") d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.setUTCHours(0, 0, 0, 0);
}

function next(timestamp: number, bucket: Bucket): number {
  if (bucket === "day") return timestamp + DAY;
  if (bucket === "week") return timestamp + 7 * DAY;
  const d = new Date(timestamp);
  return d.setUTCMonth(d.getUTCMonth() + 1);
}

function durations(rows: Point[]) {
  const ms: number[] = [];
  for (const { run } of rows) {
    if (!run.runStartedAt) continue;
    const elapsed = Date.parse(run.updatedAt) - Date.parse(run.runStartedAt);
    if (Number.isFinite(elapsed) && elapsed >= 0) ms.push(elapsed);
  }
  if (ms.length < 10) return null;
  ms.sort((a, b) => a - b);
  // Linear interpolation between neighboring ranks, including both endpoints.
  const quantile = (p: number) => {
    const index = (ms.length - 1) * p;
    const left = ms[Math.floor(index)]!;
    const right = ms[Math.ceil(index)]!;
    return Math.round(left + (right - left) * (index - Math.floor(index)));
  };
  return { p25: quantile(0.25), median: quantile(0.5), p75: quantile(0.75), p95: quantile(0.95) };
}

function summarize(rows: Point[]) {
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
    } else if (failures.has(run.conclusion ?? "")) failure++;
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
    durationMs: durations(rows),
    activity,
  };
}

export type Stats = ReturnType<typeof summarize>;

function workflowKey({ run }: Point) {
  return `${run.repoId}/${run.workflowId}`;
}

function workflowName({ run }: Point) {
  return run.name || `Workflow #${run.workflowId}`;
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
    else if (failures.has(run.conclusion ?? "") && !firstFailure.has(key))
      firstFailure.set(key, run.createdAt);
  }
  return [...last.values()]
    .filter(({ run }) => failures.has(run.conclusion ?? ""))
    .sort((a, b) => b.timestamp - a.timestamp || b.run.id - a.run.id)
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
  const today = startOf(cutoff, "day");
  const points: Point[] = [];
  for (const run of runs) {
    const repo = repoById.get(run.repoId);
    if (!repo || run.status !== "completed") continue;
    const timestamp = Date.parse(run.createdAt);
    if (Number.isFinite(timestamp) && timestamp <= cutoff) points.push({ run, repo, timestamp });
  }
  points.sort((a, b) => a.timestamp - b.timestamp || a.run.id - b.run.id);
  const from =
    range === "all"
      ? startOf(points[0]?.timestamp ?? today, "day")
      : today - { "14d": 13, "30d": 29, "90d": 89, "1y": 364 }[range] * DAY;
  const days = (today - from) / DAY + 1;
  const bucket: Bucket = days <= 30 ? "day" : days <= 365 ? "week" : "month";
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
        buckets.push({ start: new Date(t).toISOString().slice(0, 10), stats: slot ? summarize(slot) : null });
      }
      return { label, totals: summarize(rows), buckets };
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

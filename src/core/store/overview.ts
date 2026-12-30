import { runDaySql, type Store } from "./store.js";

export interface OverviewRow {
  repoId: number;
  workflowId: number | null;
  latestStatus: string | null;
  lastConclusion: string | null;
  snapshotDay: string | null;
  stars: number | null;
  previousStars: number | null;
  openIssues: number | null;
  views: number | null;
}

/** One read snapshot. Keep only the latest state of each default-branch workflow. */
export function overviewRows(store: Store, ids: number[], from: string | null, now: Date) {
  if (!ids.length) return [];
  const today = now.toISOString().slice(0, 10);
  return store.query(
    `WITH selected AS (
       SELECT id, default_branch FROM repos WHERE id IN (SELECT value FROM json_each(?))
     ), runs AS (
       SELECT r.repo_id, workflow_id, status, conclusion,
         ROW_NUMBER() OVER (PARTITION BY r.repo_id, workflow_id ORDER BY julianday(r.created_at) DESC, r.id DESC) AS newest,
         ROW_NUMBER() OVER (PARTITION BY r.repo_id, workflow_id
           ORDER BY (status = 'completed') DESC, julianday(r.created_at) DESC, r.id DESC) AS finished
       FROM workflow_runs AS r JOIN selected AS s ON r.repo_id = s.id
       WHERE r.head_branch = s.default_branch AND julianday(created_at) <= julianday(?)
         AND ${runDaySql} IS NOT NULL
     ), workflows AS (
       SELECT repo_id, workflow_id,
         MAX(CASE WHEN newest = 1 THEN status END) AS latestStatus,
         MAX(CASE WHEN finished = 1 AND status = 'completed' THEN conclusion END) AS lastConclusion
       FROM runs WHERE newest = 1 OR finished = 1 GROUP BY repo_id, workflow_id
     ), snapshots AS (
       -- Like the traffic report, ignore invalid stored days before aggregation.
       -- Adding zero days makes SQLite normalize calendar overflow before comparison.
       SELECT repo_id, MAX(day) AS latest,
         CASE WHEN ? IS NULL THEN MIN(day) ELSE MAX(CASE WHEN day = date(?, '-1 day') THEN day END) END AS baseline
       FROM repo_snapshots WHERE repo_id IN (SELECT id FROM selected) AND day <= ?
         AND length(day) = 10 AND day = date(day, '+0 days') GROUP BY repo_id
     ), traffic AS (
       SELECT repo_id, SUM(views) AS views FROM traffic_daily
       WHERE repo_id IN (SELECT id FROM selected) AND day BETWEEN ? AND ?
         AND length(day) = 10 AND day = date(day, '+0 days') GROUP BY repo_id
     )
     SELECT s.id AS repoId, w.workflow_id AS workflowId, w.latestStatus, w.lastConclusion,
       current.day AS snapshotDay, current.stars, baseline.stars AS previousStars,
       current.open_issues AS openIssues, t.views
     FROM selected AS s LEFT JOIN workflows AS w ON w.repo_id = s.id
       LEFT JOIN snapshots AS dates ON dates.repo_id = s.id
       LEFT JOIN repo_snapshots AS current ON current.repo_id = s.id AND current.day = dates.latest
       LEFT JOIN repo_snapshots AS baseline ON baseline.repo_id = s.id
         AND baseline.day = dates.baseline AND baseline.day < dates.latest
       LEFT JOIN traffic AS t ON t.repo_id = s.id`,
    JSON.stringify(ids),
    now.toISOString(),
    from,
    from,
    today,
    from ?? "",
    today,
  ) as unknown as OverviewRow[];
}

import type { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import { compareInstants } from "../collect/utc-day.js";
import type { CachedResponse, HttpCache } from "../github/client.js";
import { MIGRATIONS } from "./migrations.js";

export interface RepoInput {
  id: number;
  fullName: string;
  private: boolean;
  fork: boolean;
  archived: boolean;
  defaultBranch: string;
  canPush: boolean;
  canAdmin: boolean;
  description: string | null;
  homepage: string | null;
  topics: string[];
  pushedAt: string | null;
}

export interface RepoRow extends RepoInput {
  tracked: boolean;
  gone: boolean;
}

export interface Snapshot {
  stars: number;
  forks: number;
  openIssues: number;
  sizeKb: number;
}

export interface TrafficCount {
  day: string;
  count: number;
  uniques: number;
}

interface TrafficSnapshot {
  repoId: number;
  day: string;
}

export interface TrafficRows {
  daily: (TrafficSnapshot & {
    views: number | null;
    viewUniques: number | null;
    clones: number | null;
    cloneUniques: number | null;
  })[];
  referrers: (TrafficSnapshot & { referrer: string; count: number; uniques: number })[];
  paths: (TrafficSnapshot & { path: string; title: string; count: number; uniques: number })[];
  collections: TrafficSnapshot[];
}

export interface RunInput {
  id: number;
  repoId: number;
  workflowId: number;
  name: string | null;
  headBranch: string | null;
  headSha: string;
  event: string;
  status: string | null;
  conclusion: string | null;
  runAttempt: number;
  createdAt: string;
  runStartedAt: string | null;
  updatedAt: string;
  htmlUrl: string;
}

export interface CollectionError {
  repo: string;
  area: string;
  message: string;
}

export interface CollectionRow {
  source: string;
  areas: string[];
  startedAt: string;
  finishedAt: string | null;
  requests: number | null;
  notModified: number | null;
  rateLimited: boolean;
  budgetReached?: boolean;
  errors: CollectionError[];
}

export interface StoreCounts {
  repos: number;
  tracked: number;
  snapshots: number;
  trafficDays: number;
  firstTrafficDay: string | null;
  lastTrafficDay: string | null;
  runs: number;
  firstRunDay: string | null;
  lastRunDay: string | null;
}

type Row = Record<string, unknown>;

// Check the written calendar date before applying its UTC offset. SQLite's
// date() alone can silently turn a non-leap February 29 into March 1.
function calendarDaySql(column: "created_at" | "seen_at") {
  const day = `substr(${column}, 1, 10)`;
  // SQLite assumes UTC for zone-less times. Like utcDay in the CI report, accept a bare
  // day or require a complete clock with an explicit zone before ranking workflow runs.
  return `CASE WHEN ${day} = date(${day}, '+0 days')
    AND (length(${column}) = 10 OR (
      substr(${column}, 11, 9) GLOB 'T??:??:??'
      AND substr(${column}, 12, 2) BETWEEN '00' AND '23'
      AND ${column} NOT GLOB '*[^0-9T:.Z+-]*'
      AND (${column} GLOB '*Z' OR ${column} GLOB '*[+-]??:??')
    ))
    THEN date(${column}) END`;
}

export const runDaySql = calendarDaySql("created_at");
export const seenDaySql = calendarDaySql("seen_at");

// SQLite rounds timestamps to milliseconds. Sort by UTC whole seconds and
// the original fractional digits, dropping trailing zeros as in compareInstants.
const zoneLengthSql = "(CASE WHEN substr(created_at, -1) = 'Z' THEN 1 ELSE 6 END)";
export const runInstantSql = `CASE WHEN substr(created_at, 20, 1) = '.' THEN
  strftime('%Y-%m-%dT%H:%M:%S.', substr(created_at, 1, 19) || substr(created_at, -${zoneLengthSql}))
    || rtrim(substr(created_at, 21, length(created_at) - 20 - ${zoneLengthSql}), '0')
  ELSE strftime('%Y-%m-%dT%H:%M:%S.', created_at) END`;

export class Store implements HttpCache {
  readonly #db: DatabaseSync;

  /** `path` is a file, or `:memory:` for a store that lives only as long as the process. */
  constructor(path: string) {
    // Loaded here and not by an import, so that the entry point can silence the "experimental"
    // notice first. A static import would run before any code of the bundle.
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
      this.#migrate();
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  get version(): number {
    return (this.#db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  }

  #migrate(): void {
    if (this.version > MIGRATIONS.length) {
      throw new Error(
        `The store was written by a newer version of github-monitoring ` +
          `(schema ${this.version}, this version knows ${MIGRATIONS.length}). Update the tool.`,
      );
    }
    while (this.version < MIGRATIONS.length) {
      this.transaction(() => {
        // Read again under the write lock: another process may have migrated in the meantime.
        const version = this.version;
        const sql = MIGRATIONS[version];
        if (sql === undefined) return;
        this.#db.exec(sql);
        this.#db.exec(`PRAGMA user_version = ${version + 1}`);
      });
    }
  }

  /** IMMEDIATE: every transaction here writes, and two readers cannot both upgrade to a writer. */
  transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Read related rows from one WAL snapshot, even inside another transaction. */
  readSnapshot<T>(read: () => T): T {
    this.#db.exec("SAVEPOINT report_read");
    try {
      const result = read();
      this.#db.exec("RELEASE report_read");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK TO report_read; RELEASE report_read");
      throw error;
    }
  }

  // --- HTTP cache -----------------------------------------------------------

  getCached(url: string): CachedResponse | undefined {
    const row = this.#db.prepare("SELECT etag, body, next FROM http_cache WHERE url = ?").get(url) as
      { etag: string; body: Uint8Array; next: string | null } | undefined;
    if (!row) return undefined;
    this.#db.prepare("UPDATE http_cache SET used_at = ? WHERE url = ?").run(new Date().toISOString(), url);
    return { etag: row.etag, body: gunzipSync(row.body).toString("utf8"), next: row.next ?? undefined };
  }

  putCached(url: string, entry: CachedResponse): void {
    this.#db
      .prepare("INSERT OR REPLACE INTO http_cache (url, etag, body, next, used_at) VALUES (?, ?, ?, ?, ?)")
      .run(url, entry.etag, gzipSync(entry.body), entry.next ?? null, new Date().toISOString());
  }

  /** Drops cached responses not asked for since `before`. Returns how many. */
  pruneCache(before: string): number {
    return Number(this.#db.prepare("DELETE FROM http_cache WHERE used_at < ?").run(before).changes);
  }

  // --- Settings -------------------------------------------------------------

  getMeta(key: string): string | undefined {
    const row = this.#db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      { value: string } | undefined;
    return row?.value;
  }

  deleteMeta(key: string): void {
    this.#db.prepare("DELETE FROM meta WHERE key = ?").run(key);
  }

  setMeta(key: string, value: string): void {
    this.#db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
  }

  /** Whether a repository seen for the first time starts as tracked. On unless switched off. */
  get trackNew(): boolean {
    return this.getMeta("track_new") !== "0";
  }

  set trackNew(value: boolean) {
    this.setMeta("track_new", value ? "1" : "0");
  }

  // --- Repositories ---------------------------------------------------------

  /** Inserts or refreshes a repository. The user's tracked choice is never overwritten. */
  upsertRepo(repo: RepoInput, seenAt: string): void {
    this.#db
      .prepare(
        `INSERT INTO repos (id, full_name, private, fork, archived, default_branch, can_push, can_admin,
           description, homepage, topics, pushed_at, tracked, seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           full_name = excluded.full_name, private = excluded.private, fork = excluded.fork,
           archived = excluded.archived, default_branch = excluded.default_branch,
           can_push = excluded.can_push, can_admin = excluded.can_admin,
           description = excluded.description, homepage = excluded.homepage, topics = excluded.topics,
           pushed_at = excluded.pushed_at, seen_at = excluded.seen_at`,
      )
      .run(
        repo.id,
        repo.fullName,
        flag(repo.private),
        flag(repo.fork),
        flag(repo.archived),
        repo.defaultBranch,
        flag(repo.canPush),
        flag(repo.canAdmin),
        repo.description,
        repo.homepage,
        JSON.stringify(repo.topics),
        repo.pushedAt,
        flag(this.trackNew),
        seenAt,
      );
  }

  /** Use the IDs in the complete listing. Two collections can have the same start time. */
  markGone(presentIds: readonly number[]): void {
    this.#db
      .prepare("UPDATE repos SET gone = CASE WHEN id IN (SELECT value FROM json_each(?)) THEN 0 ELSE 1 END")
      .run(JSON.stringify(presentIds));
  }

  listRepos(): RepoRow[] {
    const rows = this.#db.prepare("SELECT * FROM repos ORDER BY full_name COLLATE NOCASE").all() as Row[];
    return rows.map((row) => ({
      id: row["id"] as number,
      fullName: row["full_name"] as string,
      private: row["private"] === 1,
      fork: row["fork"] === 1,
      archived: row["archived"] === 1,
      defaultBranch: row["default_branch"] as string,
      canPush: row["can_push"] === 1,
      canAdmin: row["can_admin"] === 1,
      description: row["description"] as string | null,
      homepage: row["homepage"] as string | null,
      topics: JSON.parse(row["topics"] as string) as string[],
      pushedAt: row["pushed_at"] as string | null,
      tracked: row["tracked"] === 1,
      gone: row["gone"] === 1,
    }));
  }

  /** Sets the tracked flag for the named repositories, or for all of them. Returns the names not found. */
  setTracked(names: string[] | "all", tracked: boolean): string[] {
    if (names === "all") {
      this.#db.prepare("UPDATE repos SET tracked = ?").run(flag(tracked));
      return [];
    }
    // A name can be reused while a previous repository still has history under it.
    const update = this.#db.prepare(
      "UPDATE repos SET tracked = ? WHERE gone = 0 AND full_name = ? COLLATE NOCASE",
    );
    return names.filter((name) => update.run(flag(tracked), name).changes === 0);
  }

  putSnapshot(repoId: number, day: string, snapshot: Snapshot): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO repo_snapshots (repo_id, day, stars, forks, open_issues, size_kb)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(repoId, day, snapshot.stars, snapshot.forks, snapshot.openIssues, snapshot.sizeKb);
  }

  // --- Traffic --------------------------------------------------------------

  /** A successful collection can return two empty top-ten lists, leaving no rows to date them. */
  recordTrafficDay(repoId: number, day: string): void {
    this.setMeta(`traffic_day:${repoId}`, day);
  }

  trafficRows(repoIds: readonly number[], from: string, through: string): TrafficRows {
    if (!repoIds.length) return { daily: [], referrers: [], paths: [], collections: [] };
    const ids = JSON.stringify([...new Set(repoIds)]);
    const where = "WHERE repo_id IN (SELECT value FROM json_each(?)) AND day BETWEEN ? AND ?";
    const read = (sql: string) => this.query(sql, ids, from, through);
    return this.readSnapshot(
      () =>
        ({
          daily: read(`SELECT repo_id AS repoId, day, views, view_uniques AS viewUniques, clones,
          clone_uniques AS cloneUniques FROM traffic_daily ${where} ORDER BY day, repo_id`),
          referrers: read(`SELECT repo_id AS repoId, day, referrer, count, uniques
          FROM traffic_referrers ${where} ORDER BY day, repo_id, count DESC, referrer`),
          paths: read(`SELECT repo_id AS repoId, day, path, title, count, uniques
          FROM traffic_paths ${where} ORDER BY day, repo_id, count DESC, path`),
          collections: read(`SELECT ids.value AS repoId, meta.value AS day FROM json_each(?) AS ids
          JOIN meta ON meta.key = 'traffic_day:' || ids.value WHERE meta.value BETWEEN ? AND ?`),
        }) as unknown as TrafficRows,
    );
  }

  putViews(repoId: number, days: TrafficCount[]): void {
    const statement = this.#db.prepare(
      `INSERT INTO traffic_daily (repo_id, day, views, view_uniques) VALUES (?, ?, ?, ?)
       ON CONFLICT (repo_id, day) DO UPDATE SET views = excluded.views, view_uniques = excluded.view_uniques`,
    );
    for (const day of days) statement.run(repoId, day.day, day.count, day.uniques);
  }

  putClones(repoId: number, days: TrafficCount[]): void {
    const statement = this.#db.prepare(
      `INSERT INTO traffic_daily (repo_id, day, clones, clone_uniques) VALUES (?, ?, ?, ?)
       ON CONFLICT (repo_id, day) DO UPDATE SET clones = excluded.clones, clone_uniques = excluded.clone_uniques`,
    );
    for (const day of days) statement.run(repoId, day.day, day.count, day.uniques);
  }

  /**
   * GitHub leaves out days without visits. Inside the window it answered for, an absent day is
   * therefore a measured zero. Values already stored are never replaced by that zero.
   */
  fillTrafficGaps(repoId: number, days: string[]): void {
    const statement = this.#db.prepare(
      `INSERT INTO traffic_daily (repo_id, day, views, view_uniques, clones, clone_uniques)
       VALUES (?, ?, 0, 0, 0, 0)
       ON CONFLICT (repo_id, day) DO UPDATE SET
         views = COALESCE(views, 0), view_uniques = COALESCE(view_uniques, 0),
         clones = COALESCE(clones, 0), clone_uniques = COALESCE(clone_uniques, 0)`,
    );
    for (const day of days) statement.run(repoId, day);
  }

  putReferrers(
    repoId: number,
    day: string,
    rows: { referrer: string; count: number; uniques: number }[],
  ): void {
    this.#db.prepare("DELETE FROM traffic_referrers WHERE repo_id = ? AND day = ?").run(repoId, day);
    const statement = this.#db.prepare(
      "INSERT INTO traffic_referrers (repo_id, day, referrer, count, uniques) VALUES (?, ?, ?, ?, ?)",
    );
    for (const row of rows) statement.run(repoId, day, row.referrer, row.count, row.uniques);
  }

  putPaths(
    repoId: number,
    day: string,
    rows: { path: string; title: string; count: number; uniques: number }[],
  ): void {
    this.#db.prepare("DELETE FROM traffic_paths WHERE repo_id = ? AND day = ?").run(repoId, day);
    const statement = this.#db.prepare(
      "INSERT INTO traffic_paths (repo_id, day, path, title, count, uniques) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const row of rows) statement.run(repoId, day, row.path, row.title, row.count, row.uniques);
  }

  // --- Workflows and runs ---------------------------------------------------

  /** Replace one complete listing, leaving historical runs and other repositories alone. */
  putWorkflows(repoId: number, rows: { id: number; name: string; path: string; state: string }[]): void {
    this.#db.prepare("DELETE FROM workflows WHERE repo_id = ?").run(repoId);
    const insert = this.#db.prepare(
      "INSERT INTO workflows (id, repo_id, name, path, state) VALUES (?, ?, ?, ?, ?)",
    );
    for (const row of rows) insert.run(row.id, repoId, row.name, row.path, row.state);
  }

  /** Latest completed attempts for the selected repositories, including history before a report window. */
  completedRuns(repoIds: readonly number[]): RunInput[] {
    if (repoIds.length === 0) return [];
    const rows = this.#db
      .prepare(
        `SELECT r.id, r.repo_id AS repoId, workflow_id AS workflowId,
              w.name AS workflowName, r.name, head_branch AS headBranch,
              head_sha AS headSha, event, status, conclusion, run_attempt AS runAttempt,
              created_at AS createdAt, run_started_at AS runStartedAt, updated_at AS updatedAt,
              html_url AS htmlUrl
         FROM workflow_runs AS r LEFT JOIN workflows AS w ON w.id = r.workflow_id AND w.repo_id = r.repo_id
        WHERE status = 'completed' AND r.repo_id IN (SELECT value FROM json_each(?))
        ORDER BY r.repo_id, created_at, r.id`,
      )
      .all(JSON.stringify(repoIds)) as unknown as (RunInput & { workflowName: string | null })[];
    // Whitespace alone is not a label. Keep the original spelling of a usable
    // name, including in older snapshots written before the latest collection.
    return rows.map(({ workflowName, ...run }) => {
      if (workflowName?.trim()) run.name = workflowName;
      return run;
    });
  }

  /** Whether the stored run already says the same, which lets the collector stop paging. */
  hasRun(run: RunInput): boolean {
    const stored = this.#db
      .prepare(
        `SELECT status, conclusion, updated_at, run_attempt, run_started_at, head_branch, created_at, event,
                name, html_url
         FROM workflow_runs
         WHERE id = ? AND repo_id = ? AND workflow_id = ? AND head_sha = ? COLLATE NOCASE`,
      )
      .get(run.id, run.repoId, run.workflowId, run.headSha) as Row | undefined;
    return (
      stored !== undefined &&
      compareInstants(String(stored["created_at"]), run.createdAt) === 0 &&
      stored["status"] === run.status &&
      stored["head_branch"] === run.headBranch &&
      stored["event"] === run.event &&
      stored["name"] === run.name &&
      stored["html_url"] === run.htmlUrl &&
      stored["conclusion"] === run.conclusion &&
      compareInstants(String(stored["updated_at"]), run.updatedAt) === 0 &&
      (run.runStartedAt === null ||
        (typeof stored["run_started_at"] === "string" &&
          compareInstants(stored["run_started_at"], run.runStartedAt) === 0)) &&
      stored["run_attempt"] === run.runAttempt
    );
  }

  putRun(run: RunInput): void {
    // A retry can start later, but creation orders revisions in both CI reports.
    // Keep the original timestamp and revision across offsets and changes of letter case.
    const write = this.#db
      .prepare(
        `INSERT INTO workflow_runs
           (id, repo_id, workflow_id, name, head_branch, head_sha, event, status, conclusion,
            run_attempt, created_at, run_started_at, updated_at, html_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(
        run.id,
        run.repoId,
        run.workflowId,
        run.name,
        run.headBranch,
        run.headSha,
        run.event,
        run.status,
        run.conclusion,
        run.runAttempt,
        run.createdAt,
        run.runStartedAt,
        run.updatedAt,
        run.htmlUrl,
      );
    if (write.changes !== 0) return;

    // Collection and backfill hold the transaction throughout. Compare the
    // stored timestamps in JS because SQLite rounds julianday to milliseconds.
    const owner = this.#db
      .prepare(
        `SELECT repo_id, workflow_id, run_attempt, head_sha = ? COLLATE NOCASE AS same_revision,
                created_at, updated_at, status
           FROM workflow_runs WHERE id = ?`,
      )
      .get(run.headSha, run.id) as Row;
    if (owner["repo_id"] !== run.repoId) {
      throw new Error("Workflow run ID belongs to another repository. Retry collection.");
    }
    if (owner["workflow_id"] !== run.workflowId) {
      throw new Error("Workflow run ID belongs to another workflow. Retry collection.");
    }
    const attempt = Number(owner["run_attempt"]);
    if (run.runAttempt >= attempt && compareInstants(run.createdAt, String(owner["created_at"])) !== 0) {
      throw new Error("Workflow run creation time changed. Retry collection.");
    }
    if (!owner["same_revision"]) {
      throw new Error("Workflow run revision changed. Retry collection.");
    }
    if (run.runAttempt < attempt) return;
    if (run.runAttempt === attempt) {
      const order = compareInstants(run.updatedAt, String(owner["updated_at"]));
      if (order < 0) return;
      if (owner["status"] === "completed" && run.status !== "completed") {
        // Only a tied observation can supply the missing start of a completed run.
        if (order === 0 && run.runStartedAt !== null) {
          this.#db
            .prepare("UPDATE workflow_runs SET run_started_at = ? WHERE id = ? AND run_started_at IS NULL")
            .run(run.runStartedAt, run.id);
        }
        return;
      }
    }
    this.#db
      .prepare(
        `UPDATE workflow_runs SET name = ?, head_branch = ?, event = ?, status = ?, conclusion = ?,
           run_started_at = CASE WHEN run_attempt = ? THEN COALESCE(?, run_started_at) ELSE ? END,
           run_attempt = ?, updated_at = ?, html_url = ?
         WHERE id = ?`,
      )
      .run(
        run.name,
        run.headBranch,
        run.event,
        run.status,
        run.conclusion,
        run.runAttempt,
        run.runStartedAt,
        run.runStartedAt,
        run.runAttempt,
        run.updatedAt,
        run.htmlUrl,
        run.id,
      );
  }

  // --- Collection journal ---------------------------------------------------

  startCollection(startedAt: string, source: string, areas: string[]): number {
    const result = this.#db
      .prepare("INSERT INTO collections (started_at, source, areas) VALUES (?, ?, ?)")
      .run(startedAt, source, JSON.stringify(areas));
    return Number(result.lastInsertRowid);
  }

  finishCollection(
    id: number,
    finishedAt: string,
    result: {
      requests: number;
      notModified: number;
      rateLimited: boolean;
      budgetReached?: boolean;
      errors: CollectionError[];
    },
  ): void {
    this.#db
      .prepare(
        "UPDATE collections SET finished_at = ?, requests = ?, not_modified = ?, rate_limited = ?, errors = ? WHERE id = ?",
      )
      .run(
        finishedAt,
        result.requests,
        result.notModified,
        flag(result.rateLimited),
        JSON.stringify(result.errors),
        id,
      );
    // The collector finishes the row and this marker in one transaction. A request
    // budget stop is a normal pause, distinct from a GitHub rate limit or a failure.
    if (result.budgetReached) this.setMeta("request_budget_stop", String(id));
    else this.deleteMeta("request_budget_stop");
  }

  lastCollection(): CollectionRow | undefined {
    const row = this.#db
      .prepare(
        `SELECT c.*, EXISTS (
           SELECT 1 FROM meta WHERE key = 'request_budget_stop' AND value = CAST(c.id AS TEXT)
         ) AS budget_reached
         FROM collections AS c ORDER BY c.id DESC LIMIT 1`,
      )
      .get() as Row | undefined;
    if (!row) return undefined;
    return {
      source: row["source"] as string,
      areas: JSON.parse(row["areas"] as string) as string[],
      startedAt: row["started_at"] as string,
      finishedAt: row["finished_at"] as string | null,
      requests: row["requests"] as number | null,
      notModified: row["not_modified"] as number | null,
      rateLimited: row["rate_limited"] === 1,
      ...(row["budget_reached"] === 1 ? { budgetReached: true } : {}),
      errors: JSON.parse((row["errors"] as string | null) ?? "[]") as CollectionError[],
    };
  }

  counts(): StoreCounts {
    const one = (sql: string): Row => this.#db.prepare(sql).get() as Row;
    const repos = one("SELECT COUNT(*) AS n, COALESCE(SUM(tracked), 0) AS tracked FROM repos WHERE gone = 0");
    // Keep the raw row count, but never report malformed stored dates as coverage.
    const traffic = one(
      `SELECT COUNT(*) AS n, MIN(valid_day) AS first, MAX(valid_day) AS last FROM (
         SELECT CASE WHEN length(day) = 10 AND day = date(day, '+0 days') THEN day END AS valid_day
         FROM traffic_daily
       )`,
    );
    const runs = one(
      `SELECT COUNT(*) AS n, MIN(${runDaySql}) AS first, MAX(${runDaySql}) AS last
       FROM workflow_runs`,
    );
    return {
      repos: repos["n"] as number,
      tracked: repos["tracked"] as number,
      snapshots: one("SELECT COUNT(*) AS n FROM repo_snapshots")["n"] as number,
      trafficDays: traffic["n"] as number,
      firstTrafficDay: traffic["first"] as string | null,
      lastTrafficDay: traffic["last"] as string | null,
      runs: runs["n"] as number,
      firstRunDay: runs["first"] as string | null,
      lastRunDay: runs["last"] as string | null,
    };
  }

  /** For tests and ad-hoc reports. */
  query(sql: string, ...parameters: (string | number | null)[]): Row[] {
    // node:sqlite returns objects without a prototype; hand out ordinary ones.
    return this.#db
      .prepare(sql)
      .all(...parameters)
      .map((row) => ({ ...row }));
  }
}

function flag(value: boolean): number {
  return value ? 1 : 0;
}

# Data model

One SQLite file. Opened with `PRAGMA journal_mode = WAL` and `PRAGMA busy_timeout = 5000`.

## Conventions

- Timestamps are ISO 8601 UTC text exactly as GitHub returns them (`2026-12-30T08:00:00Z`).
  A day is `YYYY-MM-DD` text.
- Booleans are `INTEGER` 0 or 1.
- GitHub's numeric ids are used as primary keys where they exist. They fit in an SQLite
  `INTEGER`; in TypeScript read them as `number` (all current ids are below 2^53).
- **`NULL` means "not collected"**; `0` means "measured zero". Charts must show the difference.
- Rows are written with upserts so that every collector is idempotent.
- A run keeps its repository ID and workflow ID across attempts and renames. A conflict
  in either ID aborts the repository's run refresh or backfill month before its checkpoint advances.
- No foreign-key constraints: rows of a repository that disappeared are kept as history.

## Migrations

- `PRAGMA user_version` holds the schema version. `migrations.ts` exports an ordered array of
  SQL strings; on open, every entry after the current version runs in its own transaction and
  bumps the version.
- A released migration is **never edited**. Changes are new entries.
- A store written by a newer version of the tool (version greater than the array length) is
  refused with a clear message; never downgrade.
- Every migration has a test that starts from a store created by each earlier release.

## Tables delivered in M1

```sql
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
```

Keys: `account_id`, `account_login`, `account_host` (decision D9; the id decides, so a renamed
login is still the same account), `track_new` (`"0"` or `"1"`, default
tracked), `rate_limit` (JSON of the last seen limit), `rate_limit_stale` (`"1"` from the start
of a new collection until its owner saves a fresh rate observation), `request_budget_stop`
(the journal ID of the last finished collection if it stopped at its request budget), `lock` (see
[collection.md](collection.md)).

```sql
CREATE TABLE http_cache (
  url  TEXT PRIMARY KEY,   -- full request URL including query
  etag TEXT NOT NULL,
  body BLOB NOT NULL,      -- response body, gzip: a page of workflow runs is over 1 MB of JSON
  next TEXT,               -- URL of the next page, when the response was one page of a list
  used_at TEXT NOT NULL    -- last time it was asked for
);
```

Lets every GET be conditional. Entries not used for 30 days are deleted at the end of a
collection.

```sql
CREATE TABLE repos (
  id             INTEGER PRIMARY KEY,   -- GitHub repository id; stable across renames
  full_name      TEXT NOT NULL,         -- owner/name; changes on rename or transfer
  private        INTEGER NOT NULL,
  fork           INTEGER NOT NULL,
  archived       INTEGER NOT NULL,
  default_branch TEXT NOT NULL,
  can_push       INTEGER NOT NULL,      -- permissions.push; traffic needs it
  can_admin      INTEGER NOT NULL,      -- permissions.admin; settings edits need it
  description    TEXT,
  homepage       TEXT,
  topics         TEXT NOT NULL,         -- JSON array of strings
  pushed_at      TEXT,
  tracked        INTEGER NOT NULL,      -- the user's choice; a collection never changes it
  gone           INTEGER NOT NULL DEFAULT 0,  -- absent from the last complete listing
  seen_at        TEXT NOT NULL          -- start time of the last collection that listed it
);
```

```sql
CREATE TABLE repo_snapshots (
  repo_id     INTEGER NOT NULL,
  day         TEXT NOT NULL,
  stars       INTEGER NOT NULL,
  forks       INTEGER NOT NULL,
  open_issues INTEGER NOT NULL,   -- GitHub's open_issues_count: issues PLUS pull requests
  size_kb     INTEGER NOT NULL,
  PRIMARY KEY (repo_id, day)
);
```

One row per tracked repository per day; a later collection on the same day replaces it.

```sql
CREATE TABLE traffic_daily (
  repo_id       INTEGER NOT NULL,
  day           TEXT NOT NULL,
  views         INTEGER,
  view_uniques  INTEGER,
  clones        INTEGER,
  clone_uniques INTEGER,
  PRIMARY KEY (repo_id, day)
);
```

Views and clones come from two endpoints and are upserted separately, each touching only its
own two columns. GitHub returns only days that had activity; a day inside the returned window
that is absent from the response is a measured zero and is written as `0`,
except today, which is not over yet. A stored value is never replaced by such a zero
(the window is the 14 days ending today — **verify** the exact window on a real repository).

```sql
CREATE TABLE traffic_referrers (
  repo_id  INTEGER NOT NULL,
  day      TEXT NOT NULL,     -- day of the snapshot, not of the visits
  referrer TEXT NOT NULL,
  count    INTEGER NOT NULL,  -- total over the 14 days ending on `day`
  uniques  INTEGER NOT NULL,
  PRIMARY KEY (repo_id, day, referrer)
);

CREATE TABLE traffic_paths (
  repo_id INTEGER NOT NULL,
  day     TEXT NOT NULL,
  path    TEXT NOT NULL,
  title   TEXT NOT NULL,
  count   INTEGER NOT NULL,
  uniques INTEGER NOT NULL,
  PRIMARY KEY (repo_id, day, path)
);
```

GitHub reports the top 10 of each as rolling 14-day totals. A snapshot replaces all rows of
its day (delete, then insert).

```sql
CREATE TABLE workflow_runs (
  id             INTEGER PRIMARY KEY,
  repo_id        INTEGER NOT NULL,
  workflow_id    INTEGER NOT NULL,
  name           TEXT,
  head_branch    TEXT,
  head_sha       TEXT NOT NULL,
  event          TEXT NOT NULL,
  status         TEXT,            -- queued | in_progress | completed | …
  conclusion     TEXT,            -- success | failure | cancelled | skipped | timed_out | …
  run_attempt    INTEGER NOT NULL,
  created_at     TEXT NOT NULL,
  run_started_at TEXT,
  updated_at     TEXT NOT NULL,
  html_url       TEXT NOT NULL
);
CREATE INDEX workflow_runs_repo ON workflow_runs (repo_id, created_at);
```

The row always describes the **latest attempt** of the run, as the API does.

```sql
CREATE TABLE collections (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at   TEXT NOT NULL,
  finished_at  TEXT,              -- NULL: still running, or the process died
  source       TEXT NOT NULL,     -- 'cli' | 'extension'
  areas        TEXT NOT NULL,     -- JSON array of the areas collected
  requests     INTEGER,
  not_modified INTEGER,
  rate_limited INTEGER,
  errors       TEXT               -- JSON array of { repo, area, message }
);
```

## Tables added later

Column lists are the minimum; add fields when a metric needs them. The milestone is the one
in [roadmap.md](roadmap.md).

| Table | Milestone | Key | Columns | Notes |
|---|---|---|---|---|
| `workflows` | M2 | `id` | `repo_id, name, path, state` | Names and enabled state of workflows |
| `workflow_jobs` | M5 | `id` | `run_id, repo_id, name, status, conclusion, created_at, started_at, completed_at, runner_os, steps` (JSON) | Fetched once per completed run; never refetched |
| `audit_log` | M4 | `id` autoincrement | see [editing.md](editing.md) | Append-only |
| `stargazers` | M5 | `(repo_id, user_id)` | `login, starred_at` | Backfilled from the `star+json` listing |
| `releases` | M5 | `id` | `repo_id, tag_name, name, draft, prerelease, created_at, published_at, body` | |
| `release_asset_snapshots` | M5 | `(asset_id, day)` | `release_id, repo_id, name, download_count` | Counter is snapshot-only |
| `alerts` | M5 | `(repo_id, kind, number)` | `kind` (`dependabot`, `code_scanning`, `secret_scanning`), `state, severity, summary, package, created_at, fixed_at, dismissed_at, dismissed_reason, html_url` | |
| `pull_requests` | M6 | `id` | `repo_id, number, title, state, draft, author, created_at, updated_at, merged_at, closed_at, first_review_at, additions, deletions, changed_files, labels` (JSON), `requested_reviewers` (JSON), `base_ref, head_ref` | From GraphQL |
| `issues` | M6 | `id` | `repo_id, number, title, state, state_reason, author, created_at, updated_at, closed_at, first_response_at, labels` (JSON), `assignees` (JSON), `milestone, comments` | Pull requests excluded |
| `labels` | M6 | `(repo_id, name)` | `color, description` | |
| `milestones` | M6 | `(repo_id, number)` | `title, state, due_on, open_issues, closed_issues` | |
| `commit_weeks` | M6 | `(repo_id, week)` | `commits, additions, deletions` | From `stats/*` |
| `punch_card` | M6 | `(repo_id, weekday, hour)` | `commits` | |
| `languages` | M6 | `(repo_id, day, language)` | `bytes` | |
| `notifications` | M6 | `id` | `repo_id, reason, subject_type, subject_title, subject_url, unread, updated_at` | |
| `ui_state` | M3 | `key` | `value` (JSON) | Remembered filters and the last open page |

## Retention

Nothing is deleted automatically except stale `http_cache` entries. Size estimate for 100
repositories over one year: traffic about 36 500 rows, snapshots 36 500 rows, workflow runs
depend on activity (a busy repository produces a few thousand a year) — tens of megabytes at
most. A `vacuum` command in the CLI covers the rest.

## Reading the store from outside

The schema is a public interface from version 1.0 (see [roadmap.md](roadmap.md), M7): users may
query the file with any SQLite tool. Until then it can change with any release, through
migrations.

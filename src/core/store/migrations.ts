/** Each entry runs once, in order. Never edit a released entry; append a new one. */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE http_cache (
    url TEXT PRIMARY KEY,
    etag TEXT NOT NULL,
    body BLOB NOT NULL,      -- gzip: a page of workflow runs is over a megabyte of JSON
    next TEXT,
    used_at TEXT NOT NULL    -- entries that nobody asked for in a while are pruned
  );

  CREATE TABLE repos (
    id INTEGER PRIMARY KEY,
    full_name TEXT NOT NULL,
    private INTEGER NOT NULL,
    fork INTEGER NOT NULL,
    archived INTEGER NOT NULL,
    default_branch TEXT NOT NULL,
    can_push INTEGER NOT NULL,
    can_admin INTEGER NOT NULL,
    description TEXT,
    homepage TEXT,
    topics TEXT NOT NULL,
    pushed_at TEXT,
    tracked INTEGER NOT NULL,
    gone INTEGER NOT NULL DEFAULT 0,
    seen_at TEXT NOT NULL
  );

  CREATE TABLE repo_snapshots (
    repo_id INTEGER NOT NULL,
    day TEXT NOT NULL,
    stars INTEGER NOT NULL,
    forks INTEGER NOT NULL,
    open_issues INTEGER NOT NULL,
    size_kb INTEGER NOT NULL,
    PRIMARY KEY (repo_id, day)
  );

  -- NULL means "not collected", which is different from a measured zero.
  CREATE TABLE traffic_daily (
    repo_id INTEGER NOT NULL,
    day TEXT NOT NULL,
    views INTEGER,
    view_uniques INTEGER,
    clones INTEGER,
    clone_uniques INTEGER,
    PRIMARY KEY (repo_id, day)
  );

  -- GitHub reports these as a rolling 14-day total, so "day" is the day of the snapshot.
  CREATE TABLE traffic_referrers (
    repo_id INTEGER NOT NULL,
    day TEXT NOT NULL,
    referrer TEXT NOT NULL,
    count INTEGER NOT NULL,
    uniques INTEGER NOT NULL,
    PRIMARY KEY (repo_id, day, referrer)
  );

  CREATE TABLE traffic_paths (
    repo_id INTEGER NOT NULL,
    day TEXT NOT NULL,
    path TEXT NOT NULL,
    title TEXT NOT NULL,
    count INTEGER NOT NULL,
    uniques INTEGER NOT NULL,
    PRIMARY KEY (repo_id, day, path)
  );

  CREATE TABLE workflow_runs (
    id INTEGER PRIMARY KEY,
    repo_id INTEGER NOT NULL,
    workflow_id INTEGER NOT NULL,
    name TEXT,
    head_branch TEXT,
    head_sha TEXT NOT NULL,
    event TEXT NOT NULL,
    status TEXT,
    conclusion TEXT,
    run_attempt INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    run_started_at TEXT,
    updated_at TEXT NOT NULL,
    html_url TEXT NOT NULL
  );
  CREATE INDEX workflow_runs_repo ON workflow_runs (repo_id, created_at);

  CREATE TABLE collections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    source TEXT NOT NULL,
    areas TEXT NOT NULL,
    requests INTEGER,
    not_modified INTEGER,
    rate_limited INTEGER,
    errors TEXT
  );
  `,
  `
  CREATE TABLE workflows (
    id INTEGER PRIMARY KEY,
    repo_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    state TEXT NOT NULL
  );
  CREATE INDEX workflows_repo ON workflows (repo_id);
  `,
];

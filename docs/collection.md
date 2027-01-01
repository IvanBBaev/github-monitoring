# Collection

A **collection** is one run that copies data from GitHub into the store. It is the only way
data enters the store, whoever starts it: the CLI, the extension's scheduler, or the Refresh
button.

## Contract

```ts
collect(client: GitHubClient, store: Store, options: {
  areas?: Area[],            // default: every area that is implemented
  repos?: string[],          // full names; default: every tracked repository
  source: "cli" | "extension",
  now?: () => Date,
  maxRunPages?: number,      // default 10
  onProgress?: (p: { repo: string, done: number, total: number }) => void,
  signal?: AbortSignal       // give the same signal to the client
}): Promise<CollectResult>

interface CollectResult {
  repos: number          // repositories the account can see
  tracked: number        // of those, tracked
  collected: number      // of those, collected this time
  requests: number
  notModified: number
  rateLimited: boolean
  aborted: boolean       // stopped by the signal; the journal row keeps finished_at empty
  skipped: "locked" | undefined   // another process is collecting
  errors: { repo: string, area: string, message: string }[]
}
```

Properties every collector must have:

1. **Idempotent.** Running twice in a row leaves the same rows. A second run on the same day
   is answered almost entirely with `304`.
2. **Isolated.** A failure in one area of one repository is recorded in `errors` and the
   collection continues with the next area.
3. **Stops on rate limit.** A `RateLimitError` ends the collection (every further request
   would fail), sets `rateLimited`, and is recorded once.
4. **Atomic per unit.** Rows of one repository and area are written in one transaction after
   all their requests succeeded. A half-read set is not stored.
5. **Never touches the user's choices.** `repos.tracked` and `meta.track_new` are written
   only by the user.
6. **Sequential.** One request at a time.

## Order of one collection

1. Take the lock (below). If it is held, return `skipped: "locked"`.
2. Insert a row into `collections`.
3. **Account check.** `GET /user`; compare `id` and the API host with `meta.account_id`
   and `meta.account_host`. First run: store them. Different: stop with an error that names
   both accounts and tells the user to use another store file.
4. **Repositories** (always, whatever `areas` says — the other collectors need the list). If
   this or the account check fails, the collection stops.
5. For each tracked, not-gone repository, in name order, each requested area.
6. Housekeeping: delete stale `http_cache` rows.
7. Update the `collections` row, store the rate limit in `meta`, release the lock.

## Lock

Stored in `meta` under the key `lock` as JSON `{ owner, pid, host, takenAt, heartbeatAt }`,
where `owner` is a random id of the process.

- Take: inside a transaction, read the key; if absent, or `heartbeatAt` is older than
  2 minutes, write own value. Otherwise fail.
- While collecting, a timer refreshes `heartbeatAt` every 30 seconds. If the lock turns out to
  belong to someone else (this process slept too long), the collection stops.
- Each collector also checks ownership between pages and inside the transaction that saves
  the result. A response that arrives after a takeover cannot replace the new owner's data.
- Release: delete the key if `owner` is still ours.
- A lock taken on this machine by a process that no longer exists is taken over at once; any
  other crashed owner blocks the others for at most 2 minutes.

`copilot-meter` solves the same problem in `owner-lock.js`; read it before implementing.

## Collectors

### Repositories (M1)

- Read every page of `/user/repos`. **Only after the whole list arrived**, in one transaction,
  upsert each repository with `seen_at` set to the collection start. Set `gone = 0` for the
  IDs in the complete listing and `gone = 1` for all others, even if two collections have
  the same start time. A partly read list must never mark repositories as gone.
- Repository IDs must be positive safe integers. A repeated ID or case-insensitive full name signals a
  possible overlap between pages. Stop before replacing any metadata or snapshots.
  The next collection can retry the listing.
- The `private`, `fork` and `archived` flags must be booleans, even for untracked repositories.
  If a flag is missing or malformed, keep the previous listing until a complete response arrives.
- Validate `full_name` against the same `owner/name` format as `--repo`. A malformed rename
  leaves the previous listing intact, including repositories missing from this response.
- Require a nonempty `default_branch` string without ASCII spaces or control characters.
  Keep the previous listing on an invalid response so that a broken branch name cannot hide
  a default-branch failure in CI or the overview.
- A new repository gets `tracked` = `meta.track_new` (default 1). An existing row keeps its
  value.
- Write one `repo_snapshots` row for today for every **tracked** repository from the same
  response (no extra request). Stars, forks, open issues and size must be nonnegative safe
  integers. Invalid IDs or counts leave the last complete listing and its snapshots intact.
- A renamed repository keeps its id, so its history stays attached; only `full_name` changes.

### Traffic (M1)

- Only for repositories with `can_push = 1`. Asking without push access is a guaranteed `403`.
- Four requests (views, clones, referrers, paths); then one transaction.
- Views and clones: upsert each returned day. Today's number is partial and grows during the
  day, so a later collection **overwrites** it.
- Convert timestamps to UTC before assigning a day. An invalid timestamp or two entries
  for the same UTC day in one series leave the repository's entire traffic snapshot unchanged.
- Validate both `count` and `uniques` as nonnegative safe integers in all four series before
  writing the snapshot. A unique count cannot exceed the corresponding total. Invalid
  counts preserve the previous snapshot and its collection day. A measured zero is valid.
- Referrers and paths replace today's snapshot. Each list may hold up to ten entries per
  repository. If either is longer, keep the entire previous traffic snapshot and its
  collection day.
- Days of the window missing from the response: see V3 in [github-api.md](github-api.md).
- This is the collector that must run at least once every 14 days per repository, or days
  are lost for good. Recommended schedule: daily.

### Workflow runs (M1)

- Page through `/repos/{o}/{r}/actions/runs`, newest first.
- For each run ask `store.hasRun`. The repository, workflow, revision, creation instant, `status`,
  `conclusion`, `head_branch`, `event`, `updated_at` and `run_attempt` must match the stored row.
  Both refresh and backfill pick up a corrected event even when the update time is
  unchanged. Reject empty events and those with ASCII spaces or control characters.
  Unknown event names still count toward `other`.
  A changed run name or link also refreshes the stored row. This keeps the failure
  link current after a repository rename and supplies a label for an unlisted workflow.
  A run name must be a string or null. A link must be a nonempty string without
  ASCII spaces or control characters. A malformed correction leaves the stored
  run and the checkpoint intact.
  A branch correction can change which failures appear on the default branch without
  changing the run timestamp. A supplied `run_started_at` must also match for the
  page to count as unchanged.
- **Stop when a whole page changed nothing**, or after `maxRunPages` pages.
- Require a stable nonnegative integer `total_count` across pages. At the end of the
  list, the distinct run IDs must match that count. Only the two deliberate stops
  above may leave older IDs unread. A truncated walk leaves the previous runs and
  weekly checkpoint intact.
- **Write only after the walk is over**, in one transaction. Storing page by page would leave
  a permanent hole when a later page fails: the next collection would find page one unchanged
  and stop there. The pages already read are in the HTTP cache, so the retry gets them free.
- A re-run changes `run_attempt` and `updated_at`, so a re-run of a recent run is picked up.
  A re-run of a run older than the first unchanged page is missed; the weekly deep pass
  (below) repairs that.
- Both collection and backfill keep the highest attempt seen for a run. Within that attempt
  an older update is ignored and a completed run cannot move back to an active state.
- A newly available `run_started_at` updates the duration even when `updated_at` has not
  changed. A missing start preserves a known start only within the same attempt. At
  the same update instant an active copy can supply a missing start without reopening
  a completed run. Invalid starts, including those outside the creation and update
  instants, leave the previous runs and checkpoint intact. Workflow timestamp comparisons
  retain fractional seconds beyond milliseconds, including across UTC offsets.
- A retry starts at a new time but retains the original `created_at`. An equivalent UTC
  offset is accepted. A changed creation instant on the same or a higher attempt rolls
  back the refresh or backfill month, keeping its checkpoint and CI ordering intact.
- A run requires a nonempty `head_sha` without ASCII spaces or control characters.
  Letter case can differ between observations. A conflicting revision rolls back the
  refresh or backfill month even when an older attempt arrives on a later page.
  A success on a different commit cannot count as a successful retry of this run.
- A run status, conclusion or head branch must be null or a nonempty string without ASCII
  spaces or control characters. Keep unfamiliar values. A malformed field leaves stored runs and the
  weekly or monthly checkpoint intact.
- The page cap bounds the first collection of a busy repository to 1 000 runs. Older history
  comes from **backfill**.

### Backfill of workflow runs (M2)

A separate command, because it can cost thousands of requests:

- Walk backwards with the `created` filter in windows of one month
  (`?created=2026-11-01..2026-11-30`), since deep pagination of one list is limited.
- Record progress per repository in `meta` (`backfill.runs.<repo_id>` = oldest month done) so
  that it resumes after a rate-limit stop.
- Start at the current UTC day. After a successful month, resume at the end of the
  preceding month. Use regular collection for newer activity.
- Stop at the inclusive `--since` month or the creation date from the repository list,
  whichever is later. Retention (V4) is unverified. An empty month can be a gap in
  activity, so it does not end the walk.
- Save each complete month and its marker in one transaction under the collection lock.
  The normal run page cap, unchanged-page shortcut and weekly marker do not apply.
- Count each run ID once in monthly progress. Resolve repeated observations across pages
  and split windows with the same attempt and update rules as regular collection.
- If the distinct run IDs fall short of `total_count` after the last page, retry with
  shorter UTC date ranges. If a single day is still incomplete, the counts change or
  any previously seen ID disappears from the split results, report the error and
  keep the previous checkpoint.

### Weekly deep pass (M2)

The first runs collection for each repository and the next one at least seven UTC days
later look past unchanged pages for late re-runs. This covers today and the previous 29
UTC days, subject to the same `maxRunPages` cap. The collector saves the UTC day in
`meta` under `runs.deep.<repo_id>` in the same transaction as the runs. A failed walk
leaves the pass due for the next collection.

### Later collectors

Each follows the same contract. Notes that are not obvious:

| Area | Milestone | Rule |
|---|---|---|
| Workflows | M2 | One request per repository; needed to name workflows and to know the default-branch set |
| Jobs | M5 | Fetch once for each run with `status = completed` that has no jobs yet; never again. Limited to runs of the last 90 days unless backfilling |
| Stargazers | M5 | First time: all pages. Later: the list is oldest first; read from the last page backwards until a page adds nothing. Reconcile the count with `repo_snapshots.stars`: a lower count means un-stars, which the list cannot show |
| Releases | M5 | All pages while fewer than 300 releases; snapshot `download_count` of every asset each day |
| Alerts | M5 | All states, `sort=updated`, stop at the first page with nothing new. Remember "not available" per repository and kind in `meta` and re-check it weekly instead of daily |
| Pull requests, issues | M6 | GraphQL, ordered by update time descending, stop at the first item whose `updatedAt` is older than the last successful collection of that repository and area |
| Code activity | M6 | `retryOn202`; if still computing, leave it for the next collection without reporting an error |
| Notifications | M6 | Account-wide, one list; use the `Last-Modified` / `If-Modified-Since` pair and respect the `X-Poll-Interval` header |

## Schedule

| Starter | When |
|---|---|
| Extension | On activation if the last successful collection is older than the interval; then every `githubMonitoring.collect.intervalMinutes` (default 60) while a VS Code window is open |
| Extension, Refresh button | Now, limited to the page's area and the filtered repositories |
| CLI | When invoked. For unattended use: cron, launchd, Task Scheduler — examples in the README |

Areas do not all need the same frequency. The scheduler passes the areas that are due:

| Area | Due every |
|---|---|
| Repositories, workflow runs, alerts, pull requests, issues, notifications | interval (default 1 h) |
| Traffic, snapshots, release downloads, stargazers | 24 h |
| Code activity, languages, health checks | 7 days |

"Due" is computed from the `collections` table (last finished collection that included the
area without a rate-limit stop).

## Reporting

Every collection leaves a `collections` row. `status` (CLI) and the panel footer (extension)
show: when the last collection ran, whether it finished, how many requests it used, the
remaining rate limit, and every recorded problem with the repository and area it belongs to.
When the request budget pauses a backfill, `status` reports the pause and `status --json`
includes `lastCollection.budgetReached: true`. The pause belongs to that collection alone.
It does not count as a rate limit or add a repository failure.

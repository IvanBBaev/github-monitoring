# Command-line tool

Binary: `github-monitoring`. Purpose: collect on a schedule, report in a terminal, export.
It never changes anything on GitHub (decision D4).

## Design rules

- `main(argv, io)` returns the exit code and takes `{ env, out, err }`. It does not touch
  `process` directly, so every command is tested in-process.
- Results go to standard output, problems and progress to standard error. Output piped to a
  file contains only the result.
- Human output by default; `--json` on every reporting command prints one JSON document with
  a stable shape; `--csv` where the result is a table.
- No colour when the output is not a terminal or `NO_COLOR` is set.
- No interactive prompts. A scheduled job must never hang waiting for input.
- Arguments are parsed with `node:util` `parseArgs`. No dependency.
- `node:sqlite` prints an "experimental" warning on Node 22. The entry file filters that one
  warning before loading the rest, so cron logs stay clean. Other warnings pass through.

## Global options

| Option | Meaning |
|---|---|
| `--db <path>` | Store file. Default `~/.github-monitoring/data.db`, or `GITHUB_MONITORING_DB` |
| `--json` | Machine-readable output |
| `-h`, `--help` | Help (one text for all commands) |
| `-v`, `--version` | Version from `package.json` |

Environment: `GH_TOKEN`, `GITHUB_TOKEN` (token), `GITHUB_API_URL` (API root, for GitHub
Enterprise Server), `GITHUB_MONITORING_DB`, `NO_COLOR`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Finished with problems (some repository or area failed), or a runtime error |
| 2 | Wrong usage: unknown command, option or argument |
| 3 | Stopped by the rate limit; run again after the reset |
| 4 | Another process is collecting; nothing was done |

## Commands

### `collect` (M1)

```
github-monitoring collect [--areas <list>] [--repo <owner/name>]... [--quiet] [--json]
```

Runs one collection ([collection.md](collection.md)). Pass `--areas` once with a comma-separated
list (`repos,traffic,runs,workflows`). The default is every area. Repeat `--repo` to select
multiple repositories. Invalid filters exit 2 before opening the store or contacting GitHub.
Only the extension uses the "due" schedule. Progress is printed to standard error only
when it is a terminal. Ctrl-C ends the collection cleanly.

Output:

```
Collected 12 of 14 repositories (2 not tracked).
Requests: 57 (31 not modified). Rate limit: 4890 of 5000 left.
```

Problems go to standard error, one line each: `owner/name — traffic: needs write access to the repository (403 …)`.
Without a token: exit 1 with
`No GitHub token. Set GH_TOKEN or GITHUB_TOKEN, or sign in with "gh auth login".`

### `status` (M1)

No network. Shows the store path, the account, repositories tracked of total, row counts and
date range per area, the last collection (time, outcome, requests, problems) and the rate
limit seen then. Traffic and workflow counts include all stored rows. Only valid calendar days
contribute to the displayed range. If no day is valid, the range is omitted.
If the latest collection has no complete rate observation or the stored value is malformed,
the table omits it and JSON returns `rateLimit: null`. An earlier collection's quota stays
hidden while collection is in progress. Reading the status leaves the stored value unchanged.

```
Store: /Users/me/.github-monitoring/data.db
Account: octocat @ github.com
Repositories: 12 tracked of 14
Traffic: 168 repository-days (2026-12-16 to 2026-12-30)
Workflow runs: 2314 (2026-10-02 to 2026-12-30)
Daily snapshots: 12
Last collection: 2026-12-30T08:00:00Z — ok, 57 requests
Rate limit then: 4890 of 5000 left, reset at 2026-12-30T09:00:00Z
```

### `repos` (M1)

```
github-monitoring repos                         list, with [x] tracked / [ ] not tracked
github-monitoring repos track <owner/name>...   or --all
github-monitoring repos untrack <owner/name>... or --all
github-monitoring repos auto <on|off>           whether new repositories start tracked
```

Names match the current repository list case-insensitively. If a name is reused, the
previous repository keeps its tracking choice. An unknown or disappeared name prints
`Not found: <name>` and the exit code is 1. Known names are still applied.
`track`/`untrack` with neither names nor `--all`, or with both, is a usage error.
Each name must use the same `owner/name` format as `--repo`. A malformed argument
returns exit code 2 before opening the database or changing any tracking choices.

Repeated names count once, keeping the spelling of the first occurrence. With `--json`,
`track` and `untrack` print one object with `action`, `names` (the requested names or
`"all"`) and `missing` (the unknown names). Missing names still go to standard error.
`auto` returns `action` and the new boolean `trackNew`.

List line: `[x] owner/name  (private, fork, archived, no traffic access)` — only the notes
that apply, `public` or `private` always first.

### `backfill` (M2)

```
github-monitoring backfill runs [--repo <owner/name>]... [--since <YYYY-MM>] [--budget <requests>]
```

Fetches workflow-run history month by month. The first run starts today in UTC. Each
successful month advances that repository's checkpoint. `--since` is inclusive. Use
`collect` for newer activity. Progress goes to standard error per repository and month.

`--budget` counts all requests in this invocation, including account checks, repository
pages and conditional requests. The client's reserve still applies. A budget stop is
normal completion (exit 0 unless other problems occurred), reported on standard error
and as `budgetReached: true` in JSON. The next invocation starts any incomplete month
again. Increase the budget if the same month keeps stopping partway through.

### `report` (M2)

```
github-monitoring report overview [--range 30d] [--repo ...] [--sort stars] [--order desc]
github-monitoring report ci       [--range 30d] [--repo ...] [--by workflow|repo|branch]
github-monitoring report traffic  [--range 14d] [--repo ...]
```

Prints the same view models the extension draws ([metrics.md](metrics.md)) as tables, with a
one-line sparkline per series where the terminal supports Unicode. Later milestones add
`report stars`, `report security`, `report prs`, `report issues`, `report releases`.

Sort the overview by `ci` (red, running, green, none), `repo`, `red` (failing workflow
count), `pushed` (last push instant), `issues` (including pull requests), `stars`,
`change` (star change), `views` or `snapshot`. The default is `--sort ci --order asc`.
Use `--order desc` for the largest or most recent values first. Ties use repository
name in ascending order. Missing observations always appear last. All formats use the same order.
The overview treats invalid or future push timestamps as missing and leaves their ages blank
in CSV. Last-push sorting, push ages and the age of a failing workflow respect the
full timestamp, including fractional milliseconds. Ages count whole elapsed seconds.
The raw repository export preserves the original values.
The last column of the overview table, `Red workflows`, counts default-branch workflows
whose last completed run failed. A queued retry leaves this count unchanged until it finishes.
CI and overview ignore runs with impossible creation dates, such as 29 February in a
non-leap year. A bare date denotes a UTC day. A timestamp must include seconds and an
explicit zone (`Z` or a numeric offset). The same rule applies to workflow date ranges
in status and to dated workflow and repository exports. Raw exports retain all rows.
Invalid start or update dates exclude a run from duration statistics only.
Duration percentiles require ten intervals that start at or after run creation and
end at or before the report time. A later retry stays in the run's creation bucket.
Percentiles use linear interpolation between adjacent durations. Totals and
buckets round to the nearest millisecond, with exact halves rounded up.

On UTF-8 terminals, the CI table shows success and flaky rates over time on a
fixed scale from 0% to 100%. A dot (·) marks 0% and a blank marks a missing
denominator. A bucket with only cancellations has a blank success rate and
a 0% flaky rate because the flaky rate includes all completed runs.

CI duration trends on UTF-8 terminals show P25, median, P75 and P95 for each
group with at least one qualifying bucket. The four lines share a scale from
zero to the group's highest bucket P95 in milliseconds. A dot (·) marks zero
milliseconds. A blank marks fewer than ten valid intervals, including a bucket
without runs. The totals can still show percentiles when no bucket qualifies.
Use JSON or CSV for the exact values per bucket.

The CI table shows the number of completed runs for each event seen in a group.
UTF-8 terminals also show an activity trend for each event, scaled to its own peak.
A dot (·) marks a bucket with other completed runs but none for that event.
A blank marks a bucket with no completed runs in the group. JSON and CSV include
the exact counts per bucket.

The UTF-8 CI table also compares outcomes. Each group uses its busiest bucket's
completed run count as the scale for success, failure, cancelled and other.
Only outcomes observed in that group appear. Timeouts and startup failures count
as failures. A dot means zero occurrences and a blank means no completed runs.

`report traffic` warns when a total omits measurements for completed UTC days.
The terminal shows each affected repository under its current name, with separate
fractions of days covered for views and clones. Recorded zeros count towards
coverage. Today is still in progress and is excluded from both fractions.
The denominator uses the report range even for weekly and monthly buckets.
With `--range=all` it starts at the first observation among the selected
repositories. The warning leaves the totals, exit code, JSON and CSV unchanged.

On UTF-8 terminals, daily traffic trends pair the total views line with a line
for unique visitors to each repository. Clones and unique cloners form a second
pair. Each set shares a scale up to its highest daily value. A dot marks zero
and a blank marks missing data. Weekly and monthly reports omit unique counts
because the same visitor can appear on multiple days.

`report traffic` includes the history of popular paths in the table, in JSON as
`pageTrend` and in CSV as `page-trend` rows. Each point is the rolling 14-day count
for one repository and path. Missing days have no point. The windows overlap,
so adding the points would count some visits more than once.

On UTF-8 terminals, the latest referrer and page tables show horizontal
bars beside the exact counts. Each table uses its highest current count
across the selected repositories as the scale. A dot (·) marks a recorded
zero and even the smallest positive count gets one block. An empty latest
snapshot contributes no rows, even if an earlier snapshot had entries.

On UTF-8 terminals, daily reports also plot each referrer and page path
separately for each repository. Each row shows its own peak and one rolling
14-day count per snapshot day. A dot (·) marks a recorded zero. A blank
can mean that the source fell out of the top ten or that no snapshot was
taken. Weekly and monthly reports keep the individual snapshot rows without
combining their overlapping counts.

`report ci` exits 1 when any default-branch workflow is red, so it can gate a script;
`--no-fail` turns that off.

### `export` (M2)

```
github-monitoring export <table> [--format csv|json] [--since <day>] [--repo ...]
```

Raw rows of one table, for spreadsheets and other tools. A workflow export with
`--since` skips impossible creation dates. Omit the date filter to inspect every row.
Workflow runs appear in creation order, including fractions of a millisecond.
Equal instants sort by repository ID and then run ID. CSV and JSON retain the
original timestamp and offset.

### `doctor` (M2)

```
github-monitoring doctor [--db <path>] [--json]
```

The offline checks report the Node version, whether the store opens read-only, its schema
version and the presence of the required tables and columns. A missing column is reported
by its expected name before suggesting a migration. An extra required column without
a default can prevent collection. The check names the affected table and keeps
unknown column names private. Optional and defaulted extra columns are accepted.
The check also covers required fields omitted from an insert, such as `repos.gone`
when a restored table has lost its default.
The command never creates a missing store
or upgrades an older schema. It exits 1 on a failed check and suggests a fix. JSON output
includes `offline`, `ok`, `node` and `store`. Each check has a nullable `fix` field.

Online checks are planned separately. They cover token source, account, granted scopes
(from the `x-oauth-scopes` header for classic tokens), rate limit and one permission
probe per area against one repository.

### `vacuum` (M7)

Compacts the store file.

## Scheduling examples (for the README)

```
# cron, every day at 07:15
15 7 * * *  GH_TOKEN=… /usr/local/bin/github-monitoring collect --quiet
```

Also document launchd (macOS) and Task Scheduler (Windows), and warn that a token in a
crontab is readable by anyone who can read the file; prefer `gh auth token` or the OS
keychain where available.

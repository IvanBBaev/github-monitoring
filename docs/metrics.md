# Metrics and charts

The exact meaning of every number the product shows. Each metric is a pure function in
`src/core/metrics/` that takes rows, a repository filter, a time range and "now", and returns
a view model. The CLI prints it; the webview draws it.

## Rules for all metrics

- **Time range.** `14d`, `30d`, `90d`, `1y`, `all`. The range ends today (UTC).
- **Bucket.** Day for ranges up to 30 days, ISO week (Monday start, UTC) up to one year,
  month beyond. The bucket is stated in the chart's subtitle.
- **Missing is not zero.** A bucket with no collected data is a gap in a line and an empty
  slot in a bar chart, with a tooltip "not collected".
- **Small samples.** A rate over fewer than 5 items is shown with its counts ("2 of 3")
  and drawn in a muted style. A percentile over fewer than 10 items is not shown.
- **Several repositories.** A chart aggregates the filtered repositories unless it says
  "per repository". Averages across repositories are weighted by item count, never an
  average of averages.
- **Every chart has**: a title that states what is measured, a subtitle with bucket and
  source, a legend when there is more than one series, a tooltip with exact values, a table
  view of the same numbers (also what "Copy as CSV" exports), and a line saying when the data
  was last collected.

## CI

Source: `workflow_runs`. Only runs with `status = completed` count unless stated.
CI and overview order runs by the exact creation instant, including fractions of a
millisecond. Equal instants use the higher run ID as the newer run. Neither report
includes runs created after its clock.

| Metric | Definition | Chart |
|---|---|---|
| **Success rate** | `success / (success + failure + timed_out + startup_failure)`. Runs that ended `cancelled`, `skipped`, `neutral`, `action_required` or `stale` are left out of both sides: nobody learned anything from them | Line per bucket; optional split by workflow or by branch class (default branch / other) |
| **Run outcome** | Count per conclusion | Stacked bars per bucket: success, failure (incl. timed out, startup failure), cancelled, other |
| **Duration** | `updated_at − run_started_at` of a completed run, latest attempt. It includes waiting between jobs and is an approximation until job data exists (M5), when it becomes the sum described under "Job time" | Line of the median with a band from the 25th to the 75th percentile; 95th percentile as a second line |
| **Red now** | For each workflow of each repository: the latest completed run on the default branch, if its conclusion is `failure`, `timed_out` or `startup_failure`. Shown with how long it has been red (time since the first failing run after the last success) | Tiles / list, newest failure first |
| **Flaky run** | A completed run with `run_attempt > 1` and conclusion `success`: it failed, was re-run unchanged, and passed | Count and rate (`flaky / completed`) per workflow, table sorted by rate |
| **Queue time** (M5) | Per job: `started_at − created_at` | Line of the median per bucket |
| **Job time** (M5) | Per job: `completed_at − started_at` | Horizontal bars: slowest jobs by median, with run count |
| **Slowest steps** (M5) | Per step name within a job: median duration | Table |
| **Activity** | Runs per bucket by `event` (push, pull_request, schedule, workflow_dispatch, other) | Stacked bars |

"Runs for a failing default branch" is the number that drives the status bar item and the
notification.

CI duration percentiles preserve fractional milliseconds when subtracting the
timestamps and interpolating between samples. Only the resulting percentile
is rounded to the nearest millisecond, with exact halves rounded up.

The CI table shows the elapsed time since the first recorded failure after the last
success, even when that failure predates the chart range. It rounds down to whole
seconds, minutes, hours or days and keeps the original timestamps alongside the age.
JSON and CSV retain the exact `since` and `latest` values.

Workflow groups and the red list use the current workflow name. If it is missing or
contains only whitespace, they use the name recorded with the run. If that is blank
too, they show `Workflow #<id>`. The original names stay in the export.

## Traffic

Source: `traffic_daily`, `traffic_referrers`, `traffic_paths`.

| Metric | Definition | Chart |
|---|---|---|
| **Views** | `views` per day; **unique visitors** `view_uniques` per day | Two lines on one chart, same axis |
| **Clones** | `clones` and `clone_uniques` per day | Two lines |
| **Totals for a range** | Sum of daily views / clones | Number tiles |
| **Referrers** | Latest snapshot: top sources by `count` | Ranked horizontal bars |
| **Popular pages** | Latest snapshot: top paths by `count` | Ranked horizontal bars |
| **Referrer trend** | One referrer's snapshot `count` over time | Line (each point is a 14-day total, and the subtitle must say so) |
| **Page trend** | Snapshot `count` for one repository and path over time, even if its title changes | Line with gaps on days outside the top ten. Each point covers 14 days |

Limits that the UI must state:

- **Unique visitors cannot be added up.** GitHub counts uniques per day. The same person on
  two days is two daily uniques. Never show "unique visitors this month" as a sum; in weekly
  or monthly buckets show views only, or the daily average of uniques labelled as such.
- Referrer and page numbers are rolling 14-day totals of the top 10 only.
- Traffic exists only from the first day the collector ran, minus up to 14 days.
- Today's value is partial.

An empty list of referrers or popular pages clears that ranking for the new snapshot.
If either list is malformed, the report keeps the previous traffic snapshot and its
collection day. Referrer names and paths must be nonblank strings. Page titles may
be empty strings.

## Popularity

| Metric | Definition | Chart |
|---|---|---|
| **Stars over time** | Cumulative count of `stargazers.starred_at` | Line. Before the first snapshot the curve contains only people who still star the repository today (un-stars are invisible in history); from the first snapshot on, the line follows `repo_snapshots.stars`. Mark the join |
| **New stars** | Stars gained per bucket | Bars |
| **Forks** | `repo_snapshots.forks` | Line |
| **Release downloads** | Difference of `download_count` between snapshots, per release | Stacked bars per bucket |

## Overview table

One row per tracked repository:

| Column | Definition |
|---|---|
| CI | Worst state among "red now" workflows: red, green, running, or none (no workflows) |
| Last push | `repos.pushed_at`, as an age |
| Open pull requests | Count from `pull_requests` (M6); before that, hidden |
| Open issues | From `issues` (M6). Before that: `open_issues_count`, labelled "issues + pull requests" because that is what GitHub's number is |
| Alerts | Open alerts by highest severity (M5) |
| Stars | Latest snapshot, with the change over the range |
| Views | Sum over the range |
| Unreleased | Commits on the default branch since the latest release (M5) |

Sortable by every column; the default order puts red CI and critical alerts first.

## Pull requests (M6)

Source: `pull_requests`. Bots (`dependabot[bot]`, `renovate[bot]`, logins ending in `[bot]`)
are counted separately and can be filtered out.

| Metric | Definition | Chart |
|---|---|---|
| **Time to merge** | `merged_at − created_at` of merged pull requests, by merge date. For a pull request opened as a draft, measured from the moment it was marked ready when that is known | Median line per bucket + histogram (under 1 h, 1–4 h, 4–24 h, 1–3 d, 3–7 d, over 7 d) |
| **Time to first review** | First review or review comment by someone other than the author, minus `created_at` | Median line |
| **Throughput** | Opened, merged, closed without merge per bucket | Grouped bars |
| **Size vs time** | `additions + deletions` against time to merge | Scatter, logarithmic axes |
| **Open by age** | Open pull requests in buckets: under 1 d, 1–3 d, 3–7 d, 1–4 w, over 4 w | Bars |
| **Waiting for me** | Open, review requested from the signed-in user | List |
| **Mine, waiting** | Open, authored by the user, with the review state | List |

## Issues (M6)

| Metric | Definition | Chart |
|---|---|---|
| **Open over time** | Cumulative opened minus cumulative closed | Two cumulative lines (opened, closed); the gap is the backlog |
| **Time to close** | `closed_at − created_at` of issues closed as completed | Median line + histogram |
| **Time to first response** | First comment by someone other than the author | Median line |
| **Open by label** | Open issues per label; an issue with two labels counts in both | Bars |
| **Stale** | Open, `updated_at` older than `githubMonitoring.staleDays` (default 60) | List |

## Releases (M5)

| Metric | Definition | Chart |
|---|---|---|
| **Cadence** | Days between consecutive published, non-draft releases | Timeline of releases; median interval as a number |
| **Unreleased commits** | `ahead_by` of the default branch against the latest release tag | Number per repository, with the age of the oldest unreleased commit |
| **Lead time** | For each release: time from each commit it contains to `published_at`; median per release | Bars per release |

## Security (M5)

| Metric | Definition | Chart |
|---|---|---|
| **Open alerts** | By kind and severity (`critical`, `high`, `medium`, `low`) | Stacked bars per repository |
| **Open over time** | Reconstructed from `created_at` and `fixed_at` / `dismissed_at` | Stacked area by severity |
| **Time to fix** | `fixed_at − created_at` of fixed alerts | Median per severity |
| **Oldest open** | Age of the oldest open critical or high alert | Number, red above 30 days |

## Code activity (M6)

| Metric | Source | Chart |
|---|---|---|
| Commits per week | `commit_weeks` | Bars |
| Lines added and removed | `commit_weeks` | Mirrored area: additions up, deletions down |
| When work happens | `punch_card` | Heatmap, weekday × hour, **in the times GitHub reports** (commit timestamps' own zone — say so) |
| Contribution calendar | GraphQL calendar | Calendar heatmap, one cell per day |
| Language mix | `languages`, latest | One stacked bar per repository |

## Delivery measures (after M6)

Shown only for a repository with at least 5 releases or deployments in the range.

| Measure | Definition here |
|---|---|
| Deployment frequency | Published releases per week |
| Lead time for changes | Median commit-to-release time |
| Change failure rate | Share of releases followed within 24 h by another release whose name or notes mark a fix or revert — an approximation, labelled as one |
| Time to restore | Median duration of "red now" periods on the default branch |

## Chart components

Built once in `src/webview/charts/`, as SVG, sized by their container:

`LineChart` (one or more series, optional band, gaps), `BarChart` (grouped or stacked,
vertical or horizontal), `Histogram`, `ScatterPlot`, `Heatmap`, `CalendarHeatmap`,
`Sparkline` (for table cells), `StatTile` (number, label, change against the previous period).

Requirements for all of them:

- Colours come from VS Code theme variables (`--vscode-charts-blue`, `-red`, `-green`,
  `-yellow`, `-orange`, `-purple`, `--vscode-foreground`, `--vscode-editorWidget-border`), so
  light, dark and high-contrast themes work without extra code.
- Colour is never the only carrier of meaning: failure and success also differ by position,
  label or pattern.
- Keyboard: a chart is focusable; arrow keys move between data points and announce the value.
- Each chart has an accessible name and the table view as its text alternative.
- No animation that conveys data; respect `prefers-reduced-motion`.
- Axes start at zero for bars and counts. Rates use a 0–100 % axis. Durations pick one unit
  for the whole axis.

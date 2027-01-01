# github-monitoring

[![CI](https://github.com/IvanBBaev/github-monitoring/actions/workflows/ci.yml/badge.svg)](https://github.com/IvanBBaev/github-monitoring/actions/workflows/ci.yml)

Keeps the history of your GitHub repositories that GitHub itself throws away. Traffic (views,
clones, referrers) disappears after 14 days; this tool collects it, together with workflow runs
and daily star and fork counts, into a SQLite file on your machine.

Not affiliated with GitHub.

**Status: early.** The collector and offline overview, CI and traffic reports use simulated GitHub data in tests.
Real accounts still need verification. Further reports, charts and the VS Code extension are
planned in [docs/](docs/README.md). Nothing is published to npm or the Marketplace.

## Try it

Needs Node 22.13 or newer (not 23.0–23.3).

```bash
git clone https://github.com/IvanBBaev/github-monitoring.git
cd github-monitoring
npm install && npm run build

export GH_TOKEN=...            # see below; or sign in with `gh auth login`
node dist/cli.js collect       # fetch everything into ~/.github-monitoring/data.db
node dist/cli.js backfill runs --repo owner/name --since 2026-11 # optional workflow history
node dist/cli.js status        # what is stored, how the last collection went
node dist/cli.js doctor        # check Node and the existing store without migrating it
node dist/cli.js repos         # which repositories are tracked
node dist/cli.js report ci     # stored results for the last 30 days, grouped by workflow
node dist/cli.js report overview # one row per tracked repository
node dist/cli.js report traffic  # stored views and clones for the last 14 days
node dist/cli.js repos untrack owner/name
```

`node dist/cli.js --help` lists every option and exit code.

`doctor` checks the Node version, SQLite schema version, required tables, columns and
unique keys offline. A table restored without its key can reject the next collection or
accumulate duplicates. Duplicate workflow IDs can make a CI report count the same run
twice. The check also covers the keys for daily referrer and page rankings.
The collection journal needs an integer primary key that matches the inserted row ID
so each run can record its outcome.
`doctor` opens the selected store read-only and never creates a missing database or runs migrations.
Use `doctor --db path/to/data.db --json` for structured diagnostics. Exit code 1 means a local
check failed. Token, account, permission and rate-limit checks are still planned.

`collect` refreshes the workflow list for each tracked repository. Use
`collect --areas workflows --repo owner/name` to refresh just that list and the repository
metadata. CI reports use the current workflow name when available and keep the recorded
run name for removed workflows. A failed refresh leaves the previous list in place.
This includes missing or changing workflow counts and lists that end before the reported total.

`backfill runs` requests older history for tracked repositories, starting with the current
UTC month. Repeat `--repo owner/name` to restrict the list. Use `--since YYYY-MM` to stop
after an inclusive month. Otherwise it walks back to repository creation. Each completed
month is saved with its checkpoint. Run the same command after an interruption to resume.
Keep running `collect` for newer activity. Include `--budget 50` to spend at most 50 requests
on this invocation, including the account and repository list. The budget must allow a whole
month to finish for its checkpoint to advance.

### Repository overview

`report overview` lists tracked repositories with failing default branches first.
Repeat `--repo owner/name` to choose repositories. Use `--json` or `--csv` to save the table.
The report shows the last push, open issues and pull requests combined, stars and views.
Only `report ci` changes the exit code for failing builds.

`--range` defaults to 30 days. It controls views and star changes. The change compares
the latest snapshot with the snapshot from the UTC day immediately before the range.
Without that baseline the change is unknown.
With `--range all`, it compares the first and last snapshots. Missing observations
stay blank in CSV and null in JSON. The overview skips stored snapshots and view counts
with invalid calendar dates, just as the traffic report skips invalid days.
A running workflow does not clear an earlier failure
until a newer run finishes.

### CI reports

`report ci` reads the local store without a token. It covers tracked repositories by default.
Repeat `--repo owner/name` to select repositories, including previously collected untracked ones.
Names match regardless of case. An unknown or disappeared repository returns exit code 1.

```bash
node dist/cli.js report ci --by repo --range 90d --json > ci.json
node dist/cli.js report ci --by branch --range 14d --repo owner/name --csv > ci.csv
```

Ranges are `14d`, `30d`, `90d`, `1y` and `all`. CSV rows use `kind` to distinguish group totals,
time buckets and red workflows. Missing observations have blank cells. JSON and CSV rates
are fractions between 0 and 1. See [CI metrics](docs/metrics.md#ci) for the definitions.

The report exits 1 if a workflow's latest completed run on its default branch failed,
even if that run predates the selected range. Use `--no-fail` to keep reporting red workflows
without failing a script for that reason.

### Traffic reports

`report traffic` reads the same local store and accepts the same ranges and repository
filters as `report ci`. It defaults to 14 days. The current UTC day is partial. Collection
can recover at most 14 days of earlier history. A blank CSV cell or a JSON `null` for a
count means the value was unavailable.

```bash
node dist/cli.js report traffic --repo owner/name --json > traffic.json
node dist/cli.js report traffic --range 90d --csv > traffic.csv
```

Views and clones are summed across the selection. Unique visitor and cloner counts appear
only for individual days and repositories. Referrers and pages show each repository's
latest top ten in the selected range. Referrer trends keep each rolling 14-day count
separate because successive snapshots overlap. In CSV, `kind` distinguishes totals,
buckets, daily uniques, snapshot dates, referrers, pages and referrer trends.

### Export local data

`export` writes rows from `repos`, `repo_snapshots`, `traffic_daily`, `traffic_paths`,
`traffic_referrers`, `workflows` or `workflow_runs`. It reads the local database without signing in.
By default it includes tracked repositories still present in the account. Repeat
`--repo owner/name` to select specific repositories, including untracked ones.

```bash
node dist/cli.js export traffic_daily --since 2026-01-01 > daily.csv
node dist/cli.js export workflows --repo owner/name > workflows.csv
node dist/cli.js export workflow_runs --repo owner/name --format json > runs.json
```

`workflows` lists the latest stored definitions, including disabled workflows and those
with no runs. Its rows have no dates, so use `workflow_runs` for a date-filtered history.

`--since` includes the given UTC day. It uses the repository discovery timestamp
(`seen_at`), run creation timestamp (`created_at`), or snapshot day. It skips invalid
calendar dates and accounts for UTC offsets without rewriting the exported timestamps.
Omit the filter to export all stored rows for the selected repositories. CSV is the default.
It leaves missing values blank and prefixes formula-like text with an apostrophe.
Use `--json` for the original strings and nulls. Exports can contain private repository data.

### Token

Create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens)
with **read-only** repository permissions: Metadata, Actions, and Administration (believed to be
what traffic requires; not confirmed yet). The tool only reads from GitHub.

### Schedule

Run it daily; a gap of more than 14 days loses traffic for good. With cron:

```
15 7 * * *  cd /path/to/github-monitoring && node dist/cli.js collect --quiet
```

cron does not see your shell's environment. Prefer `gh auth login` to writing a token into the
crontab, where anyone who can read the file can read it, and make sure `node` and `gh` are on
cron's `PATH`.

## Privacy

Everything collected stays in one file on your machine, in a directory only you can read. The
tool talks to the GitHub API and nothing else. No telemetry. The token is never stored or logged.

## Development

```bash
npm run check    # type check, lint, format, tests with coverage, bundle, audit
```

Tests use a local fake GitHub server: no token and no network needed. The specification and the
[roadmap](docs/roadmap.md) are in [docs/](docs/README.md).

## Licence

[MIT](LICENSE)

# github-monitoring

[![CI](https://github.com/IvanBBaev/github-monitoring/actions/workflows/ci.yml/badge.svg)](https://github.com/IvanBBaev/github-monitoring/actions/workflows/ci.yml)

Keeps the history of your GitHub repositories that GitHub itself throws away. Traffic (views,
clones, referrers) disappears after 14 days; this tool collects it, together with workflow runs
and daily star and fork counts, into a SQLite file on your machine.

Not affiliated with GitHub.

**Status: early.** The collector and offline CI report use simulated GitHub data in tests.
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
node dist/cli.js status        # what is stored, how the last collection went
node dist/cli.js repos         # which repositories are tracked
node dist/cli.js report ci     # stored results for the last 30 days, grouped by workflow
node dist/cli.js repos untrack owner/name
```

`node dist/cli.js --help` lists every option and exit code.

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

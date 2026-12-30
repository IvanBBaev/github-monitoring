# github-monitoring

[![CI](https://github.com/IvanBBaev/github-monitoring/actions/workflows/ci.yml/badge.svg)](https://github.com/IvanBBaev/github-monitoring/actions/workflows/ci.yml)

Keeps the history of your GitHub repositories that GitHub itself throws away. Traffic (views,
clones, referrers) disappears after 14 days; this tool collects it, together with workflow runs
and daily star and fork counts, into a SQLite file on your machine.

Not affiliated with GitHub.

**Status: early.** The collector and its command line work against a simulated GitHub and have
not been proven on real accounts yet. Reports, charts and a VS Code extension for viewing and
managing repositories are specified in [docs/](docs/README.md) but not built. Nothing is
published to npm or the Marketplace.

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
node dist/cli.js repos untrack owner/name
```

`node dist/cli.js --help` lists every option and exit code.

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

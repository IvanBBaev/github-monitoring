# What GitHub data can we show?

Status: analysis, written 2026-12-30 from knowledge of the GitHub REST and GraphQL APIs.
Nothing here was called against the live API yet. Items marked **verify** must be checked
with a real token before we build on them.

## The one constraint that shapes the design

GitHub data falls into two kinds:

| Kind | Examples | Consequence |
|---|---|---|
| **Reconstructable** — every record carries its own timestamps | commits, pull requests, issues, workflow runs, releases, stargazers (`starred_at`) | History can be backfilled at any time, back to the first day of the repository. |
| **Snapshot only** — the API returns the current value or a short window | traffic (14 days), fork and watcher counts, open alert counts, cache and repository size, release download counters, rate limit | History exists only if we poll and store it ourselves. Every day without a collector is lost. |

So the project needs a **collector that runs on a schedule and a local store** (SQLite fits),
and the dashboard reads the store, not the API. The traffic collector is worth starting first,
because that data cannot be recovered later.

## Catalogue

"History" says how far back the data can go on the day we first run.

### 1. CI / GitHub Actions

| What to show | Chart | Source | History |
|---|---|---|---|
| Success rate per workflow and branch | Stacked bars per week, or a line | `GET /repos/{o}/{r}/actions/runs` | Backfill (run records are kept for a limited time — **verify** how long) |
| Run duration and its trend (median, p95) | Line with a band | Same, `run_started_at` → `updated_at` | Backfill |
| Queue time (waiting for a runner) | Line | `.../runs/{id}/jobs`: `created_at` → `started_at` | Backfill |
| Slowest jobs and steps | Horizontal bars | `.../runs/{id}/jobs`, the `steps` array | Backfill |
| Flaky workflows (failed, then passed on re-run of the same commit) | Table with a rate | Runs grouped by `head_sha`, `run_attempt` | Backfill |
| What is red right now on the default branch | Status tiles | Latest run per workflow | Live |
| Minutes used per workflow and runner OS | Stacked bars | Run usage endpoint, billing usage — **verify** availability for a personal account | Partly |
| Cache and artifact storage | Line | `.../actions/cache/usage`, `.../actions/artifacts` | Snapshot |

### 2. Pull requests and review

| What to show | Chart | Source | History |
|---|---|---|---|
| Time to merge (open → merged) | Histogram, plus median per week | GraphQL `pullRequests` | Backfill |
| Time to first review | Line (median per week) | GraphQL `reviews`, `timelineItems` | Backfill |
| Size of a PR (lines, files) against time to merge | Scatter | `additions`, `deletions`, `changedFiles` | Backfill |
| Opened, merged and closed per week | Grouped bars | Same | Backfill |
| Open PRs by age | Bars in age buckets | Same | Live |
| Waiting for me / waiting for others | Two lists | Search: `review-requested:@me`, `author:@me` | Live |
| Review load per person | Bars | `reviews` | Backfill |

Mostly useful for repositories with more than one contributor. For solo repositories only the
throughput and the "waiting for me" list carry information.

### 3. Issues

| What to show | Chart | Source | History |
|---|---|---|---|
| Open issues over time (burn-up: opened against closed) | Two cumulative lines | `GET /repos/{o}/{r}/issues?state=all` | Backfill |
| Time to close, time to first response | Histogram, median line | Issues plus comments | Backfill |
| Open issues by label and by age | Stacked bars | Same | Live |
| Stale issues (no activity for N days) | Table | `updated_at` | Live |

### 4. Code activity

| What to show | Chart | Source | History |
|---|---|---|---|
| Commits per week | Bars | `.../stats/commit_activity` (last 52 weeks) or the commit list | Backfill |
| Lines added and removed per week | Mirrored area | `.../stats/code_frequency` | Backfill (not served for very large repositories) |
| When the work happens (weekday × hour) | Heatmap | `.../stats/punch_card` | Backfill |
| Contributions per author | Stacked area | `.../stats/contributors` | Backfill |
| Personal contribution calendar across all repositories | Calendar heatmap | GraphQL `contributionsCollection.contributionCalendar` | Backfill, one year per query |
| Language mix | Bar, one per repository | `.../languages` | Snapshot |
| Repository size | Line | `size` on the repository | Snapshot |

The `stats/*` endpoints are computed in the background: the first call answers `202` and the
data arrives on a later call. The collector must retry.

### 5. Popularity and traffic (public repositories)

| What to show | Chart | Source | History |
|---|---|---|---|
| Stars over time | Cumulative line | Stargazers with the `star+json` media type (`starred_at`) | Backfill |
| Forks, watchers | Line | Repository object | Snapshot (fork creation dates can be backfilled from `.../forks`) |
| Views and unique visitors per day | Line, two series | `.../traffic/views` | **14 days only** |
| Clones and unique cloners per day | Line, two series | `.../traffic/clones` | **14 days only** |
| Where visitors come from | Ranked bars | `.../traffic/popular/referrers` | 14 days, top 10 |
| Most visited pages | Ranked bars | `.../traffic/popular/paths` | 14 days, top 10 |
| Release downloads | Line per release | `download_count` on release assets | Snapshot |

Traffic needs push access to the repository.

### 6. Releases and delivery

| What to show | Chart | Source | History |
|---|---|---|---|
| Release cadence (days between releases) | Timeline, or bars | `GET /repos/{o}/{r}/releases` | Backfill |
| Commits since the last release (unreleased work) | Number per repository | `.../compare/{tag}...{default_branch}` | Live |
| Lead time: commit → release that contains it | Histogram | Commits plus tags | Backfill |
| Deployments per environment | Timeline | `.../deployments` and their statuses | Backfill, if environments are used |

With CI failures and deployments this gives the four DORA measures (deployment frequency, lead
time, change failure rate, time to restore), provided that "release" or "deployment" is a
meaningful event in the repository.

### 7. Security and dependencies

| What to show | Chart | Source | History |
|---|---|---|---|
| Open Dependabot alerts by severity | Stacked bars per repository | `.../dependabot/alerts` | Backfill (`created_at`, `fixed_at`, `dismissed_at`) |
| Time to fix an alert | Histogram | Same | Backfill |
| Code scanning and secret scanning alerts | Count tiles, trend line | `.../code-scanning/alerts`, `.../secret-scanning/alerts` | Backfill |
| Open Dependabot PRs and their age | Table | PRs by author `dependabot[bot]` | Live |
| Dependency count, by ecosystem | Number | `.../dependency-graph/sbom` | Snapshot |

### 8. Repository health (a checklist, not a chart)

One row per repository, one column per check: branch protection or ruleset on the default
branch, licence, README, SECURITY.md, CI present, Dependabot enabled, secret scanning enabled,
days since the last commit, stale branches, community profile score
(`.../community/profile`).

### 9. Personal inbox

Unread notifications by reason, review requests, mentions, assigned issues. Source:
`GET /notifications` and the search API. **Verify:** the notifications endpoint has
historically worked only with a classic token, not a fine-grained one.

### 10. Account-level

API rate limit left (`GET /rate_limit`), Actions minutes and storage used against the plan,
package storage. Copilot usage metrics exist only for organisations and enterprises, so they
are out of reach for a personal account.

## Limits to design around

- **Rate limit:** 5 000 REST requests per hour with a token; GraphQL has a separate
  5 000-point budget; search allows 30 requests per minute. Use conditional requests
  (`ETag` / `If-None-Match`) — a `304` does not count against the limit.
- **Per-run detail is expensive:** jobs and steps cost one request per run. Backfill them
  once and store them; never refetch a completed run.
- **Token:** a fine-grained personal access token, read-only, with: Metadata, Contents,
  Actions, Pull requests, Issues, Administration (traffic — **verify**), Dependabot alerts,
  Code scanning alerts, Secret scanning alerts. Keep it in the OS keychain, not in `.env`.
- **Scope:** only GitHub.

## Recommended order

1. **Collector and store, with traffic first.** The only data that is lost by waiting.
2. **CI panel:** success rate, duration trend, what is red now. Highest daily value, and all
   of it can be backfilled.
3. **Overview table:** one row per repository — last commit, CI status, open PRs and issues,
   open alerts, stars, unreleased commits.
4. **Stars and traffic charts**, once a few weeks of snapshots exist.
5. **Security panel.**
6. PR and issue analytics, DORA — only for repositories with enough activity to make the
   numbers mean something.

## Open decisions

All of these were decided after this analysis was written; see [decisions.md](decisions.md).
In short: every repository the account can see is in scope with an opt-out, the product is a
VS Code extension plus a CLI on one shared core, and the extension can also change things on
GitHub. Where this analysis and the later documents disagree (for example the read-only
token), the later documents are right.

# GitHub API

Everything here was written from knowledge of the API and **has not been run against
github.com**. The first task of M1 is to confirm it with a real token; the list of points to
confirm is at the end.

REST root: `https://api.github.com` (configurable). GraphQL: `POST /graphql` on the same root.

## Client contract (`src/core/github/client.ts`)

One class, `GitHubClient`, is the only code that performs HTTP.

```ts
new GitHubClient({
  token: string,
  baseUrl?: string,                 // default https://api.github.com
  cache?: HttpCache,                // the store implements it
  reserve?: number,                 // default 100
  fetch?, sleep?, now?, userAgent?  // injectable for tests
})

client.get<T>(path, { query?, accept?, retryOn202? }): Promise<T>
client.pages<T>(path, { query?, accept?, itemsKey? }): AsyncGenerator<T[]>
client.graphql<T>(query, variables): Promise<T>
client.send<T>(method: "POST" | "PATCH" | "PUT" | "DELETE", path, body?): Promise<T | undefined>

client.requests        // sent, including those answered 304
client.notModified     // answered 304
client.rateLimit       // { limit, remaining, resetAt } from the latest response, or undefined
```

Required behaviour:

| Topic | Rule |
|---|---|
| Origin | A URL outside the API root's origin is refused before the token is sent |
| Time | A request is given up after 30 s; an optional `signal` aborts requests in flight |
| Headers | `Authorization: Bearer <token>`, `Accept: application/vnd.github+json` unless overridden, `X-GitHub-Api-Version: 2022-11-28`, `User-Agent: github-monitoring/<version>` |
| URL | `baseUrl` + `path` by string concatenation (so a GitHub Enterprise root such as `/api/v3` survives); an absolute URL is used as given; `undefined` query values are dropped |
| Pagination | `pages` requests `per_page=100` and follows the `Link` header's `rel="next"` URL. Relative links resolve against the current page. Relation lists and quoted titles are supported. The caller can stop early. A repeated page URL stops the walk with an error before another request |
| Wrapped lists | `itemsKey` unwraps lists such as `{ workflow_runs: [...] }`. A response that is not a list is an error |
| Conditional requests | For a GET with a cache entry send `If-None-Match`. On `304` use the cached body and follow the response's `Link` header when present, otherwise the cached next-page URL. On `200` with an `ETag` store the body, ETag and next-page URL only after parsing valid JSON. A `304` does not count against the rate limit |
| Repository listing | A `304` without `Link` on a full final page of `/user/repos` cannot confirm the end of the list. Request the next page under the same cache, rate limit and request budget before accepting the listing |
| Workflow definitions | When a full cached page and its `304` both lack `Link`, request another page if the count still promises more definitions. Only a complete list replaces the stored workflows |
| Regular workflow runs | If a full cached page and its `304` both lack `Link`, probe the next page only when `total_count` promises more runs and the collector still needs them. Monthly backfill uses date windows instead |
| Rate limit, reading | After every response read `x-ratelimit-limit`, `-remaining`, `-reset` into `client.rateLimit`. Keep the last complete snapshot if any counter is missing, malformed or outside the safe integer range, or the reset is not a valid positive Unix timestamp. |
| Rate limit, reserve | Before sending: if `remaining <= reserve` and the reset time is in the future, throw `RateLimitError` without sending. A valid remaining count and reset time still protect the reserve if the total is missing. The reserve leaves room for the user's other tools on the same token |
| Rate limit, refusal | A `403` or `429` with `x-ratelimit-remaining: 0`, or with a `Retry-After` header (secondary limit), is a `RateLimitError`. A valid `Retry-After` takes precedence. Otherwise an exhausted response uses its own valid reset even without the total. If the reset is missing or invalid, the error has no deadline. The last complete status snapshot never supplies the retry time. |
| Retry time | Accept `Retry-After` as whole nonnegative seconds or an HTTP date such as `Thu, 01 Jan 1970 00:01:00 GMT`. An invalid delay still stops collection. When primary quota remains, report the refusal without a deadline. |
| 202 | With `retryOn202`, wait 1 s, 2 s, 4 s, 8 s between attempts, five attempts in all, then throw "still computing". Without the option, return the response |
| Errors | Any other non-2xx is a `GitHubError { status, method, url, message }`, where the message is the `message` field of GitHub's JSON body, or the first 200 characters of the body |
| Empty body | `204` and other empty bodies return `undefined` |
| Writes | `send` never uses the cache, sends `Content-Type: application/json` when there is a body |
| GraphQL | Errors in the `errors` array of a `200` response are thrown as `GitHubError`; the rate-limit cost is read from the `rateLimit { cost remaining resetAt }` field that every query must request |
| Secrets | The token never appears in an error, a log line or the cache |

No automatic retry of failed requests other than the 202 case: the collector's idempotence
makes "run again" the retry.

## Limits

| Limit | Value | Handling |
|---|---|---|
| REST, authenticated | 5 000 requests an hour per user | Reserve, conditional requests |
| GraphQL | 5 000 points an hour, separate budget | Request `rateLimit` in every query; page size 50 for nested connections |
| Search | 30 requests a minute | Used only for "waiting for me" lists; at most one search per list per collection |
| Secondary limits | Bursts and concurrency | Requests are sent **one at a time**, never in parallel; at most one write a second |
| Pagination depth | Some lists stop at 1 000 results (search) | Not used for history |

Cost of one collection (M1 areas) for N tracked repositories: 1 request for the list per 100
repositories, 4 for traffic and at least 1 for workflow runs per repository. With ETags most
of these return `304` and cost nothing. For 100 repositories: about 500 requests at worst.

## Endpoints: read

| Area | Request | Fields used | Milestone |
|---|---|---|---|
| Account | `GET /user` | `login` | M1 |
| Repositories | `GET /user/repos?affiliation=owner,collaborator,organization_member&sort=full_name` | `id, full_name, private, fork, archived, default_branch, description, homepage, topics, pushed_at, stargazers_count, forks_count, open_issues_count, size, permissions.push, permissions.admin` | M1 |
| Traffic | `GET /repos/{o}/{r}/traffic/views` | `views[].timestamp, count, uniques` | M1 |
| | `GET /repos/{o}/{r}/traffic/clones` | `clones[].timestamp, count, uniques` | M1 |
| | `GET /repos/{o}/{r}/traffic/popular/referrers` | `referrer, count, uniques` | M1 |
| | `GET /repos/{o}/{r}/traffic/popular/paths` | `path, title, count, uniques` | M1 |
| Workflow runs | `GET /repos/{o}/{r}/actions/runs` (list under `workflow_runs`, newest first) | `id, workflow_id, name, head_branch, head_sha, event, status, conclusion, run_attempt, created_at, run_started_at, updated_at, html_url` | M1 |
| Workflows | `GET /repos/{o}/{r}/actions/workflows` (under `workflows`) | `id, name, path, state` | M2 |
| Jobs | `GET /repos/{o}/{r}/actions/runs/{id}/jobs` (under `jobs`) | `id, name, status, conclusion, created_at, started_at, completed_at, labels, steps[]` | M5 |
| Cache usage | `GET /repos/{o}/{r}/actions/cache/usage` | `active_caches_size_in_bytes, active_caches_count` | M5 |
| Stargazers | `GET /repos/{o}/{r}/stargazers` with `Accept: application/vnd.github.star+json` | `starred_at, user.id, user.login` | M5 |
| Releases | `GET /repos/{o}/{r}/releases` | `id, tag_name, name, draft, prerelease, created_at, published_at, body, assets[].id, name, download_count` | M5 |
| Unreleased work | `GET /repos/{o}/{r}/compare/{tag}...{default_branch}` | `ahead_by` | M5 |
| Dependabot alerts | `GET /repos/{o}/{r}/dependabot/alerts` | `number, state, security_advisory.severity, .summary, dependency.package.name, created_at, fixed_at, dismissed_at, dismissed_reason, html_url` | M5 |
| Code scanning | `GET /repos/{o}/{r}/code-scanning/alerts` | `number, state, rule.severity, rule.security_severity_level, rule.description, created_at, fixed_at, dismissed_at, html_url` | M5 |
| Secret scanning | `GET /repos/{o}/{r}/secret-scanning/alerts` | `number, state, secret_type_display_name, created_at, resolved_at, resolution, html_url` | M5 |
| Health | `GET /repos/{o}/{r}/community/profile`, `GET /repos/{o}/{r}/rulesets`, `GET /repos/{o}/{r}/branches/{b}/protection` | presence checks | M5 |
| Pull requests | GraphQL `repository.pullRequests` ordered by `UPDATED_AT` desc | see [data-model.md](data-model.md) | M6 |
| Issues | GraphQL `repository.issues` ordered by `UPDATED_AT` desc | see [data-model.md](data-model.md) | M6 |
| Labels, milestones | `GET /repos/{o}/{r}/labels`, `GET /repos/{o}/{r}/milestones?state=all` | | M6 |
| Waiting for me | `GET /search/issues?q=is:pr+is:open+review-requested:@me` and `…+author:@me` | | M6 |
| Code activity | `GET /repos/{o}/{r}/stats/commit_activity`, `/stats/code_frequency`, `/stats/punch_card` with `retryOn202` | | M6 |
| Contribution calendar | GraphQL `viewer.contributionsCollection(from, to).contributionCalendar` | `weeks[].contributionDays[].date, contributionCount` | M6 |
| Languages | `GET /repos/{o}/{r}/languages` | map language → bytes | M6 |
| Notifications | `GET /notifications?all=false` | `id, reason, unread, updated_at, subject.title, .type, .url, repository.id` | M6 |
| Rate limit | `GET /rate_limit` (free) | `resources.core, graphql, search` | M2 |

A `404` or `403` on the alert endpoints means the feature is off or not permitted for that
repository. Record it as "not available" for the repository, do not report it as an error on
every collection.

The write endpoints are listed with their actions in [editing.md](editing.md).

## Permissions

### CLI: fine-grained personal access token (read-only)

| Repository permission | Level | For |
|---|---|---|
| Metadata | read | Everything (mandatory) |
| Administration | read | Traffic — **verify** which permission traffic needs |
| Actions | read | Workflow runs, jobs, caches |
| Contents | read | Releases, compare |
| Pull requests | read | Pull requests |
| Issues | read | Issues, labels, milestones |
| Dependabot alerts | read | Dependabot alerts |
| Code scanning alerts | read | Code scanning |
| Secret scanning alerts | read | Secret scanning |

A fine-grained token covers one owner (a user or one organisation). Repositories of several
organisations need a classic token with `repo`, or one collection per token (later feature).

### Extension: OAuth scopes of the VS Code GitHub session

`repo`, `read:org`, `notifications`; `workflow` is added only when the user first edits a
workflow file. See [architecture.md](architecture.md), "Authentication".

### What a missing permission looks like

The collector must map these to a clear message, once per repository and area:

| Response | Meaning shown to the user |
|---|---|
| `401` | The token is invalid or expired — sign in again |
| `403` "Resource not accessible by personal access token / integration" | The token lacks the permission for this area — name the permission |
| `403` "Must have push access to repository" | Traffic needs write access to the repository |
| `404` on a repository the listing returned | The token cannot read this area (GitHub hides it as not found) |
| `403` with SSO header (`x-github-sso`) | The organisation requires SSO authorisation of the token — show the URL from the header |

## To verify with a real token (first task of M1)

| # | Point | Why it matters |
|---|---|---|
| V1 | Which fine-grained permission the traffic endpoints require | README token instructions |
| V2 | Whether a `304` response repeats the `Link` header | The cache stores the next-page URL itself, so either answer works; confirm the stored URL stays valid |
| V3 | The exact window of `traffic/views` (14 days including today?) and whether days without visits are omitted | Zero-filling rule in [data-model.md](data-model.md) |
| V4 | How long workflow runs stay listed | How far CI history can be backfilled |
| V5 | That `/user/repos` returns `permissions` and `topics` with the default media type | Repos collector. Also: whether `permissions.push` describes the user or the token — if a read-only token reports `false`, traffic would be skipped silently |
| V6 | Whether `/notifications` works with a fine-grained token | CLI support for the inbox |
| V7 | Whether `stats/code_frequency` is refused for large repositories and with which status | Fallback for the lines-changed chart |
| V8 | Whether billing usage endpoints exist for a personal account | "Minutes used" panel |
| V9 | That VS Code 1.101's extension host loads `node:sqlite` | Decision D5 |
| V10 | The OAuth scopes VS Code's GitHub provider can grant, and that `notifications` is among them | Inbox in the extension |

Write the result and the date next to each point when it is checked.

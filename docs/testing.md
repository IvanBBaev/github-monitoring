# Testing

## Principles

- **No test talks to github.com.** Everything runs against a fake GitHub server started
  inside the test process. Tests need no token and no network.
- **Tests state behaviour, not implementation.** A test name is a sentence about what the
  product does ("a second collection on the same day adds no rows").
- **Core is tested as core, CLI through `main()`, extension through a stubbed `vscode`,
  webview components by rendering them.** One smoke test spawns the real CLI binary.
- The built-in runner: `node --test` on compiled files. No test framework dependency.
- A bug fix starts with a test that fails for the bug.

## The fake GitHub server (`test/fake-github/`)

A local `node:http` server on `127.0.0.1` and a random port; the client is pointed at it
through `baseUrl`. It is state plus routes, configured by the test:

```ts
const github = new FakeGitHub()
github.repos = [{ id: 1, full_name: "me/app", push: true, views: [...], runs: [...] }]
await github.start()      // → base URL
github.log                // every request received: "GET /user/repos?per_page=100"
github.requestsTo("/traffic")   // count of matching requests
github.remaining = 3      // rate limit left
github.pending202.set(path, 2)  // answer 202 twice, then the data
github.written            // bodies received by write requests
```

It must imitate the behaviours the client depends on:

| Behaviour | Detail |
|---|---|
| Authentication | `401 Bad credentials` unless `Authorization: Bearer test-token` |
| Pagination | Honours `per_page` and `page`, sends a `Link` header with an absolute `rel="next"` URL |
| Wrapped lists | `{ total_count, workflow_runs: [...] }` for runs, and the same shape for other wrapped lists |
| ETag | Sends an `ETag` computed from the body; answers `304` without a body when `If-None-Match` matches; a `304` does not reduce `remaining` |
| Rate limit | Sends the three `x-ratelimit-*` headers on every response; at `remaining = 0` answers `403` with `x-ratelimit-remaining: 0`; can be told to answer with `Retry-After` |
| 202 | Configurable per path |
| Failures | Any route can be told to answer a given status once or always |
| Ordering | Runs newest first, as GitHub does |
| Writes | Applies the change to its state, so a following read returns the new value (needed by the verify step of actions) |
| GraphQL | `POST /graphql` answering the queries the product sends, matched by operation name |

The fake grows with the product: a new endpoint is added to the fake in the same change that
starts using it. Its own behaviour is covered by the client tests.

## Required test cases

The lists are the minimum for each milestone.

### Client (M1)

- `pages` follows the `Link` header to the end of the list.
- `pages` unwraps a list under `itemsKey`; a non-list is an error.
- A caller that stops iterating causes no further requests.
- An unchanged response is served from the cache, counted in `notModified`, and costs no
  rate limit; pagination still works from cached pages.
- A changed response replaces the cache entry.
- `403` with `x-ratelimit-remaining: 0` → `RateLimitError` with the reset time.
- `429` or `403` with `Retry-After` → `RateLimitError` with the retry time.
- The client refuses to send once `remaining <= reserve`, and sends again after the reset.
- `retryOn202` retries until data arrives; gives up after five attempts with a clear error;
  without the option a `202` is returned as is.
- A `4xx`/`5xx` becomes `GitHubError` with status and GitHub's message; a non-JSON error
  body does not crash.
- `send` posts a JSON body, returns the answer, and returns `undefined` for `204`.
- The token appears in no thrown error.
- A base URL with a path (`/api/v3`) is preserved.

### Store (M1)

- A new file gets the full schema and the current `user_version`.
- Reopening runs no migration twice.
- A store from each earlier release migrates to the current schema with its rows intact
  (fixtures kept under `test/fixtures/stores/`).
- A store with a higher version than the code knows is refused.
- `upsertRepo` never changes `tracked`.
- `setTracked` matches names case-insensitively and returns the names it did not find.
- Views and clones upserts do not overwrite each other's columns.
- A failing transaction leaves no partial rows.

### Collection (M1)

- A collection stores repositories, snapshots, traffic and workflow runs (assert rows).
- Traffic is not requested for a repository without push access.
- A second collection on the same day adds no rows and is answered entirely with `304`.
- Today's partial traffic count is replaced by a later, larger one.
- An untracked repository is listed, not collected, and stays untracked.
- With auto-tracking off, a new repository is not collected and gets no snapshot.
- Paging through runs stops at the first page with nothing new (assert request count).
- The first collection of a busy repository is capped by `maxRunPages`.
- A re-run of a stored run updates its row.
- A failure in one repository is recorded and the others are still collected.
- A repository that disappears is marked gone and keeps its history; one that returns is
  un-gone.
- A repository list that fails half-way marks nothing as gone.
- Running out of rate limit stops the collection, sets `rateLimited`, sends nothing further
  and stores no half-read set.
- A renamed repository keeps its id and its rows.
- A second account is refused (decision D9).
- Two collections at once: the second returns `skipped: "locked"`; a lock with an old
  heartbeat is taken over.

### CLI (M1, M2)

- `collect` then `status` reports what was stored.
- `repos` lists; `track`, `untrack`, `--all`, `auto on|off` work; an unknown name exits 1 and
  names it.
- `collect` without a token exits 1 and explains how to provide one. (Run with an empty
  `PATH` so a real `gh` on the machine cannot supply a token.)
- Exit codes 2 (usage), 3 (rate limit), 4 (locked).
- `--json` output parses and has the documented shape.
- The real binary runs `--version` and `status`, and standard error does not contain the
  SQLite experimental notice.
- Reports: each prints the same numbers as the metric function for a fixed store.

### Metrics (M2 onward)

For each metric in [metrics.md](metrics.md): a normal case, the empty case, the small-sample
rule, bucket boundaries (a run at `23:59:59Z` Sunday and `00:00:00Z` Monday land in
different ISO weeks), gaps where nothing was collected, and aggregation across repositories.
Success rate excludes cancelled and skipped runs. Unique visitors are never summed.

### Extension (M3)

With `vscode` replaced by a stub module:

- `activate` registers every contributed command and view and does not prompt for sign-in.
- The manifest and the code agree: every command, view and setting in `package.json` is
  used, and every one used is declared.
- The message router rejects unknown types, names and malformed params.
- Query handlers cannot write (they receive a read-only store handle).
- The status bar shows the number of red default-branch workflows.
- A notification is raised on green → red, not on the first collection, not twice.
- The scheduler collects when due, skips when locked, aborts on deactivate.
- The webview HTML has a CSP without `unsafe-inline` scripts or remote origins.

### Webview (M3)

Components rendered to a string or a DOM shim:

- Each chart: series drawn, gaps left open, empty state, accessible name, table alternative.
- Each page: every state listed in [extension.md](extension.md) ("States every page must handle").
- Text from GitHub containing HTML is displayed as text.

### Actions (M4 onward)

For the `execute` path:

- A `safe` action sends one request, verifies, updates the store, logs `done`.
- A `confirm` action sends nothing when the dialog is declined, and logs `cancelled`.
- Input that fails validation sends nothing.
- No permission → refused before any request.
- Nothing to change → no request.
- Target changed since the form loaded → `conflict` with both versions, no write.
- A failing write logs `failed` with GitHub's message and leaves the store unchanged.
- A network error after sending → `verify` decides the reported outcome.
- With `editing.enabled = false` every action is refused.
- The log entry holds before and after values and contains no token.
- No code outside `execute.ts` calls `client.send` (a test greps the source).
- Bulk: partial failure does not stop the batch; cancel stops between repositories; every
  repository has its own log entry with the shared `batch_id`.

And for every registered action: the request it builds for a sample input (method, path,
body), and its `undo` where defined.

## Manual checks before a release

Not automatable; listed in the release checklist ([publishing.md](publishing.md)):

- Install the VSIX in a clean VS Code profile on macOS and Windows; sign in; first collection.
- The panel in light, dark and high-contrast themes, at 600 px and full width.
- Keyboard-only walk through every page.
- One real write of each tier against a throw-away repository.
- `npx github-monitoring@<version> collect` from the published tarball on a clean machine.

## Quality gates

`npm run check` runs, in order, and fails on the first problem:

1. `tsc --noEmit` with `strict`, `noUncheckedIndexedAccess`, `noUnusedLocals`.
2. Lint (ESLint with the TypeScript rules; no warnings allowed).
3. Format check (Prettier).
4. Tests, with coverage from `node --test --experimental-test-coverage`; thresholds: 90 %
   lines for `src/core`, 80 % overall. The threshold is enforced by the script, not claimed
   in a badge.
5. Bundle build.
6. `npm audit --omit=dev` with zero findings.

CI runs the same command on macOS, Windows and Ubuntu, on the lowest supported Node and the
current one. A gate that is skipped must be removed from the workflow, not left as a step
that always passes.

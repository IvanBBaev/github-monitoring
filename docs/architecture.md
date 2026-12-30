# Architecture

## Layers

```
┌────────────────────────── VS Code ──────────────────────────┐
│  Webview (Preact, SVG charts)   ← messages →  Extension host │
│  draws pages, holds no secrets                 src/extension │
└──────────────────────────────────────────────────┬──────────┘
                                                    │ calls
          CLI  src/cli  ───────────── calls ───────►│
                                                    ▼
                                    ┌──────────── src/core ────────────┐
                                    │ metrics   pure: rows → series    │
                                    │ actions   writes to GitHub + log │
                                    │ collect   GitHub → store         │
                                    │ store     SQLite                 │
                                    │ github    HTTP client            │
                                    └──────────────┬───────────────────┘
                                                   ▼
                                  api.github.com        ~/.github-monitoring/data.db
```

Rules that keep the layers apart:

- `src/core` **must not** import `vscode`. Everything in it runs under plain Node, which is
  what makes it testable and usable from the CLI.
- `src/core/metrics` is pure: no I/O, no clock. It receives rows and a "now" value and returns
  data ready to draw. The same functions feed CLI tables and webview charts.
- `src/webview` must not import from `src/core` or `src/extension` except shared **types**
  (`src/shared`). It runs in a browser sandbox.
- Only `src/core/github` talks HTTP. Only `src/core/store` runs SQL.

## Module layout

```
src/
  index.ts                 CLI entry (shebang); installs the warning filter, then loads cli/main
  cli/
    main.ts                main(argv, io) → exit code; no direct use of process.* inside
    commands/              one file per command
    format.ts              tables, durations, dates for terminal output
  core/
    github/
      client.ts            GitHubClient: requests, pagination, ETag cache, rate limit, 202 retry
      types.ts             API response types (only the fields we read)
    store/
      store.ts             Store: opens the file, migrations, transactions
      migrations.ts        ordered list of SQL migrations
                           (split its queries by area once it outgrows one file)
      lock.ts              collection lock
    collect/
      collect.ts           orchestrates one collection
      account.ts           refuses a second account
      repos.ts traffic.ts runs.ts …   one collector per data area
      explain.ts           turns a failure into a sentence that says what to do
    metrics/               one file per page (ci.ts, traffic.ts, …)
    actions/
      registry.ts          the list of write actions and their metadata
      execute.ts           validate → fetch current → send → verify → audit
      audit.ts             activity log
    auth.ts                token lookup for the CLI
    paths.ts               default store location
    version.ts             version from package.json
  shared/
    protocol.ts            message types between extension host and webview
    model.ts               view models returned by metrics
  extension/
    extension.ts           activate / deactivate
    session.ts             GitHub sign-in, scopes
    scheduler.ts           periodic collection, lock handling
    statusBar.ts tree.ts notifications.ts
    panel.ts               the application webview panel, message router
    confirm.ts             native confirmation dialogs
  webview/
    main.tsx               app shell, router
    pages/                 one file per page
    charts/                SVG chart components
    components/            tables, forms, drawer, filter bar
    api.ts                 typed request/response over postMessage
test/
  fake-github/             local HTTP server that imitates the API
  core/ cli/ extension/ webview/
```

## Processes and who may do what

| Process | Has the token | Opens the store | Calls GitHub |
|---|---|---|---|
| Extension host | yes (from VS Code's session, in memory only) | yes | yes |
| Webview | **no** | **no** | **no** |
| CLI | yes (environment or `gh`) | yes | yes, read-only |

Several processes can run at once: two VS Code windows and a scheduled CLI run. Therefore:

- The store is opened in WAL mode with a busy timeout, so readers never block.
- **Only one collection runs at a time**, enforced by a lock in the store
  ([collection.md](collection.md), "Lock"). A process that cannot take the lock skips its
  collection and reads what the other one writes.
- After any write to the store the extension host tells its webview which areas changed.
  Other windows notice through a cheap poll of the `collections` and `audit_log` tables
  (every 30 seconds while the panel is visible).

## Data flow: read

1. A collection (scheduled, or started by the user) fetches from GitHub and writes rows.
2. The webview asks for a page: `query.ci { repos, range }`.
3. The host reads rows from the store, runs the `metrics` function, returns a view model.
4. The webview draws it. No page ever waits on the network.

A page shows when its data was last collected and offers "Refresh", which runs a collection
limited to that area.

## Data flow: write

1. The user edits something in the webview and presses Save.
2. The webview sends `action.run { action, target, input }`.
3. The host looks the action up in the registry, validates the input, fetches the current
   state of the target from GitHub and compares it with what the form was loaded from.
4. If the action needs confirmation, the host shows a **native modal dialog** that names the
   repository and the change. A webview cannot fake or skip this step.
5. The host sends the request, reads the result back, updates the store, writes the activity
   log entry, and answers the webview.

Full rules in [editing.md](editing.md).

## Authentication

### Extension

`vscode.authentication.getSession("github", scopes, { createIfNone })`.

- At activation: `createIfNone: false`. No sign-in prompt appears until the user opens the
  panel or runs a command.
- Scopes are requested **in two steps** so that a user who only wants dashboards never grants
  write access to more than is needed — but note that GitHub's OAuth scopes are coarse:

  | Step | Scopes | Unlocks |
  |---|---|---|
  | Read | `repo`, `read:org`, `notifications` | Listing private repositories, traffic, Actions, alerts, notifications |
  | Write to workflows | adds `workflow` | Editing files under `.github/workflows` (editing tier 4 only) |

  `repo` already includes write access to repositories; GitHub has no read-only OAuth scope
  for private repositories. The product therefore enforces "no surprise writes" itself
  (confirmation and the activity log), and the README must say so plainly.
- React to `vscode.authentication.onDidChangeSessions`: drop the cached token, re-check the
  account against the store (decision D9).

### CLI

`GH_TOKEN` → `GITHUB_TOKEN` → `gh auth token`. For a scheduled job the recommended token is a
**fine-grained personal access token with read-only permissions** listed in
[github-api.md](github-api.md).

## Store location

Default `~/.github-monitoring/data.db` on every platform, created with a directory mode of
`0700`. Overridden by `--db`, by `GITHUB_MONITORING_DB`, or by the extension setting
`githubMonitoring.storePath`. CLI and extension use the same default so that they share data.

## Security rules

1. The token exists only in memory. It never reaches the webview, the store, a log, an
   error message or the activity log. Error text from the API is passed on, request headers
   never are.
2. Webview: `Content-Security-Policy` with `default-src 'none'`, scripts only by nonce,
   styles and images only from the extension's own resource root, no remote origin, no
   `unsafe-eval`. `localResourceRoots` limited to the bundled webview folder.
3. Every message from the webview is validated against the protocol schema in the host.
   Unknown message types and extra fields are rejected.
4. Text that came from GitHub (titles, bodies, names, referrer strings) is untrusted. It is
   rendered as text, never as HTML. Markdown bodies are shown as plain text in v1.
5. The client refuses to send the token to any origin other than the API root, whatever URL a
   response links to. `gh` is asked for the token of exactly that host.
6. Links open through `vscode.env.openExternal` after checking that the URL starts with the
   configured GitHub web origin.
7. The store contains private repository data. It is created readable by the owner only and
   its location is documented in the README privacy section.
8. Destructive actions are confirmed by a native dialog in the host (see [editing.md](editing.md)).
9. The extension declares its behaviour for untrusted workspaces (`capabilities.untrustedWorkspaces`):
   supported, because it reads nothing from the workspace.

## Errors

- `GitHubError` carries status, method, URL and GitHub's message. `RateLimitError` extends it
  and carries the reset time.
- A collector failure is recorded per repository and area and the collection goes on. A
  rate-limit failure stops the collection.
- The webview shows errors next to the thing that failed (a panel, a form), with the action
  that fixes it when there is one: "Sign in", "Grant access", "Retry after 14:05".
- Nothing fails silently: every caught error is either shown or written to the
  "GitHub Monitoring" output channel.

## Build

- `tsc` for type checking the whole project (`noEmit`).
- esbuild produces three bundles: `dist/cli.js` (Node, ESM), `dist/extension.js` (Node,
  CommonJS — the format VS Code loads), `dist/webview.js` plus `dist/webview.css` (browser).
- `node:sqlite` and `vscode` are external to the bundles.
- Tests run with the built-in `node --test` against compiled test files.
- `npm run check` = type check + lint + tests + bundle; it is the single gate used locally
  and in CI.

## Platform requirements

Node `^22.13.0 || >=23.4.0`, VS Code `^1.101.0` (decision D5). macOS, Windows and Linux are
all first-class: no shell scripts in the runtime path, no POSIX-only paths, file locking
through the database and not through the file system.

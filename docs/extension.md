# VS Code extension

The extension is the application. It must feel like a desktop program for managing GitHub
repositories that happens to open inside VS Code.

## Parts

| Part | VS Code API | Purpose |
|---|---|---|
| **Application panel** | `WebviewPanel` in the editor area, one instance | Pages, charts, lists, edit forms |
| **Side bar** | View container in the activity bar with two tree views | Quick status and entry points without opening the panel |
| **Status bar item** | `StatusBarItem`, left side | Failing builds at a glance |
| **Notifications** | `window.showInformationMessage` / `showWarningMessage` | A build turned red, a critical alert appeared |
| **Commands** | Command palette | Everything reachable by keyboard |
| **Output channel** | "GitHub Monitoring" | Collection log and errors |

## Application panel

### Shell

```
┌──────────────────────────────────────────────────────────────────────────┐
│  [Repositories ▾ all 12]  [Range ▾ 30 days]        ⟳ Refresh   ● 3 min ago │  top bar
├────────────┬─────────────────────────────────────────────────────────────┤
│ Overview   │                                                             │
│ CI         │                    page content                             │
│ Traffic    │                                                             │
│ Popularity │                                                  ┌──────────┤
│ Pull req.  │                                                  │  detail  │
│ Issues     │                                                  │  drawer  │
│ Releases   │                                                  │          │
│ Security   │                                                  │          │
│ Code       │                                                  │          │
│ Inbox      │                                                  │          │
│ ────────── │                                                  │          │
│ Repos      │                                                  │          │
│ Activity   │                                                  │          │
│ Settings   │                                                  └──────────┤
└────────────┴─────────────────────────────────────────────────────────────┘
```

- **Navigation rail** on the left. Pages that are not delivered yet are not shown.
- **Top bar**: repository filter (all tracked, or a multi-selection with search), time range,
  Refresh for the current page, and the age of the data. While a collection runs the age is
  replaced by progress ("7 of 12 repositories").
- **Detail drawer** on the right opens when a row is selected (a run, a pull request, an
  issue, an alert, a repository). It shows details and the actions for that item. `Esc`
  closes it.
- Filter, range, current page and open item are stored in `ui_state` and restored when the
  panel reopens or VS Code restarts (`WebviewPanelSerializer`).
- The panel is created with `retainContextWhenHidden: false`; state is restored from
  `ui_state` and `getState()`, so a hidden panel costs no memory.
- One panel per window. The open command reveals the existing one.

### Pages

Numbers and charts are defined in [metrics.md](metrics.md); actions in [editing.md](editing.md).

| Page | Milestone | Content |
|---|---|---|
| **Overview** | M3 | Stat tiles (repositories, red builds, open alerts, views in range). The overview table, sortable, with a sparkline per row. Clicking a row filters the whole panel to that repository and opens its drawer |
| **CI** | M3 | "Red now" list at the top. Success rate, outcome bars, duration chart. Table of workflows (runs, success rate, median duration, flaky rate). Table of recent runs with status, branch, event, duration, link. From M4 the drawer of a run offers re-run, re-run failed jobs, cancel; a workflow offers run manually, enable, disable |
| **Traffic** | M3 | Views and clones charts, totals, referrers, popular pages, a per-repository table. A banner states since when data exists and that today is partial |
| **Repositories** | M3 | Every visible repository with its tracked switch, visibility, notes (fork, archived, no traffic access), search, "track all", "untrack all", the auto-track switch. From M4: edit description, homepage, topics, features and merge options in the drawer; from M6: bulk edit |
| **Activity** | M4 | The activity log: time, actor, action, target, result; expand for before and after; Revert where possible |
| **Popularity** | M5 | Stars over time, new stars, forks, release downloads |
| **Releases** | M5 | Timeline, unreleased commits per repository, list of releases; draft, edit, publish |
| **Security** | M5 | Open alerts by severity, trend, time to fix, list with filters; dismiss and reopen; health checklist per repository |
| **Pull requests** | M6 | "Waiting for me", "Mine", all open by age, the charts; drawer with details and actions |
| **Issues** | M6 | Backlog chart, by label, stale list, all open; create and edit |
| **Code** | M6 | Commits, lines changed, heatmap, calendar, languages |
| **Inbox** | M6 | Notifications grouped by repository and reason; mark read / done |
| **Settings** | M3 | The extension's settings with explanations, the account, store location and size, permissions granted and what each unlocks, "Collect now", "Open store folder" |

### States every page must handle

| State | What the page shows |
|---|---|
| Not signed in | One explanation and a "Sign in with GitHub" button |
| Never collected | "Collecting for the first time…" with progress |
| No data for the filter | What is missing and why ("No workflow runs in the last 30 days") — not an empty chart |
| Permission missing for the area | Which permission, and a button that requests it |
| Area not available for a repository | A muted note per repository ("Dependabot alerts are off") |
| Collection failed | The error next to the affected panel, with Retry |
| Rate limited | When collection resumes |
| Stale data | Age shown in the top bar, amber above 2× the interval |

### Look and behaviour

- Use VS Code's theme variables for every colour, the editor font size as the base, and the
  codicon icon font shipped with the extension. The panel must look native in light, dark and
  high-contrast themes.
- Layout adapts from 600 px wide (a split editor) to full screen: the rail collapses to
  icons, the drawer overlays instead of pushing content.
- Everything is keyboard reachable: rail with arrow keys, tables with arrow keys and `Enter`,
  `/` focuses search, `r` refreshes, `Esc` closes the drawer.
- Tables with more than 200 rows are virtualised.
- A page renders from the store in under 100 ms for 100 repositories; anything slower shows a
  skeleton, never a frozen panel.

## Side bar

View container "GitHub Monitoring" with two tree views.

**Attention** — only things that need the user:

```
Failing builds (2)
  owner/app — CI on main, red for 3 h
  owner/lib — Release on main, red for 2 d
Review requested (1)            (M6)
Critical alerts (1)             (M5)
```

**Repositories** — tracked repositories, each with a status icon (red, green, running, none);
expanding shows open pull requests, open issues, latest release, open alerts.

Clicking an item opens the panel on the matching page with the item selected. Context menu:
Open on GitHub, Copy link, Untrack, and the item's actions.

Both trees show a welcome view with "Sign in" or "Open GitHub Monitoring" when empty.

## Status bar

`$(github-action) 2` when two default-branch workflows are red (warning background);
`$(pass)` when none; a spinner while collecting. Tooltip lists the failing workflows.
Click opens the CI page. Hidden when not signed in. Can be switched off in settings.

## Notifications

Raised by the host after a collection, only for **changes**:

| Event | Message | Buttons |
|---|---|---|
| A default-branch workflow went from green to red | "CI failed on owner/app (main)" | Show, Open on GitHub |
| It went back to green | "CI recovered on owner/app" (information, can be switched off) | — |
| A new critical or high alert (M5) | "New critical alert in owner/app: …" | Show |
| Review requested from the user (M6) | "Review requested: … in owner/app" | Show |

Never notify for the state found by the first collection, and never repeat a notification
for the same event. Each kind has a setting.

## Commands

All titles start with "GitHub Monitoring: ".

| Command id | Title |
|---|---|
| `githubMonitoring.open` | Open |
| `githubMonitoring.openPage` | Open Page… (quick pick) |
| `githubMonitoring.collect` | Collect Now |
| `githubMonitoring.signIn` | Sign In |
| `githubMonitoring.selectRepositories` | Select Repositories… |
| `githubMonitoring.showFailing` | Show Failing Builds |
| `githubMonitoring.showLog` | Show Log |
| `githubMonitoring.openStoreFolder` | Open Store Folder |
| `githubMonitoring.rerunFailed` (M4) | Re-run Failed Jobs… |
| `githubMonitoring.runWorkflow` (M4) | Run Workflow… |

## Settings

| Setting | Type, default | Meaning |
|---|---|---|
| `githubMonitoring.collect.enabled` | boolean, `true` | Collect in the background while VS Code is open |
| `githubMonitoring.collect.intervalMinutes` | number, `60`, minimum 15 | How often |
| `githubMonitoring.collect.rateLimitReserve` | number, `100` | Requests left untouched for other tools |
| `githubMonitoring.storePath` | string, empty | Store file; empty means the default shared with the CLI |
| `githubMonitoring.apiUrl` | string, empty | API root for GitHub Enterprise Server |
| `githubMonitoring.statusBar.enabled` | boolean, `true` | Show the status bar item |
| `githubMonitoring.notifications.ciFailed` | boolean, `true` | |
| `githubMonitoring.notifications.ciRecovered` | boolean, `false` | |
| `githubMonitoring.notifications.securityAlerts` | boolean, `true` | |
| `githubMonitoring.notifications.reviewRequested` | boolean, `true` | |
| `githubMonitoring.staleDays` | number, `60` | Age after which an issue or pull request counts as stale |
| `githubMonitoring.editing.enabled` | boolean, `true` | Master switch for every write action; off makes the extension strictly read-only |
| `githubMonitoring.editing.confirm` | `"destructive"` \| `"always"`, default `"destructive"` | Which actions ask for confirmation |

Which repositories are tracked is **not** a setting: it lives in the store, so the CLI sees
the same choice.

## Activation

- `activationEvents`: `onStartupFinished` (for the status bar and background collection),
  plus the implicit activation by commands and views.
- Activation must take under 50 ms: open nothing, read nothing from the network. The store
  is opened lazily on first use; the first collection is scheduled a few seconds later.
- No sign-in prompt at activation (see [architecture.md](architecture.md)).
- `deactivate` aborts a running collection through its `AbortSignal` and releases the lock.

## Webview protocol

Defined once in `src/shared/protocol.ts` and imported as types by both sides.

```ts
// webview → host
type Request =
  | { id: number; type: "query"; name: QueryName; params: unknown }
  | { id: number; type: "action"; name: ActionName; target: Target; input: unknown; loadedAt: string }
  | { id: number; type: "command"; name: "collect" | "signIn" | "grant" | "openExternal" | "setUiState"; params?: unknown }

// host → webview
type Response =
  | { id: number; ok: true; data: unknown }
  | { id: number; ok: false; error: { code: ErrorCode; message: string; retryAt?: string } }

type Event =
  | { type: "storeChanged"; areas: Area[] }
  | { type: "collectProgress"; done: number; total: number; repo: string }
  | { type: "sessionChanged"; signedIn: boolean; login?: string }
  | { type: "themeChanged" }
```

- `QueryName`: one per view model — `overview`, `ci`, `ciRuns`, `traffic`, `repos`,
  `activity`, `status`, and one per later page. Params always include
  `{ repos: number[] | "all", range: Range }` where they apply.
- `ErrorCode`: `not_signed_in`, `permission`, `rate_limited`, `not_found`, `conflict`,
  `cancelled`, `validation`, `network`, `internal`.
- The host validates every request: known `type` and `name`, params of the right shape,
  repository ids that exist and are tracked. Anything else is answered with `validation`.
- Queries are read-only by construction: the query handlers receive a store handle that
  exposes only read methods.
- On `storeChanged` the webview re-runs the queries of the visible page.

## Manifest notes

- `engines.vscode`: `^1.101.0`. `main`: `./dist/extension.js`.
- `extensionKind`: `["ui", "workspace"]` — the store is on the user's machine; in a remote
  window the extension should run on the UI side. **Verify** that `node:sqlite` is available
  there and that this is the wanted behaviour for remote setups.
- `capabilities.untrustedWorkspaces.supported: true`, `virtualWorkspaces: true`.
- `preview: true` until version 1.0.
- `categories`: `["Other", "Visualization"]`; keywords: `github`, `actions`, `ci`,
  `dashboard`, `traffic`, `pull requests`, `monitoring`.

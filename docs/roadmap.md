# Roadmap

Milestones in delivery order. Each lists what to read, the tasks, and how to tell it is
done. Tick a task when it is merged with its tests. A milestone is done only when every
"Done when" line is true and `npm run check` is green.

Order and its reason: decision D10 in [decisions.md](decisions.md).

| Milestone | Result | Release |
|---|---|---|
| M0 | Skeleton and specification | — |
| M1 | Data is being collected | — |
| M2 | CLI reports | `0.1.0` on npm |
| M3 | The extension, read-only | `0.2.0` on all registries |
| M4 | Editing foundations and tier 1 | `0.3.0` |
| M5 | Popularity, releases, security | `0.4.0` |
| M6 | Pull requests, issues, code, inbox, bulk, files | `0.5.0` |
| M7 | Stable | `1.0.0` |

## M0 — Skeleton and specification (done 2026-12-30)

- [x] TypeScript project: strict type check, `node --test`, MIT licence, local git repository.
- [x] Name availability checked (decision D2).
- [x] Specification in `docs/`.

## M1 — Core and collector

Status 2026-12-30: implemented and tested against the fake server. Not yet run against
github.com, so the milestone is **not done**.

Goal: start saving the data that cannot be recovered later (traffic).

Read: [architecture.md](architecture.md), [data-model.md](data-model.md),
[github-api.md](github-api.md), [collection.md](collection.md), [cli.md](cli.md) (collect,
status, repos), [testing.md](testing.md).

Tasks:

- [x] Project setup: `engines` per decision D5, ESLint, Prettier, `npm run check`, esbuild
      bundle of the CLI, `bin` entry with the warning filter.
- [x] Fake GitHub server with the behaviours listed in [testing.md](testing.md).
- [x] `GitHubClient` with the full contract of [github-api.md](github-api.md) (GraphQL can
      wait for M6).
- [x] `Store`: migrations runner, the M1 tables, query modules, transactions.
- [x] Collection lock.
- [x] Collectors: account check, repositories with snapshots, traffic, workflow runs.
- [x] `collect()` orchestration: isolation of failures, rate-limit stop, journal row.
- [x] CLI: `collect`, `status`, `repos` (list, track, untrack, auto), `--help`, `--version`,
      exit codes.
- [x] Every "Required test case" for client, store, collection and CLI (M1).
- [ ] **First run against github.com** with a read-only token; resolve V1–V8 in
      [github-api.md](github-api.md) and correct the documents where reality differs.
- [x] README section: how to create the token and schedule the collector.

Done when:

- `github-monitoring collect` fills a store from a real account, and a second run right
  after it reports nearly all requests as "not modified".
- The collector runs daily on one machine for a week and `status` shows the traffic range
  growing by one day per day, with no gaps.
- No test uses the network; the suite passes on macOS, Windows and Linux.

## M2 — CLI reports and first npm release (`0.1.0`)

Read: [metrics.md](metrics.md) (rules, CI, traffic, overview), [cli.md](cli.md),
[publishing.md](publishing.md).

Tasks:

- [ ] Workflows collector; weekly deep pass for runs.
- [ ] `backfill runs`, resumable.
- [ ] Metric functions: overview, CI (success rate, outcomes, duration, red now, flaky,
      activity), traffic — with their tests.
- [ ] `report overview | ci | traffic`, `export`, `doctor`; `--json` and `--csv`.
- [ ] Decide question Q2 (collector as a GitHub Actions workflow) and document the outcome.
- [ ] Repository standard and documents listed in [publishing.md](publishing.md).
- [ ] `ci.yml` and `release.yml` adapted from `copilot-meter`; package content check.
- [ ] Owner: one-time setup steps 1–3 and 6; first npm publish.

Done when:

- On a machine that never saw the project, `npx github-monitoring collect` followed by
  `npx github-monitoring report overview` works from the registry.
- `report ci` numbers match a hand count on one real repository.
- The release was produced by the workflow from a tag, with provenance.

## M3 — The extension, read-only (`0.2.0`)

Read: [extension.md](extension.md), [architecture.md](architecture.md) (processes,
authentication, security rules), [metrics.md](metrics.md) (chart components).

Tasks:

- [ ] Confirm V9 and V10 ([github-api.md](github-api.md)) before anything else.
- [ ] Extension skeleton: manifest, activation, esbuild bundles for host and webview,
      `vscode` stub for tests.
- [ ] Session handling: sign-in on demand, account check, session change.
- [ ] Scheduler with the area schedule and the lock; abort on deactivate.
- [ ] Panel: shell (rail, top bar, drawer), protocol with validation, state restore, CSP.
- [ ] Chart components: `LineChart`, `BarChart`, `Sparkline`, `StatTile` (the others when a
      page first needs them), with keyboard and table alternatives.
- [ ] Pages: Overview, CI, Traffic, Repositories (tracking only), Settings — with every
      state from "States every page must handle".
- [ ] Side bar trees, status bar item, CI notifications, output channel, commands, settings.
- [ ] Extension and webview tests listed in [testing.md](testing.md).
- [ ] Icon and gallery assets (question Q6); README screenshots with invented data.
- [ ] Owner: Marketplace and Open VSX setup; first publish on both.

Done when:

- A new user installs from the Marketplace, signs in, and sees the Overview fill within one
  collection, with no token pasted anywhere.
- The panel is usable by keyboard alone and correct in light, dark and high-contrast themes.
- A store filled by the CLI is displayed by the extension, and the reverse.
- Two VS Code windows and a CLI run at the same time never collect concurrently and never
  corrupt the store.

## M4 — Editing foundations and tier 1 (`0.3.0`)

Read: [editing.md](editing.md) in full.

Tasks:

- [ ] Action registry and `execute` path; `audit_log` table; the source test that forbids
      `client.send` elsewhere.
- [ ] Native confirmation dialogs for the three levels; `editing.enabled` and
      `editing.confirm` settings.
- [ ] Conflict check and its UI.
- [ ] Fake GitHub: writes change state.
- [ ] Tier 1 actions: re-run, re-run failed, cancel, run workflow manually (with inputs
      form), enable / disable workflow; repository description, homepage, topics, features,
      merge options.
- [ ] Activity page with filters, export and Revert.
- [ ] Undo toast for `safe` actions.
- [ ] README: the permissions and safety section.

Done when:

- Every tier 1 action works against a throw-away real repository and each leaves a correct
  activity-log entry.
- Declining a confirmation sends no request (proved by test).
- With editing switched off, no write control is visible and `execute` refuses every action.

## M5 — Popularity, releases, security (`0.4.0`)

Read: [metrics.md](metrics.md) (popularity, releases, security), [collection.md](collection.md)
(later collectors), [editing.md](editing.md) (tier 3).

Tasks:

- [ ] Collectors: stargazers, releases with asset snapshots, unreleased commits, alerts
      (three kinds, with "not available" memory), health checks, jobs, cache usage.
- [ ] Pages: Popularity, Releases, Security (with the health checklist).
- [ ] CI page: queue time, job time, slowest steps (from jobs).
- [ ] Actions: draft / edit / publish / delete-draft release; dismiss and reopen alerts;
      turn on security features; delete caches and artifacts.
- [ ] Notifications for new critical and high alerts.
- [ ] CLI: `report stars | security | releases`.

Done when: the three pages show correct numbers for a real account, and a dismissed alert is
dismissed on GitHub with the chosen reason.

## M6 — Flow, bulk, files (`0.5.0`)

Read: [metrics.md](metrics.md) (pull requests, issues, code activity),
[editing.md](editing.md) (tiers 2 and 4, bulk).

Tasks:

- [ ] Resolve questions Q1 and Q5.
- [ ] GraphQL in the client; collectors for pull requests, issues, labels, milestones, code
      activity, languages, contribution calendar, notifications.
- [ ] Pages: Pull requests, Issues, Code, Inbox; remaining chart components.
- [ ] Tier 2 actions; remaining tier 3 actions (branches, variables, default branch,
      archive, visibility).
- [ ] Bulk actions with preview, typed confirmation, per-repository log entries, cancel and
      retry.
- [ ] Tier 4: file editing through a virtual file system and the contents API (if Q1 is
      confirmed).
- [ ] Delivery measures for repositories that qualify.

Done when: a label set is copied to ten repositories in one confirmed batch with a correct
log; a pull request can be taken from "review requested" to merged from the panel.

## M7 — Stable (`1.0.0`)

Tasks:

- [ ] Declare the public interfaces (store schema, CLI flags, JSON shapes, command and
      setting ids) and document them as such.
- [ ] Migration tests from every released version.
- [ ] Export and import of the whole store; `vacuum`.
- [ ] Performance: with 100 repositories and one year of data, a page renders in under
      100 ms and a routine collection uses fewer than 300 counted requests.
- [ ] Accessibility pass of every page with a screen reader.
- [ ] Remove `preview` from the manifest.

Done when: two weeks of daily use on the release candidate produce no data loss, no unlogged
write and no unexplained empty panel.

## Risks

| Risk | Effect | Answer |
|---|---|---|
| A write does something the user did not intend | Loss of trust; damage in a real repository | The single `execute` path, host-side confirmation, conflict check, activity log, master switch. Tier 1 ships first to prove the mechanism on low-risk actions |
| OAuth scope `repo` is broad | Users hesitate to sign in | Explain in the README exactly what is requested and how writes are guarded; offer the read-only switch; the CLI works with a read-only fine-grained token |
| Name refused or taken at first publish | Rename after documents and links exist | Fallback name ready (D2); publish `0.1.0` to npm early to hold the name |
| Rate limit with many repositories | Collection never completes | Conditional requests, area schedule, reserve, resumable backfill, `status` and `doctor` show the budget |
| Traffic lost while no collector runs | Permanent gaps | M1 first; scheduler examples; question Q2 |
| `node:sqlite` missing in some extension host | Extension cannot open the store | Verify V9 before M3; `engines.vscode` set to a version that has it; activation test on that version |
| GitHub changes or retires an endpoint | One panel breaks | Version header pinned; collectors fail in isolation; the fake server documents the assumed behaviour |
| Unverified API assumptions in these documents | Rework | V1–V10 are checked at the start of M1 and M3, before code depends on them |
| The webview becomes slow with large tables | The "desktop application" feel is lost | Queries return aggregated view models, not raw rows; virtualised tables; the 100 ms budget is tested |

## Not planned

See "Not in scope" in [product.md](product.md) and "Never offered" in [editing.md](editing.md).

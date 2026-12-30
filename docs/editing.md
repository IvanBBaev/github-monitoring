# Editing: changing things on GitHub

The extension lets the user change repositories, issues, pull requests, workflow runs,
releases and alerts, and the change is made on GitHub itself. This document defines which
changes exist and the rules every one of them follows.

The CLI has none of this.

## Rules

1. **Started by the user.** No write happens from a timer, a collection or a notification.
   Every write traces back to a click or a command.
2. **One path.** Every write goes through `src/core/actions/execute.ts`. Nothing else calls
   `client.send`. A lint rule or a test enforces it.
3. **Declared.** Every action is an entry in the registry with its metadata (below). The
   webview can only name an action; it cannot send an arbitrary request.
4. **Shown before it is sent.** The form shows exactly what will change (old value → new
   value). For bulk actions, the list of repositories and the change for each.
5. **Confirmed when it matters.** By a native modal dialog raised by the extension host,
   naming the repository and the consequence. See "Confirmation levels".
6. **Checked against the present.** Before sending, the host fetches the target again. If it
   changed since the form was loaded, the user sees both versions and chooses.
7. **Verified.** After sending, the host reads the result back, updates the store, and
   reports what GitHub now holds — not what was requested.
8. **Logged.** Every attempt, successful or not, is written to the activity log.
9. **Permission-aware.** An action the account may not perform on that repository is shown
   disabled with the reason, not hidden and not offered to fail.
10. **Switchable.** `githubMonitoring.editing.enabled = false` removes every write control.

## Action registry

```ts
interface ActionDefinition<Input> {
  name: ActionName                    // e.g. "repo.update", "run.rerunFailed"
  title: (target, input) => string    // "Re-run failed jobs of CI #482"
  level: "safe" | "confirm" | "danger"
  needs: "push" | "admin" | "triage"  // repository permission required
  scope?: "workflow"                  // extra OAuth scope, when needed
  validate: (input: unknown) => Input // throws a validation error
  current: (client, target) => Promise<State>         // fetch present state
  changes: (state: State, input: Input) => Change[]   // old → new, for display and the log
  request: (target, input, state) => { method, path, body? } | GraphQLCall
  verify: (client, target) => Promise<State>          // read back
  undo?: (before: State, after: State) => ActionCall | undefined
  areas: Area[]                        // which store areas to refresh afterwards
}
```

`execute(action, target, input, loadedAt)` runs, in order: editing enabled → definition
found → `validate` → permission check from `repos.can_push` / `can_admin` → `current` →
conflict check against `loadedAt` → `changes` (empty: answer "nothing to change" without a
request) → confirmation → `request` → `verify` → store update → audit entry → answer.

## Confirmation levels

| Level | Meaning | Behaviour |
|---|---|---|
| `safe` | Easy to undo, affects only the item | No dialog unless `editing.confirm = "always"`. Undo offered in a toast for 10 seconds where `undo` exists |
| `confirm` | Visible to other people, or triggers work | Modal dialog with the summary and one primary button named after the action ("Merge", "Publish") |
| `danger` | Cannot be undone, or affects many things | Modal dialog that states what is lost; for bulk and for deletions the user types the repository name or the count to enable the button |

The dialog text is built by the host from the registry entry, never taken from the webview.

## Actions

Milestones refer to [roadmap.md](roadmap.md). "Needs" is the repository permission.

### Tier 1 — Workflow runs and repository basics (M4)

| Action | Request | Level | Needs |
|---|---|---|---|
| Re-run a workflow run | `POST /repos/{o}/{r}/actions/runs/{id}/rerun` | confirm | push |
| Re-run only failed jobs | `POST /repos/{o}/{r}/actions/runs/{id}/rerun-failed-jobs` | confirm | push |
| Cancel a run | `POST /repos/{o}/{r}/actions/runs/{id}/cancel` | confirm | push |
| Run a workflow manually | `POST /repos/{o}/{r}/actions/workflows/{id}/dispatches` `{ ref, inputs }` | confirm | push |
| Enable / disable a workflow | `PUT /repos/{o}/{r}/actions/workflows/{id}/enable` · `/disable` | confirm | push |
| Edit description, homepage | `PATCH /repos/{o}/{r}` `{ description, homepage }` | safe | admin |
| Edit topics | `PUT /repos/{o}/{r}/topics` `{ names }` | safe | admin |
| Switch features (issues, wiki, projects, discussions) | `PATCH /repos/{o}/{r}` `{ has_issues, … }` | confirm | admin |
| Merge options (squash, merge commit, rebase, auto-merge, delete branch on merge) | `PATCH /repos/{o}/{r}` | confirm | admin |

"Run a workflow manually" needs the workflow's inputs: read them from the workflow file
(`workflow_dispatch.inputs`) through the contents API and build the form from them; when the
file cannot be parsed, offer only the branch field.

### Tier 2 — Issues and pull requests (M6)

| Action | Request | Level | Needs |
|---|---|---|---|
| Create an issue | `POST /repos/{o}/{r}/issues` | confirm | — (read access is enough on a public repository) |
| Edit issue title, body | `PATCH /repos/{o}/{r}/issues/{n}` | safe | triage (or author) |
| Set labels, assignees, milestone | `PATCH /repos/{o}/{r}/issues/{n}` `{ labels, assignees, milestone }` | safe | triage |
| Close / reopen an issue | `PATCH …/issues/{n}` `{ state, state_reason }` | safe | triage |
| Comment | `POST /repos/{o}/{r}/issues/{n}/comments` | confirm | — |
| Edit pull request title, body, base | `PATCH /repos/{o}/{r}/pulls/{n}` | safe | push (or author) |
| Request reviewers | `POST /repos/{o}/{r}/pulls/{n}/requested_reviewers` | safe | push |
| Mark ready for review | GraphQL `markPullRequestReadyForReview` | confirm | push (or author) |
| Approve | `POST /repos/{o}/{r}/pulls/{n}/reviews` `{ event: "APPROVE" }` | confirm | push |
| Update branch from base | `PUT /repos/{o}/{r}/pulls/{n}/update-branch` | confirm | push |
| Merge | `PUT /repos/{o}/{r}/pulls/{n}/merge` `{ merge_method, sha }` | **danger** | push |
| Close / reopen a pull request | `PATCH …/pulls/{n}` `{ state }` | confirm | push (or author) |
| Create / edit / delete a label | `POST` · `PATCH` · `DELETE /repos/{o}/{r}/labels[/{name}]` | safe · safe · danger | push |
| Create / edit / close a milestone | `POST` · `PATCH /repos/{o}/{r}/milestones[/{n}]` | safe | push |
| Mark a notification read / done | `PATCH /notifications/threads/{id}` · `DELETE …` | safe | — |

Merge always sends the `sha` the user saw, so GitHub refuses the merge if the branch moved.
The merge button states the method and is offered only when GitHub reports the pull request
as mergeable and the required checks passed.

Reviewing a diff line by line is out of scope; the drawer links to the pull request on
GitHub and, when installed, to the official *GitHub Pull Requests* extension.

### Tier 3 — Releases, security, housekeeping (M5 for releases and alerts, M6 for the rest)

| Action | Request | Level | Needs |
|---|---|---|---|
| Draft a release, with generated notes | `POST /repos/{o}/{r}/releases/generate-notes`, then `POST /repos/{o}/{r}/releases` `{ draft: true }` | safe | push |
| Edit a release | `PATCH /repos/{o}/{r}/releases/{id}` | safe (draft) / confirm (published) | push |
| Publish a draft | `PATCH …/releases/{id}` `{ draft: false }` | **danger** — it creates the tag and notifies watchers | push |
| Delete a draft release | `DELETE /repos/{o}/{r}/releases/{id}` | danger | push |
| Dismiss / reopen a Dependabot alert | `PATCH /repos/{o}/{r}/dependabot/alerts/{n}` `{ state, dismissed_reason, dismissed_comment }` | confirm | push |
| Dismiss / reopen a code scanning alert | `PATCH /repos/{o}/{r}/code-scanning/alerts/{n}` | confirm | push |
| Resolve / reopen a secret scanning alert | `PATCH /repos/{o}/{r}/secret-scanning/alerts/{n}` `{ state, resolution }` | confirm | admin |
| Turn on Dependabot alerts / security updates | `PUT /repos/{o}/{r}/vulnerability-alerts` · `PUT /repos/{o}/{r}/automated-security-fixes` | confirm | admin |
| Delete an Actions cache | `DELETE /repos/{o}/{r}/actions/caches/{id}` | confirm | push |
| Delete an artifact | `DELETE /repos/{o}/{r}/actions/artifacts/{id}` | confirm | push |
| Delete a merged branch | `DELETE /repos/{o}/{r}/git/refs/heads/{branch}` | danger | push |
| Create / edit an Actions variable | `POST` · `PATCH /repos/{o}/{r}/actions/variables[/{name}]` | confirm | admin |
| Change the default branch | `PATCH /repos/{o}/{r}` `{ default_branch }` | danger | admin |
| Archive a repository | `PATCH /repos/{o}/{r}` `{ archived: true }` | danger | admin |
| Change visibility | `PATCH /repos/{o}/{r}` `{ visibility }` | danger; making a repository **public** requires typing its name | admin |

A dismissal always requires a reason from GitHub's fixed list and offers a comment field.

### Tier 4 — Files (M6, pending question Q1)

Edit one text file of a repository that is not cloned, and commit it:

| Step | Request |
|---|---|
| Read | `GET /repos/{o}/{r}/contents/{path}?ref={branch}` (content and blob `sha`) |
| Edit | In a normal VS Code editor tab backed by a virtual document (`FileSystemProvider`, scheme `github-monitoring`), so the user gets syntax highlighting and the usual save gesture |
| Commit | `PUT /repos/{o}/{r}/contents/{path}` `{ message, content, sha, branch }` — the `sha` makes GitHub refuse the commit if the file changed meanwhile |

- Level: `danger` when the branch is the default branch or protected; `confirm` otherwise.
  The dialog shows the commit message, the branch and a diff stat.
- The save offers "commit to a new branch and open a pull request" as the default for the
  default branch.
- Files under `.github/workflows/` need the `workflow` OAuth scope, requested at that moment.
- Limits: one file per commit, text files up to 1 MB. Anything larger: "clone the repository".

### Bulk actions (M6)

Applying one change to several repositories is where a management application earns its
place. Supported in bulk: topics (add / remove), features, merge options, security features,
label sets (copy the labels of one repository to others: create missing, update differing,
optionally delete extra), and tracking.

Rules for bulk:

- A **preview table** first: one row per repository with current value → new value, and
  "no change" or "not permitted" rows shown as such.
- Level is always `danger`; the user types the number of repositories that will change.
- Executed one repository at a time, one request a second, each through `execute` and each
  with its own activity-log entry sharing a `batch_id`.
- A failure does not stop the batch. The result table shows done / failed / skipped per
  repository, and "Retry failed".
- The batch can be cancelled between repositories.

### Never offered

Delete a repository, transfer it, manage collaborators and teams, manage deploy keys and
webhooks, edit branch protection rules and rulesets (shown read-only in the health
checklist), manage Actions secrets (question Q5), force-push, delete tags.

## Conflict check

GitHub's REST API has no general `If-Match` for writes, so the host does it:

1. The form carries `loadedAt`: when its data was read.
2. `current()` fetches the target. If its `updated_at` is later than `loadedAt` **and** a
   field the user is editing differs from what the form showed, answer with error code
   `conflict` and both versions.
3. The webview shows "Changed on GitHub since you opened it" with the two values and lets the
   user keep theirs, take GitHub's, or cancel.

Where GitHub does offer a guard, use it: `sha` for merges and file commits.

## Activity log

```sql
CREATE TABLE audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL,
  actor      TEXT NOT NULL,      -- GitHub login of the session
  action     TEXT NOT NULL,      -- registry name
  repo_id    INTEGER,
  repo       TEXT NOT NULL,      -- full name at the time
  target     TEXT,               -- e.g. "issue #12", "run 4821", "file README.md@main"
  title      TEXT NOT NULL,      -- human summary
  changes    TEXT NOT NULL,      -- JSON array of { field, before, after }
  request    TEXT NOT NULL,      -- JSON { method, path, body }; no headers, no token
  outcome    TEXT NOT NULL,      -- 'done' | 'failed' | 'cancelled' | 'conflict'
  error      TEXT,
  batch_id   TEXT,
  undo_of    INTEGER             -- id of the entry this one reverted
);
```

- Append-only. Entries are never changed or deleted by the product.
- A cancelled confirmation is logged as `cancelled`, so the log shows intent as well.
- File contents are not stored in `changes` or `request`; only path, branch, sizes and the
  commit sha.
- The **Activity** page lists entries newest first, filterable by repository, action and
  outcome, and exportable as CSV.
- **Revert** is offered on a `done` entry whose action defines `undo` and whose target still
  holds the `after` value. It runs the inverse action through the normal path (so it is
  confirmed and logged). Not revertable: re-run, cancel, dispatch, merge, publish, delete,
  comment.

## Feedback in the UI

- A control that is saving shows a spinner in place and is disabled; the rest of the page
  stays usable.
- Success: the item updates from the verified result and a toast states what happened, with
  Undo where available.
- Failure: the form stays open with the user's input intact and GitHub's message next to
  the field or the button. Nothing the user typed is lost by an error.
- A change made through the tool appears on its pages immediately (the host refreshes the
  affected area), without waiting for the next collection.

## Rate and safety limits

- At most one write a second, sequential.
- GitHub's content-creation limits apply to comments, issues and similar (**verify** the
  current numbers); a `RateLimitError` on a write is shown with the retry time and never
  retried automatically.
- A write is never retried automatically on a network error either, because the request may
  have been applied. The host runs `verify` to find out and reports what is true.

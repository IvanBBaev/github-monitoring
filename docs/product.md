# Product

## One sentence

A control room for all your GitHub repositories inside VS Code: see how they are doing
(charts, status, alerts) and change things on GitHub from the same place, plus a
command-line tool that collects the data on a schedule.

Not affiliated with GitHub.

## Who it is for

A developer or small team that owns many repositories and today answers these questions by
opening one browser tab per repository:

- Which of my repositories has a failing build right now?
- Is CI getting slower or less reliable?
- Who visits my public repositories, and from where? (GitHub forgets after 14 days.)
- What is waiting for me: reviews, issues, security alerts?
- What is merged but not released yet?
- And then: fix the description, add a label, re-run the failed job, close the stale issue,
  dismiss the alert — without leaving the editor.

## The two surfaces

| Surface | What it does | Distribution |
|---|---|---|
| **VS Code extension** | The application. A full editor-area panel with pages, charts, lists and edit forms; a tree view; a status bar item; notifications. | VS Code Marketplace, Open VSX |
| **CLI** `github-monitoring` | Collects data into the local store on a schedule, prints reports, exports data. Read-only towards GitHub. | npm |

Both use the same store file, so data collected by a nightly CLI job appears in the extension.

The extension must feel like a desktop application that happens to live in VS Code: one
persistent window with its own navigation, instant page switches served from the local
store, forms that save, and clear feedback for every change.

## Scope of repositories

- **Everything the signed-in account can see** is listed: owned repositories, repositories
  where the account is a collaborator, and repositories of organisations it belongs to.
- Every repository is **tracked by default**. The user can untrack any repository and track
  it again; the choice is stored and never overwritten by a collection.
- A switch decides whether a **newly discovered** repository starts tracked (default: yes).
- Untracked repositories are listed but nothing is collected for them.
- Every page has a repository filter (all tracked, or a selection) that is remembered.

## Features

Read features are grouped by page; the definitions of the numbers are in
[metrics.md](metrics.md), the screens in [extension.md](extension.md), the write features in
[editing.md](editing.md). The milestone that delivers each one is in [roadmap.md](roadmap.md).

| Area | See (read) | Change (write) |
|---|---|---|
| **Overview** | One row per repository: last push, CI status, open pull requests, open issues, open alerts, stars, unreleased commits | Track or untrack; open any row to manage that repository |
| **CI / Actions** | Success rate, duration trend, queue time, what is red now, flaky workflows, slowest jobs, minutes used, cache size | Re-run a run or only its failed jobs, cancel, start a workflow manually, enable or disable a workflow, delete caches and artifacts |
| **Traffic** | Views and clones per day with unique visitors, referrers, popular pages — kept forever instead of 14 days | — |
| **Popularity** | Stars over time, forks, release downloads | — |
| **Pull requests** | Waiting for me, waiting for others, open by age, time to merge, time to first review, size against time | Edit title and description, labels, assignees, reviewers; mark ready; approve; merge; close or reopen; comment |
| **Issues** | Open over time, by label, by age, stale list, time to close | Create, edit, label, assign, set milestone, close or reopen, comment |
| **Releases** | Cadence, unreleased commits, lead time | Draft a release with generated notes, edit, publish, delete a draft |
| **Security** | Dependabot, code scanning and secret scanning alerts by severity and age; time to fix | Dismiss or reopen an alert with a reason; switch security features on |
| **Repository settings** | Health checklist: licence, README, security policy, branch protection, CI, Dependabot | Description, homepage, topics, features, merge options, default branch, archive; labels and milestones; apply one change to many repositories |
| **Code activity** | Commits per week, lines changed, weekday-hour heatmap, contribution calendar, language mix | — |
| **Inbox** | Notifications by reason | Mark read, mark done |
| **Activity log** | Every change made through the tool: who, when, what, before and after | Revert a change that can be reverted |

## Principles

1. **Local first.** All collected data lives in one SQLite file on the user's machine. Pages
   render from that file, so they are instant and work offline. Nothing is sent anywhere
   except to the GitHub API. No telemetry.
2. **Nothing is lost by waiting.** Data GitHub keeps only briefly (traffic) is collected
   first and kept forever.
3. **Honest numbers.** Every chart states its source and its limits (see
   [metrics.md](metrics.md)). A value that was not collected is shown as missing, never as zero.
4. **No surprise writes.** Every change to GitHub is started by the user, shown before it is
   sent, confirmed when it cannot be undone, and written to the activity log.
5. **Polite to the API.** Conditional requests, a reserve of rate limit left for the user's
   other tools, no refetching of data that cannot change.
6. **Degrades by part.** A missing permission or a failing endpoint empties one panel and
   explains why; it never breaks the rest.

## Not in scope

- Bitbucket, GitLab, Azure DevOps.
- A hosted service, accounts, sync between machines through a server.
- Replacing `git`: cloning, committing local work, resolving merge conflicts.
- Code review of diffs line by line (the official *GitHub Pull Requests* extension does that;
  link to it instead).
- Copilot usage metrics (the API serves organisations only).
- Deleting a repository, transferring ownership, changing collaborators' access. These are
  deliberately left to the GitHub website.

## Name

Working name: `github-monitoring` (npm package and extension id), display name
"GitHub Monitoring". The result of the availability check and the trademark note are in
[decisions.md](decisions.md), D2.

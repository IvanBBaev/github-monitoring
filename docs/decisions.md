# Decisions and open questions

A decision stays valid until a newer entry replaces it. To change one, add an entry that
names the one it replaces; do not edit history.

## Decisions

### D1 — One product, two surfaces, one package (2026-12-30)

A CLI on npm and a VS Code extension on the Marketplace, built from one repository and
shipped from one `package.json` (`bin` for npm, `main` and `contributes` for VS Code), with
one version and one release tag.

Reason: the same approach already works for the author's `copilot-meter`
(github.com/IvanBBaev/copilot-meter), so its release pipeline can be reused as it is.

### D2 — Name: `github-monitoring` (2026-12-30)

Checked on 2026-12-30:

| Registry | Check | Result |
|---|---|---|
| npm | `npm view github-monitoring` | 404 — free. `github-monitor` exists (v0.1.0, another author); `gh-monitoring` and `repo-monitoring` are free |
| VS Code Marketplace | Gallery search for "github monitoring" | No extension with that name or display name among the results |
| Open VSX | Search for "github monitoring" | No extension with that name or display name among the results |

Limits of the check: a search is not a uniqueness test. The Marketplace requires a unique
display name and npm rejects names too similar to an existing one only at the moment of
publishing. Nothing is reserved until the first publish.

Trademark: GitHub asks third-party tools not to imply affiliation. Extensions by other authors
named "GitHub …" are listed on both registries, so the name is accepted in practice. The
README and the Marketplace description must say "Not affiliated with GitHub", and the icon
must not use the GitHub logo.

Fallback if the name is refused at first publish: `repo-monitoring` / "Repo Monitoring".

### D3 — Repository scope: everything, with opt-out (2026-12-30)

All repositories the account can see are listed and tracked by default; the user can untrack
any of them, and can switch off automatic tracking of new repositories. Details in
[product.md](product.md).

### D4 — The tool can write to GitHub (2026-12-30)

Replaces the earlier "read-only" position. The extension edits things on GitHub (repository
settings, issues, pull requests, workflow runs, releases, alerts). Rules and the action list
are in [editing.md](editing.md). The CLI stays read-only towards GitHub.

Reason: the owner wants the extension to work like a desktop application for managing
repositories, not only a dashboard.

### D5 — Local SQLite store through `node:sqlite` (2026-12-30)

One database file, the built-in `node:sqlite` module, no native dependency.

Reason: no per-platform binaries to build or ship; `copilot-meter` does the same.
Consequence: `engines.node` is `^22.13.0 || >=23.4.0` and `engines.vscode` is `^1.101.0`,
the values `copilot-meter` uses. **Verify** in M1 that the extension host of VS Code 1.101
loads `node:sqlite`; if it does not, raise `engines.vscode` to the first version that does.

### D6 — Authentication (2026-12-30)

- Extension: the GitHub sign-in built into VS Code
  (`vscode.authentication.getSession("github", scopes, …)`). The user never pastes a token.
- CLI: `GH_TOKEN`, then `GITHUB_TOKEN`, then the output of `gh auth token`.
- A token is never written to the store, a log, a settings file or the activity log.

### D7 — The extension host owns the data; the webview only draws (2026-12-30)

The token, the store and every network call live in the extension host. The webview gets
plain data through messages and can ask for an action, which the host validates and
confirms. Reason: a webview is the least trusted part; see [architecture.md](architecture.md).

### D8 — Webview built with Preact, bundled by esbuild (2026-12-30)

The application panel has navigation, lists and forms, which is too much for hand-written
DOM code. Preact (about 4 kB) with esbuild as the bundler, both as `devDependencies`: the
shipped package still has **no runtime dependencies** because everything is bundled.
Charts are our own SVG components, not a chart library, so they follow the editor theme and
need no extra bundle weight.

Changeable: any equally small framework is acceptable if the implementer has a reason;
record it here.

### D9 — One account per store (2026-12-30)

The store identifies its account by numeric ID and host. A renamed login is accepted.
If the account response lacks a valid ID or login, collection stops before binding the
store or refreshing its repository list. Mixing accounts would corrupt permissions and
traffic data. Several accounts are a later feature (Q4).

### D10 — Order of delivery (2026-12-30)

Collector first (traffic data is lost every day it is not running), then CLI reports and the
first npm release, then the extension, then editing. See [roadmap.md](roadmap.md).

## Open questions

| # | Question | Needed before | Current assumption |
|---|---|---|---|
| Q1 | Does "edit things in the repository" include **file contents** (edit a README or a workflow file of a repository that is not cloned and commit it through the API)? | M6 | Yes, as the last editing tier, limited to single-file commits. See [editing.md](editing.md), tier 4 |
| Q2 | Should the project offer a ready GitHub Actions workflow that runs the collector daily, so traffic is saved when the laptop is off? Where would it keep the data (artifact, branch, release asset)? | M2 | Document a local scheduler first; design the Actions variant in M2 |
| Q3 | Is GitHub Enterprise Server a target? | M3 | The API root is configurable and nothing assumes `github.com`, but only github.com is tested |
| Q4 | Several GitHub accounts in one VS Code? | after 1.0 | One account; see D9 |
| Q5 | Storing Actions secrets needs libsodium sealed-box encryption, which Node's `crypto` does not provide. Add a dependency, or leave secrets to the website? | M6 | Leave them out; variables (not encrypted) are supported |
| Q6 | Final icon and Marketplace gallery assets | M3 | Placeholder icon until then |

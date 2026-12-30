# Publishing

How a version reaches npm, the VS Code Marketplace, Open VSX and GitHub Releases.

The process is copied from the author's `copilot-meter` repository
(github.com/IvanBBaev/copilot-meter): its `RELEASING.md` and
`.github/workflows/release.yml` are the reference implementation and record the traps of a
first publish on each registry. **Read them first and adapt; do not design a new pipeline.**
The facts below about registry authentication come from that file (verified there on
2026-12-22) and must be re-checked on the day of the first release, because registries change
these rules.

## What is published

| Artifact | Registry | Built by | Contains |
|---|---|---|---|
| `github-monitoring-<version>.tgz` | npm | `npm pack` | `dist/cli.js`, `README.md`, `CHANGELOG.md`, `LICENSE`, `package.json` |
| `github-monitoring-<version>.vsix` | VS Code Marketplace, Open VSX | `vsce package` | `dist/extension.js`, `dist/webview.js`, `dist/webview.css`, icon, codicon font, `README.md`, `CHANGELOG.md`, `LICENSE`, `package.json` |
| Both files and `SHA256SUMS` | GitHub Release | the release workflow | — |

One `package.json` serves both (decision D1):

- `name: "github-monitoring"`, `publisher: "ivanbbaev"`, `displayName: "GitHub Monitoring"`.
- `bin: { "github-monitoring": "dist/cli.js" }` for npm; `main: "./dist/extension.js"` and
  `contributes` for VS Code.
- `files` is an **allowlist**. The tarball and the VSIX are inspected in CI
  (`npm pack --dry-run --json`, `vsce ls`) and the build fails if a file outside the expected
  list appears. No source, tests, documentation folder or source maps are shipped.
- No `dependencies`: everything is bundled. `devDependencies` only.
- `"private": true` is removed in the change that prepares the first release, not before.
- `repository`, `bugs`, `homepage`, `license`, `keywords`, `engines`, `icon`,
  `galleryBanner`, `categories`, `preview: true` are filled in.

## Versioning

- SemVer. One version for both surfaces, in `package.json` only.
- Before 1.0: minor versions may break the store schema's compatibility with outside readers
  and rename settings; the changelog says so. Migrations still carry every user's data forward.
- From 1.0: the store schema, CLI flags, `--json` shapes, command ids and setting ids are a
  public interface. A breaking change needs a major version.
- `CHANGELOG.md` follows "Keep a Changelog": Added, Changed, Fixed, Removed, Security; written
  for users, not as a list of commits.
- Tag `v<version>` on the commit of `main` whose `package.json` has that version.

## Pipeline (`.github/workflows/release.yml`)

Trigger: push of a tag `v*`, or manual dispatch for a dry run.

| Job | Runs on | Permissions | Does |
|---|---|---|---|
| `test` | macOS, Windows, Ubuntu | `contents: read` | `npm ci`, `npm run check` |
| `build` | Ubuntu | `contents: read` | Checks tag = `package.json` version and that the tag's commit is on `origin/main`; builds the VSIX and the tarball once; writes `SHA256SUMS`; uploads them as one artifact |
| `attest` | Ubuntu | `id-token: write`, `attestations: write` | Build provenance for every file in `SHA256SUMS` |
| `marketplace` | Ubuntu, environment `release` | `id-token: write` | `vsce publish --packagePath … --skip-duplicate` with trusted publishing |
| `open-vsx` | Ubuntu, environment `release` | `id-token: write` | `ovsx publish … --skip-duplicate` |
| `npm` | Ubuntu, environment `release` | `id-token: write` | `npm publish <tarball>` with trusted publishing; skipped if the version exists |
| `github-release` | Ubuntu, environment `release` | `contents: write` | Creates the release with the changelog section as notes and the files as assets |

Rules:

- The publish jobs run only for a tag, never in a dry run, and each waits for approval in the
  `release` environment.
- Every publish job downloads the **same** artifact, verifies `SHA256SUMS` and publishes
  those exact bytes. Nothing is rebuilt after `build`.
- Publish jobs are independent and idempotent: re-running a failed one is safe.
- No job that holds a secret, a write permission or an OIDC token checks out the repository.
- Every action is pinned to a full commit SHA. `vsce`, `ovsx` and `npm` are pinned to exact
  versions.
- Runs for one ref are serialised (`concurrency`).

`ci.yml` (on pull requests and pushes to `main`): the `test` job above plus the package
content check. Same pinning and least-privilege rules.

## Authentication to the registries

| Registry | Method | First-publish trap |
|---|---|---|
| VS Code Marketplace | Trusted publishing (OIDC) with `@vscode/vsce` ≥ 4 | The policy may not accept an extension that does not exist yet: if the first job fails on authentication, upload the VSIX from the run's artifact by hand in publisher management, then re-run the job |
| Open VSX | Access token for the first version, trusted publishing after | Trusted publishing cannot be registered for an extension that does not exist. Delete the token after the first release |
| npm | Trusted publishing (OIDC), provenance automatic | The package must exist before a trusted publisher can be configured: publish the first version with a short-lived granular token or by hand, then configure trusted publishing and delete the token |

No long-lived token stays in the repository after the first release.

## One-time setup (account owner only)

These cannot be done by a coding agent; they need the owner's accounts.

1. **GitHub repository**: create `IvanBBaev/github-monitoring`, public, push `main`.
2. **Environment `release`**: required reviewer = the owner; deployment restricted to tags
   `v*`; first-publish secrets (`OVSX_PAT`, and `NPM_TOKEN` if used) stored here only.
3. **Rulesets**: tags `v*` — creation restricted to the owner, no update, no deletion;
   branch `main` — no deletion, no force push, pull request required, CI checks required.
4. **Marketplace**: publisher `ivanbbaev` → Trusted Publishing → policy for repository
   `IvanBBaev/github-monitoring`, workflow `release.yml`, environment `release`.
5. **Open VSX**: namespace `ivanbbaev` exists and the publisher agreement is signed
   (already true for `copilot-meter`); after the first version add the trusted publisher.
6. **npm**: after the first version add the trusted publisher for the package with the same
   repository, workflow and environment.

## Before the first release: repository standard

Bring the repository to the same standard as the author's other public projects:

| Area | Required |
|---|---|
| Git | `.gitattributes` (line endings, binary files), clean English commit messages, correct author e-mail, no secrets or build output in history |
| Metadata | Complete `package.json`, `LICENSE`, `files` allowlist, minimal verified tarball and VSIX |
| Security | `SECURITY.md` with how to report, `npm audit` clean, Dependabot configuration for npm and GitHub Actions, secret scanning and push protection on |
| Gates | `npm run check` as in [testing.md](testing.md); CI on three operating systems |
| Documents | `README.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`, and this `docs/` folder; relative links only; no dead links (checked in CI) |

## README and Marketplace page

The README is the Marketplace page and the npm page, so it must work on all three:

1. One sentence, then a screenshot of the panel (absolute `https://raw.githubusercontent.com/…`
   URL — relative images break on the Marketplace and npm).
2. "Not affiliated with GitHub."
3. What it shows and what it can change — short lists.
4. Install: Marketplace, Open VSX, `npm i -g github-monitoring`.
5. First run: sign in, first collection, what appears when.
6. **Privacy and permissions**: what is requested and why; that `repo` includes write access
   and how the extension guards writes; where data is stored; that nothing leaves the machine
   except to the GitHub API; no telemetry.
7. CLI quick reference and scheduling.
8. Limits: 14-day traffic rule, rate limits, one account.
9. Settings table. Links to the documentation, changelog, issues.

Screenshots show invented repositories, never real private data.

## Release checklist

1. `main` is green; the working tree is clean.
2. `CHANGELOG.md` has the section for the version; `package.json` has the version.
3. Dry run of the release workflow on the branch: builds, package contents as expected.
4. Manual checks from [testing.md](testing.md) on the VSIX and tarball of the dry run.
5. Tag `v<version>`, push the tag.
6. Approve the four publish jobs in the `release` environment.
7. Verify: the Marketplace page, the Open VSX page, `npm view github-monitoring version`,
   the GitHub Release with its assets and checksums, and an install from each registry.
8. If a publish job failed: fix the cause and re-run that job; do not re-tag. A published
   version is never replaced — a bad release is followed by a patch release.

## Release plan

| Version | Registries | Contents | Milestone |
|---|---|---|---|
| `0.1.0` | npm | CLI: collect, status, repos, reports, export, doctor | M2 |
| `0.2.0` | npm, Marketplace, Open VSX | Extension: panel with Overview, CI, Traffic, Repositories | M3 |
| `0.3.0` | all | Editing tier 1, activity log | M4 |
| `0.4.0` | all | Popularity, releases, security | M5 |
| `0.5.0` | all | Pull requests, issues, code activity, inbox, bulk actions, files | M6 |
| `1.0.0` | all | Stable interfaces | M7 |

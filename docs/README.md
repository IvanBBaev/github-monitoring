# Documentation

This folder is the complete specification of `github-monitoring`. The collector and its CLI
(milestone M1) are implemented; everything after that is still only described here. The
documents are written so that a developer or a coding agent who has never seen the project can build it from them.

## Reading order

| # | Document | Answers |
|---|---|---|
| 1 | [product.md](product.md) | What the product is, for whom, what it does and does not do |
| 2 | [decisions.md](decisions.md) | Every decision taken so far with its reason, and the questions still open |
| 3 | [architecture.md](architecture.md) | Layers, processes, module layout, authentication, security rules |
| 4 | [data-model.md](data-model.md) | The SQLite schema, table by table, and the migration rules |
| 5 | [github-api.md](github-api.md) | The API client contract, every endpoint used, permissions, limits |
| 6 | [collection.md](collection.md) | How data gets from GitHub into the store |
| 7 | [metrics.md](metrics.md) | Exact definition of every number and chart |
| 8 | [cli.md](cli.md) | Commands, options, output and exit codes of the command-line tool |
| 9 | [extension.md](extension.md) | The VS Code extension: views, pages, commands, settings, webview protocol |
| 10 | [editing.md](editing.md) | Changing things on GitHub from the extension: actions, confirmation, audit |
| 11 | [testing.md](testing.md) | Test strategy, the fake GitHub server, required test cases, quality gates |
| 12 | [publishing.md](publishing.md) | Release pipeline to npm, the VS Code Marketplace and Open VSX |
| 13 | [roadmap.md](roadmap.md) | Milestones, the tasks of each one, and how to tell it is done |

Background: [analysis.md](analysis.md) is the survey of what data GitHub offers. The other
documents are derived from it; read it when you need to know why a source was chosen.

## How to work from these documents

1. Take the first milestone in [roadmap.md](roadmap.md) that is not marked done.
2. Read the documents that milestone lists.
3. Build it with tests first against the fake GitHub server ([testing.md](testing.md)).
4. Tick the tasks in the roadmap. When the code and a document disagree, fix one of them in
   the same change — never leave them apart.

## Conventions used here

- **Verify** marks a fact about GitHub or a tool that was written from memory and has not been
  checked against the live service. Check it before building on it, then replace the mark
  with what you found and the date.
- "Must" is a requirement. "Should" is the default, and a deviation needs a line in
  [decisions.md](decisions.md).
- All times are UTC. A "day" is a UTC calendar day written as `YYYY-MM-DD`.
- Everything in the repository is written in English.

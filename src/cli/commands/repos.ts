import { isRepoName } from "../../core/github/repo-name.js";
import type { Store } from "../../core/store/store.js";
import { EXIT, UsageError, type Io } from "../io.js";

type ReposRequest =
  | { action: "list" }
  | { action: "auto"; trackNew: boolean }
  | { action: "track" | "untrack"; names: string[] | "all" };

/** A usage error must not create or migrate a database. */
export function parseRepos(args: string[], all: boolean): ReposRequest {
  const [action, ...names] = args;
  switch (action) {
    case undefined:
      if (all) throw new UsageError("--all goes with repos track or repos untrack.");
      return { action: "list" };
    case "auto":
      if (all || names.length !== 1 || (names[0] !== "on" && names[0] !== "off"))
        throw new UsageError("Use: repos auto on|off");
      return { action, trackNew: names[0] === "on" };
    case "track":
    case "untrack": {
      if (all === names.length > 0)
        throw new UsageError(`Use: repos ${action} <owner/name>...   or   repos ${action} --all`);
      if (all) return { action, names: "all" };
      // SQLite matches repository names case-insensitively. Keep the first
      // spelling for diagnostics and count each target once.
      const unique = new Map<string, string>();
      for (const name of names) {
        if (!isRepoName(name)) throw new UsageError(`Use repos ${action} owner/name.`);
        const key = name.toLowerCase();
        if (!unique.has(key)) unique.set(key, name);
      }
      return { action, names: [...unique.values()] };
    }
    default:
      throw new UsageError(`Unknown repos action "${action}".`);
  }
}

export function reposCommand(store: Store, request: ReposRequest, io: Io, json: boolean): number {
  if (request.action === "list") return list(store, io, json);
  if (request.action === "auto") {
    store.trackNew = request.trackNew;
    if (json) io.out(JSON.stringify(request));
    else io.out(`New repositories will start as ${request.trackNew ? "tracked" : "not tracked"}.`);
    return EXIT.ok;
  }
  const { action, names } = request;
  const missing = store.transaction(() => store.setTracked(names, action === "track"));
  const changed = names === "all" ? null : names.length - missing.length;
  const what =
    changed === null ? "all repositories" : `${changed} ${changed === 1 ? "repository" : "repositories"}`;
  if (json) io.out(JSON.stringify({ ...request, missing }));
  else io.out(`${action === "track" ? "Tracking" : "No longer tracking"} ${what}.`);
  for (const name of missing) io.err(`Not found: ${name}`);
  return missing.length > 0 ? EXIT.problems : EXIT.ok;
}

function list(store: Store, io: Io, json: boolean): number {
  const repos = store.listRepos().filter((repo) => !repo.gone);
  if (json) {
    io.out(JSON.stringify({ trackNew: store.trackNew, repositories: repos }, null, 2));
    return EXIT.ok;
  }
  if (repos.length === 0) {
    io.out('No repositories yet. Run "github-monitoring collect" first.');
    return EXIT.ok;
  }
  for (const repo of repos) {
    const notes = [repo.private ? "private" : "public"];
    if (repo.fork) notes.push("fork");
    if (repo.archived) notes.push("archived");
    if (!repo.canPush) notes.push("no traffic access");
    io.out(`${repo.tracked ? "[x]" : "[ ]"} ${repo.fullName}  (${notes.join(", ")})`);
  }
  io.out(`New repositories start as ${store.trackNew ? "tracked" : "not tracked"}.`);
  return EXIT.ok;
}

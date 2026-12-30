import type { Store } from "../../core/store/store.js";
import { EXIT, UsageError, type Io } from "../io.js";

export function reposCommand(store: Store, args: string[], all: boolean, io: Io, json: boolean): number {
  const [action, ...names] = args;
  switch (action) {
    case undefined:
      if (all) throw new UsageError("--all goes with repos track or repos untrack.");
      return list(store, io, json);
    case "auto": {
      const [value] = names;
      if (all || names.length !== 1 || (value !== "on" && value !== "off")) {
        throw new UsageError("Use: repos auto on|off");
      }
      store.trackNew = value === "on";
      io.out(`New repositories will start as ${store.trackNew ? "tracked" : "not tracked"}.`);
      return EXIT.ok;
    }
    case "track":
    case "untrack": {
      if (all === names.length > 0) {
        throw new UsageError(`Use: repos ${action} <owner/name>...   or   repos ${action} --all`);
      }
      const missing = store.setTracked(all ? "all" : names, action === "track");
      const changed = names.length - missing.length;
      const what = all ? "all repositories" : `${changed} ${changed === 1 ? "repository" : "repositories"}`;
      io.out(`${action === "track" ? "Tracking" : "No longer tracking"} ${what}.`);
      for (const name of missing) io.err(`Not found: ${name}`);
      return missing.length > 0 ? EXIT.problems : EXIT.ok;
    }
    default:
      throw new UsageError(`Unknown repos action "${action}".`);
  }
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

import { isRepoName } from "../core/github/repo-name.js";
import type { Store } from "../core/store/store.js";
import { UsageError, type Io } from "./io.js";

export function repoNames(repos?: string[]) {
  const names = new Set<string>();
  for (const name of repos ?? []) {
    if (!isRepoName(name)) {
      throw new UsageError("Use --repo owner/name.");
    }
    names.add(name.toLowerCase());
  }
  return names;
}

export function selectRepos(store: Store, io: Io, names: Set<string>) {
  const repos = store.listRepos().filter((repo) => {
    if (repo.gone) return false;
    return names.size ? names.has(repo.fullName.toLowerCase()) : repo.tracked;
  });
  if (names.size) {
    const found = new Set(repos.map((repo) => repo.fullName.toLowerCase()));
    const missing = [...names].filter((name) => !found.has(name));
    if (missing.length) {
      for (const name of missing) io.err(`Not found: ${name}`);
      return undefined;
    }
  }
  return repos;
}

export function csvCell(value: string | number | null | undefined): string {
  if (typeof value !== "string") return String(value ?? "");
  // CSV quoting alone does not stop spreadsheets from evaluating formula-like names.
  const text = /^\s*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { defaultStorePath } from "../core/paths.js";
import { Store } from "../core/store/store.js";
import { version } from "../core/version.js";
import { collectCommand } from "./commands/collect.js";
import { reposCommand } from "./commands/repos.js";
import { statusCommand } from "./commands/status.js";
import { EXIT, UsageError, type Io } from "./io.js";

const HELP = `Usage: github-monitoring <command> [options]

Commands:
  collect                     Fetch repositories, traffic and workflow runs into the local store
    --areas <list>              Only these areas: traffic, runs (comma-separated)
    --repo <owner/name>         Only this repository; can be repeated
    --quiet                     Print problems only
  status                      Show what is stored and how the last collection went
  repos                       List repositories and whether each one is tracked
  repos track <name>...       Track repositories (owner/name), or --all
  repos untrack <name>...     Stop tracking repositories, or --all
  repos auto <on|off>         Whether a newly discovered repository starts as tracked (default on)

Options:
  --db <path>                 Store file (default ~/.github-monitoring/data.db, or GITHUB_MONITORING_DB)
  --json                      Machine-readable output
  -h, --help                  Show this help
  -v, --version               Show the version

The token is read from GH_TOKEN, then GITHUB_TOKEN, then "gh auth token".
GITHUB_API_URL points the tool at a GitHub Enterprise Server API root.

Exit codes: 0 success, 1 finished with problems, 2 wrong usage, 3 rate limit ran out,
4 another process is collecting.`;

/** Options that belong to one command. Given to another command they are a usage error. */
const COMMAND_OPTIONS: Record<string, string[]> = {
  collect: ["areas", "repo", "quiet"],
  status: [],
  repos: ["all"],
};

export async function main(argv: string[], io: Io): Promise<number> {
  try {
    return await run(argv, io);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof UsageError || (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
      io.err(`${message}\nRun "github-monitoring --help" for usage.`);
      return EXIT.usage;
    }
    io.err(message);
    return EXIT.problems;
  }
}

async function run(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      db: { type: "string" },
      json: { type: "boolean" },
      areas: { type: "string" },
      repo: { type: "string", multiple: true },
      quiet: { type: "boolean" },
      all: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  const [command, ...rest] = positionals;

  if (values.version) {
    io.out(version());
    return EXIT.ok;
  }
  if (values.help || command === undefined || command === "help") {
    io.out(HELP);
    return EXIT.ok;
  }
  const allowed = Object.hasOwn(COMMAND_OPTIONS, command) ? COMMAND_OPTIONS[command] : undefined;
  if (!allowed) throw new UsageError(`Unknown command "${command}".`);
  for (const option of Object.keys(values)) {
    if (option !== "db" && option !== "json" && !allowed.includes(option)) {
      throw new UsageError(`"${command}" has no option --${option}.`);
    }
  }
  if (command !== "repos" && rest.length > 0) {
    throw new UsageError(`"${command}" takes no arguments, got "${rest.join(" ")}".`);
  }

  const path = values.db ?? (io.env["GITHUB_MONITORING_DB"] || defaultStorePath());
  // The store holds data of private repositories: a directory we create is for the owner only.
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const store = new Store(path);
  const json = values.json ?? false;
  try {
    switch (command) {
      case "collect":
        return await collectCommand(store, io, {
          areas: values.areas,
          repos: values.repo,
          quiet: values.quiet ?? false,
          json,
        });
      case "status":
        return statusCommand(store, path, io, json);
      default:
        return reposCommand(store, rest, values.all ?? false, io, json);
    }
  } finally {
    store.close();
  }
}

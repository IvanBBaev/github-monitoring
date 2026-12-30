import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { defaultStorePath } from "../core/paths.js";
import { Store } from "../core/store/store.js";
import { version } from "../core/version.js";
import { collectCommand, parseBackfill } from "./commands/collect.js";
import { doctorCommand } from "./commands/doctor.js";
import { exportCommand, parseExport } from "./commands/export.js";
import { parseReport, reportCommand } from "./commands/report.js";
import { parseRepos, reposCommand } from "./commands/repos.js";
import { statusCommand } from "./commands/status.js";
import { EXIT, UsageError, type Io } from "./io.js";

const HELP = `Usage: github-monitoring <command> [options]

Commands:
  collect                     Fetch repositories, traffic, workflows and runs into the local store
    --areas <list>              Only these areas: repos, traffic, runs, workflows (comma-separated)
    --repo <owner/name>         Only this repository; can be repeated
    --quiet                     Print problems only
  backfill runs               Resume workflow history one UTC month at a time
    --repo <owner/name>         Only this tracked repository; can be repeated
    --since <YYYY-MM>           Oldest month to include (default: repository creation)
    --budget <requests>         Stop after this many requests, including account and repo checks
  status                      Show what is stored and how the last collection went
  doctor                      Check Node and the local store schema offline, without migration
  report overview             Show CI, last push, open issues and PRs, stars and views per repository
    --sort <column>             ci (default), repo, red, pushed, issues, stars, change, views or snapshot
    --order <direction>         asc (default) or desc, missing observations last
    --range <range>             14d, 30d (default), 90d, 1y or all
    --repo <owner/name>         Select a repository by name; can be repeated
    --csv                       Print a table instead of text or JSON
  report ci                   Show stored CI results and failing default-branch workflows
    --range <range>             14d, 30d (default), 90d, 1y or all
    --by <group>                workflow (default), repo or branch
    --repo <owner/name>         Select a repository by name; can be repeated
    --csv                       Print a table instead of text or JSON
    --no-fail                   Do not exit 1 for red default-branch workflows
  report traffic              Show stored views, clones, referrers and pages
    --range <range>             14d (default), 30d, 90d, 1y or all
    --repo <owner/name>         Select a repository by name; can be repeated
    --csv                       Print a table instead of text or JSON
  export <table>              Export stored repository data as CSV or JSON
    --format <format>           csv (default) or json
    --since <YYYY-MM-DD>        Include rows from this UTC day onward
    --repo <owner/name>         Select a repository by name; can be repeated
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
  backfill: ["repo", "since", "budget"],
  doctor: [],
  export: ["repo", "format", "since", "csv"],
  report: ["range", "by", "repo", "csv", "no-fail", "sort", "order"],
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
      format: { type: "string", multiple: true },
      since: { type: "string", multiple: true },
      budget: { type: "string", multiple: true },
      range: { type: "string", multiple: true },
      by: { type: "string", multiple: true },
      sort: { type: "string", multiple: true },
      order: { type: "string", multiple: true },
      csv: { type: "boolean" },
      "no-fail": { type: "boolean" },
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
  if (!["repos", "report", "export", "backfill"].includes(command) && rest.length > 0) {
    throw new UsageError(`"${command}" takes no arguments, got "${rest.join(" ")}".`);
  }
  const exportArgs = command === "export" ? parseExport(rest, values) : undefined;
  const backfill = command === "backfill" ? parseBackfill(rest, values) : undefined;
  const report = command === "report" ? parseReport(rest, values) : undefined;
  const repos = command === "repos" ? parseRepos(rest, values.all ?? false) : undefined;

  const path = values.db ?? (io.env["GITHUB_MONITORING_DB"] || defaultStorePath());
  if (command === "doctor") return doctorCommand(path, io, values.json ?? false);
  // The store holds data of private repositories: a directory we create is for the owner only.
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const store = new Store(path);
  const json = values.json ?? false;
  try {
    if (exportArgs) return exportCommand(store, io, exportArgs);
    if (backfill) return await collectCommand(store, io, backfill);
    if (report) return reportCommand(store, io, report);
    if (repos) return reposCommand(store, repos, io, json);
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
        throw new UsageError(`Unknown command "${command}".`);
    }
  } finally {
    store.close();
  }
}

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { statusCommand } from "../src/cli/commands/status.js";
import { main } from "../src/cli/main.js";
import { collect } from "../src/core/collect/collect.js";
import { GitHubClient } from "../src/core/github/client.js";
import { CollectionLock } from "../src/core/store/lock.js";
import { Store } from "../src/core/store/store.js";
import { FakeGitHub } from "./fake-github/server.js";

const github = new FakeGitHub();
const directory = mkdtempSync(join(tmpdir(), "github-monitoring-test-"));
let db = "";
let counter = 0;
before(() => github.start());
after(async () => {
  await github.stop();
  rmSync(directory, { recursive: true, force: true });
});
beforeEach(() => {
  db = join(directory, `store-${++counter}.db`);
  github.remaining = 5000;
  github.repos = [
    { id: 1, full_name: "me/app", views: [{ timestamp: "2026-12-29T00:00:00Z", count: 6, uniques: 3 }] },
    { id: 2, full_name: "me/private-tool", private: true },
  ];
});

async function cli(args: string[], env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, {
    // PATH is empty so that a `gh` installed on the machine cannot supply a real token.
    env: { GH_TOKEN: "test-token", GITHUB_API_URL: github.url, GITHUB_MONITORING_DB: db, PATH: "", ...env },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("status reads counts, collection and account from the same snapshot", () => {
  const reader = new Store(db);
  const writer = new Store(db);
  try {
    const counts = reader.counts.bind(reader);
    reader.counts = () => {
      const previous = counts();
      writer.transaction(() => {
        writer.startCollection("2026-12-30T00:00:00Z", "cli", ["traffic"]);
        writer.setMeta("account_login", "later");
        writer.setMeta("account_host", "api.github.com");
        writer.putViews(1, [{ day: "2026-12-30", count: 5, uniques: 2 }]);
      });
      return previous;
    };
    const out: string[] = [];
    const code = statusCommand(
      reader,
      db,
      { env: {}, out: (line) => out.push(line), err: (message) => assert.fail(message) },
      true,
    );
    assert.equal(code, 0);
    const status = JSON.parse(out.join("\n")) as {
      account: unknown;
      lastCollection: unknown;
      counts: { trafficDays: number };
    };
    assert.equal(status.account, null);
    assert.equal(status.lastCollection, null);
    assert.equal(status.counts.trafficDays, 0);
    assert.equal(counts().trafficDays, 1);
  } finally {
    writer.close();
    reader.close();
  }
});

test("status keeps the journal readable when the stored rate limit is damaged", async () => {
  const valid = { limit: 5000, remaining: 0, resetAt: "2026-03-01T04:05:06.000Z" };
  const writer = new Store(db);
  try {
    writer.startCollection("2026-03-01T03:04:05Z", "cli", ["repos"]);
    writer.setMeta("account_login", "example");
    writer.setMeta("account_host", "api.github.com");
    for (const raw of [
      "{",
      "null",
      "42",
      "{}",
      JSON.stringify({ ...valid, limit: 1.5 }),
      JSON.stringify({ ...valid, remaining: -1 }),
      JSON.stringify({ ...valid, remaining: 5001 }),
      JSON.stringify({ ...valid, remaining: "0" }),
      JSON.stringify({ ...valid, resetAt: "2026-02-29T04:05:06Z" }),
      JSON.stringify({ ...valid, resetAt: "2026-03-01" }),
      JSON.stringify({ ...valid, resetAt: "1969-12-31T23:59:59Z" }),
      JSON.stringify({ ...valid, resetAt: "1970-01-01T00:00:00Z" }),
      JSON.stringify({ ...valid, resetAt: "1970-01-01T01:00:00+01:00" }),
    ]) {
      writer.setMeta("rate_limit", raw);
      const status = await cli(["status", "--json"]);
      assert.equal(status.code, 0, status.err);
      const body = JSON.parse(status.out) as { rateLimit: unknown; account: { login: string } };
      assert.equal(body.rateLimit, null);
      assert.equal(body.account.login, "example");
      const text = await cli(["status"]);
      assert.equal(text.code, 0, text.err);
      assert.match(text.out, /Last collection: .*did not finish/);
      assert.doesNotMatch(text.out, /Rate limit then/);
      assert.equal(writer.getMeta("rate_limit"), raw);
    }
    const first = { ...valid, resetAt: "1970-01-01T00:00:01Z" };
    writer.setMeta("rate_limit", JSON.stringify(first));
    const early = await cli(["status", "--json"]);
    assert.deepEqual((JSON.parse(early.out) as { rateLimit: unknown }).rateLimit, first);
    writer.setMeta("rate_limit", JSON.stringify({ ...valid, unused: "internal" }));
    const status = await cli(["status", "--json"]);
    assert.deepEqual((JSON.parse(status.out) as { rateLimit: unknown }).rateLimit, valid);
    assert.match((await cli(["status"])).out, /Rate limit then: 0 of 5000 left/);
  } finally {
    writer.close();
  }
});

test("status only attributes a quota observed during the latest collection", async () => {
  const store = new Store(db);
  const readRate = async () => {
    const status = await cli(["status", "--json"]);
    assert.equal(status.code, 0, status.err);
    return (JSON.parse(status.out) as { rateLimit: unknown }).rateLimit;
  };
  const headers = {
    "x-ratelimit-limit": "5000",
    "x-ratelimit-remaining": "4200",
    "x-ratelimit-reset": "1800000000",
  };
  let includeRate = true;
  const during: unknown[] = [];
  const client = new GitHubClient({
    token: "test-token",
    fetch: async (url) => {
      const account = typeof url === "string" && url.endsWith("/user");
      if (account) during.push(await readRate());
      const data = account ? { id: 1, login: "example" } : [];
      return new Response(JSON.stringify(data), { headers: includeRate ? headers : {} });
    },
  });
  const run = (signal?: AbortSignal) => collect(client, store, { source: "cli", areas: ["repos"], signal });
  try {
    assert.deepEqual((await run()).errors, []);
    const first = await readRate();
    const resetAt = new Date(1_800_000_000_000).toISOString();
    assert.deepEqual(first, { limit: 5000, remaining: 4200, resetAt });
    const saved = store.getMeta("rate_limit");

    const other = new CollectionLock(store);
    assert.equal(other.take(), true);
    assert.equal((await run()).skipped, "locked");
    assert.deepEqual(await readRate(), first);
    other.release();

    includeRate = false;
    assert.deepEqual((await run()).errors, []);
    assert.equal(await readRate(), null);
    assert.doesNotMatch((await cli(["status"])).out, /Rate limit then/);
    assert.equal(store.getMeta("rate_limit"), saved);
    assert.equal(client.rateLimit?.remaining, 4200);

    includeRate = true;
    assert.deepEqual((await run()).errors, []);
    assert.deepEqual(await readRate(), first);
    assert.equal((await run(AbortSignal.abort())).aborted, true);
    assert.equal(store.lastCollection()?.finishedAt, null);
    assert.equal(await readRate(), null);
    assert.deepEqual(during, [null, null, null]);
  } finally {
    store.close();
  }
});

test("collect, then status reports what was stored", async () => {
  const collected = await cli(["collect"]);
  assert.equal(collected.code, 0, collected.err);
  assert.match(collected.out, /Collected 2 of 2 repositories\./);

  const status = await cli(["status"]);
  assert.equal(status.code, 0);
  assert.match(status.out, /Repositories: 2 tracked of 2/);
  assert.match(status.out, /Traffic: \d+ repository-days \(/);
  assert.match(status.out, /Last collection: .* — ok/);
});

test("collect and status show one line per problem and retain the original message in JSON", async () => {
  const path = "/repos/me/app/actions/workflows";
  const message = "Line 1\nLine 2\rMore\ttext\u2028next\u2029end\u202e!";
  github.failures.set(path, { status: 422, body: JSON.stringify({ message }) });
  try {
    const collected = await cli(["collect", "--areas", "workflows", "--repo", "me/app", "--json"]);
    assert.equal(collected.code, 1);
    const line = "me/app — workflows: 422 Line 1 Line 2 More text next end !";
    assert.equal(collected.err, line);
    const errors = [{ repo: "me/app", area: "workflows", message: `422 ${message}` }];
    assert.deepEqual((JSON.parse(collected.out) as { errors: unknown }).errors, errors);

    const status = await cli(["status"]);
    assert.equal(status.code, 0);
    assert.ok(status.out.split("\n").includes(`  ${line}`));
    const stored = await cli(["status", "--json"]);
    const snapshot = JSON.parse(stored.out) as { lastCollection: { errors: unknown } };
    assert.deepEqual(snapshot.lastCollection.errors, errors);
  } finally {
    github.failures.delete(path);
  }
});

test("collect --areas workflows reads only workflow lists for the selected repository", async () => {
  github.log = [];
  const collected = await cli(["collect", "--areas", "workflows", "--repo", "ME/App"]);
  assert.equal(collected.code, 0, collected.err);
  assert.equal(github.requestsTo("/repos/me/app/actions/workflows"), 1);
  assert.equal(github.requestsTo("/repos/me/private-tool"), 0);
  assert.equal(github.requestsTo("/actions/runs"), 0);
  assert.equal(github.requestsTo("/traffic"), 0);
});

test("the CI table shows event totals and distinguishes zero activity from gaps", async () => {
  const now = Date.now();
  const ago = (days: number) => new Date(now - days * 86_400_000).toISOString();
  github.repos[0]!.runs = [
    { id: 1, created_at: ago(3), event: "push" },
    { id: 2, created_at: ago(3), event: "push" },
    { id: 3, created_at: ago(1), event: "schedule" },
    { id: 4, created_at: ago(1), event: "deployment" },
    { id: 5, created_at: ago(2), event: "pull_request", status: "queued", conclusion: null },
    { id: 6, created_at: ago(20), event: "workflow_dispatch" },
  ];
  const collected = await cli(["collect", "--areas=runs", "--repo=me/app"]);
  assert.equal(collected.code, 0, collected.err);
  const requests = github.log.length;
  const args = ["report", "ci", "--range=14d", "--by=repo"];
  const table = await cli(args, { LANG: "en_US.UTF-8" });
  assert.equal(table.code, 0, table.err);
  assert.match(table.out, /Group\tEvent\tRuns\tActivity trend/);
  assert.match(table.out, /me\/app\tpush\t2\t *█ · *$/m);
  assert.match(table.out, /me\/app\tschedule\t1\t *· █ *$/m);
  assert.match(table.out, /me\/app\tother\t1\t *· █ *$/m);
  assert.doesNotMatch(table.out, /deployment|pull_request|workflow_dispatch/);

  const ascii = await cli(args, { LANG: "C" });
  assert.equal(ascii.code, 0, ascii.err);
  assert.match(ascii.out, /^me\/app\tpush\t2$/m);
  assert.doesNotMatch(ascii.out, /Activity trend|█|·/);
  assert.equal(github.log.length, requests);
});

test("the CI table rounds 23 of 80 to 28.8% while CSV keeps both exact ratios", async () => {
  const createdAt = new Date(Date.now() - 86_400_000).toISOString();
  github.repos[0]!.runs = Array.from({ length: 80 }, (_, i) => ({
    id: i + 1,
    created_at: createdAt,
    head_branch: "topic",
    conclusion: i < 23 ? "success" : "failure",
    run_attempt: i < 23 ? 2 : 1,
  }));
  const collected = await cli(["collect", "--areas=runs", "--repo=me/app"]);
  assert.equal(collected.code, 0, collected.err);
  const requests = github.log.length;
  const args = ["report", "ci", "--by=repo"];
  const table = await cli(args);
  assert.equal(table.code, 0, table.err);
  assert.match(table.out, /^me\/app\t80\t23\t57\t0\t0\t23\t28\.8%\t28\.8%\t/m);
  const csv = await cli([...args, "--csv"]);
  assert.equal(csv.code, 0, csv.err);
  assert.match(csv.out, /^total,.*,80,23,57,0,0,23,0\.2875,0\.2875,/m);
  assert.equal(github.log.length, requests);
});

test("the CI table ages each red streak from its first failure, including before the chart", async (t) => {
  const first = "2026-03-01T01:30:00+01:00";
  github.repos[0]!.runs = [
    { id: 1, created_at: "2026-02-20T00:00:00Z", conclusion: "failure" },
    { id: 2, created_at: "2026-02-28T00:00:00Z", conclusion: "success" },
    { id: 3, created_at: first, conclusion: "timed_out" },
    { id: 4, created_at: "2026-03-14T00:00:00Z", head_branch: "topic" },
    { id: 5, created_at: "2026-03-15T23:00:00Z", conclusion: "failure" },
    { id: 6, created_at: "2026-03-16T00:28:30Z", workflow_id: 2, name: "Unit", conclusion: "failure" },
    { id: 7, created_at: "2026-03-16T00:29:00Z", status: "queued", conclusion: null },
    { id: 8, created_at: "2026-03-16T00:29:00.0001Z", workflow_id: 3, name: "Lint", conclusion: "failure" },
  ];
  const collected = await cli(["collect", "--areas=runs", "--repo=me/app"]);
  assert.equal(collected.code, 0, collected.err);
  const requests = github.log.length;
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-03-16T00:30:00Z") });
  const args = ["report", "ci", "--range=14d"];
  const table = await cli(args);
  assert.equal(table.code, 1, table.err);
  assert.ok(table.out.includes(`me/app / CI since ${first} (red for 15d), latest 2026-03-15T23:00:00Z`));
  assert.ok(table.out.includes("me/app / Unit since 2026-03-16T00:28:30Z (red for 1m)"));
  assert.ok(table.out.includes("me/app / Lint since 2026-03-16T00:29:00.0001Z (red for 59s)"));

  t.mock.timers.tick(30_000);
  const later = await cli([...args, "--no-fail"]);
  assert.equal(later.code, 0);
  assert.ok(later.out.includes("(red for 2m)"));
  assert.equal(github.log.length, requests);
});

test("repos lists, untracks and tracks", async () => {
  await cli(["collect"]);
  const untracked = await cli(["repos", "untrack", "me/private-tool"]);
  assert.equal(untracked.code, 0);
  const list = await cli(["repos"]);
  assert.match(list.out, /\[x\] me\/app {2}\(public\)/);
  assert.match(list.out, /\[ \] me\/private-tool {2}\(private\)/);

  const collected = await cli(["collect"]);
  assert.match(collected.out, /Collected 1 of 2 repositories \(1 not tracked\)\./);

  await cli(["repos", "track", "--all"]);
  assert.doesNotMatch((await cli(["repos"])).out, /\[ \]/);
});

test("repos untrack reports a name it does not know", async () => {
  await cli(["collect"]);
  const result = await cli(["repos", "untrack", "me/nope"]);
  assert.equal(result.code, 1);
  assert.match(result.err, /Not found: me\/nope/);
});

test("collect validates filters before accessing the store or GitHub", async () => {
  const parent = join(directory, "unused");
  github.log = [];
  for (const flags of [
    ["--areas=traffic,unknown"],
    ["--areas=traffic", "--areas=runs"],
    ["--areas="],
    ["--repo=me/app", "--repo=owner"],
    ["--repo=me/.."],
  ]) {
    const result = await cli(["collect", "--db", join(parent, "data.db"), ...flags]);
    assert.equal(result.code, 2, flags.join(" "));
    assert.equal(result.out, "");
    assert.match(result.err, /--help/);
    assert.equal(existsSync(parent), false);
    assert.equal(github.log.length, 0);
  }
});

test("collect without a token explains how to provide one", async () => {
  const result = await cli(["collect"], { GH_TOKEN: "" });
  assert.equal(result.code, 1);
  assert.match(result.err, /No GitHub token/);
});

test("collect exits 3 when the rate limit runs out", async () => {
  github.remaining = 101; // one above the reserve
  const result = await cli(["collect"]);
  assert.equal(result.code, 3);
  assert.match(result.err, /rate limit ran out; it resets at/);
});

test("a wrong command or option is a usage error", async () => {
  assert.equal((await cli(["explode"])).code, 2);
  assert.equal((await cli(["status", "--nope"])).code, 2);
  assert.equal((await cli(["repos", "track"])).code, 2);
  assert.equal((await cli(["repos", "track", "me/app", "--all"])).code, 2);
  assert.equal((await cli(["repos", "auto", "maybe"])).code, 2);
  assert.equal((await cli(["repos", "--all"])).code, 2);
  assert.equal((await cli(["status", "--quiet"])).code, 2);
  assert.equal((await cli(["status", "extra"])).code, 2);
  assert.equal((await cli(["collect", "--areas", "nope"])).code, 2);
});

test("the installed entry point runs and keeps stderr free of the SQLite notice", () => {
  const entry = fileURLToPath(new URL("../src/index.js", import.meta.url));
  const run = (args: string[]) =>
    execFileSync(process.execPath, [entry, ...args], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_MONITORING_DB: db },
      stdio: ["ignore", "pipe", "pipe"],
    });
  assert.match(run(["--version"]), /^\d+\.\d+\.\d+\n$/);
  assert.match(run(["status"]), /Last collection: never/);
});

test("collect exits 4 while another process is collecting", async () => {
  await cli(["collect"]);
  const store = new Store(db);
  new CollectionLock(store).take();
  store.close();
  const result = await cli(["collect"]);
  assert.equal(result.code, 4);
  assert.match(result.err, /Another process is collecting/);
});

test("collect --quiet prints nothing when all is well", async () => {
  assert.deepEqual(await cli(["collect", "--quiet"]), { code: 0, out: "", err: "" });
});

test("backfill runs keeps progress out of JSON and respects tracking", async () => {
  const month = new Date().toISOString().slice(0, 7);
  github.repos[0]!.created_at = "2020-01-01T00:00:00Z";
  github.log = [];
  const result = await cli(["backfill", "runs", "--since", month, "--repo", "ME/App", "--json"]);
  assert.equal(result.code, 0, result.err);
  assert.equal((JSON.parse(result.out) as { collected: number }).collected, 1);
  assert.match(result.err, /me\/app — \d{4}-\d{2}: 0 runs/);
  assert.equal(github.requestsTo("/actions/runs"), 1);
  assert.equal(github.requestsTo("/repos/me/private-tool"), 0);
  await cli(["repos", "untrack", "me/app"]);
  const skipped = await cli(["backfill", "runs", "--repo", "me/app"]);
  assert.equal(skipped.code, 1);
  assert.match(skipped.err, /not tracked/);
});

test("invalid backfill arguments are rejected before any requests", async () => {
  github.log = [];
  for (const args of [
    [],
    ["jobs"],
    ["runs", "more"],
    ["runs", "--since", "2026-13"],
    ["runs", "--since", "2025-01", "--since", "2025-02"],
    ["runs", "--repo", "app"],
    ["runs", "--areas", "traffic"],
    ["runs", "--budget", "0"],
    ["runs", "--budget", "1.5"],
    ["runs", "--budget", "9007199254740992"],
    ["runs", "--budget", "3", "--budget", "5"],
  ]) {
    assert.equal((await cli(["backfill", ...args])).code, 2);
  }
  assert.equal(github.log.length, 0);
});

test("backfill budgets count account and repository pages before history", async () => {
  github.log = [];
  const result = await cli(["backfill", "runs", "--budget", "1", "--json"]);
  assert.equal(result.code, 0);
  const body = JSON.parse(result.out) as { budgetReached: boolean; rateLimited: boolean; requests: number };
  assert.equal(body.budgetReached, true);
  assert.equal(body.rateLimited, false);
  assert.equal(body.requests, 1);
  assert.match(result.err, /Request budget reached/);
  assert.deepEqual(github.log, ["GET /user"]);
});

test("status remembers a backfill budget stop only for the journal row that paused", async () => {
  const result = await cli(["backfill", "runs", "--budget", "2"]);
  assert.equal(result.code, 0, result.err);
  const text = await cli(["status"]);
  assert.match(text.out, /Last collection: .*request budget reached, 2 requests/);
  const status = await cli(["status", "--json"]);
  const { lastCollection } = JSON.parse(status.out) as {
    lastCollection: { startedAt: string; budgetReached: boolean; rateLimited: boolean; errors: unknown[] };
  };
  assert.equal(lastCollection.budgetReached, true);
  assert.equal(lastCollection.rateLimited, false);
  assert.deepEqual(lastCollection.errors, []);

  // A later process can start at the same timestamp and exit before it finishes.
  const store = new Store(db);
  try {
    store.startCollection(lastCollection.startedAt, "extension", ["repos"]);
  } finally {
    store.close();
  }
  const next = await cli(["status", "--json"]);
  const pending = (JSON.parse(next.out) as { lastCollection: Record<string, unknown> }).lastCollection;
  assert.equal(pending["finishedAt"], null);
  assert.equal(pending["budgetReached"], undefined);
  assert.match((await cli(["status"])).out, /Last collection: .*did not finish/);
});

test("a request budget pause preserves earlier repository problems in status", async () => {
  const result = await cli(["backfill", "runs", "--repo", "me/app", "--repo", "me/missing", "--budget", "2"]);
  assert.equal(result.code, 1, result.err);
  const text = await cli(["status"]);
  assert.match(text.out, /Last collection: .*request budget reached, 2 requests/);
  assert.match(text.out, /me\/missing.*not found, or not tracked/);
});

test("budget interruption restarts the entire month, counting cached responses too", async () => {
  const month = new Date().toISOString().slice(0, 7);
  const repo = github.repos[0]!;
  repo.created_at = `${month}-01T00:00:00Z`;
  repo.runs = Array.from({ length: 101 }, (_, i) => ({ id: i + 1, created_at: repo.created_at! }));
  const args = ["backfill", "runs", "--repo", repo.full_name, "--since", month, "--json", "--budget"];
  for (let attempt = 0; attempt < 2; attempt++) {
    github.log = [];
    const result = await cli([...args, "3"]);
    assert.equal(result.code, 0, result.err);
    assert.equal((JSON.parse(result.out) as { budgetReached: boolean }).budgetReached, true);
    assert.equal(github.log.length, 3);
    const store = new Store(db);
    assert.equal(store.lastCollection()?.budgetReached, true);
    assert.equal(store.getMeta("backfill.runs.1"), undefined);
    assert.equal(store.counts().runs, 0);
    store.close();
  }
  const result = await cli([...args, "4"]);
  assert.equal(result.code, 0, result.err);
  assert.equal((JSON.parse(result.out) as { budgetReached: boolean }).budgetReached, false);
  const store = new Store(db);
  assert.equal(store.getMeta("backfill.runs.1"), month);
  assert.equal(store.lastCollection()?.budgetReached, undefined);
  assert.equal(store.getMeta("request_budget_stop"), undefined);
  assert.equal(store.counts().runs, 101);
  store.close();
  assert.match((await cli(["status"])).out, /Last collection: .*ok, 4 requests/);
});

test("backfill never spends the client's reserve to meet a larger budget", async () => {
  github.remaining = 101;
  const result = await cli(["backfill", "runs", "--budget", "10"]);
  assert.equal(result.code, 3);
  assert.match(result.err, /Run backfill runs again/);
  assert.doesNotMatch(result.err, /Request budget reached/);
});

test("repos auto off leaves new repositories alone", async () => {
  await cli(["repos", "auto", "off"]);
  assert.match((await cli(["collect"])).out, /Collected 0 of 2 repositories \(2 not tracked\)/);
});

test("--json prints one document with the documented fields", async () => {
  const collected = JSON.parse((await cli(["collect", "--json"])).out) as Record<string, unknown>;
  assert.equal(collected["collected"], 2);
  assert.equal(collected["skipped"], null);
  const status = JSON.parse((await cli(["status", "--json"])).out) as Record<string, unknown>;
  assert.deepEqual(Object.keys(status), ["store", "account", "counts", "lastCollection", "rateLimit"]);
  const repos = JSON.parse((await cli(["repos", "--json"])).out) as { repositories: unknown[] };
  assert.equal(repos.repositories.length, 2);
});

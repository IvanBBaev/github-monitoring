import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { collect } from "../src/core/collect/collect.js";
import { GitHubClient } from "../src/core/github/client.js";
import { Store } from "../src/core/store/store.js";
import { FakeGitHub, type FakeRun } from "./fake-github/server.js";

async function setup(t: TestContext) {
  const github = new FakeGitHub();
  const baseUrl = await github.start();
  t.after(() => github.stop());
  const store = new Store(":memory:");
  t.after(() => store.close());
  const runs: FakeRun[] = [{ id: 8, created_at: "2026-12-20T08:00:00Z", conclusion: "failure" }];
  github.repos = [{ id: 1, full_name: "me/app", runs }];
  const refresh = (day: string, backfill = false) =>
    collect(new GitHubClient({ baseUrl, token: "test-token" }), store, {
      source: "cli",
      now: () => new Date(`${day}T08:00:00Z`),
      areas: ["runs"],
      backfill: backfill ? { since: "2026-12" } : undefined,
    });
  return { store, runs, refresh };
}

test("invalid retry dates preserve the known failure and keep the weekly pass due", async (t) => {
  const { store, runs, refresh } = await setup(t);
  assert.deepEqual((await refresh("2026-12-23")).errors, []);
  const before = store.completedRuns([1]);
  const retry = { ...runs[0]!, run_attempt: 2, conclusion: "success" };
  runs.push({ id: 9, created_at: "2026-12-28T08:00:00Z" });
  for (const bad of [
    { created_at: "2026-02-29T08:00:00Z" },
    { created_at: "2026-12-20T08:00:00" },
    { updated_at: "2026-12-29T24:00:00Z" },
    { updated_at: "2026-12-20T08:30:00+01:00" },
  ]) {
    runs[0] = { ...retry, ...bad };
    const result = await refresh("2026-12-30");
    assert.match(result.errors[0]!.message, /Invalid workflow run field (created_at|updated_at)/);
    assert.deepEqual(store.completedRuns([1]), before);
    assert.equal(store.getMeta("runs.deep.1"), "2026-12-23");
  }
  runs[0] = { ...retry, updated_at: "2026-12-29T23:30:00-01:00" };
  assert.deepEqual((await refresh("2026-12-30")).errors, []);
  assert.equal(store.getMeta("runs.deep.1"), "2026-12-30");
  assert.equal(store.counts().runs, 2);
  assert.equal(store.completedRuns([1]).find((row) => row.id === 8)?.conclusion, "success");
});

test("backfill keeps the month pending when an update time is ambiguous", async (t) => {
  const { store, runs, refresh } = await setup(t);
  runs[0]!.updated_at = "2026-12-20T08:02:00";
  const result = await refresh("2026-12-30", true);
  assert.match(result.errors[0]!.message, /Invalid workflow run field updated_at/);
  assert.equal(store.getMeta("backfill.runs.1"), undefined);
  assert.equal(store.counts().runs, 0);
  // An earlier wall-clock reading can still be a later instant.
  runs[0]!.updated_at = "2026-12-20T07:02:00-01:00";
  assert.deepEqual((await refresh("2026-12-30", true)).errors, []);
  assert.equal(store.getMeta("backfill.runs.1"), "2026-12");
  assert.equal(store.counts().runs, 1);
});

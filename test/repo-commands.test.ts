import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli/main.js";

async function repos(db: string, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["repos", ...args], {
    env: { GITHUB_MONITORING_DB: db },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out, err };
}

test("invalid repository commands leave the database directory untouched", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "repos-options-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const parent = join(dir, "missing");
  for (const args of [
    ["auto", "off", "extra"],
    ["auto", "maybe"],
    ["track", "me/App", "--all"],
    ["untrack"],
    ["--all"],
    ["rename"],
  ]) {
    const result = await repos(join(parent, "data.db"), ...args);
    assert.equal(result.code, 2);
    assert.deepEqual(result.out, []);
    assert.match(result.err[0]!, /--help/);
    assert.equal(existsSync(parent), false);
  }
});

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { GitHubClient, GitHubError, RateLimitError, type CachedResponse } from "../src/core/github/client.js";
import { FakeGitHub } from "./fake-github/server.js";

const github = new FakeGitHub();
before(() => github.start());
after(() => github.stop());
beforeEach(() => {
  github.repos = [];
  github.log = [];
  github.remaining = 5000;
  github.written = [];
  github.failures.clear();
  github.pending202.clear();
});

function memoryCache() {
  const entries = new Map<string, CachedResponse>();
  return {
    getCached: (url: string) => entries.get(url),
    putCached: (url: string, entry: CachedResponse) => void entries.set(url, entry),
  };
}

const client = (extra: object = {}) =>
  new GitHubClient({ token: "test-token", baseUrl: github.url, sleep: async () => {}, ...extra });

const manyRepos = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: index + 1, full_name: `me/repo-${index + 1}` }));

test("pages follows the Link header to the end of the list", async () => {
  github.repos = manyRepos(5);
  const names: string[] = [];
  for await (const page of client().pages<{ full_name: string }>("/user/repos", { query: { per_page: 2 } })) {
    names.push(...page.map((repo) => repo.full_name));
  }
  assert.equal(names.length, 5);
  assert.equal(github.log.length, 3);
});

test("repository pages follow relative next relations without reading links inside titles", async () => {
  const first = github.url + "/user/repos?per_page=100";
  const second = github.url + "/user/repos?affiliation=owner,collaborator&page=2";
  const cache = memoryCache();
  const link = [
    '</wrong>; title="first, </fake>; rel=next"; rel="first"; rel="next"',
    '<?affiliation=owner,collaborator&page=2>; title="A \\"quote\\""; REL = "next last"',
  ].join(", ");
  const sent: string[] = [];
  const api = client({
    cache,
    requestBudget: 4,
    fetch: (url: string) => {
      sent.push(url);
      if (url !== first) return Promise.resolve(new Response("[2]"));
      if (sent.length === 1) return Promise.resolve(new Response("[1]", { headers: { link, etag: '"a"' } }));
      const headers = { link: "</user/repos?page=3>; rel=next" };
      return Promise.resolve(new Response(null, { status: 304, headers }));
    },
  });
  for (let pass = 0; pass < 2; pass++) {
    const ids: number[] = [];
    for await (const page of api.pages<number>("/user/repos")) ids.push(...page);
    assert.deepEqual(ids, [1, 2]);
  }
  const third = github.url + "/user/repos?page=3";
  assert.deepEqual(sent, [first, second, first, third]);
  assert.equal(cache.getCached(first)?.next, third);
});

test("a cached page cycle stops before another request and leaves the next walk usable", async () => {
  const first = github.url + "/user/repos?per_page=100";
  const second = first + "&page=2";
  const cache = memoryCache();
  cache.putCached(first, { etag: '"a"', body: "[1]", next: second });
  cache.putCached(second, { etag: '"b"', body: "[2]", next: first + "#back" });
  const api = client({
    cache,
    requestBudget: 4,
    fetch: () => Promise.resolve(new Response(null, { status: 304 })),
  });
  const walk = async () => {
    const ids: number[] = [];
    for await (const page of api.pages<number>("/user/repos")) ids.push(...page);
    return ids;
  };
  await assert.rejects(walk(), /Repeated GitHub page/);
  assert.equal(api.requests, 2);
  cache.putCached(second, { etag: '"c"', body: "[2]" });
  assert.deepEqual(await walk(), [1, 2]);
  assert.equal(api.requests, 4);
});

test("an empty next target cannot silently end repository discovery on a 200 or 304", async () => {
  const first = github.url + "/user/repos?per_page=100";
  for (const status of [200, 304]) {
    const cache = memoryCache();
    if (status === 304) cache.putCached(first, { etag: '"a"', body: "[1]", next: first + "&page=2" });
    const headers = { link: '<>; rel="next"' };
    const api = client({
      cache,
      requestBudget: 1,
      fetch: () => Promise.resolve(new Response(status === 304 ? null : "[1]", { status, headers })),
    });
    const pages = api.pages<number>("/user/repos");
    assert.deepEqual((await pages.next()).value, [1]);
    await assert.rejects(pages.next(), /Repeated GitHub page/);
    assert.equal(api.requests, 1);
  }
});

test("pages unwraps a list that sits under a key", async () => {
  github.repos = [{ id: 1, full_name: "me/a", runs: [{ id: 7, created_at: "2026-12-01T10:00:00Z" }] }];
  const pages = [];
  for await (const page of client().pages<{ id: number }>("/repos/me/a/actions/runs", {
    itemsKey: "workflow_runs",
  })) {
    pages.push(page);
  }
  assert.deepEqual(
    pages.map((page) => page.map((run) => run.id)),
    [[7]],
  );
});

test("an unchanged response is served from the cache and costs no rate limit", async () => {
  github.repos = manyRepos(3);
  const api = client({ cache: memoryCache() });
  const read = async () => {
    const all = [];
    for await (const page of api.pages("/user/repos", { query: { per_page: 2 } })) all.push(...page);
    return all;
  };
  const first = await read();
  const remainingAfterFirst = github.remaining;
  const second = await read();
  assert.deepEqual(second, first);
  assert.equal(api.notModified, 2, "both pages came back as 304");
  assert.equal(github.remaining, remainingAfterFirst);
});

test("a current Link header on a 304 can retire the cached next page", async () => {
  github.repos = manyRepos(3);
  const api = client({ cache: memoryCache() });
  const read = async () => {
    const all = [];
    for await (const page of api.pages("/user/repos", { query: { per_page: 2 } })) all.push(...page);
    return all;
  };
  assert.equal((await read()).length, 3);
  github.failures.set("/user/repos", {
    status: 304,
    body: "",
    headers: { link: `<${github.url}/user/repos?per_page=2>; rel="first"` },
  });
  assert.equal((await read()).length, 2);
  assert.equal(api.requests, 3);
  assert.equal(api.notModified, 1);
});

test("a 304 keeps commas in the next URL and still enforces the request budget and origin", async () => {
  const first = `${github.url}/user/repos?per_page=2`;
  const path = "/user/repos?per_page=2&affiliation=owner,collaborator,organization_member&page=2";
  const read = (next: string, requestBudget: number) => {
    const sent: string[] = [];
    const cache = memoryCache();
    const body = JSON.stringify(manyRepos(2));
    cache.putCached(first, { etag: '"first"', body, next: `${first}&page=2` });
    const link = `<${first}>; rel="first", <${next}>; rel="next", <${next}>; rel="last"`;
    const api = client({
      cache,
      requestBudget,
      fetch: (url: string) => {
        sent.push(url);
        if (url !== first) return Promise.resolve(new Response('[{"id":3}]'));
        return Promise.resolve(new Response(null, { status: 304, headers: { link } }));
      },
    });
    const pages = api.pages<{ id: number }>("/user/repos", { query: { per_page: 2 } });
    return { pages, sent, cache };
  };

  const next = github.url + path;
  const full = read(next, 2);
  const ids: number[] = [];
  for await (const page of full.pages) ids.push(...page.map((repo) => repo.id));
  assert.deepEqual(ids, [1, 2, 3]);
  assert.deepEqual(full.sent, [first, next]);
  assert.equal(full.cache.getCached(first)?.next, next);

  const limited = read(next, 1);
  await limited.pages.next();
  await assert.rejects(limited.pages.next(), /Request budget reached/);
  assert.deepEqual(limited.sent, [first]);

  const foreign = read("https://other.example" + path, 2);
  await foreign.pages.next();
  await assert.rejects(foreign.pages.next(), /Refused to send the token/);
  assert.deepEqual(foreign.sent, [first]);
});

test("an exhausted rate limit is reported as RateLimitError with the reset time", async () => {
  github.remaining = 0;
  await assert.rejects(client().get("/user/repos"), (error: unknown) => {
    assert.ok(error instanceof RateLimitError);
    assert.ok(error.resetAt instanceof Date);
    return true;
  });
});

test("the client stops before it eats into the reserve", async () => {
  github.repos = manyRepos(1);
  github.remaining = 12;
  const api = client({ reserve: 10 });
  await api.get("/user/repos"); // 11 left
  await api.get("/user/repos"); // 10 left: the reserve is reached
  await assert.rejects(api.get("/user/repos"), RateLimitError);
  assert.equal(github.log.length, 2, "the third request was never sent");
});

test("a 202 answer is retried until the data is ready", async () => {
  github.repos = manyRepos(1);
  github.pending202.set("/repos/me/repo-1/stats/commit_activity", 2);
  const weeks = await client().get<unknown[]>("/repos/me/repo-1/stats/commit_activity", { retryOn202: true });
  assert.equal(weeks.length, 1);
  assert.equal(github.log.length, 3);
});

test("a 202 that never resolves becomes an error instead of a hang", async () => {
  github.repos = manyRepos(1);
  github.pending202.set("/repos/me/repo-1/stats/commit_activity", 99);
  await assert.rejects(
    client().get("/repos/me/repo-1/stats/commit_activity", { retryOn202: true }),
    /still computing/,
  );
});

test("an API error carries the status and GitHub's message", async () => {
  await assert.rejects(client().get("/repos/me/missing"), (error: unknown) => {
    assert.ok(error instanceof GitHubError);
    assert.equal(error.status, 404);
    assert.match(error.message, /Not Found/);
    return true;
  });
});

test("send delivers a JSON body and returns the answer", async () => {
  github.repos = manyRepos(1);
  const answer = await client().send<{ description: string }>("PATCH", "/repos/me/repo-1", {
    description: "new",
  });
  assert.equal(answer?.description, "new");
  assert.deepEqual(github.written, [
    { method: "PATCH", path: "/repos/me/repo-1", body: { description: "new" } },
  ]);
});

test("a list that is not a list is an error", async () => {
  github.repos = manyRepos(1);
  await assert.rejects(async () => {
    for await (const page of client().pages("/repos/me/repo-1/actions/runs")) void page;
  }, /expected a list/);
});

test("stopping the iteration early sends no further requests", async () => {
  github.repos = manyRepos(5);
  for await (const page of client().pages("/user/repos", { query: { per_page: 2 } })) {
    assert.equal(page.length, 2);
    break;
  }
  assert.equal(github.log.length, 1);
});

test("a truncated or empty 200 cannot replace the last usable conditional response", async () => {
  const cache = memoryCache();
  const url = github.url + "/user";
  const entry = { etag: '"original"', body: '{"id":1}' };
  cache.putCached(url, entry);
  const sent: (string | null)[] = [];
  const api = client({
    cache,
    fetch: (_url: string, init: RequestInit) => {
      sent.push(new Headers(init.headers).get("if-none-match"));
      if (sent.length === 3) return Promise.resolve(new Response(null, { status: 304 }));
      const body = sent.length === 1 ? '{"id":' : "";
      return Promise.resolve(new Response(body, { headers: { etag: '"new"' } }));
    },
  });
  await assert.rejects(api.get("/user"), SyntaxError);
  assert.deepEqual(cache.getCached(url), entry);
  assert.equal(await api.get("/user"), undefined);
  assert.deepEqual(await api.get("/user"), { id: 1 });
  assert.deepEqual(sent, [entry.etag, entry.etag, entry.etag]);
});

test("a changed response replaces the cached one", async () => {
  github.repos = manyRepos(1);
  const api = client({ cache: memoryCache() });
  await api.get("/user/repos");
  github.repos = manyRepos(2);
  assert.equal((await api.get<unknown[]>("/user/repos")).length, 2);
  assert.equal((await api.get<unknown[]>("/user/repos")).length, 2);
  assert.equal(api.notModified, 1);
});

test("Retry-After is a rate limit with its own retry time, even with requests left", async () => {
  github.failures.set("/user", {
    status: 403,
    body: '{"message":"slow down"}',
    headers: { "retry-after": "60" },
  });
  const now = () => 1_000_000;
  await assert.rejects(client({ now }).get("/user"), (error: unknown) => {
    assert.ok(error instanceof RateLimitError);
    assert.equal(error.resetAt?.getTime(), 1_060_000);
    return true;
  });
});

test("Retry-After accepts whole seconds and an HTTP date without guessing malformed dates", async () => {
  for (const [value, expected] of [
    ["0", 1_000],
    ["005", 6_000],
    ["Thu, 01 Jan 1970 00:01:00 GMT", 60_000],
    ["", undefined],
    ["later", undefined],
    ["Invalid Date", undefined],
    ["-1", undefined],
    ["1.5", undefined],
    ["1e3", undefined],
    ["253402300800", undefined],
    ["8640000000001", undefined],
    ["Thu, 31 Feb 2024 12:00:00 GMT", undefined],
  ] as const) {
    const headers = { "retry-after": value, "x-ratelimit-remaining": "200", "x-ratelimit-reset": "40" };
    const api = client({
      now: () => 1_000,
      fetch: () => Promise.resolve(new Response(null, { status: 403, headers })),
    });
    await assert.rejects(api.get("/user"), (error: unknown) => {
      assert.ok(error instanceof RateLimitError);
      assert.equal(error.resetAt?.getTime(), expected, value);
      return true;
    });
  }
});

test("an invalid Retry-After falls back to a known exhausted primary reset", async () => {
  const headers = { "retry-after": "later", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "40" };
  const api = client({
    now: () => 1_000,
    fetch: () => Promise.resolve(new Response(null, { status: 429, headers })),
  });
  await assert.rejects(api.get("/user"), { name: "RateLimitError", resetAt: new Date(40_000) });
});

test("a headerless 429 signals throttling without a retry time, unlike a permission 403", async () => {
  const refusal = (status: number) =>
    client({ fetch: () => Promise.resolve(new Response(null, { status })) }).get("/user");
  await assert.rejects(refusal(429), (error: unknown) => {
    assert.ok(error instanceof RateLimitError);
    assert.equal(error.status, 429);
    assert.equal(error.resetAt, undefined);
    return true;
  });
  await assert.rejects(refusal(403), (error: unknown) => {
    assert.ok(error instanceof GitHubError);
    assert.ok(!(error instanceof RateLimitError));
    assert.equal(error.status, 403);
    return true;
  });
});

test("requests are sent again once the rate limit has reset", async () => {
  github.repos = manyRepos(1);
  github.remaining = 11;
  let time = Date.now();
  const api = client({ reserve: 10, now: () => time });
  await api.get("/user/repos");
  await assert.rejects(api.get("/user/repos"), RateLimitError);
  time += 2 * 3_600_000;
  github.remaining = 5000;
  await api.get("/user/repos");
});

test("without retryOn202 the answer is returned as it is", async () => {
  github.repos = manyRepos(1);
  github.pending202.set("/repos/me/repo-1/stats/commit_activity", 1);
  assert.deepEqual(await client().get("/repos/me/repo-1/stats/commit_activity"), {});
  assert.equal(github.log.length, 1);
});

test("an error page that is not JSON does not crash the client", async () => {
  github.failures.set("/user", { status: 502, body: "<html>Bad gateway</html>" });
  await assert.rejects(client().get("/user"), /502 <html>Bad gateway/);
});

test("an empty answer to a write is undefined", async () => {
  github.failures.set("/thing", { status: 204, body: "" });
  assert.equal(await client().send("DELETE", "/thing"), undefined);
});

test("the token appears in no error", async () => {
  const api = new GitHubClient({ token: "very-secret", baseUrl: github.url });
  await assert.rejects(api.get("/user"), (error: Error) => {
    assert.doesNotMatch(JSON.stringify(error) + error.message + error.stack, /very-secret/);
    return true;
  });
});

test("a base URL with a path keeps the path", async () => {
  await assert.rejects(client({ baseUrl: `${github.url}/api/v3/` }).get("/user"));
  assert.deepEqual(github.log, ["GET /api/v3/user"]);
});

test("the token is never sent to another server, even when a response links there", async () => {
  await assert.rejects(client().get("https://evil.example/user"), /Refused to send the token/);
  const sent: string[] = [];
  const linking = (url: string) => {
    sent.push(url);
    return Promise.resolve(
      new Response("[]", { headers: { link: '<https://evil.example/next>; rel="next"' } }),
    );
  };
  await assert.rejects(async () => {
    for await (const page of client({ fetch: linking }).pages("/user/repos")) void page;
  }, /Refused to send the token/);
  assert.equal(sent.length, 1);
});

test("the client rejects invalid budgets before the first request", () => {
  for (const requestBudget of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => client({ requestBudget }), RangeError);
  }
});

test("a zero budget blocks even the first request", async () => {
  const api = client({ requestBudget: 0 });
  await assert.rejects(api.get("/user"), /Request budget reached/);
  assert.equal(api.requests, 0);
  assert.equal(github.log.length, 0);
});

test("a rejected fetch counts once against both the request total and the budget", async () => {
  let attempts = 0;
  const api = client({
    requestBudget: 1,
    fetch: () => {
      attempts++;
      return Promise.reject(new Error("Transport failed"));
    },
  });
  await assert.rejects(api.get("/user"), /Transport failed/);
  assert.equal(api.requests, 1);
  await assert.rejects(api.get("/user"), /Request budget reached/);
  assert.equal(attempts, 1);
  assert.equal(api.requests, 1);
  assert.equal(api.notModified, 0);
});

test("an aborted client sends nothing", async () => {
  await assert.rejects(client({ signal: AbortSignal.abort() }).get("/user"), { name: "AbortError" });
  assert.equal(github.log.length, 0);
});

test("malformed headers cannot replace a serializable rate snapshot", async () => {
  const valid = {
    "x-ratelimit-limit": "5000",
    "x-ratelimit-remaining": "4000",
    "x-ratelimit-reset": "2000000000",
  };
  const headers = new Headers(valid);
  const api = client({ now: () => 0, fetch: () => Promise.resolve(new Response("{}", { headers })) });
  await api.get("/user");
  const expected = { limit: 5000, remaining: 4000, resetAt: new Date(2000000000000) };
  assert.deepEqual(api.rateLimit, expected);
  for (const [name, value] of [
    ["x-ratelimit-reset", "8640000000001"],
    ["x-ratelimit-reset", "253402300800"],
    ["x-ratelimit-reset", "0"],
    ["x-ratelimit-remaining", "unknown"],
    ["x-ratelimit-remaining", "-1"],
    ["x-ratelimit-remaining", ""],
    ["x-ratelimit-remaining", "1.5"],
    ["x-ratelimit-remaining", "5001"],
    ["x-ratelimit-limit", "9007199254740992"],
  ] as const) {
    headers.set(name, value);
    await api.get("/user");
    assert.deepEqual(api.rateLimit, expected);
    assert.equal(api.rateLimit?.resetAt.toISOString(), expected.resetAt.toISOString());
    headers.set(name, valid[name]);
  }
  headers.delete("x-ratelimit-limit");
  await api.get("/user");
  assert.deepEqual(api.rateLimit, expected);
  headers.set("x-ratelimit-limit", "5000");
  headers.set("x-ratelimit-remaining", "0");
  await api.get("/user");
  assert.equal(api.rateLimit?.remaining, 0);
  await assert.rejects(api.get("/user"), RateLimitError);
});

test("a refusal uses its own reset without replacing the last complete snapshot", async () => {
  for (const status of [403, 429]) {
    let time = 0;
    const headers = new Headers({
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "4000",
      "x-ratelimit-reset": "20",
    });
    let reply = 200;
    const api = client({
      now: () => time,
      fetch: () => Promise.resolve(new Response("{}", { status: reply, headers })),
    });
    await api.get("/user");
    reply = status;
    headers.delete("x-ratelimit-limit");
    headers.set("x-ratelimit-remaining", "0");
    headers.set("x-ratelimit-reset", "40");
    await assert.rejects(api.get("/user"), (error: unknown) => {
      assert.ok(error instanceof RateLimitError);
      assert.equal(error.status, status);
      assert.equal(error.resetAt?.getTime(), 40_000);
      return true;
    });
    assert.deepEqual(api.rateLimit, { limit: 5000, remaining: 4000, resetAt: new Date(20_000) });
    time = 21_000;
    await assert.rejects(api.get("/user"), { name: "RateLimitError", status: 0, resetAt: new Date(40_000) });
    assert.equal(api.requests, 2);
  }
});

test("a first refusal can name a reset without a total and Retry-After still wins", async () => {
  for (const delay of [undefined, "5"]) {
    const headers = new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "40" });
    if (delay !== undefined) headers.set("retry-after", delay);
    const api = client({
      now: () => 1_000,
      fetch: () => Promise.resolve(new Response(null, { status: 429, headers })),
    });
    await assert.rejects(api.get("/user"), {
      name: "RateLimitError",
      resetAt: new Date(delay === undefined ? 40_000 : 6_000),
    });
    assert.equal(api.rateLimit, undefined);
  }
});

test("a refusal with no usable reset cannot inherit an older deadline", async () => {
  for (const reset of [undefined, "invalid", "0", "253402300800", "8640000000001"]) {
    const headers = new Headers({ "x-ratelimit-remaining": "0" });
    if (reset !== undefined) headers.set("x-ratelimit-reset", reset);
    const api = client({
      now: () => 0,
      fetch: () => Promise.resolve(new Response(null, { status: 403, headers })),
    });
    api.rateLimit = { limit: 5000, remaining: 4000, resetAt: new Date(20_000) };
    await assert.rejects(api.get("/user"), { name: "RateLimitError", resetAt: undefined });
    assert.equal(api.rateLimit.resetAt.getTime(), 20_000);
  }
});

test("a padded zero remaining count means exhaustion for both refusal and reserve", async () => {
  for (const status of [403, 429]) {
    const headers = { "x-ratelimit-remaining": "00", "x-ratelimit-reset": "40" };
    const api = client({
      now: () => 1_000,
      fetch: () => Promise.resolve(new Response(null, { status, headers })),
    });
    const error = { name: "RateLimitError", resetAt: new Date(40_000) };
    await assert.rejects(api.get("/user"), { ...error, status });
    await assert.rejects(api.get("/user"), { ...error, status: 0 });
    assert.equal(api.requests, 1);
  }
});

test("a reset outside the supported years cannot block the next valid observation", async () => {
  const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "253402300800" };
  const api = client({
    now: () => 1_000,
    fetch: () => Promise.resolve(new Response(null, { status: 429, headers })),
  });
  await assert.rejects(api.get("/user"), { name: "RateLimitError", status: 429, resetAt: undefined });
  headers["x-ratelimit-reset"] = "40";
  await assert.rejects(api.get("/user"), { name: "RateLimitError", status: 429, resetAt: new Date(40_000) });
  await assert.rejects(api.get("/user"), { name: "RateLimitError", status: 0, resetAt: new Date(40_000) });
  assert.equal(api.requests, 2);
});

test("an omitted total cannot bypass the reserve", async () => {
  const headers = { "x-ratelimit-remaining": "1", "x-ratelimit-reset": "20" };
  let time = 0;
  const api = client({
    now: () => time,
    reserve: 1,
    fetch: () => Promise.resolve(new Response("{}", { headers })),
  });
  await api.get("/user");
  assert.equal(api.rateLimit, undefined);
  await assert.rejects(api.get("/user"), RateLimitError);
  assert.equal(api.requests, 1);
  time = 20000;
  await api.get("/user");
  assert.equal(api.requests, 2);
});

test("a delayed partial response cannot shorten a concurrent reserve", async () => {
  let time = 0;
  let respond!: (response: Response) => void;
  const delayed = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  let first = true;
  const api = client({
    now: () => time,
    fetch: () => {
      if (first) {
        first = false;
        return delayed;
      }
      return Promise.resolve(
        new Response("{}", {
          headers: {
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "100",
          },
        }),
      );
    },
  });
  const slow = api.get("/user");
  await api.get("/user/repos");
  respond(new Response("{}", { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "20" } }));
  await slow;
  time = 30_000;
  await assert.rejects(api.get("/user"), (error: unknown) => {
    assert.ok(error instanceof RateLimitError);
    assert.equal(error.resetAt?.getTime(), 100_000);
    return true;
  });
  assert.equal(api.requests, 2);
});

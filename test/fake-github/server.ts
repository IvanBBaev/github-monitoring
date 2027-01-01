import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeRun {
  id: number;
  workflow_id?: number;
  name?: string | null;
  html_url?: string;
  head_branch?: string | null;
  head_sha?: string;
  event?: string;
  status?: string;
  conclusion?: string | null;
  run_attempt?: number;
  created_at: string;
  run_started_at?: string | null;
  updated_at?: string;
}

export interface FakeRepo {
  id: number;
  full_name: string;
  created_at?: string;
  private?: boolean;
  push?: boolean;
  admin?: boolean;
  topics?: string[];
  stars?: number;
  views?: { timestamp: string; count: number; uniques: number }[];
  clones?: { timestamp: string; count: number; uniques: number }[];
  referrers?: { referrer: string; count: number; uniques: number }[];
  paths?: { path: string; title: string; count: number; uniques: number }[];
  runs?: FakeRun[];
  /** Explicit responses for histories that change between date windows. */
  runWindows?: Record<string, { total: number; runs: FakeRun[] }>;
  workflows?: { id: number; name: string; path: string; state: string }[];
}

/** A local HTTP server that behaves like the parts of the GitHub REST API the tool uses. */
export class FakeGitHub {
  user = { id: 1, login: "me" };
  repos: FakeRepo[] = [];
  /** Path -> status and body to answer instead of the real thing, every time. */
  failures = new Map<string, { status: number; body: string; headers?: Record<string, string> }>();
  /** Page number of the repository list that fails with a 500. */
  failRepoPage: number | undefined;
  /** Return total_count but end a filtered workflow list after its first page. */
  truncateRunPages = false;
  /** Every request received, as "METHOD /path?query". */
  log: string[] = [];
  remaining = 5000;
  /** Path -> how many more times to answer 202 before the real answer. */
  pending202 = new Map<string, number>();
  /** Bodies received by write requests. */
  written: { method: string; path: string; body: unknown }[] = [];
  url = "";
  #server: Server | undefined;

  async start(): Promise<string> {
    this.#server = createServer((request, response) => void this.#handle(request, response));
    await new Promise<void>((resolve) => this.#server?.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    await new Promise((resolve) => this.#server?.close(resolve));
  }

  requestsTo(fragment: string): number {
    return this.log.filter((entry) => entry.includes(fragment)).length;
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", this.url);
    const method = request.method ?? "GET";
    this.log.push(`${method} ${url.pathname}${url.search}`);
    const reset = String(Math.floor(Date.now() / 1000) + 3600);
    const limitHeaders = () => ({
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": String(this.remaining),
      "x-ratelimit-reset": reset,
    });
    const send = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...limitHeaders(), ...headers });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };

    if (request.headers.authorization !== "Bearer test-token")
      return send(401, { message: "Bad credentials" });
    if (this.remaining <= 0) return send(403, { message: "API rate limit exceeded" });

    const failure = this.failures.get(url.pathname);
    if (failure) {
      this.remaining--;
      response.writeHead(failure.status, { ...limitHeaders(), ...failure.headers });
      return void response.end(failure.body);
    }
    if (url.pathname === "/user/repos" && url.searchParams.get("page") === String(this.failRepoPage)) {
      return send(500, { message: "Server Error" });
    }

    const answer = this.#route(method, url, await readBody(request));
    if (answer.status !== 200 || method !== "GET") {
      this.remaining--;
      return send(answer.status, answer.body);
    }

    let body = answer.body;
    const headers: Record<string, string> = {};
    if (Array.isArray(answer.list)) {
      const perPage = Number(url.searchParams.get("per_page") ?? 30);
      const page = Number(url.searchParams.get("page") ?? 1);
      const slice = answer.list.slice((page - 1) * perPage, page * perPage);
      body = answer.wrap ? { total_count: answer.list.length, [answer.wrap]: slice } : slice;
      if (page * perPage < answer.list.length) {
        const next = new URL(url);
        next.searchParams.set("page", String(page + 1));
        headers["link"] = `<${next.toString()}>; rel="next"`;
      }
      if (this.truncateRunPages && url.searchParams.has("created")) delete headers["link"];
    }
    const etag = `"${createHash("sha1").update(JSON.stringify(body)).digest("hex")}"`;
    // Like GitHub, a conditional request that matches costs nothing.
    if (request.headers["if-none-match"] === etag) return send(304, undefined, { etag });
    this.remaining--;
    send(200, body, { ...headers, etag });
  }

  #route(
    method: string,
    url: URL,
    payload: unknown,
  ): { status: number; body?: unknown; list?: unknown[]; wrap?: string } {
    const path = url.pathname;
    const waiting = this.pending202.get(path) ?? 0;
    if (waiting > 0) {
      this.pending202.set(path, waiting - 1);
      return { status: 202, body: {} };
    }
    if (method === "GET" && path === "/user") return { status: 200, body: this.user };
    if (method === "GET" && path === "/user/repos") {
      return { status: 200, list: this.repos.map((repo) => apiRepo(repo)) };
    }
    const match = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path);
    const repo = match && this.repos.find((candidate) => candidate.full_name === match[1]);
    if (!match || !repo) return { status: 404, body: { message: "Not Found" } };
    const rest = match[2] ?? "";

    if (method !== "GET") {
      this.written.push({ method, path, body: payload });
      return { status: 200, body: { ...apiRepo(repo), ...(payload as object) } };
    }
    switch (rest) {
      case "/traffic/views":
        return { status: 200, body: { count: 0, uniques: 0, views: repo.views ?? [] } };
      case "/traffic/clones":
        return { status: 200, body: { count: 0, uniques: 0, clones: repo.clones ?? [] } };
      case "/traffic/popular/referrers":
        return { status: 200, body: repo.referrers ?? [] };
      case "/traffic/popular/paths":
        return { status: 200, body: repo.paths ?? [] };
      case "/stats/commit_activity":
        return { status: 200, body: [{ week: 1, total: 3, days: [0, 1, 2, 0, 0, 0, 0] }] };
      case "/actions/workflows":
        return { status: 200, list: repo.workflows ?? [], wrap: "workflows" };
      case "/actions/runs": {
        const window = repo.runWindows?.[url.searchParams.get("created") ?? ""];
        if (window) {
          return {
            status: 200,
            body: { total_count: window.total, workflow_runs: window.runs.map(apiRun) },
          };
        }
        const [from, to] = url.searchParams.get("created")?.split("..") ?? [];
        const runs = (repo.runs ?? [])
          .filter((run) => {
            const day = run.created_at.slice(0, 10);
            return (!from || day >= from) && (!to || day <= to);
          })
          .sort((a, b) => b.created_at.localeCompare(a.created_at));
        return { status: 200, list: runs.map((run) => apiRun(run)), wrap: "workflow_runs" };
      }
      default:
        return { status: 404, body: { message: "Not Found" } };
    }
  }
}

function apiRepo(repo: FakeRepo) {
  return {
    id: repo.id,
    full_name: repo.full_name,
    created_at: repo.created_at ?? "2026-01-01T00:00:00Z",
    private: repo.private ?? false,
    fork: false,
    archived: false,
    default_branch: "main",
    pushed_at: "2026-12-01T00:00:00Z",
    stargazers_count: repo.stars ?? 0,
    forks_count: 0,
    open_issues_count: 0,
    size: 10,
    description: null,
    homepage: null,
    topics: repo.topics ?? [],
    permissions: { push: repo.push ?? true, admin: repo.admin ?? true },
  };
}

function apiRun(run: FakeRun) {
  return {
    workflow_id: 1,
    name: "CI",
    head_branch: "main",
    head_sha: "abc",
    event: "push",
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    run_started_at: run.created_at,
    updated_at: run.created_at,
    html_url: `https://github.com/runs/${run.id}`,
    ...run,
  };
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text === "" ? undefined : JSON.parse(text);
}

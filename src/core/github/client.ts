import { rateObservations } from "./rate-observation.js";

/** A response body kept so that the next request for the same URL can be conditional. */
export interface CachedResponse {
  etag: string;
  body: string;
  /** URL of the next page, when the cached response was one page of a list. */
  next?: string | undefined;
}

export interface HttpCache {
  getCached(url: string): CachedResponse | undefined;
  putCached(url: string, entry: CachedResponse): void;
}

export interface RateLimit {
  limit: number;
  remaining: number;
  resetAt: Date;
}

export interface ClientOptions {
  token: string;
  /** API root. Change it for GitHub Enterprise Server or for tests. */
  baseUrl?: string;
  cache?: HttpCache;
  /** Requests are refused once this few remain, so other tools sharing the token keep working. */
  reserve?: number;
  /** Optional per-invocation request count. Zero prevents all requests. */
  requestBudget?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  userAgent?: string;
  /** Aborts requests in flight and refuses new ones. */
  signal?: AbortSignal;
  /** How long one request may take before it is given up. */
  timeoutMs?: number;
}

export interface GetOptions {
  query?: Record<string, string | number | undefined>;
  accept?: string;
  /** The `stats/*` endpoints answer 202 while GitHub computes the data. Wait and ask again. */
  retryOn202?: boolean;
}

export interface PageOptions extends GetOptions {
  /** Some lists are wrapped in an object, for example `{ workflow_runs: [...] }`. */
  itemsKey?: string;
  /** For callers that must detect a list cut short despite having no next link. */
  onTotalCount?: (value: unknown) => void;
  /** Probe a full cached page with a missing Link when the count promises more items. */
  probeIncompleteEnd?: boolean;
}

export type WriteMethod = "POST" | "PATCH" | "PUT" | "DELETE";

export class RequestBudgetError extends Error {}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly url: string,
    /** GitHub's own words, without the request around them. */
    readonly detail: string,
    /** Where the user authorises the token, when an organisation requires SSO. */
    readonly ssoUrl?: string,
  ) {
    super(`${method} ${url}: ${status} ${detail}`);
    this.name = "GitHubError";
  }
}

export class RateLimitError extends GitHubError {
  constructor(
    status: number,
    method: string,
    url: string,
    message: string,
    readonly resetAt: Date | undefined,
  ) {
    super(status, method, url, message);
    this.name = "RateLimitError";
  }
}

interface RawResponse {
  status: number;
  data: unknown;
  next: string | undefined;
  /** A 304 without a Link header could be hiding a new page after the cached last one. */
  unconfirmedEnd?: boolean;
}

const API_VERSION = "2022-11-28";
const MAX_202_ATTEMPTS = 5;

export class GitHubClient {
  /** Requests handed to fetch, including transport failures and 304 responses. */
  requests = 0;
  /** Requests answered with 304 and served from the cache. */
  notModified = 0;
  rateLimit: RateLimit | undefined;
  #depleted: Pick<RateLimit, "remaining" | "resetAt"> | undefined;

  readonly #token: string;
  readonly #baseUrl: string;
  readonly #cache: HttpCache | undefined;
  readonly #reserve: number;
  #remainingBudget: number | undefined;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #userAgent: string;
  readonly #signal: AbortSignal | undefined;
  readonly #timeoutMs: number;

  constructor(options: ClientOptions) {
    this.#token = options.token;
    this.#baseUrl = (options.baseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.#cache = options.cache;
    this.#reserve = options.reserve ?? 100;
    const budget = options.requestBudget;
    if (budget !== undefined && (!Number.isSafeInteger(budget) || budget < 0)) {
      throw new RangeError("Request budget must be a non-negative safe integer.");
    }
    this.#remainingBudget = budget;
    this.#fetch = options.fetch ?? fetch;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#now = options.now ?? Date.now;
    this.#userAgent = options.userAgent ?? "github-monitoring";
    this.#signal = options.signal;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** Host of the API root, for example `api.github.com`. */
  get host(): string {
    return new URL(this.#baseUrl).host;
  }

  async get<T>(path: string, options: GetOptions = {}): Promise<T> {
    const response = await this.#getWithRetry(this.#url(path, options.query), options);
    return response.data as T;
  }

  /** Yields a list one page at a time, so the caller can stop early without paying for the rest. */
  async *pages<T>(path: string, options: PageOptions = {}): AsyncGenerator<T[], void, void> {
    let url: string | undefined = this.#url(path, { per_page: 100, ...options.query });
    const visited = new Set<string>();
    let received = 0;
    while (url !== undefined) {
      // Fragments are not sent over HTTP. A cached link back to a visited
      // page must not consume the request budget or run an unlimited loop.
      const page = new URL(url);
      page.hash = "";
      if (visited.has(page.href)) throw new Error("Repeated GitHub page. Retry the collection.");
      visited.add(page.href);
      const response: RawResponse = await this.#getWithRetry(url, options);
      const items =
        options.itemsKey === undefined
          ? response.data
          : (response.data as Record<string, unknown> | undefined)?.[options.itemsKey];
      if (!Array.isArray(items)) {
        throw new GitHubError(response.status, "GET", url, "expected a list in the response");
      }
      const total = (response.data as Record<string, unknown>)["total_count"];
      options.onTotalCount?.(total);
      received += items.length;
      yield items as T[];
      const incomplete = options.probeIncompleteEnd && typeof total === "number" && received < total;
      const probe = response.unconfirmedEnd && (path === "/user/repos" || incomplete);
      url = probe ? afterFullPage(url, items.length) : response.next;
    }
  }

  async send<T>(method: WriteMethod, path: string, body?: unknown): Promise<T | undefined> {
    const response = await this.#request(method, this.#url(path), undefined, body);
    return response.data as T | undefined;
  }

  #url(path: string, query?: Record<string, string | number | undefined>): string {
    const url = new URL(/^https?:\/\//.test(path) ? path : this.#baseUrl + path);
    this.#assertOwnOrigin(url.toString());
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  /** The token must never travel to another server, whatever a response links to. */
  #assertOwnOrigin(url: string): void {
    const own = new URL(this.#baseUrl).origin;
    if (new URL(url).origin !== own) throw new Error(`Refused to send the token to ${new URL(url).origin}`);
  }

  async #getWithRetry(url: string, options: GetOptions): Promise<RawResponse> {
    for (let attempt = 0; ; attempt++) {
      const response = await this.#request("GET", url, options.accept);
      if (response.status !== 202 || !options.retryOn202) return response;
      if (attempt + 1 >= MAX_202_ATTEMPTS) {
        throw new GitHubError(202, "GET", url, "GitHub is still computing this; try again later");
      }
      await this.#sleep(1000 * 2 ** attempt);
    }
  }

  async #request(method: string, url: string, accept?: string, body?: unknown): Promise<RawResponse> {
    this.#signal?.throwIfAborted();
    this.#assertOwnOrigin(url);
    if (this.#remainingBudget === 0) throw new RequestBudgetError("Request budget reached.");
    const limit = this.#depleted;
    if (limit && this.#now() < limit.resetAt.getTime()) {
      throw new RateLimitError(
        0,
        method,
        url,
        `not sent: ${limit.remaining} requests left, ${this.#reserve} are kept in reserve`,
        limit.resetAt,
      );
    }

    const headers: Record<string, string> = {
      Accept: accept ?? "application/vnd.github+json",
      Authorization: `Bearer ${this.#token}`,
      "User-Agent": this.#userAgent,
      "X-GitHub-Api-Version": API_VERSION,
    };
    const cached = method === "GET" ? this.#cache?.getCached(url) : undefined;
    if (cached) headers["If-None-Match"] = cached.etag;
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal = this.#signal ? AbortSignal.any([this.#signal, timeout]) : timeout;
    const init: RequestInit = { method, headers, signal };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    if (this.#remainingBudget !== undefined) this.#remainingBudget--;
    this.requests++;
    const response = await this.#fetch(url, init);
    // Keep this response's deadline across the body read. The status snapshot
    // can belong to a different request, even when both sets of headers are valid.
    const responseReset = this.#readRateLimit(response.headers);

    if (response.status === 304 && cached) {
      this.notModified++;
      const link = response.headers.get("link");
      const next = link === null ? cached.next : nextLink(link, url);
      if (next !== cached.next) this.#cache?.putCached(url, { ...cached, next });
      return {
        status: 304,
        data: JSON.parse(cached.body) as unknown,
        next,
        unconfirmedEnd: link === null && next === undefined,
      };
    }

    const text = await response.text();
    if (response.status === 403 || response.status === 429) {
      const retryAfter = response.headers.get("retry-after");
      const exhausted = headerCount(response.headers.get("x-ratelimit-remaining")) === 0;
      if (exhausted || retryAfter !== null) {
        const retryAt = retryAfter === null ? undefined : retryDeadline(retryAfter, this.#now());
        const resetAt = retryAt ?? (exhausted ? responseReset : undefined);
        throw new RateLimitError(response.status, method, url, messageOf(text), resetAt);
      }
      // A 429 can arrive without a retry time while primary quota remains.
      // The primary reset would not tell us when this restriction lifts.
      if (response.status === 429) throw new RateLimitError(429, method, url, messageOf(text), undefined);
    }
    if (!response.ok) {
      const sso = /url=(\S+)/.exec(response.headers.get("x-github-sso") ?? "")?.[1];
      throw new GitHubError(response.status, method, url, messageOf(text), sso);
    }

    // A truncated response must not replace a usable body and its validator.
    const data: unknown = text === "" ? undefined : JSON.parse(text);
    const next = nextLink(response.headers.get("link"), url);
    const etag = response.headers.get("etag");
    if (method === "GET" && response.status === 200 && etag !== null && data !== undefined) {
      this.#cache?.putCached(url, { etag, body: text, next });
    }
    return { status: response.status, data, next };
  }

  #readRateLimit(headers: Headers): Date | undefined {
    // Collection finalization serializes this snapshot. An invalid Date would
    // roll back an otherwise successful collection when toISOString() runs.
    const limit = headerCount(headers.get("x-ratelimit-limit"));
    const remaining = headerCount(headers.get("x-ratelimit-remaining"));
    const reset = headerCount(headers.get("x-ratelimit-reset"));
    if (remaining === undefined || !reset) return;
    const resetAt = new Date(reset * 1000);
    // An unusable reset must not outlive every valid deadline in the reserve.
    if (!Number.isFinite(resetAt.getTime()) || resetAt.getUTCFullYear() > 9999) return;
    // Concurrent responses can arrive out of order. An earlier reset must
    // not shorten an active reserve, even if one response omits the total.
    if (remaining <= this.#reserve && (!this.#depleted || resetAt >= this.#depleted.resetAt)) {
      this.#depleted = { remaining, resetAt };
    }
    // Keep the reserve above independent of whether status can show this snapshot.
    if (limit !== undefined && remaining <= limit) {
      this.rateLimit = { limit, remaining, resetAt };
      rateObservations.getStore()?.set(this, this.rateLimit);
    }
    return resetAt;
  }
}

function headerCount(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value)) return undefined;
  const count = Number(value);
  return Number.isSafeInteger(count) ? count : undefined;
}

/** Retry-After carries whole seconds or an HTTP date. Never hand an invalid Date to the reporter. */
function retryDeadline(value: string, now: number): Date | undefined {
  const seconds = headerCount(value);
  const date = seconds === undefined ? new Date(value) : new Date(now + seconds * 1000);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() > 9999) return;
  // Date also accepts fractions and repairs impossible calendar days. Require the exact wire form.
  if (seconds === undefined && date.toUTCString() !== value) return;
  return date;
}

// A 304 can omit Link even though the next page is now available.
function afterFullPage(url: string, count: number): string | undefined {
  const next = new URL(url);
  if (count === 0 || count !== Number(next.searchParams.get("per_page"))) return undefined;
  const page = Number(next.searchParams.get("page") ?? 1);
  if (!Number.isSafeInteger(page) || page < 1) throw new Error("Invalid page number.");
  next.searchParams.set("page", String(page + 1));
  return next.toString();
}

function nextLink(header: string | null, base: string): string | undefined {
  if (header === null) return undefined;
  // A URL or quoted title can itself contain commas and apparent relation parameters.
  // An empty target resolves to the current page. Let the cycle check reject it.
  const parts = /<([^<>]*)>|,|;\s*rel\s*=\s*("(?:[^"\\]|\\.)*"|[^",;\s]+)|"(?:[^"\\]|\\.)*"/gi;
  let target: string | undefined;
  for (const [part, href, rel] of header.matchAll(parts)) {
    if (part === ",") target = undefined;
    else if (href !== undefined) target = href;
    else if (target !== undefined && rel !== undefined) {
      const names = rel.startsWith('"') ? rel.slice(1, -1).replace(/\\(.)/g, "$1") : rel;
      if (names.toLowerCase().split(/\s+/).includes("next")) return new URL(target, base).href;
      // Only the first rel parameter on each link applies.
      target = undefined;
    }
  }
  return undefined;
}

function messageOf(text: string): string {
  try {
    const parsed = JSON.parse(text) as { message?: unknown };
    if (typeof parsed.message === "string") return parsed.message;
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return text.slice(0, 200);
}

import { RateLimitError, RequestBudgetError, type GitHubClient, type RateLimit } from "../github/client.js";
import { rateObservations } from "../github/rate-observation.js";
import { CollectionLock } from "../store/lock.js";
import type { CollectionError, Store } from "../store/store.js";
import { checkAccount } from "./account.js";
import { backfillRuns, type BackfillOptions } from "./backfill.js";
import { explain } from "./explain.js";
import { collectRepos } from "./repos.js";
import { collectRuns } from "./runs.js";
import { collectTraffic } from "./traffic.js";
import { collectWorkflows } from "./workflows.js";

/** The repository list is always read: every other area needs it. */
export const AREAS = ["repos", "traffic", "runs", "workflows"] as const;
export type Area = (typeof AREAS)[number];

const HEARTBEAT_MS = 30_000;
const CACHE_DAYS = 30;

export interface CollectOptions {
  source: "cli" | "extension";
  /** Default: every area. */
  areas?: Area[];
  /** Full names. Default: every tracked repository. */
  repos?: string[];
  now?: () => Date;
  /**
   * Upper bound of workflow-run pages read per repository in one collection (100 runs a page).
   * It caps the cost of the first collection of a busy repository.
   */
  maxRunPages?: number;
  /** Separate historical pass instead of the regular collectors. */
  backfill?: BackfillOptions;
  onProgress?: (progress: { repo: string; done: number; total: number }) => void;
  /** Give the same signal to the client, so that a request in flight stops as well. */
  signal?: AbortSignal;
}

export interface CollectResult {
  /** Repositories the account can see. */
  repos: number;
  /** Of those, the ones that were collected. */
  collected: number;
  /** Of those, the ones that are tracked. */
  tracked: number;
  requests: number;
  notModified: number;
  rateLimited: boolean;
  budgetReached?: boolean;
  aborted: boolean;
  /** Set when nothing was done because another process is collecting. */
  skipped: "locked" | undefined;
  errors: CollectionError[];
}

/**
 * One collection: check the account, refresh the repository list, then the requested areas of
 * every tracked repository. Safe to run any number of times; a later run overwrites the same rows.
 *
 * A failure in one area of one repository is recorded and the rest goes on. Running out of rate
 * limit stops the collection, because every further request would fail the same way.
 */
export async function collect(
  client: GitHubClient,
  store: Store,
  options: CollectOptions,
): Promise<CollectResult> {
  const result: CollectResult = {
    repos: 0,
    collected: 0,
    tracked: 0,
    requests: 0,
    notModified: 0,
    rateLimited: false,
    ...(options.backfill ? { budgetReached: false } : {}),
    aborted: false,
    skipped: undefined,
    errors: [],
  };
  const lock = new CollectionLock(store);
  if (!lock.take()) return { ...result, skipped: "locked" };

  let lockLost = false;
  const heartbeat = setInterval(() => {
    // The store may be busy for a moment. Then the next beat decides; the lock outlives several.
    try {
      lockLost ||= !lock.heartbeat();
    } catch {
      return;
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  const now = options.now ?? (() => new Date());
  const stamp = now().toISOString();
  const today = stamp.slice(0, 10);
  const backfill = options.backfill;
  const areas: Area[] = backfill
    ? ["repos"]
    : ["repos", ...(options.areas ?? AREAS).filter((area) => area !== "repos")];
  const before = { requests: client.requests, notModified: client.notModified };
  const observed = new WeakMap<GitHubClient, RateLimit>();

  const stopped = (): boolean => result.rateLimited || result.aborted || result.budgetReached === true;
  const checkActive = () => {
    options.signal?.throwIfAborted();
    if (lockLost || !lock.isOwner()) {
      result.aborted = true;
      throw new Error("another process took over the collection while this one was asleep");
    }
  };
  /** Runs one unit of work. Returns whether it succeeded. */
  const attempt = async (repo: string, area: string, work: () => Promise<void>): Promise<boolean> => {
    if (options.signal?.aborted) result.aborted = true;
    if (stopped()) return false;
    try {
      checkActive();
      await rateObservations.run(observed, work);
      return true;
    } catch (error) {
      if (options.signal?.aborted) {
        result.aborted = true;
        return false;
      }
      if (error instanceof RequestBudgetError) {
        result.budgetReached = true;
        return false;
      }
      if (error instanceof RateLimitError) result.rateLimited = true;
      result.errors.push({ repo, area, message: explain(error, area) });
      return false;
    }
  };

  try {
    const journal = backfill ? ["repos", "backfill.runs"] : areas;
    const collectionId = store.transaction(() => {
      if (!lock.isOwner()) return undefined;
      const id = store.startCollection(stamp, options.source, journal);
      // Keep the last known quota, but never attribute it to a new journal row.
      // A reader may see this row while collection is running or after a crash.
      store.setMeta("rate_limit_stale", "1");
      return id;
    });
    if (collectionId === undefined) {
      result.aborted = true;
      return result;
    }
    const creationDates = backfill ? new Map<number, string>() : undefined;
    const ready =
      (await attempt("*", "account", () => checkAccount(client, store, checkActive))) &&
      (await attempt("*", "repos", () => collectRepos(client, store, stamp, checkActive, creationDates)));

    const visible = store.listRepos().filter((repo) => !repo.gone);
    result.repos = visible.length;
    let selected = visible.filter((repo) => repo.tracked);
    result.tracked = selected.length;
    if (ready && options.repos) {
      const wanted = new Set(options.repos.map((name) => name.toLowerCase()));
      selected = selected.filter((repo) => wanted.delete(repo.fullName.toLowerCase()));
      for (const repo of wanted) {
        result.errors.push({ repo, area: "repos", message: "not found, or not tracked" });
      }
    }

    if (ready) {
      for (const [index, repo] of selected.entries()) {
        options.onProgress?.({ repo: repo.fullName, done: index, total: selected.length });
        if (backfill) {
          const created = creationDates?.get(repo.id);
          const ok = await attempt(repo.fullName, "runs", () =>
            backfillRuns(client, store, repo, created, today, backfill, checkActive),
          );
          if (stopped()) break;
          if (ok) result.collected++;
          continue;
        }
        // GitHub serves traffic only to users with push access; asking without it is a wasted 403.
        if (areas.includes("traffic") && repo.canPush) {
          await attempt(repo.fullName, "traffic", () =>
            collectTraffic(client, store, repo, today, checkActive),
          );
        }
        if (areas.includes("runs")) {
          await attempt(repo.fullName, "runs", () =>
            collectRuns(client, store, repo, options.maxRunPages ?? 10, today, checkActive),
          );
        }
        if (areas.includes("workflows")) {
          await attempt(repo.fullName, "workflows", () => collectWorkflows(client, store, repo, checkActive));
        }
        if (stopped()) break;
        result.collected++;
      }
    }

    result.requests = client.requests - before.requests;
    result.notModified = client.notModified - before.notModified;
    store.transaction(() => {
      if (lockLost || !lock.isOwner()) {
        result.aborted = true;
        return;
      }
      store.pruneCache(new Date(Date.now() - CACHE_DAYS * 86_400_000).toISOString());
      const currentRate = observed.get(client);
      if (currentRate) {
        const { limit, remaining, resetAt } = currentRate;
        store.setMeta("rate_limit", JSON.stringify({ limit, remaining, resetAt: resetAt.toISOString() }));
        store.deleteMeta("rate_limit_stale");
      }
      // An aborted collection keeps finished_at empty, which reads as "did not finish".
      if (!result.aborted) store.finishCollection(collectionId, now().toISOString(), result);
    });
    return result;
  } finally {
    clearInterval(heartbeat);
    lock.release();
  }
}

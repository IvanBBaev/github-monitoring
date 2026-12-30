import { AsyncLocalStorage } from "node:async_hooks";
import type { GitHubClient, RateLimit } from "./client.js";

// Each collection follows only responses to its own requests. A shared client
// can still receive a late response from a collector that has lost the lock.
export const rateObservations = new AsyncLocalStorage<WeakMap<GitHubClient, RateLimit>>();

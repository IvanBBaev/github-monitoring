import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { Store } from "./store.js";

/** A lock whose owner has been silent this long is up for grabs. */
export const STALE_AFTER_MS = 2 * 60_000;
const KEY = "lock";

interface LockInfo {
  owner: string;
  pid: number;
  host: string;
  takenAt: string;
  heartbeatAt: string;
}

/** Elects one process at a time as the collector, across VS Code windows and scheduled CLI runs. */
export class CollectionLock {
  readonly #store: Store;
  readonly #owner = randomUUID();
  readonly #now: () => number;

  constructor(store: Store, now: () => number = Date.now) {
    this.#store = store;
    this.#now = now;
  }

  /** Returns false when another live process holds the lock. */
  take(): boolean {
    return this.#store.transaction(() => {
      const held = this.#read();
      if (held && !this.#isStale(held)) return false;
      const at = new Date(this.#now()).toISOString();
      this.#write({ owner: this.#owner, pid: process.pid, host: hostname(), takenAt: at, heartbeatAt: at });
      return true;
    });
  }

  /** Returns false when the lock was lost: this process slept too long and another one took over. */
  heartbeat(): boolean {
    return this.#store.transaction(() => {
      const held = this.#read();
      if (held?.owner !== this.#owner) return false;
      this.#write({ ...held, heartbeatAt: new Date(this.#now()).toISOString() });
      return true;
    });
  }

  release(): void {
    this.#store.transaction(() => {
      if (this.#read()?.owner === this.#owner) this.#store.deleteMeta(KEY);
    });
  }

  /** Check ownership inside the transaction that publishes a completed month. */
  isOwner(): boolean {
    return this.#read()?.owner === this.#owner;
  }

  #isStale(held: LockInfo): boolean {
    if (this.#now() - Date.parse(held.heartbeatAt) > STALE_AFTER_MS) return true;
    return held.host === hostname() && !isAlive(held.pid);
  }

  #read(): LockInfo | undefined {
    const value = this.#store.getMeta(KEY);
    return value === undefined ? undefined : (JSON.parse(value) as LockInfo);
  }

  #write(info: LockInfo): void {
    this.#store.setMeta(KEY, JSON.stringify(info));
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

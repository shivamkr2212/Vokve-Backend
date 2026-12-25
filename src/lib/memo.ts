import { isTest } from '../config/env.js';
import { getKV } from '../db/redis.js';

/**
 * A short-lived, in-process copy of a read that every member gets the same
 * answer to — the shop's shelves, a product, a page of the catalogue (D-143).
 *
 * At a sale's midnight tens of thousands of phones ask for the same few
 * pages within a minute. Without this each one was a set of reads on the
 * database; with it, a process reads each page once per window and answers
 * the rest from memory. What it costs is freshness: an answer can be up to
 * one window old, which is why only reads where that is harmless are kept
 * here — never a balance, a basket, an order or the stock a checkout takes
 * (the checkout's own transaction is still what decides whether a unit can
 * be had, RULES R2).
 *
 * The promise is what is kept, not the value, so the requests that arrive
 * while the first read is still out wait on that read rather than each
 * starting their own — the stampede a plain value cache has at every expiry.
 * A read that fails is dropped at once, so the next request tries again.
 *
 * Cached answers are shared between requests: callers must not change them.
 *
 * A cache made with `shared` also keeps its reads in Redis, so one process's
 * read answers the others — with several processes, and just after a deploy
 * has emptied them all, a page is read once per window rather than once per
 * process. Only for answers that are plain JSON: what comes back from Redis
 * has been through `JSON.stringify`, which would turn a Map into `{}` and a
 * Date into a string.
 *
 * Off in tests by default: the suites write to the database directly and
 * read straight back, and a cache would answer with what was there before.
 * `test/highTraffic.test.ts` turns it on to test it.
 */
export class Memo<T> {
  private readonly entries = new Map<string, { expiresAt: number; value: Promise<T> }>();

  constructor(
    readonly name: string,
    private readonly ttlMs: number,
    /** Most keys kept; the least recently used goes first. */
    private readonly maxEntries = 500,
    /** `shared`: also kept in Redis for the other processes. Plain JSON answers only. */
    private readonly options: { shared?: boolean } = {},
  ) {
    registry.add(this as Memo<unknown>);
  }

  get(key: string, load: () => Promise<T>): Promise<T> {
    if (!enabled) return load();
    const now = Date.now();
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > now) {
      // Least recently used is first in a Map's order, so a hit moves to the end.
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit.value;
    }
    // As a real promise: a loader handing back a query (a thenable that
    // runs again on every `then`) would otherwise be run once per caller —
    // and Mongoose refuses a query run twice.
    const entry: { expiresAt: number; value: Promise<T> } = { expiresAt: now + this.ttlMs, value: Promise.resolve() as Promise<never> };
    entry.value = this.options.shared
      // Kept here only for what is left of its window: two layers must not add up to twice the age.
      ? this.throughRedis(key, load, readAt => { entry.expiresAt = Math.min(entry.expiresAt, readAt + this.ttlMs); })
      : Promise.resolve(load());
    this.entries.delete(key);
    this.entries.set(key, entry);
    entry.value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return entry.value;
  }

  /** Redis first, then the database — and Redis told, where it answered. */
  private async throughRedis(key: string, load: () => Promise<T>, keptSince: (readAt: number) => void): Promise<T> {
    const shared = getKV().shared;
    // While a write on the panel is still being announced, Redis may hold what it replaced.
    if (!shared || forgetting > 0) return load();
    const found = await shared.read(`${this.name}:${key}`);
    if (found?.hit) {
      keptSince(found.hit.readAt);
      return found.hit.value as T;
    }
    const readAt = Date.now();
    const value = await load();
    if (found) void shared.write(`${this.name}:${key}`, value, { generation: found.generation, readAt, ttlMs: this.ttlMs });
    return value;
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

const registry = new Set<Memo<unknown>>();
let enabled = !isTest;

/** Writes on the panel whose word to Redis is still on its way. */
let forgetting = 0;

/**
 * Forgets every cached read in this process, and everything in Redis.
 * Called after an operator's write (`app.ts`), so the panel's change shows
 * on the next request here; another process catches up when its own window
 * runs out.
 */
export function clearMemos(): void {
  for (const memo of registry) memo.clear();
  const shared = enabled ? getKV().shared : null;
  if (!shared) return;
  forgetting += 1;
  void shared.forget().finally(() => {
    forgetting -= 1;
  });
}

/** For tests: switch caching on or off, starting empty either way. */
export function setMemoEnabled(on: boolean): void {
  enabled = on;
  clearMemos();
}

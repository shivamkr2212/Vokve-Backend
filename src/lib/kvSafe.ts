import { getKV, MemoryKV } from '../db/redis.js';
import { Breaker } from './breaker.js';

/**
 * The KV for the things every request does, when Redis may be down (RULES
 * D13). A rate limit or a heartbeat mark that cannot be read used to throw,
 * so a Redis outage was a 500 on every sign-in and every member's screen —
 * for a store that holds nothing a request truly needs.
 *
 * Counting falls back to this process's memory: looser with several
 * processes, never absent. What must hold across processes — a step-up code
 * or a provider token spent once — does not come through here; it uses
 * `getKV()` and is refused while Redis cannot vouch for it.
 */
const redis = new Breaker('redis', { failures: 5, openMs: 10_000 });
const local = new MemoryKV();

/** Counts one attempt under `key`, and answers how many there have been in its window. */
export async function countAttempt(key: string, ttlSeconds: number): Promise<number> {
  try {
    return await redis.run(() => getKV().incrWithTtl(key, ttlSeconds));
  } catch {
    return local.incrWithTtl(key, ttlSeconds);
  }
}

/** Marks `key`; kept in memory when Redis cannot take it, for `isMarked` to find. */
export async function mark(key: string, ttlSeconds: number): Promise<void> {
  try {
    await redis.run(() => getKV().setIfAbsent(key, ttlSeconds));
  } catch {
    await local.setIfAbsent(key, ttlSeconds);
  }
}

/** Whether `mark` was called for `key` and has not run out. */
export async function isMarked(key: string): Promise<boolean> {
  try {
    return (await redis.run(() => getKV().has(key))) || (await local.has(key));
  } catch {
    return local.has(key);
  }
}

/**
 * For a mark that only saves asking the database — a device or a session
 * checked a moment ago. While Redis is down nothing is marked and the
 * database is asked every time: a mark kept in memory could not be dropped
 * by the process that signs the device out.
 */
export const checked = {
  async has(key: string): Promise<boolean> {
    try {
      return await redis.run(() => getKV().has(key));
    } catch {
      return false;
    }
  },
  async set(key: string, ttlSeconds: number): Promise<void> {
    try {
      await redis.run(() => getKV().setIfAbsent(key, ttlSeconds));
    } catch {
      // Not marked: the next request asks the database again.
    }
  },
};

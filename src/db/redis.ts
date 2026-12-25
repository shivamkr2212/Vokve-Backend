import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { Breaker } from '../lib/breaker.js';
import { logger } from '../lib/logger.js';

/**
 * A read every process shares, kept in Redis behind each process's own copy
 * (`lib/memo.ts`). Neither call throws or takes longer than
 * `SHARED_TIMEOUT_MS`: a cache that is slow is worth less than the database.
 */
export interface SharedCache {
  /**
   * What is stored under `key`, if it was read since the last `forget`, and
   * the generation to hand back to `write`. Null when Redis did not answer.
   */
  read(key: string): Promise<{ generation: string; hit: { value: unknown; readAt: number } | null } | null>;
  write(key: string, value: unknown, entry: { generation: string; readAt: number; ttlMs: number }): Promise<void>;
  /** Makes everything stored so far unreadable, in every process. */
  forget(): Promise<void>;
}

/**
 * Redis is used for rate limits, the device heartbeat debounce and the reads
 * the shop shares. When no REDIS_URL is set (tests, a laptop without Docker)
 * an in-memory map stands in — same interface, single process only.
 */
export interface KeyValue {
  incrWithTtl(key: string, ttlSeconds: number): Promise<number>;
  setIfAbsent(key: string, ttlSeconds: number): Promise<boolean>;
  /** Whether the key is set and has not expired. */
  has(key: string): Promise<boolean>;
  del(key: string): Promise<void>;
  /** Whether the store answers at all — for `GET /health`. Throws or returns false when it does not. */
  ping(): Promise<boolean>;
  quit(): Promise<void>;
  /** Null without Redis: there is nothing to share between processes. */
  readonly shared: SharedCache | null;
}

/** Past this many keys, the expired ones are cleared out before another is added. */
const MEMORY_SWEEP_AT = 10_000;

export class MemoryKV implements KeyValue {
  readonly shared = null;
  private store = new Map<string, { value: number; expiresAt: number }>();
  private add(key: string, ttlSeconds: number) {
    const now = Date.now();
    if (this.store.size >= MEMORY_SWEEP_AT) {
      for (const [old, entry] of this.store) if (entry.expiresAt < now) this.store.delete(old);
    }
    this.store.set(key, { value: 1, expiresAt: now + ttlSeconds * 1000 });
  }
  private live(key: string) {
    const entry = this.store.get(key);
    if (entry && entry.expiresAt < Date.now()) this.store.delete(key);
    return this.store.get(key);
  }
  async incrWithTtl(key: string, ttlSeconds: number) {
    const entry = this.live(key);
    if (!entry) {
      this.add(key, ttlSeconds);
      return 1;
    }
    entry.value += 1;
    return entry.value;
  }
  async setIfAbsent(key: string, ttlSeconds: number) {
    if (this.live(key)) return false;
    this.add(key, ttlSeconds);
    return true;
  }
  async has(key: string) {
    return this.live(key) !== undefined;
  }
  async del(key: string) {
    this.store.delete(key);
  }
  async ping() {
    return true;
  }
  async quit() {
    this.store.clear();
  }
}

/**
 * INCR and its expiry in one step. Two round trips used to be two chances:
 * an INCR whose EXPIRE then failed (a dropped connection, a retry budget
 * spent) left a counter with no expiry, and a rate limit on it that never
 * lifted — a member locked out of sign-in for good. The TTL check also
 * heals any key already stuck that way.
 */
const INCR_WITH_TTL = `local v = redis.call('INCR', KEYS[1])
if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return v`;

/** How long a shared read may take before the database is asked instead. */
const SHARED_TIMEOUT_MS = 250;
const GENERATION_KEY = 'cache:generation';

/**
 * Each entry carries the generation it was read in, and `forget` moves the
 * generation on: one write makes every entry stale at once, whatever its
 * key, and a read that began before the change cannot be mistaken for one
 * made after it. The entries themselves run out on their own.
 */
class RedisSharedCache implements SharedCache {
  private readonly breaker = new Breaker('redis_cache', { failures: 5, openMs: 10_000 });
  constructor(private client: Redis) {}

  private within<T>(work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Redis took over ${SHARED_TIMEOUT_MS} ms`)), SHARED_TIMEOUT_MS);
    });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  }

  async read(key: string) {
    try {
      const [generation, stored] = await this.breaker.run(() => this.within(this.client.mget(GENERATION_KEY, `cache:${key}`)));
      const current = generation ?? '0';
      if (!stored) return { generation: current, hit: null };
      const entry = JSON.parse(stored) as { g: string; at: number; v: unknown };
      return { generation: current, hit: entry.g === current ? { value: entry.v, readAt: entry.at } : null };
    } catch {
      return null;
    }
  }

  async write(key: string, value: unknown, entry: { generation: string; readAt: number; ttlMs: number }) {
    try {
      const stored = JSON.stringify({ g: entry.generation, at: entry.readAt, v: value });
      await this.breaker.run(() => this.within(this.client.set(`cache:${key}`, stored, 'PX', entry.ttlMs)));
    } catch {
      // Not shared this time: each process reads it for itself.
    }
  }

  async forget() {
    try {
      await this.within(this.client.incr(GENERATION_KEY));
    } catch (err) {
      logger.warn({ err }, 'cache.forget_failed');
    }
  }
}

export class RedisKV implements KeyValue {
  readonly shared: SharedCache;
  constructor(private client: Redis) {
    this.shared = new RedisSharedCache(client);
  }
  async incrWithTtl(key: string, ttlSeconds: number) {
    return Number(await this.client.eval(INCR_WITH_TTL, 1, key, ttlSeconds));
  }
  async setIfAbsent(key: string, ttlSeconds: number) {
    const result = await this.client.set(key, '1', 'EX', ttlSeconds, 'NX');
    return result === 'OK';
  }
  async has(key: string) {
    return (await this.client.exists(key)) === 1;
  }
  async del(key: string) {
    await this.client.del(key);
  }
  async ping() {
    return (await this.client.ping()) === 'PONG';
  }
  async quit() {
    await this.client.quit();
  }
}

let kv: KeyValue | null = null;

export function getKV(): KeyValue {
  if (kv) return kv;
  if (env.REDIS_URL && env.NODE_ENV !== 'test') {
    const client = new Redis(env.REDIS_URL, {
      lazyConnect: false,
      maxRetriesPerRequest: 2,
      connectTimeout: 5_000,
      // A connection that is up and silent: without this a command waited for as long as it stayed so.
      commandTimeout: 2_000,
    });
    client.on('error', (err: Error) => logger.warn({ err }, 'redis error'));
    kv = new RedisKV(client);
  } else {
    kv = new MemoryKV();
  }
  return kv;
}

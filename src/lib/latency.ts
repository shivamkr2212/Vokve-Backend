import type { RequestHandler } from 'express';
import { ApiLatencyModel } from '../modules/telemetry/models.js';
import { logger } from './logger.js';

/**
 * How long the API takes to answer, by route (RULES P24): counted in memory
 * as each answer goes out, and written every half minute as one `$inc` per
 * route — a percentile cannot be averaged between processes, but the counts
 * it is worked out from can be added.
 */

/** Upper edges of the histogram, in milliseconds. The last bucket is everything slower. */
export const LATENCY_BUCKETS_MS = [5, 10, 25, 50, 75, 100, 150, 200, 300, 400, 500, 750, 1000, 1500, 2000, 3000, 5000, 10_000] as const;
/** One row covers this long. */
export const LATENCY_SLOT_MS = 10 * 60_000;

interface Tally {
  slot: number;
  route: string;
  count: number;
  errors: number;
  maxMs: number;
  buckets: number[];
}

let tallies = new Map<string, Tally>();

function bucketOf(ms: number): number {
  const index = LATENCY_BUCKETS_MS.findIndex(edge => ms <= edge);
  return index < 0 ? LATENCY_BUCKETS_MS.length : index;
}

export function recordLatency(route: string, ms: number, status: number, now = Date.now()): void {
  const slot = Math.floor(now / LATENCY_SLOT_MS) * LATENCY_SLOT_MS;
  const key = `${slot}|${route}`;
  let tally = tallies.get(key);
  if (!tally) {
    tally = { slot, route, count: 0, errors: 0, maxMs: 0, buckets: new Array(LATENCY_BUCKETS_MS.length + 1).fill(0) };
    tallies.set(key, tally);
  }
  tally.count += 1;
  if (status >= 500) tally.errors += 1;
  tally.maxMs = Math.max(tally.maxMs, Math.round(ms));
  tally.buckets[bucketOf(ms)] += 1;
}

/**
 * Times a request by the route's own pattern — `GET /shop/items/:id`, never
 * the address asked for, which would be a row per product. What no route
 * answered (a 404, a refusal before the routers) is left out. So is a
 * maintenance refusal, which is a 503 on purpose (RULES DV14).
 */
export const measureLatency: RequestHandler = (req, res, next) => {
  const startedAt = performance.now();
  res.once('finish', () => {
    const path = (req.route as { path?: unknown } | undefined)?.path;
    if (typeof path !== 'string' || res.locals.errorCode === 'MAINTENANCE') return;
    recordLatency(`${req.method} ${path.replace(/^\/v1(?=\/)/, '')}`, performance.now() - startedAt, res.statusCode);
  });
  next();
};

function putBack(tally: Tally): void {
  const key = `${tally.slot}|${tally.route}`;
  const since = tallies.get(key);
  if (!since) {
    tallies.set(key, tally);
    return;
  }
  since.count += tally.count;
  since.errors += tally.errors;
  since.maxMs = Math.max(since.maxMs, tally.maxMs);
  since.buckets = since.buckets.map((n, i) => n + (tally.buckets[i] ?? 0));
}

/** Writes what has been counted. Answers how many rows were written. */
export async function flushLatency(): Promise<number> {
  if (tallies.size === 0) return 0;
  const batch = [...tallies.values()];
  tallies = new Map();
  try {
    await ApiLatencyModel.bulkWrite(
      batch.map(tally => ({
        updateOne: {
          filter: { _id: `${tally.slot}|${tally.route}` },
          update: {
            $setOnInsert: { at: new Date(tally.slot), route: tally.route },
            $inc: {
              count: tally.count,
              errors: tally.errors,
              ...Object.fromEntries(tally.buckets.flatMap((n, i) => (n > 0 ? [[`b.${i}`, n]] : []))),
            },
            $max: { maxMs: tally.maxMs },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );
    return batch.length;
  } catch (err) {
    // Two processes making the same row at once: the loser's write is known
    // not to have landed, so it goes back for next time. After any other
    // error it might have, and half a minute missing from a chart is better
    // than one counted twice.
    const refused = (err as { writeErrors?: { index?: number; code?: number }[] }).writeErrors ?? [];
    for (const { index, code } of refused) if (code === 11000 && index !== undefined && batch[index]) putBack(batch[index]);
    if (refused.length === 0 || refused.some(e => e.code !== 11000)) logger.warn({ err, routes: batch.length }, 'latency.flush_failed');
    return batch.length - refused.length;
  }
}

export function startLatencyFlush(everyMs = 30_000): () => void {
  const timer = setInterval(() => void flushLatency(), everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * The time `share` of the requests came in under, read off the histogram:
 * the bucket it falls in, and a straight line across that bucket. In the
 * last bucket, which has no upper edge, the slowest request seen.
 */
export function percentileOf(buckets: readonly number[], share: number, maxMs: number): number | null {
  const total = buckets.reduce((sum, n) => sum + n, 0);
  if (total === 0) return null;
  const target = total * share;
  let seen = 0;
  for (let i = 0; i < buckets.length; i += 1) {
    const here = buckets[i] ?? 0;
    if (here > 0 && seen + here >= target) {
      const upper = LATENCY_BUCKETS_MS[i];
      if (upper === undefined) return maxMs;
      const lower = i === 0 ? 0 : LATENCY_BUCKETS_MS[i - 1]!;
      return Math.min(maxMs, Math.round(lower + (upper - lower) * ((target - seen) / here)));
    }
    seen += here;
  }
  return maxMs;
}

import type { Model } from 'mongoose';
import { logger } from './logger.js';

/**
 * Counters that only rank or report — a product's `popularity`, a banner's
 * `shown` and `taps` — added up in memory and written a few seconds later as
 * one `$inc` per document (D-143).
 *
 * Written as they happened, each was a write to the *same* document from
 * every member at once: the sale's banner on every product page, the sale's
 * product in every checkout. Inside the checkout's transaction that was
 * worse than slow — two orders for one product conflicted on its row and
 * the whole transaction ran again, so the busiest product was the one whose
 * checkouts queued longest. Batched, a hundred views of one banner are one
 * write, and the checkout touches only what it must (RULES R2).
 *
 * What this gives up: a few seconds before the figure moves, and the counts
 * still in memory if the process is killed outright (a normal stop flushes
 * them, `index.ts`). Nothing that decides money, stock or eligibility may be
 * counted here.
 */
type Deltas = Map<string, Record<string, number>>;

/** Any collection's model — the counters do not care what else a document holds. */
type AnyModel = Model<any>;

const pending = new Map<AnyModel, Deltas>();

/** Adds `by` to `field` on the document `id`, at the next flush. */
export function countLater(model: AnyModel, id: string, field: string, by = 1): void {
  if (!by) return;
  let rows = pending.get(model);
  if (!rows) {
    rows = new Map();
    pending.set(model, rows);
  }
  const row = rows.get(id) ?? {};
  row[field] = (row[field] ?? 0) + by;
  rows.set(id, row);
}

/** How many documents are waiting for a write — for tests and the log. */
export function pendingCounters(): number {
  let n = 0;
  for (const rows of pending.values()) n += rows.size;
  return n;
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Writes everything counted so far. Flushes never overlap: one asked for
 * while another runs waits for it, so a count is never written twice.
 * Answers how many documents were written.
 */
export function flushCounters(): Promise<number> {
  const run = queue.then(drain, drain);
  queue = run.catch(() => undefined);
  return run;
}

async function drain(): Promise<number> {
  if (pending.size === 0) return 0;
  const batch = [...pending.entries()];
  pending.clear();
  let written = 0;
  for (const [model, rows] of batch) {
    const entries = [...rows.entries()];
    const ops = entries.map(([id, inc]) => ({ updateOne: { filter: { _id: id }, update: { $inc: inc } } }));
    try {
      // A document deleted since (a banner taken down) matches nothing and
      // is simply not counted — the same as an `$inc` sent at the time.
      await model.bulkWrite(ops, { ordered: false });
      written += ops.length;
    } catch (err) {
      // Put back what was not written, for the next flush. A bulk error
      // says which writes failed; any other error (the connection) may have
      // landed some of them, and a count over by a few beats one lost.
      const failed = writeErrorIndexes(err);
      const retry = failed ? entries.filter((_, index) => failed.has(index)) : entries;
      for (const [id, inc] of retry) {
        for (const [field, by] of Object.entries(inc)) countLater(model, id, field, by);
      }
      written += ops.length - retry.length;
      logger.warn({ err, collection: model.collection.name, documents: ops.length, retried: retry.length }, 'counters.flush_failed');
    }
  }
  return written;
}

function writeErrorIndexes(err: unknown): Set<number> | null {
  const writeErrors = (err as { writeErrors?: unknown } | null)?.writeErrors;
  if (!Array.isArray(writeErrors)) return null;
  return new Set(writeErrors.map(e => Number((e as { index?: unknown }).index)).filter(Number.isInteger));
}

/** Flushes every `everyMs` until the returned stop is called. */
export function startCounterFlush(everyMs = 5_000): () => void {
  const timer = setInterval(() => {
    void flushCounters().catch(err => logger.error({ err }, 'counters.flush_failed'));
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

import { getConfig } from '../../config/remote.js';
import { raiseAlert } from '../../lib/alerts.js';
import { breakerStates, type BreakerState } from '../../lib/breaker.js';
import { flushLatency, LATENCY_BUCKETS_MS, LATENCY_SLOT_MS, percentileOf } from '../../lib/latency.js';
import { ApiLatencyModel } from './models.js';

/**
 * How fast the API answers, for the panel and for the alarm (RULES P24).
 */
interface Row {
  at: Date;
  route: string;
  count: number;
  errors: number;
  maxMs: number;
  b?: Record<string, number>;
}

interface Sum {
  count: number;
  errors: number;
  maxMs: number;
  buckets: number[];
}

const empty = (): Sum => ({ count: 0, errors: 0, maxMs: 0, buckets: new Array(LATENCY_BUCKETS_MS.length + 1).fill(0) });

function add(sum: Sum, row: Row): void {
  sum.count += row.count;
  sum.errors += row.errors;
  sum.maxMs = Math.max(sum.maxMs, row.maxMs);
  for (const [i, n] of Object.entries(row.b ?? {})) sum.buckets[Number(i)] = (sum.buckets[Number(i)] ?? 0) + n;
}

export interface LatencyFigures {
  requests: number;
  /** Share answered with a 5xx, 0 to 1. */
  errorShare: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  maxMs: number;
}

const figures = (sum: Sum): LatencyFigures => ({
  requests: sum.count,
  errorShare: sum.count === 0 ? 0 : sum.errors / sum.count,
  p50: percentileOf(sum.buckets, 0.5, sum.maxMs),
  p95: percentileOf(sum.buckets, 0.95, sum.maxMs),
  p99: percentileOf(sum.buckets, 0.99, sum.maxMs),
  maxMs: sum.maxMs,
});

function byRoute(rows: Row[]): Map<string, Sum> {
  const sums = new Map<string, Sum>();
  for (const row of rows) {
    let sum = sums.get(row.route);
    if (!sum) sums.set(row.route, (sum = empty()));
    add(sum, row);
  }
  return sums;
}

/** The panel's own routes: a report over a year of orders is slow on purpose. */
const isPanel = (route: string) => / \/admin(\/|$)/.test(route);

export interface ApiSpeed {
  hours: number;
  /** Members' and the website's requests; the panel's are listed but not counted here. */
  overall: LatencyFigures;
  /** Slowest p95 first. */
  routes: ({ route: string } & LatencyFigures)[];
  /** One point per slot (or per hour, over a day), oldest first. */
  series: { at: string; requests: number; p95: number | null }[];
  /** The services this process calls, and whether it has stopped calling any. */
  services: { service: string; state: BreakerState }[];
}

export async function apiSpeed(hours: number, now = new Date()): Promise<ApiSpeed> {
  await flushLatency();
  const rows = await ApiLatencyModel.find({ at: { $gte: new Date(now.getTime() - hours * 3_600_000) } }).lean<Row[]>();
  const overall = empty();
  const step = hours > 24 ? 3_600_000 : LATENCY_SLOT_MS;
  const points = new Map<number, Sum>();
  for (const row of rows) {
    if (isPanel(row.route)) continue;
    add(overall, row);
    const at = Math.floor(row.at.getTime() / step) * step;
    let point = points.get(at);
    if (!point) points.set(at, (point = empty()));
    add(point, row);
  }
  return {
    hours,
    overall: figures(overall),
    routes: [...byRoute(rows)]
      .map(([route, sum]) => ({ route, ...figures(sum) }))
      .sort((a, b) => (b.p95 ?? 0) - (a.p95 ?? 0) || b.requests - a.requests),
    series: [...points]
      .sort(([a], [b]) => a - b)
      .map(([at, sum]) => ({ at: new Date(at).toISOString(), requests: sum.count, p95: figures(sum).p95 })),
    services: breakerStates(),
  };
}

export interface LatencySweep {
  checked: number;
  slow: number;
  failing: number;
}

/**
 * Looks at the last twenty minutes or so and raises an alarm for the routes
 * that are slow or failing. One alarm for all of them: a database having a
 * bad minute slows every route, and thirty messages say less than one list.
 * A route with only a handful of requests is not judged.
 */
export async function sweepLatency(now = new Date()): Promise<LatencySweep> {
  const { alerts } = (await getConfig()).telemetry;
  if (!alerts.enabled) return { checked: 0, slow: 0, failing: 0 };
  const since = new Date(Math.floor(now.getTime() / LATENCY_SLOT_MS) * LATENCY_SLOT_MS - LATENCY_SLOT_MS);
  const rows = await ApiLatencyModel.find({ at: { $gte: since } }).lean<Row[]>();
  const judged = [...byRoute(rows.filter(row => !isPanel(row.route)))]
    .map(([route, sum]) => ({ route, ...figures(sum) }))
    .filter(row => row.requests >= alerts.apiMinRequests);
  const slow = judged.filter(row => (row.p95 ?? 0) >= alerts.apiP95Ms).sort((a, b) => b.p95! - a.p95!);
  const failing = judged.filter(row => row.errorShare >= alerts.apiErrorShare).sort((a, b) => b.errorShare - a.errorShare);

  if (slow.length > 0) {
    await raiseAlert({
      key: 'api.slow',
      severity: 'warning',
      title: slow.length === 1 ? 'An API route is slow' : `${slow.length} API routes are slow`,
      lines: [
        ...slow.slice(0, 5).map(row => `${row.route} — p95 ${row.p95} ms over ${row.requests} requests`),
        `One request in twenty takes longer than that. The limit is ${alerts.apiP95Ms} ms.`,
      ],
      path: '/dashboard/diagnose',
    });
  }
  if (failing.length > 0) {
    await raiseAlert({
      key: 'api.failing',
      severity: 'critical',
      title: failing.length === 1 ? 'An API route is failing' : `${failing.length} API routes are failing`,
      lines: failing.slice(0, 5).map(row => `${row.route} — ${(row.errorShare * 100).toFixed(1)}% of ${row.requests} requests answered with a server error`),
      path: '/dashboard/diagnose',
    });
  }
  return { checked: judged.length, slow: slow.length, failing: failing.length };
}

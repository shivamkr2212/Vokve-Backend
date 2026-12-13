import { Queue, type JobsOptions } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { getScript } from './catalog.js';
import { ensureBuiltInJobs, scheduleProblem } from './engine.js';
import { CronJobModel, type CronJobRow, type RunTrigger } from './models.js';

/**
 * The scheduled jobs' queue (spec: cron-bullmq §2).
 *
 * Mongo `cron_jobs` is what the admin edits and stays the source of truth.
 * Redis holds one BullMQ Job Scheduler per enabled row, under the row's id,
 * and `syncSchedulers` makes it match. The API only ever writes to the
 * queue; the jobs themselves run in the worker process (`worker.ts`).
 *
 * BullMQ needs `maxRetriesPerRequest: null` on its connections, so it never
 * shares the rate limiter's client (`db/redis.ts`), which gives up after two.
 */

export const CRON_QUEUE = 'vokve-cron';

/** What a queued BullMQ job carries. Everything else is read from Mongo when it runs. */
export interface CronJobData {
  /** Null for an ad-hoc script run. */
  jobId: string | null;
  trigger: RunTrigger;
  /** A manual run's row, made `queued` before it was added. */
  runId?: string;
  actor?: string | null;
  /**
   * Set by the worker the first time this job hands its slot back to wait
   * for its group: the limits on waiting count from here, not from the
   * latest retry.
   */
  waitingSince?: number;
}

/** How long the API waits on Redis before saying it is not reachable. A request must not hang on it. */
const API_REDIS_TIMEOUT_MS = 2500;

interface Settings {
  url: string | null;
  prefix: string;
}
let settings: Settings = { url: env.CRON_REDIS_URL ?? env.REDIS_URL ?? null, prefix: env.BULLMQ_PREFIX };

let client: Redis | null = null;
let queue: Queue<CronJobData> | null = null;

export function cronQueueConfigured(): boolean {
  return Boolean(settings.url);
}

export function cronPrefix(): string {
  return settings.prefix;
}

/** Where the worker's heartbeat lives: `<prefix>:cron:worker:<instanceId>`. */
export function heartbeatKey(instanceId: string): string {
  return `${settings.prefix}:cron:worker:${instanceId}`;
}

/**
 * A new connection for BullMQ. `failFast` turns off ioredis's offline queue,
 * so a command sent while Redis is down fails at once instead of waiting
 * for a reconnect that may never come — what an admin request wants. The
 * worker's own connection keeps the queue and simply waits.
 */
export function cronConnection(options: { failFast: boolean }): Redis {
  if (!settings.url) throw new Error('No CRON_REDIS_URL or REDIS_URL: the job queue is not configured');
  const connection = new Redis(settings.url, {
    maxRetriesPerRequest: null,
    enableOfflineQueue: !options.failFast,
    retryStrategy: times => Math.min(1000 * times, 10_000),
  });
  // Redis down is one problem, not one log line a second while ioredis reconnects.
  let lastLogged = 0;
  connection.on('error', (err: Error) => {
    if (Date.now() - lastLogged < 60_000) return;
    lastLogged = Date.now();
    logger.warn({ err: err.message }, 'jobs.redis_error');
  });
  return connection;
}

/** The queue, or null when there is no Redis to put it in. */
export function getCronQueue(): Queue<CronJobData> | null {
  if (!settings.url) return null;
  if (!queue) {
    client = cronConnection({ failFast: true });
    queue = new Queue<CronJobData>(CRON_QUEUE, { connection: client, prefix: settings.prefix });
    queue.on('error', () => {
      // Already logged, once a minute, by the connection.
    });
  }
  return queue;
}

/** The raw client behind the queue, for the heartbeat keys BullMQ knows nothing about. */
function queueClient(): Redis | null {
  getCronQueue();
  return client;
}

/** Closes the queue and its connection. Never waits on a Redis that is not there. */
export async function closeCronQueue(): Promise<void> {
  const closing = queue;
  const connection = client;
  queue = null;
  client = null;
  if (closing) await withTimeout(closing.close(), 2000, 'queue.close').catch(() => {});
  connection?.disconnect();
}

/**
 * Points the queue somewhere else (tests: their own Redis, prefix or a dead
 * port). Closes what was open first.
 */
export async function configureCronQueue(next: Partial<Settings>): Promise<void> {
  await closeCronQueue();
  settings = { ...settings, ...next };
}

export class QueueUnavailableError extends Error {
  constructor(cause?: unknown) {
    super('The job queue is not reachable', { cause });
    this.name = 'QueueUnavailableError';
  }
}

export async function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms}ms`)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// ─── Schedulers ────────────────────────────────────────────────────────────

/** Whether a row should have a scheduler: switched on, its script in this build, its schedule readable. */
function wantsScheduler(row: Pick<CronJobRow, 'enabled' | 'scriptKey' | 'schedule' | 'timezone'>): boolean {
  return Boolean(row.enabled) && Boolean(getScript(row.scriptKey)) && !scheduleProblem(row.schedule, row.timezone);
}

function template(row: Pick<CronJobRow, '_id' | 'scriptKey' | 'order'>) {
  const opts: JobsOptions = { attempts: 1, removeOnComplete: 1000, removeOnFail: 5000 };
  // Lower order first when a group fires at the same moment; 0 means none.
  if (row.order) opts.priority = row.order;
  return { name: row.scriptKey, data: { jobId: row._id, trigger: 'schedule' as const }, opts };
}

async function upsert(q: Queue<CronJobData>, row: CronJobRow): Promise<void> {
  await q.upsertJobScheduler(row._id, { pattern: row.schedule, tz: row.timezone }, template(row));
}

/**
 * Makes Redis match Mongo: a scheduler for every enabled job, none for
 * anything else. Only what differs is written, so running it again changes
 * nothing. Throws when Redis cannot be reached.
 */
export async function syncSchedulers(): Promise<{ upserted: string[]; removed: string[] }> {
  const q = getCronQueue();
  if (!q) return { upserted: [], removed: [] };
  const rows = await CronJobModel.find({}).lean<CronJobRow[]>();
  const wanted = new Map(rows.filter(wantsScheduler).map(row => [row._id, row]));
  const existing = await q.getJobSchedulers(0, -1, true);
  const have = new Map(existing.map(s => [s.key, s]));

  const upserted: string[] = [];
  for (const row of wanted.values()) {
    const current = have.get(row._id);
    const same =
      current &&
      current.pattern === row.schedule &&
      (current.tz ?? null) === row.timezone &&
      current.name === row.scriptKey &&
      (current.template?.opts?.priority ?? 0) === (row.order || 0);
    if (same) continue;
    await upsert(q, row);
    upserted.push(row._id);
  }
  const removed: string[] = [];
  for (const id of have.keys()) {
    if (wanted.has(id)) continue;
    // Mongo was read before Redis: an admin who switched the job back on in
    // between has already upserted its scheduler, and removing it here would
    // leave the job on in the panel but silent until the next sync.
    const fresh = await CronJobModel.findById(id).lean<CronJobRow>();
    if (fresh && wantsScheduler(fresh)) continue;
    await q.removeJobScheduler(id);
    // The same click can still land between that read and the removal.
    const after = await CronJobModel.findById(id).lean<CronJobRow>();
    if (after && wantsScheduler(after)) {
      await upsert(q, after);
      upserted.push(id);
      continue;
    }
    removed.push(id);
  }
  if (upserted.length || removed.length) logger.info({ upserted, removed }, 'jobs.schedulers_synced');
  return { upserted, removed };
}

/** The same for one job, after an admin has changed (or deleted) it. Throws when Redis cannot be reached. */
export async function syncScheduler(jobId: string): Promise<void> {
  const q = getCronQueue();
  if (!q) return;
  const row = await CronJobModel.findById(jobId).lean<CronJobRow>();
  if (row && wantsScheduler(row)) await upsert(q, row);
  else await q.removeJobScheduler(jobId);
}

/**
 * `syncScheduler` for an admin write: the Mongo write has happened and the
 * answer goes back either way. A Redis that is down is logged, and the next
 * boot sync — or the worker's five-minute one — puts it right.
 */
export async function syncSchedulerQuietly(jobId: string): Promise<void> {
  if (!cronQueueConfigured()) return;
  try {
    await withTimeout(syncScheduler(jobId), API_REDIS_TIMEOUT_MS, 'syncScheduler');
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), job: jobId }, 'jobs.scheduler_sync_failed');
  }
}

/** Puts a manual run on the queue, or says the queue is not there. */
export async function enqueueRun(data: CronJobData & { runId: string }, scriptKey: string): Promise<string | undefined> {
  const q = getCronQueue();
  if (!q) throw new QueueUnavailableError();
  try {
    // Priority 1: a click goes ahead of the routine sweeps waiting with it.
    const job = await withTimeout(q.add(scriptKey, data, { attempts: 1, priority: 1, removeOnComplete: 1000, removeOnFail: 5000 }), API_REDIS_TIMEOUT_MS, 'queue.add');
    return job.id;
  } catch (err) {
    throw new QueueUnavailableError(err);
  }
}

/**
 * At boot, in the API and in the worker: the built-ins seeded, then Redis
 * made to match. Without Redis nothing scheduled runs, and that is said
 * loudly rather than discovered a week later from an unswept ledger.
 */
export async function prepareSchedules(where: 'api' | 'worker'): Promise<void> {
  await ensureBuiltInJobs();
  if (!cronQueueConfigured()) {
    logger.warn(`no REDIS_URL — scheduled jobs will NOT run (${where}). Set REDIS_URL and start the worker (npm run worker).`);
    return;
  }
  try {
    await withTimeout(syncSchedulers(), 15_000, 'syncSchedulers');
  } catch (err) {
    logger.error({ err: err instanceof Error ? err.message : String(err), where }, 'jobs.schedulers_boot_sync_failed — Redis is not reachable; scheduled jobs wait until it is');
  }
}

// ─── Worker status, for the panel ──────────────────────────────────────────

export interface WorkerInstance {
  instanceId: string;
  startedAt: string;
  at: string;
  concurrency: number;
  active: number;
}

export interface WorkerStatus {
  online: boolean;
  instances: WorkerInstance[];
  queue: { waiting: number; active: number; delayed: number; failed: number; schedulers: number } | null;
  redis: 'ok' | 'unreachable' | 'not_configured';
}

async function readStatus(q: Queue<CronJobData>, redis: Redis): Promise<WorkerStatus> {
  // The fail-fast client refuses commands until it is connected; BullMQ's own wait covers that.
  await q.waitUntilReady();
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', heartbeatKey('*'), 'COUNT', 100);
    cursor = next;
    keys.push(...batch);
  } while (cursor !== '0');
  const values = keys.length ? await redis.mget(...keys) : [];
  const instances: WorkerInstance[] = [];
  for (const value of values) {
    if (!value) continue;
    try {
      const beat = JSON.parse(value) as WorkerInstance;
      instances.push({ instanceId: beat.instanceId, startedAt: beat.startedAt, at: beat.at, concurrency: beat.concurrency, active: beat.active });
    } catch {
      // A key somebody else wrote; not a heartbeat.
    }
  }
  instances.sort((a, b) => a.instanceId.localeCompare(b.instanceId));
  const counts = await q.getJobCounts('waiting', 'prioritized', 'active', 'delayed', 'failed');
  const schedulers = await q.getJobSchedulersCount();
  return {
    online: instances.length > 0,
    instances,
    queue: {
      // A job with a priority waits in BullMQ's "prioritized" list; to the panel it is waiting all the same.
      waiting: (counts.waiting ?? 0) + (counts.prioritized ?? 0),
      active: counts.active ?? 0,
      delayed: counts.delayed ?? 0,
      failed: counts.failed ?? 0,
      schedulers,
    },
    redis: 'ok',
  };
}

/** Whether a worker is alive and what the queue holds. Never throws, never hangs a request. */
export async function workerStatus(): Promise<WorkerStatus> {
  const q = getCronQueue();
  const redis = queueClient();
  if (!q || !redis) return { online: false, instances: [], queue: null, redis: 'not_configured' };
  try {
    return await withTimeout(readStatus(q, redis), API_REDIS_TIMEOUT_MS, 'workerStatus');
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'jobs.status_unreachable');
    return { online: false, instances: [], queue: null, redis: 'unreachable' };
  }
}

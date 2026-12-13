import { DelayedError, Job, Worker } from 'bullmq';
import { env } from '../config/env.js';
import { newId } from '../lib/ids.js';
import { logger } from '../lib/logger.js';
import { getScript } from './catalog.js';
import {
  abandonRun,
  execute,
  groupTiming,
  instanceId,
  LOCK_GRACE_MS,
  lockFree,
  nextRunAfter,
  releaseGroup,
  releaseLocks,
  runParams,
  sweepAbandoned,
  takeGroup,
} from './engine.js';
import { CronJobModel, CronRunModel, type CronJobRow, type CronRunRow } from './models.js';
import {
  CRON_QUEUE,
  cronConnection,
  cronPrefix,
  getCronQueue,
  heartbeatKey,
  syncSchedulers,
  withTimeout,
  type CronJobData,
} from './queue.js';

/**
 * The worker side of the scheduled jobs (spec: cron-bullmq §3): what runs a
 * job BullMQ hands over, and the process around it — heartbeat, sweep and
 * the periodic scheduler sync.
 *
 * BullMQ says *when*. Whether a job may start is still decided in Mongo:
 * a slot already handled is a duplicate, a job still running is skipped
 * rather than doubled, and a group's jobs take turns in order. A job
 * waiting for its turn hands its worker slot back (a short BullMQ delay)
 * rather than holding it, so one busy group cannot stall every other job
 * on the worker. A script
 * that fails is a `failed` run, not a failed BullMQ job — the processor
 * resolves, so BullMQ never retries it; our run row is the record. Only
 * when Mongo itself is unreachable does it throw.
 */

/** Just the parts of a BullMQ job the processor reads, so tests can hand it one. */
export interface CronBullJob {
  id?: string;
  data: CronJobData;
  opts: object;
  timestamp?: number;
  /** Only on a real BullMQ job: how a job waiting for its turn hands its worker slot back. */
  moveToDelayed?(timestamp: number, token?: string): Promise<void>;
  updateData?(data: CronJobData): Promise<void>;
}

export type ProcessOutcome = 'ran' | 'skipped' | 'ignored';

/**
 * How long a job defers to an earlier job of its group that is due in the
 * same slot but has not started yet. BullMQ hands the lower order out
 * first, but two worker slots can still reach Mongo in either order; this
 * is what keeps "warn before expire" true. Bounded, so a job whose earlier
 * neighbour never arrives (its scheduler lost with Redis) still runs.
 */
export const workerTiming = {
  deferMaxMs: 30_000,
  /** A job waiting for its turn comes back after this, plus up to as much again of jitter. */
  retryMs: 500,
};

let active = 0;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The slot a scheduler job was made for. BullMQ keeps it as `prevMillis`. */
function slotOf(job: CronBullJob): Date {
  const prev = (job.opts as { prevMillis?: number }).prevMillis;
  return new Date(typeof prev === 'number' ? prev : (job.timestamp ?? Date.now()));
}

const slotFree = (slot: Date) => ({ $or: [{ lastSlotAt: null }, { lastSlotAt: { $lt: slot } }] });

function lockedNow(row: Pick<CronJobRow, 'lockedUntil' | 'runningRunId'>, now: Date): boolean {
  return Boolean(row.runningRunId && row.lockedUntil && row.lockedUntil >= now);
}

function firesAt(row: Pick<CronJobRow, 'schedule' | 'timezone'>, slot: Date): boolean {
  return nextRunAfter(row.schedule, row.timezone, new Date(slot.getTime() - 1))?.getTime() === slot.getTime();
}

/**
 * Runs one BullMQ job. Resolves whatever the script did; throws only when
 * Mongo does, or with BullMQ's DelayedError when the job has handed its
 * slot back to wait for its turn.
 */
export async function processCronJob(job: CronBullJob, token?: string): Promise<ProcessOutcome> {
  active++;
  try {
    return job.data.trigger === 'manual' && job.data.runId ? await processManual(job, token, job.data.runId) : await processScheduled(job, token);
  } finally {
    active--;
  }
}

// ─── Scheduled ─────────────────────────────────────────────────────────────

/** This slot, passed over: counted on the job, and the slot marked handled. */
async function skipSlot(row: CronJobRow, slot: Date, reason: string): Promise<ProcessOutcome> {
  const now = new Date();
  await CronJobModel.updateOne(
    { _id: row._id, ...slotFree(slot) },
    { $set: { lastSlotAt: slot, lastSkippedAt: now, nextRunAt: nextRunAfter(row.schedule, row.timezone, now) }, $inc: { skippedCount: 1 } },
  );
  logger.warn({ job: row._id, slot, reason }, 'job.skipped');
  return 'skipped';
}

/** Whether a lower-order job of the same group, due in this same slot, has not taken its turn yet. */
async function earlierPending(row: CronJobRow, slot: Date): Promise<boolean> {
  const earlier = await CronJobModel.find(
    { _id: { $ne: row._id }, group: row.group, enabled: true, order: { $lt: row.order ?? 0 }, ...slotFree(slot) },
    { schedule: 1, timezone: 1, scriptKey: 1 },
  ).lean<CronJobRow[]>();
  return earlier.some(other => getScript(other.scriptKey) && firesAt(other, slot));
}

/**
 * Waits a moment for the job's turn. Under the worker that means handing
 * the slot back: the job goes back on the queue as delayed and this throws
 * BullMQ's DelayedError, so the slot can run something else meanwhile.
 * BullMQ does not count it as an attempt. `since` is kept on the job so the
 * next delivery measures its limits from the first try.
 *
 * Called by hand (tests, with no token) there is no slot to free, so it
 * just sleeps and returns.
 */
async function waitTurn(job: CronBullJob, token: string | undefined, since: number): Promise<void> {
  if (!token || !job.moveToDelayed) {
    await sleep(groupTiming.pollMs);
    return;
  }
  if (job.data.waitingSince === undefined) await job.updateData?.({ ...job.data, waitingSince: since });
  // Jitter, so jobs that gave way together do not all come back together.
  const backoff = workerTiming.retryMs * (1 + Math.random());
  await job.moveToDelayed(Date.now() + backoff, token);
  throw new DelayedError();
}

async function processScheduled(job: CronBullJob, token: string | undefined): Promise<ProcessOutcome> {
  const jobId = job.data.jobId;
  if (!jobId) return 'ignored';
  const slot = slotOf(job);
  const row = await CronJobModel.findById(jobId).lean<CronJobRow>();
  if (!row || !row.enabled) {
    // Redis is ahead of Mongo (a delete or pause whose sync failed): put it right from here.
    logger.warn({ job: jobId }, row ? 'job.disabled_but_scheduled' : 'job.missing_but_scheduled');
    await getCronQueue()?.removeJobScheduler(jobId).catch(err => logger.warn({ err: err.message, job: jobId }, 'jobs.scheduler_remove_failed'));
    return 'ignored';
  }
  const script = getScript(row.scriptKey);
  if (!script) {
    logger.error({ job: jobId, script: row.scriptKey }, 'job.script_missing');
    return 'ignored';
  }
  // A slot this job has already taken or skipped: a second delivery, not a second run.
  if (row.lastSlotAt && row.lastSlotAt.getTime() >= slot.getTime()) return 'ignored';
  if (lockedNow(row, new Date())) return skipSlot(row, slot, 'still running');

  const runId = newId('run');
  const holdMs = script.timeoutMs + LOCK_GRACE_MS;
  if (row.group) {
    // Both waits count from the first try: deferring to an earlier
    // neighbour that may never come (its scheduler lost with Redis) is
    // bounded, and so is waiting on a group whose run goes on and on.
    const since = job.data.waitingSince ?? Date.now();
    const deferUntil = since + Math.min(workerTiming.deferMaxMs, script.timeoutMs);
    for (;;) {
      const deferring = Date.now() < deferUntil && (await earlierPending(row, slot));
      if (!deferring) {
        if (await takeGroup(row.group, runId, holdMs)) break;
        if (Date.now() - since >= script.timeoutMs) return skipSlot(row, slot, 'group busy');
      }
      await waitTurn(job, token, since);
    }
  }

  const now = new Date();
  const claimed = await CronJobModel.findOneAndUpdate(
    { _id: jobId, enabled: true, $and: [lockFree(now), slotFree(slot)] },
    {
      $set: {
        lockedUntil: new Date(now.getTime() + holdMs),
        lockedBy: instanceId,
        runningRunId: runId,
        lastSlotAt: slot,
        nextRunAt: nextRunAfter(row.schedule, row.timezone, now),
      },
    },
    { new: true },
  ).lean<CronJobRow>();
  if (!claimed) {
    if (row.group) await releaseGroup(row.group, runId);
    const fresh = await CronJobModel.findById(jobId).lean<CronJobRow>();
    if (!fresh || !fresh.enabled || (fresh.lastSlotAt && fresh.lastSlotAt.getTime() >= slot.getTime())) return 'ignored';
    return skipSlot(fresh, slot, 'still running');
  }

  const params = runParams(claimed, script);
  try {
    await CronRunModel.create({
      _id: runId,
      jobId,
      jobName: claimed.name,
      scriptKey: script.key,
      trigger: 'schedule',
      actor: null,
      params,
      status: 'running',
      startedAt: now,
      instanceId,
      bullJobId: job.id ?? null,
    });
  } catch (err) {
    await releaseLocks(jobId, claimed.group, runId);
    throw err;
  }
  // The script sees the slot it was scheduled for — the reminders match a
  // member's HH:MM against it — unless this is a catch-up after the worker
  // was down, which happens now, not at the slot it missed.
  const ctxNow = now.getTime() - slot.getTime() < 60_000 ? slot : now;
  await execute({ runId, job: claimed, script, params, trigger: 'schedule', actor: null, now: ctxNow });
  return 'ran';
}

// ─── Manual ────────────────────────────────────────────────────────────────

/** A queued run that will not start, with why. */
async function notStarted(run: CronRunRow, error: string): Promise<ProcessOutcome> {
  const marked = await CronRunModel.updateOne({ _id: run._id, status: 'queued' }, { $set: { status: 'skipped', finishedAt: new Date(), error } });
  if (marked.modifiedCount > 0 && run.jobId) {
    await CronJobModel.updateOne({ _id: run.jobId, lastRunId: run._id }, { $set: { lastStatus: 'skipped', lastError: error } });
  }
  logger.warn({ runId: run._id, job: run.jobId, reason: error }, 'job.manual_skipped');
  return 'skipped';
}

/** queued → running, unless the sweep (or anything else) got to it first. */
async function startRun(runId: string, bullJobId: string | undefined): Promise<boolean> {
  const flipped = await CronRunModel.updateOne(
    { _id: runId, status: 'queued' },
    { $set: { status: 'running', startedAt: new Date(), instanceId, bullJobId: bullJobId ?? null } },
  );
  return flipped.modifiedCount > 0;
}

async function processManual(job: CronBullJob, token: string | undefined, runId: string): Promise<ProcessOutcome> {
  const run = await CronRunModel.findById(runId).lean<CronRunRow>();
  if (!run || run.status !== 'queued') return 'ignored';
  const script = getScript(run.scriptKey);
  if (!script) return notStarted(run, 'Its script is not in this version of the server.');
  const params = { ...runParams({ params: {} }, script), ...((run.params as Record<string, unknown> | null) ?? {}) };

  if (!run.jobId) {
    if (!(await startRun(runId, job.id))) return 'ignored';
    await execute({ runId, job: null, script, params, trigger: 'manual', actor: run.actor ?? null, now: new Date() });
    return 'ran';
  }

  const row = await CronJobModel.findById(run.jobId).lean<CronJobRow>();
  if (!row) return notStarted(run, 'Its job was deleted before it could start.');
  const holdMs = script.timeoutMs + LOCK_GRACE_MS;
  if (row.group) {
    const since = job.data.waitingSince ?? Date.now();
    while (!(await takeGroup(row.group, runId, holdMs))) {
      if (Date.now() - since >= script.timeoutMs) return notStarted(run, 'Another job in its group was running the whole time it waited.');
      await waitTurn(job, token, since);
    }
  }
  const now = new Date();
  // The same lock a scheduled run takes, so the two can never run side by
  // side; unlike a scheduled run it leaves the schedule where it was.
  const claimed = await CronJobModel.findOneAndUpdate(
    { _id: row._id, ...lockFree(now) },
    { $set: { lockedUntil: new Date(now.getTime() + holdMs), lockedBy: instanceId, runningRunId: runId } },
    { new: true },
  ).lean<CronJobRow>();
  if (!claimed) {
    if (row.group) await releaseGroup(row.group, runId);
    return notStarted(run, 'The job was already running.');
  }
  if (!(await startRun(runId, job.id))) {
    await releaseLocks(row._id, row.group, runId);
    return 'ignored';
  }
  await CronJobModel.updateOne({ _id: row._id, lastRunId: runId }, { $set: { lastStatus: 'running', lastRunAt: now } });
  await execute({ runId, job: claimed, script, params, trigger: 'manual', actor: run.actor ?? null, now });
  return 'ran';
}

// ─── Stalled jobs ──────────────────────────────────────────────────────────

/**
 * A BullMQ job whose worker stopped renewing its lock (crashed, killed,
 * frozen). Its run is called abandoned here and its locks let go.
 *
 * With `maxStalledCount: 0` BullMQ fails a "Run now" job rather than hand
 * it to another worker. It does not do that for a scheduler's job (as of
 * 5.81 it always puts those back to run again), so for a scheduled slot it
 * is the slot guard in `processScheduled` — the slot is already taken —
 * that keeps a sweep from running twice.
 */
export async function onStalled(bullJobId: string): Promise<void> {
  const ids = new Set((await CronRunModel.find({ bullJobId, status: { $in: ['queued', 'running'] } }, { _id: 1 }).lean()).map(run => run._id));
  const q = getCronQueue();
  if (q) {
    const job = await Job.fromId<CronJobData>(q, bullJobId).catch(() => undefined);
    if (job?.data?.runId) ids.add(job.data.runId);
  }
  for (const runId of ids) {
    await abandonRun(runId, 'The worker running this stopped before it finished. It was not started again.');
  }
}

// ─── The worker process ────────────────────────────────────────────────────

export interface CronWorkerOptions {
  concurrency?: number;
  /** BullMQ's own lock on an active job. Tests shorten it to make a stall quick. */
  lockDuration?: number;
  stalledInterval?: number;
  heartbeatMs?: number;
  sweepMs?: number;
  syncMs?: number;
}

export interface CronWorkerHandle {
  worker: Worker<CronJobData, ProcessOutcome>;
  instanceId: string;
  /** Sends a heartbeat now (the timer does it every 15s). */
  beat(): Promise<void>;
  /** Lets running jobs finish, then lets go of Redis. `force` does not wait. */
  stop(force?: boolean): Promise<void>;
}

const HEARTBEAT_TTL_SECONDS = 45;

/** Starts taking jobs off the queue. Needs Mongo connected and a Redis configured. */
export function startCronWorker(options: CronWorkerOptions = {}): CronWorkerHandle {
  const concurrency = options.concurrency ?? env.CRON_WORKER_CONCURRENCY;
  const connection = cronConnection({ failFast: false });
  const startedAt = new Date().toISOString();
  const worker = new Worker<CronJobData, ProcessOutcome>(CRON_QUEUE, (job, token) => processCronJob(job, token), {
    connection,
    prefix: cronPrefix(),
    concurrency,
    maxStalledCount: 0,
    lockDuration: options.lockDuration ?? 60_000,
    ...(options.stalledInterval ? { stalledInterval: options.stalledInterval } : {}),
  });
  worker.on('stalled', jobId => {
    logger.error({ bullJobId: jobId }, 'job.stalled');
    void onStalled(jobId).catch(err => logger.error({ err, bullJobId: jobId }, 'job.stalled_record_failed'));
  });
  worker.on('failed', (job, err) => {
    // Only infrastructure errors get here; a script's own failure is a run row.
    logger.error({ err: err.message, bullJobId: job?.id, job: job?.data?.jobId }, 'jobs.worker_job_failed');
  });
  worker.on('error', err => logger.warn({ err: err.message }, 'jobs.worker_error'));

  const key = heartbeatKey(instanceId);
  const beat = async () => {
    const payload = { instanceId, startedAt, at: new Date().toISOString(), concurrency, active };
    await connection.set(key, JSON.stringify(payload), 'EX', HEARTBEAT_TTL_SECONDS);
  };
  const quietly = (what: string, work: () => Promise<unknown>) => () => {
    void work().catch(err => logger.warn({ err: err instanceof Error ? err.message : String(err) }, what));
  };
  const timers = [
    setInterval(quietly('jobs.heartbeat_failed', beat), options.heartbeatMs ?? 15_000),
    setInterval(quietly('jobs.sweep_failed', () => sweepAbandoned()), options.sweepMs ?? 60_000),
    setInterval(quietly('jobs.periodic_sync_failed', () => withTimeout(syncSchedulers(), 30_000, 'syncSchedulers')), options.syncMs ?? 5 * 60_000),
  ];
  for (const timer of timers) timer.unref();
  quietly('jobs.heartbeat_failed', beat)();

  return {
    worker,
    instanceId,
    beat,
    async stop(force = false) {
      for (const timer of timers) clearInterval(timer);
      await worker.close(force);
      // This connection queues commands while Redis is down and never gives
      // up on them, so an unbounded `del` would hang shutdown for the whole
      // outage. The key expires on its own (45s TTL) if this cannot reach it.
      await withTimeout(connection.del(key), 2000, 'heartbeat.del').catch(() => {});
      connection.disconnect();
    },
  };
}

import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { CronExpressionParser } from 'cron-parser';
import cronstrue from 'cronstrue';
import { logger } from '../lib/logger.js';
import { BUILT_IN_SCRIPTS, DEFAULT_TIMEOUT_MS, defaultParams, getScript, SCRIPTS, type ScriptContext, type ScriptDefinition } from './catalog.js';
import { CronGroupLockModel, CronJobModel, CronRunModel, type CronJobRow, type RunStatus, type RunTrigger } from './models.js';

/**
 * What the scheduled jobs share between the API and the worker (spec:
 * cron-jobs §4, cron-bullmq §1): schedule maths, seeding the built-ins,
 * running one script and writing down what happened, the group mutex, and
 * the sweep for runs nobody is finishing.
 *
 * When a job runs is BullMQ's business (`queue.ts`, `worker.ts`). Whether
 * it may — the per-job lock, the group's turn — is still decided here, in
 * Mongo, with conditional updates, so a slot delivered twice or a worker
 * that died mid-run cannot put two copies of a sweep side by side.
 */

/** Who this process is, on the locks it takes and the runs it writes (and, for the API, at the top of `GET /admin/cron`). */
export const instanceId = `${hostname()}:${process.pid}:${randomBytes(3).toString('hex')}`;

/** Added to a script's timeout for the lock, so a run that finishes on its timeout still holds it while it writes. */
export const LOCK_GRACE_MS = 60_000;
/** How long an ad-hoc run (no job, so no lock) may stay "running" past its timeout before it is called abandoned. */
const ADHOC_GRACE_MS = 5 * 60_000;
/** How long a "Run now" may wait for a worker before it is called abandoned. */
export const QUEUED_RUN_MAX_MS = 15 * 60_000;
const MAX_LOG_LINES = 200;
const MAX_LOG_LINE = 500;
const MAX_RESULT_BYTES = 64 * 1024;
const MAX_RUN_ERROR = 2000;
const MAX_JOB_ERROR = 1000;
/** How often a running script's log lines are copied onto its run, so the panel can watch it. */
const LOG_FLUSH_MS = 2000;

// ─── Schedules ─────────────────────────────────────────────────────────────

export function isTimeZone(timezone: string): boolean {
  if (!timezone || timezone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * What is wrong with a schedule, keyed by field, or null when nothing is.
 *
 * Five fields only. cron-parser (and BullMQ's own copy of it) would take a
 * sixth as seconds, and nothing here is meant to run more than once a
 * minute — so it is refused rather than handed to the queue.
 */
export function scheduleProblem(schedule: string, timezone: string): { schedule?: string; timezone?: string } | null {
  if (!isTimeZone(timezone)) return { timezone: 'Unknown time zone' };
  const fields = schedule.trim().split(/\s+/).filter(Boolean);
  if (fields.length === 6 || fields.length === 7) {
    return { schedule: "That isn't a schedule: seconds aren't supported — use five fields (minute hour day month weekday)." };
  }
  if (fields.length !== 5) {
    return { schedule: "That isn't a schedule: use five fields (minute hour day month weekday), like 0 3 * * *." };
  }
  try {
    const expression = CronExpressionParser.parse(fields.join(' '), { currentDate: new Date(), tz: timezone });
    const first = expression.next().toDate();
    const second = expression.next().toDate();
    if (second.getTime() - first.getTime() < 60_000) {
      return { schedule: "That isn't a schedule: it would run more than once a minute." };
    }
  } catch (err) {
    return { schedule: `That isn't a schedule: ${err instanceof Error ? err.message : String(err)}` };
  }
  return null;
}

/** The next `count` times the schedule fires strictly after `after`. Throws on a bad schedule. */
export function nextRuns(schedule: string, timezone: string, after: Date, count = 1): Date[] {
  const expression = CronExpressionParser.parse(schedule.trim(), { currentDate: after, tz: timezone });
  const out: Date[] = [];
  for (let i = 0; i < count; i++) out.push(expression.next().toDate());
  return out;
}

/** The next time, or null for a schedule that cannot be read (a row edited by hand). */
export function nextRunAfter(schedule: string, timezone: string, after: Date): Date | null {
  try {
    return nextRuns(schedule, timezone, after, 1)[0] ?? null;
  } catch (err) {
    logger.error({ err, schedule, timezone }, 'job.bad_schedule');
    return null;
  }
}

/** "At 00:00", "Every minute" — or the expression itself if it cannot be put into words. */
export function scheduleText(schedule: string): string {
  try {
    return cronstrue.toString(schedule, { use24HourTimeFormat: true, verbose: false });
  } catch {
    return schedule;
  }
}

// ─── Built-ins ─────────────────────────────────────────────────────────────

/**
 * Seeds a row for every built-in job the catalogue has.
 *
 * What an admin may change — schedule, zone, parameters, on/off — is only
 * written when the row is first made, so their edits survive every restart.
 * What they may not — name, description, group, order — follows the code.
 * A row whose script has gone from this build is left in place with no next
 * run, for the panel to show as missing rather than for a tick to fail on.
 */
export async function ensureBuiltInJobs(now = new Date()): Promise<void> {
  const ops = BUILT_IN_SCRIPTS.map(script => ({
    updateOne: {
      filter: { _id: script.builtIn.jobId },
      update: {
        $set: {
          name: script.builtIn.name,
          description: script.description.slice(0, 300),
          scriptKey: script.key,
          builtIn: true,
          group: script.builtIn.group,
          order: script.builtIn.order,
        },
        $setOnInsert: {
          params: defaultParams(script),
          schedule: script.builtIn.schedule,
          timezone: script.builtIn.timezone,
          enabled: true,
          nextRunAt: nextRunAfter(script.builtIn.schedule, script.builtIn.timezone, now),
          consecutiveFailures: 0,
          skippedCount: 0,
          createdBy: 'system',
          updatedBy: 'system',
          createdAt: now,
          updatedAt: now,
        },
      },
      upsert: true,
      timestamps: false,
    },
  }));
  try {
    await CronJobModel.bulkWrite(ops, { ordered: false });
  } catch (err) {
    // Two instances starting together both insert; the loser's duplicate is the winner's row.
    if (!isDuplicateOnly(err)) throw err;
  }

  const known = SCRIPTS.map(script => script.key);
  await CronJobModel.updateMany({ scriptKey: { $nin: known }, nextRunAt: { $ne: null } }, { $set: { nextRunAt: null } });

  // A script that is back (a rollback, a redeploy) puts its job back on schedule.
  const stranded = await CronJobModel.find({ enabled: true, nextRunAt: null, scriptKey: { $in: known } }, { schedule: 1, timezone: 1 }).lean();
  for (const row of stranded) {
    const next = nextRunAfter(row.schedule, row.timezone, now);
    if (next) await CronJobModel.updateOne({ _id: row._id, enabled: true, nextRunAt: null }, { $set: { nextRunAt: next } });
  }
}

function isDuplicateOnly(err: unknown): boolean {
  const e = err as { code?: number; writeErrors?: { code?: number }[] };
  if (e.code === 11000 && !e.writeErrors) return true;
  return Array.isArray(e.writeErrors) && e.writeErrors.length > 0 && e.writeErrors.every(w => w.code === 11000);
}

// ─── Running ───────────────────────────────────────────────────────────────

export interface Execution {
  runId: string;
  /** Null for an ad-hoc script run. */
  job: Pick<CronJobRow, '_id' | 'name' | 'group'> | null;
  script: ScriptDefinition;
  params: Record<string, unknown>;
  trigger: RunTrigger;
  actor: string | null;
  now: Date;
}

function cut(text: string | null | undefined, max: number): string | null {
  if (text == null) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

/** The run's result as plain JSON, or a preview when it is too big to keep. */
function storableResult(value: unknown): unknown {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch (err) {
    return { unserialisable: true, error: messageOf(err) };
  }
  if (json === undefined) return null;
  if (Buffer.byteLength(json) > MAX_RESULT_BYTES) return { truncated: true, preview: json.slice(0, 2000) };
  return JSON.parse(json);
}

export const lockFree = (now: Date) => ({ $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] });

/** Lets go of a job's lock and its group's, if this run still holds them. */
export async function releaseLocks(jobId: string, group: string | null | undefined, runId: string): Promise<void> {
  await CronJobModel.updateOne({ _id: jobId, runningRunId: runId }, { $set: { lockedUntil: null, lockedBy: null, runningRunId: null } });
  if (group) await releaseGroup(group, runId);
}

/**
 * Runs one script whose run row is already `running`, and writes down what
 * happened. Never throws: a failure is the run's status, not the worker's.
 *
 * On a timeout the run is marked `timed_out` and the signal aborted, but the
 * job's lock (and its group's) is kept until the script's promise actually
 * settles (or the lock runs out): a script that has not noticed the abort is
 * still running, and a second copy started beside it is the thing the lock
 * is for. Resolves at the timeout all the same, so the worker slot is free.
 */
export async function execute(execution: Execution): Promise<RunStatus> {
  const { runId, job, script } = execution;
  const started = Date.now();
  const logs: string[] = [];
  let lastFlush = started;
  let finished = false;
  const controller = new AbortController();

  const ctx: ScriptContext = {
    now: execution.now,
    trigger: execution.trigger,
    actor: execution.actor,
    signal: controller.signal,
    log(line: string) {
      logs.push(cut(String(line), MAX_LOG_LINE) ?? '');
      if (logs.length > MAX_LOG_LINES) logs.splice(0, logs.length - MAX_LOG_LINES);
      if (!finished && Date.now() - lastFlush >= LOG_FLUSH_MS) {
        lastFlush = Date.now();
        void CronRunModel.updateOne({ _id: runId, status: 'running' }, { $set: { logs: [...logs] } }).catch(() => {});
      }
    },
  };

  // Settles either way and never rejects, so a script that fails after its
  // timeout is not an unhandled rejection.
  const settled = Promise.resolve()
    .then(() => script.run(execution.params, ctx))
    .then(
      value => ({ ok: true as const, value }),
      err => ({ ok: false as const, err }),
    );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), script.timeoutMs);
    timer.unref?.();
  });

  let status: RunStatus;
  let result: unknown = null;
  let error: string | null = null;
  const outcome = await Promise.race([settled, timedOut]);
  clearTimeout(timer);
  if (outcome === 'timeout') {
    status = 'timed_out';
    error = `Stopped after ${Math.round(script.timeoutMs / 1000)}s without finishing.`;
    controller.abort();
  } else if (outcome.ok) {
    status = 'succeeded';
    result = outcome.value;
  } else {
    status = 'failed';
    error = messageOf(outcome.err);
  }
  finished = true;
  const durationMs = Date.now() - started;

  try {
    // Only a run still marked running is finished here: one the sweep has
    // already called abandoned keeps that verdict.
    const recorded = await CronRunModel.updateOne(
      { _id: runId, status: 'running' },
      { $set: { status, finishedAt: new Date(), durationMs, result: storableResult(result), error: cut(error, MAX_RUN_ERROR), logs } },
    );
    // A run the sweep has already called abandoned was already counted on
    // its job (abandonRun): its late end must not count it a second time
    // or tell the job something the run row does not say.
    if (job) {
      if (recorded.matchedCount > 0) {
        await CronJobModel.updateOne(
          { _id: job._id },
          {
            $set: {
              lastRunAt: new Date(started),
              lastStatus: status,
              lastRunId: runId,
              lastDurationMs: durationMs,
              lastError: cut(error, MAX_JOB_ERROR),
              ...(status === 'succeeded' ? { consecutiveFailures: 0 } : {}),
            },
            ...(status === 'succeeded' ? {} : { $inc: { consecutiveFailures: 1 } }),
          },
        );
      }
      const release = () => releaseLocks(job._id, job.group, runId);
      if (status === 'timed_out') {
        void settled.then(release).catch(err => logger.error({ err, job: job._id, runId }, 'job.release_failed'));
      } else {
        await release();
      }
    }
  } catch (err) {
    logger.error({ err, runId, job: job?._id ?? null, script: script.key }, 'job.record_failed');
  }

  const fields = { job: job?._id ?? null, script: script.key, runId, trigger: execution.trigger, durationMs };
  if (status === 'succeeded') logger.info({ ...fields, result }, 'job.ran');
  else logger.error({ ...fields, status, error }, 'job.failed');
  return status;
}

/** A job's stored parameters over the script's defaults, so a parameter added since still has a value. */
export function runParams(job: Pick<CronJobRow, 'params'>, script: ScriptDefinition): Record<string, unknown> {
  return { ...defaultParams(script), ...((job.params as Record<string, unknown> | null) ?? {}) };
}

// ─── Group mutex ───────────────────────────────────────────────────────────

/**
 * How often a job waiting on its group looks again when there is no worker
 * slot to hand back (the processor called directly, as the tests do). Under
 * the worker the wait is a BullMQ delay instead (`worker.ts`). Tests shorten it.
 */
export const groupTiming = { pollMs: 500 };

/**
 * Takes the group's lock for `holder` if it is free. One attempt: waiting
 * for it is the caller's business, and never done inside a worker slot.
 *
 * One upsert does both cases: a free (or run-out) row is matched and taken;
 * a held one is not matched, so the upsert tries to insert the group's id
 * again and the duplicate key says "busy". Nobody can take it in between.
 */
export async function takeGroup(group: string, holder: string, holdMs: number): Promise<boolean> {
  const now = new Date();
  try {
    await CronGroupLockModel.updateOne(
      { _id: group, ...lockFree(now) },
      { $set: { lockedUntil: new Date(now.getTime() + holdMs), holder } },
      { upsert: true },
    );
    return true;
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
    return false;
  }
}

export async function releaseGroup(group: string, holder: string): Promise<void> {
  await CronGroupLockModel.updateOne({ _id: group, holder }, { $set: { lockedUntil: null, holder: null } });
}

// ─── Runs nobody is finishing ──────────────────────────────────────────────

/**
 * Marks one run abandoned (if it is still queued or running), counts it
 * against its job once, and lets go of whatever it held. Returns whether
 * this call was the one that marked it.
 */
export async function abandonRun(runId: string, error: string, now = new Date()): Promise<boolean> {
  const run = await CronRunModel.findOneAndUpdate(
    { _id: runId, status: { $in: ['queued', 'running'] } },
    { $set: { status: 'abandoned', finishedAt: now, error } },
    { new: false },
  ).lean();
  if (!run) return false;
  logger.warn({ runId, job: run.jobId, script: run.scriptKey, was: run.status }, 'job.abandoned');
  if (run.jobId) {
    if (run.status === 'running') {
      await CronJobModel.updateOne(
        { _id: run.jobId, lastRunId: { $ne: run._id } },
        { $set: { lastRunAt: run.startedAt, lastStatus: 'abandoned', lastRunId: run._id, lastDurationMs: null, lastError: 'Abandoned' }, $inc: { consecutiveFailures: 1 } },
      );
      // The same, for a run "Run now" had already put on the job as its last.
      await CronJobModel.updateOne(
        { _id: run.jobId, lastRunId: run._id, lastStatus: { $in: ['queued', 'running'] } },
        { $set: { lastStatus: 'abandoned', lastDurationMs: null, lastError: 'Abandoned' }, $inc: { consecutiveFailures: 1 } },
      );
    } else {
      // Never started, so it says nothing about whether the job works.
      await CronJobModel.updateOne({ _id: run.jobId, lastRunId: run._id, lastStatus: 'queued' }, { $set: { lastStatus: 'abandoned', lastError: error } });
    }
    const job = await CronJobModel.findById(run.jobId, { group: 1 }).lean();
    await releaseLocks(run.jobId, job?.group, run._id);
  }
  return true;
}

/**
 * Marks runs that cannot still be going as abandoned: a job run whose job
 * no longer holds its lock (the worker running it died, or the lock ran
 * out), an ad-hoc run long past its timeout, and a "Run now" no worker has
 * picked up in fifteen minutes. Then frees any job or group lock that has
 * run out, so the panel stops showing the job as running.
 */
export async function sweepAbandoned(now = new Date()): Promise<number> {
  let abandoned = 0;
  const running = await CronRunModel.find({ status: 'running' }, { jobId: 1, scriptKey: 1, startedAt: 1 }).lean();
  for (const run of running) {
    let dead: boolean;
    if (run.jobId) {
      const job = await CronJobModel.findById(run.jobId, { runningRunId: 1, lockedUntil: 1 }).lean();
      dead = !job || job.runningRunId !== run._id || !job.lockedUntil || job.lockedUntil < now;
    } else {
      const timeoutMs = getScript(run.scriptKey)?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      dead = run.startedAt.getTime() + timeoutMs + ADHOC_GRACE_MS < now.getTime();
    }
    if (dead && (await abandonRun(run._id, 'The worker running this stopped before it finished.', now))) abandoned++;
  }

  const stale = await CronRunModel.find({ status: 'queued', startedAt: { $lt: new Date(now.getTime() - QUEUED_RUN_MAX_MS) } }, { _id: 1 }).lean();
  for (const run of stale) {
    if (await abandonRun(run._id, 'No worker picked it up', now)) abandoned++;
  }

  await CronJobModel.updateMany(
    { lockedUntil: { $ne: null, $lt: now } },
    { $set: { lockedUntil: null, lockedBy: null, runningRunId: null } },
  );
  await CronGroupLockModel.updateMany({ lockedUntil: { $ne: null, $lt: now } }, { $set: { lockedUntil: null, holder: null } });
  return abandoned;
}

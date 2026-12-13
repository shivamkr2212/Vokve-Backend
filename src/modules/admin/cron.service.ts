import { z } from 'zod';
import { ApiError, Errors } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import type { StaffPrincipal } from '../../middleware/context.js';
import {
  builtInScriptFor,
  DEFAULT_TIMEOUT_MS,
  defaultParams,
  getScript,
  paramsSchema,
  SCRIPTS,
  type ScriptDefinition,
} from '../../jobs/catalog.js';
import {
  ensureBuiltInJobs,
  instanceId,
  lockFree,
  nextRunAfter,
  nextRuns,
  runParams,
  scheduleProblem,
  scheduleText,
} from '../../jobs/engine.js';
import { CronJobModel, CronRunModel, RUN_STATUSES, RUN_TRIGGERS, type CronJobRow, type CronRunRow } from '../../jobs/models.js';
import { enqueueRun, QueueUnavailableError, syncSchedulerQuietly, workerStatus } from '../../jobs/queue.js';
import { AuditLogModel } from '../platform/models.js';
import { permissionLabel } from '../staff/permissions.js';

/**
 * The panel's Scheduled jobs page (spec: cron-jobs §5–6): the jobs and
 * their schedules, the script catalogue, and every run.
 *
 * Route permissions say who may look, run and edit. On top of those, a
 * script marked `danger` — it moves coins, deletes data, changes config or
 * indexes — needs `jobs.dangerous` to run, to be scheduled, or to have its
 * job changed or switched on. Checked here, against the script, because the
 * route cannot know which script a request is about. Pausing one never
 * needs it; deleting one does.
 *
 * Nothing runs in this process (spec: cron-bullmq): every write here is a
 * Mongo write followed by bringing that one job's BullMQ scheduler in line,
 * and "Run now" is a `queued` run row plus a job on the queue for the
 * worker to pick up.
 */

// ─── Shapes ────────────────────────────────────────────────────────────────

const iso = (value: Date | null | undefined) => (value ? new Date(value).toISOString() : null);

type LastRun = { id: string; status: string; startedAt: string | null; finishedAt: string | null; durationMs: number | null; error: string | null };

function toJob(row: CronJobRow, runs: Map<string, CronRunRow>, now: Date) {
  const script = getScript(row.scriptKey);
  const defaults = row.builtIn ? builtInScriptFor(row._id) : undefined;
  const run = row.lastRunId ? runs.get(row.lastRunId) : undefined;
  let lastRun: LastRun | null = null;
  if (run) {
    lastRun = { id: run._id, status: run.status, startedAt: iso(run.startedAt), finishedAt: iso(run.finishedAt), durationMs: run.durationMs ?? null, error: run.error ?? null };
  } else if (row.lastRunId) {
    // The run itself has aged out of `cron_runs`; the job still remembers it.
    const finished = row.lastRunAt && row.lastDurationMs != null ? new Date(row.lastRunAt.getTime() + row.lastDurationMs) : null;
    lastRun = { id: row.lastRunId, status: row.lastStatus ?? 'succeeded', startedAt: iso(row.lastRunAt), finishedAt: iso(finished), durationMs: row.lastDurationMs ?? null, error: row.lastError ?? null };
  }
  const running = Boolean(row.runningRunId && row.lockedUntil && row.lockedUntil > now);
  // Worked out here rather than read back: the stored one is only as fresh
  // as the last write or run, and a list that says "next run: an hour ago"
  // is wrong even when nothing else is.
  const nextRunAt = row.enabled && script ? nextRunAfter(row.schedule, row.timezone, now) : null;
  return {
    id: row._id,
    name: row.name,
    description: row.description ?? '',
    scriptKey: row.scriptKey,
    scriptLabel: script?.label ?? row.scriptKey,
    category: script?.category ?? 'System',
    danger: script?.danger ?? false,
    builtIn: Boolean(row.builtIn),
    scriptMissing: !script,
    group: row.group ?? null,
    order: row.order ?? 0,
    params: (row.params as Record<string, unknown> | null) ?? {},
    schedule: row.schedule,
    timezone: row.timezone,
    scheduleText: scheduleText(row.schedule),
    enabled: Boolean(row.enabled),
    nextRunAt: iso(nextRunAt),
    running,
    runningRunId: running ? (row.runningRunId ?? null) : null,
    lastRun,
    consecutiveFailures: row.consecutiveFailures ?? 0,
    skippedCount: row.skippedCount ?? 0,
    lastSkippedAt: iso(row.lastSkippedAt),
    defaults: defaults
      ? {
          schedule: defaults.builtIn.schedule,
          timezone: defaults.builtIn.timezone,
          params: defaultParams(defaults),
          scheduleText: scheduleText(defaults.builtIn.schedule),
        }
      : null,
    timeoutMs: script?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    createdBy: row.createdBy ?? null,
    updatedBy: row.updatedBy ?? null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}
export type JobView = ReturnType<typeof toJob>;

function toScript(script: ScriptDefinition) {
  return {
    key: script.key,
    label: script.label,
    description: script.description,
    category: script.category,
    danger: script.danger,
    params: script.params,
    timeoutMs: script.timeoutMs,
    allowCustomJobs: script.allowCustomJobs,
    builtInJobId: script.builtIn?.jobId ?? null,
  };
}

function toRun(row: CronRunRow, withLogs: boolean) {
  return {
    id: row._id,
    jobId: row.jobId ?? null,
    jobName: row.jobName ?? null,
    scriptKey: row.scriptKey,
    scriptLabel: getScript(row.scriptKey)?.label ?? row.scriptKey,
    trigger: row.trigger,
    actor: row.actor ?? null,
    params: (row.params as Record<string, unknown> | null) ?? {},
    status: row.status,
    startedAt: iso(row.startedAt),
    finishedAt: iso(row.finishedAt),
    durationMs: row.durationMs ?? null,
    result: row.result ?? null,
    error: row.error ?? null,
    ...(withLogs ? { logs: row.logs ?? [] } : {}),
    instanceId: row.instanceId,
  };
}

async function jobViews(rows: CronJobRow[]) {
  const ids = rows.map(row => row.lastRunId).filter((id): id is string => Boolean(id));
  const runs = ids.length
    ? await CronRunModel.find({ _id: { $in: ids } }, { logs: 0, result: 0, params: 0 }).lean<CronRunRow[]>()
    : [];
  const byId = new Map(runs.map(run => [run._id, run]));
  const now = new Date();
  return rows.map(row => toJob(row, byId, now));
}

async function jobView(row: CronJobRow) {
  return (await jobViews([row]))[0]!;
}

// ─── Checks ────────────────────────────────────────────────────────────────

/** Refuses a danger script to anyone without `jobs.dangerous`. Root and admins hold everything. */
export function assertMayTouch(staff: StaffPrincipal | undefined, script: ScriptDefinition | undefined): void {
  if (!script?.danger) return;
  if (staff && (staff.kind === 'root' || staff.permissions.has('jobs.dangerous'))) return;
  const ask = staff?.role === 'agent' ? 'your manager' : 'an admin';
  throw new ApiError(403, 'PERMISSION_DENIED', `You do not have permission to ${permissionLabel('jobs.dangerous')}. Ask ${ask} if you need it.`, {
    permission: 'jobs.dangerous',
    anyOf: ['jobs.dangerous'],
  });
}

function assertSchedule(schedule: string, timezone: string): void {
  const problem = scheduleProblem(schedule, timezone);
  if (problem) throw Errors.validation(problem);
}

/** The parameters, checked against the script's own descriptors; missing ones take their defaults. */
function parseParams(script: ScriptDefinition, params: unknown): Record<string, unknown> {
  const result = paramsSchema(script.params).safeParse(params ?? {});
  if (!result.success) {
    const details: Record<string, string> = {};
    for (const issue of result.error.issues) {
      const path = issue.path.length ? issue.path.join('.') : (issue as { keys?: string[] }).keys?.join(', ') ?? '_';
      details[`params.${path}`] = issue.code === 'unrecognized_keys' ? 'This script has no such parameter.' : issue.message;
    }
    throw Errors.validation(details);
  }
  return result.data as Record<string, unknown>;
}

async function loadJob(jobId: string): Promise<CronJobRow> {
  let row = await CronJobModel.findById(jobId).lean<CronJobRow>();
  if (!row && builtInScriptFor(jobId)) {
    await ensureBuiltInJobs();
    row = await CronJobModel.findById(jobId).lean<CronJobRow>();
  }
  if (!row) throw Errors.notFound('That job');
  return row;
}

function loadScript(scriptKey: string): ScriptDefinition {
  const script = getScript(scriptKey);
  if (!script) throw Errors.notFound('That script');
  return script;
}

const jobRunning = () => Errors.conflict('JOB_RUNNING', 'That job is running right now. Wait for it to finish.');
const queueUnavailable = () => new ApiError(503, 'QUEUE_UNAVAILABLE', 'The job queue is not reachable, so nothing was started.');

/** The fields worth keeping on the audit log, before and after. */
const auditable = (row: CronJobRow) => ({
  name: row.name,
  description: row.description,
  scriptKey: row.scriptKey,
  params: row.params,
  schedule: row.schedule,
  timezone: row.timezone,
  enabled: row.enabled,
});

// ─── Reading ───────────────────────────────────────────────────────────────

export async function listCron() {
  await ensureBuiltInJobs();
  const rows = await CronJobModel.find({}).lean<CronJobRow[]>();
  rows.sort(
    (a, b) =>
      Number(Boolean(b.builtIn)) - Number(Boolean(a.builtIn)) ||
      (a.group ?? '').localeCompare(b.group ?? '') ||
      (a.order ?? 0) - (b.order ?? 0) ||
      a.name.localeCompare(b.name),
  );
  const [jobs, worker] = await Promise.all([jobViews(rows), workerStatus()]);
  return { now: new Date().toISOString(), instanceId, jobs, scripts: SCRIPTS.map(toScript), worker };
}

export async function getJob(jobId: string) {
  const row = await loadJob(jobId);
  const runs = await CronRunModel.find({ jobId }, { logs: 0 }).sort({ startedAt: -1 }).limit(50).lean<CronRunRow[]>();
  const script = getScript(row.scriptKey);
  return { job: await jobView(row), script: script ? toScript(script) : null, runs: runs.map(run => toRun(run, false)) };
}

export const runsQuery = z.object({
  jobId: z.string().trim().max(100).optional(),
  scriptKey: z.string().trim().max(100).optional(),
  status: z.enum(RUN_STATUSES).optional(),
  trigger: z.enum(RUN_TRIGGERS).optional(),
  // The panel pages by offset up to 100 000 rows; at pageSize 1 that is page 100 001.
  page: z.coerce.number().int().min(1).max(100_001).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export type RunsQuery = z.infer<typeof runsQuery>;

export async function listRuns(query: RunsQuery) {
  const filter: Record<string, unknown> = {};
  for (const key of ['jobId', 'scriptKey', 'status', 'trigger'] as const) {
    if (query[key]) filter[key] = query[key];
  }
  const [rows, total] = await Promise.all([
    CronRunModel.find(filter, { logs: 0 })
      .sort({ startedAt: -1, _id: -1 })
      .skip((query.page - 1) * query.pageSize)
      .limit(query.pageSize)
      .lean<CronRunRow[]>(),
    CronRunModel.countDocuments(filter),
  ]);
  return { runs: rows.map(row => toRun(row, false)), total, page: query.page, pageSize: query.pageSize };
}

export async function getRun(runId: string) {
  const row = await CronRunModel.findById(runId).lean<CronRunRow>();
  if (!row) throw Errors.notFound('That run');
  return { run: toRun(row, true) };
}

export const previewBody = z
  .object({
    schedule: z.string().max(200),
    timezone: z.string().max(100),
  })
  .strict();

/** Whether a schedule reads, in words, and its next five times — 200 either way, for a form to draw as it is typed. */
export function previewSchedule(body: z.infer<typeof previewBody>) {
  const problem = scheduleProblem(body.schedule, body.timezone);
  if (problem) return { valid: false as const, error: problem.timezone ?? problem.schedule ?? "That isn't a schedule." };
  const next = nextRuns(body.schedule, body.timezone, new Date(), 5).map(date => date.toISOString());
  return { valid: true as const, scheduleText: scheduleText(body.schedule), next };
}

// ─── Writing ───────────────────────────────────────────────────────────────

const name = z.string().trim().min(1, 'Give the job a name.').max(80);
const description = z.string().trim().max(300);
const schedule = z.string().trim().min(1, 'Enter a schedule.').max(200);
const timezone = z.string().trim().min(1, 'Pick a time zone.').max(100);

export const createJobBody = z
  .object({
    name,
    description: description.optional(),
    scriptKey: z.string().trim().min(1).max(100),
    params: z.record(z.string(), z.unknown()).optional(),
    schedule,
    timezone,
    enabled: z.boolean().optional(),
  })
  .strict();
export type CreateJobBody = z.infer<typeof createJobBody>;

export const updateJobBody = z
  .object({
    name: name.optional(),
    description: description.optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    schedule: schedule.optional(),
    timezone: timezone.optional(),
    enabled: z.boolean().optional(),
  })
  .strict()
  .refine(body => Object.keys(body).length > 0, 'Change something');
export type UpdateJobBody = z.infer<typeof updateJobBody>;

export const runScriptBody = z.object({ params: z.record(z.string(), z.unknown()).optional() }).strict();

export async function createJob(staff: StaffPrincipal | undefined, actor: string, body: CreateJobBody) {
  const script = getScript(body.scriptKey);
  if (!script) throw Errors.validation({ scriptKey: 'There is no such script.' });
  if (!script.allowCustomJobs) {
    throw Errors.validation({ scriptKey: 'That script runs as a built-in job. Change the built-in job’s schedule instead.' });
  }
  assertMayTouch(staff, script);
  const params = parseParams(script, body.params);
  assertSchedule(body.schedule, body.timezone);

  const enabled = body.enabled ?? true;
  const row = await CronJobModel.create({
    _id: newId('job'),
    name: body.name,
    description: body.description ?? '',
    scriptKey: script.key,
    params,
    schedule: body.schedule,
    timezone: body.timezone,
    enabled,
    builtIn: false,
    group: null,
    order: 0,
    nextRunAt: enabled ? nextRunAfter(body.schedule, body.timezone, new Date()) : null,
    createdBy: actor,
    updatedBy: actor,
  });
  const created = row.toObject() as CronJobRow;
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'cron.job_created', subjectType: 'cron_job', subjectId: created._id,
    before: null, after: auditable(created),
  });
  await syncSchedulerQuietly(created._id);
  return { job: await jobView(created) };
}

/**
 * Changes a job. A new schedule or zone moves the next run to the next slot
 * from now; pausing clears it; switching back on works it out afresh. A
 * built-in keeps its name and description — they are the code's.
 */
export async function updateJob(staff: StaffPrincipal | undefined, actor: string, jobId: string, body: UpdateJobBody) {
  const before = await loadJob(jobId);
  if (before.builtIn && (body.name !== undefined || body.description !== undefined)) {
    throw new ApiError(400, 'BUILT_IN_JOB', 'A built-in job keeps its name and description.', {
      ...(body.name !== undefined ? { name: 'A built-in job keeps its name.' } : {}),
      ...(body.description !== undefined ? { description: 'A built-in job keeps its description.' } : {}),
    });
  }
  const script = getScript(before.scriptKey);
  // Stopping must always be easy: pausing, renaming or rewording a danger
  // job is plain `jobs.edit`. What makes it do something — switching it on,
  // or changing when or how it runs — also needs `jobs.dangerous`.
  const arming =
    (body.enabled === true && !before.enabled) ||
    body.schedule !== undefined ||
    body.timezone !== undefined ||
    body.params !== undefined;
  if (arming) assertMayTouch(staff, script);

  const set: Record<string, unknown> = { updatedBy: actor };
  if (body.name !== undefined) set.name = body.name;
  if (body.description !== undefined) set.description = body.description;
  if (body.params !== undefined) {
    if (!script) throw Errors.validation({ params: 'This job’s script is not in this version of the server.' });
    set.params = parseParams(script, body.params);
  }

  const nextSchedule = body.schedule ?? before.schedule;
  const nextZone = body.timezone ?? before.timezone;
  const enabled = body.enabled ?? Boolean(before.enabled);
  const rescheduled = nextSchedule !== before.schedule || nextZone !== before.timezone;
  if (body.schedule !== undefined || body.timezone !== undefined) {
    assertSchedule(nextSchedule, nextZone);
    set.schedule = nextSchedule;
    set.timezone = nextZone;
  }
  if (body.enabled !== undefined) set.enabled = enabled;
  if (enabled && !before.enabled && !script) {
    throw Errors.validation({ enabled: 'This job’s script is not in this version of the server, so it cannot be switched on.' });
  }
  if (!enabled) set.nextRunAt = null;
  else if (rescheduled || !before.enabled || !before.nextRunAt) set.nextRunAt = script ? nextRunAfter(nextSchedule, nextZone, new Date()) : null;

  const after = await CronJobModel.findOneAndUpdate({ _id: jobId }, { $set: set }, { new: true }).lean<CronJobRow>();
  if (!after) throw Errors.notFound('That job');
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'cron.job_updated', subjectType: 'cron_job', subjectId: jobId,
    before: auditable(before), after: auditable(after),
  });
  await syncSchedulerQuietly(jobId);
  return { job: await jobView(after) };
}

/** A built-in, back to the code's schedule, zone and parameters, and switched on. */
export async function resetJob(staff: StaffPrincipal | undefined, actor: string, jobId: string) {
  const before = await loadJob(jobId);
  const script = before.builtIn ? builtInScriptFor(jobId) : undefined;
  if (!script) throw new ApiError(400, 'NOT_BUILT_IN', 'Only a built-in job can be reset to its default.');
  assertMayTouch(staff, script);

  const { schedule: defaultSchedule, timezone: defaultZone } = script.builtIn;
  const after = await CronJobModel.findOneAndUpdate(
    { _id: jobId },
    {
      $set: {
        schedule: defaultSchedule,
        timezone: defaultZone,
        params: defaultParams(script),
        enabled: true,
        nextRunAt: nextRunAfter(defaultSchedule, defaultZone, new Date()),
        updatedBy: actor,
      },
    },
    { new: true },
  ).lean<CronJobRow>();
  if (!after) throw Errors.notFound('That job');
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'cron.job_reset', subjectType: 'cron_job', subjectId: jobId,
    before: auditable(before), after: auditable(after),
  });
  await syncSchedulerQuietly(jobId);
  return { job: await jobView(after) };
}

/**
 * A custom job, gone. Its runs stay in the history until they age out.
 * Deleting a danger job needs `jobs.dangerous`: unlike a pause, it cannot
 * be undone from the panel, and it throws away the parameters somebody
 * with that permission chose.
 */
export async function deleteJob(staff: StaffPrincipal | undefined, actor: string, jobId: string) {
  const before = await loadJob(jobId);
  if (before.builtIn) throw new ApiError(400, 'BUILT_IN_JOB', 'A built-in job cannot be deleted. Pause it instead.');
  assertMayTouch(staff, getScript(before.scriptKey));
  // A "Run now" still waiting for the worker counts as running: deleting
  // under it would leave it to start on a job that no longer exists.
  if (await CronRunModel.exists({ jobId, status: 'queued' })) throw jobRunning();
  const deleted = await CronJobModel.deleteOne({ _id: jobId, ...lockFree(new Date()) });
  if (deleted.deletedCount === 0) {
    if (await CronJobModel.exists({ _id: jobId })) throw jobRunning();
    throw Errors.notFound('That job');
  }
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'cron.job_deleted', subjectType: 'cron_job', subjectId: jobId,
    before: auditable(before), after: null,
  });
  await syncSchedulerQuietly(jobId);
  return { deleted: true };
}

function isDuplicate(err: unknown): boolean {
  return (err as { code?: number }).code === 11000;
}

/**
 * "Run now" on a job: a `queued` run for the worker, answered at once.
 *
 * Refused while the job is running or already has a run waiting. The
 * lock is read here, but the "one waiting run per job" is a unique index
 * on the run rows, so two clicks at the same moment cannot both get in.
 * If the queue cannot be reached, the run row is taken back out and the
 * job's last run put back as it was, so nothing says a run is coming.
 */
export async function runJobNow(staff: StaffPrincipal | undefined, actor: string, jobId: string) {
  const job = await loadJob(jobId);
  const script = getScript(job.scriptKey);
  if (!script) throw Errors.conflict('SCRIPT_MISSING', 'This job’s script is not in this version of the server.');
  assertMayTouch(staff, script);
  const now = new Date();
  if (job.runningRunId && job.lockedUntil && job.lockedUntil > now) throw jobRunning();

  const runId = newId('run');
  let row: CronRunRow;
  try {
    const created = await CronRunModel.create({
      _id: runId,
      jobId,
      jobName: job.name,
      scriptKey: script.key,
      trigger: 'manual',
      actor,
      params: runParams(job, script),
      status: 'queued',
      startedAt: now,
      instanceId,
    });
    row = created.toObject() as CronRunRow;
  } catch (err) {
    if (isDuplicate(err)) throw jobRunning();
    throw err;
  }
  // Shown on the job straight away, so the panel's list says "queued" and
  // keeps "Run now" off until the run ends. Put on before the queue is told,
  // so a worker that finishes first is not then overwritten with "queued".
  await CronJobModel.updateOne({ _id: jobId }, { $set: { lastRunId: runId, lastStatus: 'queued', lastRunAt: now } });
  try {
    await enqueueRun({ jobId, runId, trigger: 'manual', actor }, script.key);
  } catch (err) {
    if (!(err instanceof QueueUnavailableError)) throw err;
    await CronRunModel.deleteOne({ _id: runId, status: 'queued' });
    await CronJobModel.updateOne(
      { _id: jobId, lastRunId: runId },
      { $set: { lastRunId: job.lastRunId ?? null, lastStatus: job.lastStatus ?? null, lastRunAt: job.lastRunAt ?? null } },
    );
    throw queueUnavailable();
  }
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'cron.job_run', subjectType: 'cron_job', subjectId: jobId,
    before: null, after: { runId, scriptKey: script.key },
  });
  return { run: toRun(row, false) };
}

/** A catalogue script, now, with no job behind it: a `queued` run for the worker. */
export async function runScriptNow(staff: StaffPrincipal | undefined, actor: string, scriptKey: string, body: z.infer<typeof runScriptBody>) {
  const script = loadScript(scriptKey);
  assertMayTouch(staff, script);
  // A built-in's script runs under its job's lock, never beside it: an
  // ad-hoc coin-expiry at the same moment as the scheduled one would sweep
  // the same wallets twice over. Its params are the job's.
  if (script.builtIn) return runJobNow(staff, actor, script.builtIn.jobId);
  const params = parseParams(script, body.params);
  const created = await CronRunModel.create({
    _id: newId('run'),
    jobId: null,
    jobName: null,
    scriptKey: script.key,
    trigger: 'manual',
    actor,
    params,
    status: 'queued',
    startedAt: new Date(),
    instanceId,
  });
  const run = created.toObject() as CronRunRow;
  try {
    await enqueueRun({ jobId: null, runId: run._id, trigger: 'manual', actor }, script.key);
  } catch (err) {
    if (!(err instanceof QueueUnavailableError)) throw err;
    await CronRunModel.deleteOne({ _id: run._id, status: 'queued' });
    throw queueUnavailable();
  }
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'cron.script_run', subjectType: 'cron_run', subjectId: run._id,
    before: null, after: { scriptKey, params },
  });
  return { run: toRun(run, false) };
}

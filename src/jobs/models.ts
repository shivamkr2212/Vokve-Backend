import { Schema, model, type InferSchemaType } from 'mongoose';

/**
 * The scheduled jobs and what they did (spec: cron-jobs §3).
 *
 * A job is a catalogue script on a schedule. The built-in ones are seeded
 * from the catalogue under their own ids; the panel can reschedule, pause
 * or reset them, never rename them. Custom jobs are whatever an admin
 * scheduled from the scripts the catalogue lets them.
 *
 * BullMQ decides *when* (spec: cron-bullmq); these rows decide *what*, and
 * the lock still lives here rather than in Redis. The worker claims a job
 * with one conditional update on this row, so a slot delivered twice, or a
 * slot that comes round while the last run is still going, cannot start a
 * second copy, and a lock left by a crashed worker simply expires
 * (`lockedUntil`) instead of needing somebody to delete it.
 */
const cronJobSchema = new Schema(
  {
    _id: { type: String, required: true }, // built-ins use their jobId; custom use newId('job')
    name: { type: String, required: true },
    description: { type: String, default: '' },
    scriptKey: { type: String, required: true },
    params: { type: Schema.Types.Mixed, default: {} },
    /** Five-field cron, read in `timezone`. */
    schedule: { type: String, required: true },
    timezone: { type: String, required: true },
    enabled: { type: Boolean, default: true },
    builtIn: { type: Boolean, default: false },
    /** Jobs in one group run one after another, in `order`; null is a lane of its own. */
    group: { type: String, default: null },
    order: { type: Number, default: 0 },
    /**
     * Null while paused, or while the script it names is not in this build.
     * Worked out from the schedule for the panel's list; BullMQ keeps its own.
     */
    nextRunAt: { type: Date, default: null },
    /**
     * The scheduled slot this job last took (or skipped). A slot is handled
     * once: a delivery of one it has already seen is a duplicate, not a run.
     */
    lastSlotAt: { type: Date, default: null },
    lockedUntil: { type: Date, default: null },
    lockedBy: { type: String, default: null },
    runningRunId: { type: String, default: null },
    lastRunAt: { type: Date, default: null },
    lastStatus: { type: String, default: null },
    lastRunId: { type: String, default: null },
    lastDurationMs: { type: Number, default: null },
    lastError: { type: String, default: null },
    consecutiveFailures: { type: Number, default: 0 },
    skippedCount: { type: Number, default: 0 },
    lastSkippedAt: { type: Date, default: null },
    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  { timestamps: true, collection: 'cron_jobs', versionKey: false, minimize: false },
);
cronJobSchema.index({ enabled: 1, nextRunAt: 1 });
export const CronJobModel = model('CronJob', cronJobSchema);
export type CronJobRow = InferSchemaType<typeof cronJobSchema> & { _id: string; createdAt: Date; updatedAt: Date };

export const RUN_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'timed_out', 'abandoned', 'skipped'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const RUN_TRIGGERS = ['schedule', 'manual'] as const;
export type RunTrigger = (typeof RUN_TRIGGERS)[number];

/** How long a run is kept. Long enough to see last month's nightly sweeps, short enough not to matter. */
const RUN_RETENTION_SECONDS = 30 * 24 * 60 * 60;

const cronRunSchema = new Schema(
  {
    _id: { type: String, required: true },
    /** Null for a script run from the catalogue with no job behind it. */
    jobId: { type: String, default: null },
    jobName: { type: String, default: null },
    scriptKey: { type: String, required: true },
    trigger: { type: String, enum: RUN_TRIGGERS, required: true },
    actor: { type: String, default: null },
    params: { type: Schema.Types.Mixed, default: {} },
    status: { type: String, enum: RUN_STATUSES, required: true },
    startedAt: { type: Date, required: true },
    finishedAt: { type: Date, default: null },
    durationMs: { type: Number, default: null },
    result: { type: Schema.Types.Mixed, default: null },
    error: { type: String, default: null },
    logs: { type: [String], default: [] },
    instanceId: { type: String, required: true },
    /** The BullMQ job carrying it, so a job that stalls can find its run. */
    bullJobId: { type: String, default: null },
  },
  { collection: 'cron_runs', versionKey: false, minimize: false },
);
cronRunSchema.index({ jobId: 1, startedAt: -1 });
// One index for both the newest-first list and the expiry.
cronRunSchema.index({ startedAt: -1 }, { expireAfterSeconds: RUN_RETENTION_SECONDS });
// The tick looks for runs still marked running every minute; the reminder
// job alone writes a run a minute, so that look has to be an index read.
cronRunSchema.index({ status: 1 }, { partialFilterExpression: { status: 'running' } });
cronRunSchema.index({ status: 1, startedAt: 1 }, { name: 'queued_runs', partialFilterExpression: { status: 'queued' } });
// One waiting "Run now" per job: two clicks at once cannot both queue one.
cronRunSchema.index(
  { jobId: 1 },
  { name: 'one_queued_per_job', unique: true, partialFilterExpression: { status: 'queued', jobId: { $type: 'string' } } },
);
cronRunSchema.index({ bullJobId: 1 }, { partialFilterExpression: { bullJobId: { $type: 'string' } } });
export const CronRunModel = model('CronRun', cronRunSchema);
export type CronRunRow = InferSchemaType<typeof cronRunSchema> & { _id: string };

/**
 * One row per job group while one of its jobs runs (spec: cron-bullmq §3).
 *
 * BullMQ hands jobs to any free worker slot, so the nightly "warn, then
 * expire, then purge" would otherwise run side by side. The group's jobs
 * take this row in turn with a conditional update; a holder that died is
 * outlived by `lockedUntil`.
 */
const cronGroupLockSchema = new Schema(
  {
    _id: { type: String, required: true }, // the group
    lockedUntil: { type: Date, default: null },
    /** The run holding it. */
    holder: { type: String, default: null },
  },
  { collection: 'cron_group_locks', versionKey: false },
);
export const CronGroupLockModel = model('CronGroupLock', cronGroupLockSchema);

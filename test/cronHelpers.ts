import request from 'supertest';
import { expect } from 'vitest';
import { getKV } from '../src/db/redis.js';
import { CronJobModel, CronRunModel } from '../src/jobs/models.js';
import { CRON_QUEUE, cronPrefix, getCronQueue } from '../src/jobs/queue.js';
import { processCronJob, type ProcessOutcome } from '../src/jobs/worker.js';
import { totpAt, totpCounter } from '../src/lib/totp.js';
import { app } from './helpers.js';

/** Shared by the scheduled-jobs test files (cron, cronEdge, cronWorker). */

export const ROOT = { 'x-admin-key': 'test-admin-key-test-admin-key' };
export const IP = '::ffff:127.0.0.1';
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A promise a test resolves by hand: a script that runs until it is told to stop. */
export function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => (open = resolve));
  return { open, opened };
}

export async function until(check: () => Promise<boolean> | boolean, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('condition never held');
    await sleep(10);
  }
}

export const findRun = (runId: string) => CronRunModel.findById(runId).lean();

/** Waits for a run to end: anything but queued or running. */
export async function waitForRun(runId: string, timeoutMs = 8000) {
  let run: Awaited<ReturnType<typeof findRun>> = null;
  await until(async () => {
    run = await findRun(runId);
    return Boolean(run && run.status !== 'running' && run.status !== 'queued');
  }, timeoutMs);
  return run!;
}

/** The run row is written before the job's lock is let go; this waits for both. */
export async function waitForRunAndJob(runId: string, jobId: string) {
  const run = await waitForRun(runId);
  await until(async () => (await CronJobModel.findById(jobId).lean())?.runningRunId === null);
  return run;
}

/** What BullMQ hands the worker for a scheduler's slot, made by hand. */
export function slotJob(jobId: string, slot: Date | number) {
  const millis = typeof slot === 'number' ? slot : slot.getTime();
  return { id: `repeat:${jobId}:${millis}`, data: { jobId, trigger: 'schedule' as const }, opts: { prevMillis: millis } };
}

/** One scheduled slot of one job, through the worker's processor. */
export function tick(jobId: string, slot: Date | number): Promise<ProcessOutcome> {
  return processCronJob(slotJob(jobId, slot));
}

/**
 * Empties this file's queue between tests: no scheduler left to fire and
 * no "Run now" left waiting for a later test's worker.
 */
export async function emptyQueue() {
  const q = getCronQueue();
  if (!q) return;
  for (const scheduler of await q.getJobSchedulers(0, -1)) await q.removeJobScheduler(scheduler.key);
  await q.drain(true);
  await q.clean(0, 10_000, 'completed');
  await q.clean(0, 10_000, 'failed');
  // A stopped worker's stall check blocks every other worker's for its
  // interval (30s by default); the next test's workers should not wait on it.
  await (await q.client).del(`${cronPrefix()}:${CRON_QUEUE}:stalled-check`);
}

export async function schedulerFor(jobId: string) {
  return getCronQueue()!.getJobScheduler(jobId);
}

// ─── Staff ─────────────────────────────────────────────────────────────────

export const as = (token: string) => ({ 'x-staff-session': token });
let staffCounter = 0;

export async function clearThrottles() {
  for (const key of ['rl:staff-login-ip-burst', 'rl:staff-login-ip', 'admin-auth-lock', 'rl:admin-auth-fail']) await getKV().del(`${key}:${IP}`);
}

/** A person made by `by` and walked through first sign-in, as staff.test.ts does it. Returns their session. */
export async function staff(by: Record<string, string>, role: 'admin' | 'manager' | 'agent', permissions: string[] = []): Promise<string> {
  await clearThrottles();
  const email = `cron-${role}-${++staffCounter}-${Date.now()}@staff.vokve.test`;
  const created = await request(app).post('/v1/admin/staff').set(by).send({ name: `${role} ${staffCounter}`, email, role, ...(role === 'admin' ? {} : { permissions }) });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const first = await request(app).post('/v1/admin/staff/login').send({ email, password: created.body.temporaryPassword });
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  const token = first.body.token as string;
  await request(app).post('/v1/admin/staff/me/password').set(as(token)).send({ currentPassword: created.body.temporaryPassword, newPassword: 'a-new-password-42' });
  const setup = await request(app).post('/v1/admin/staff/me/totp/setup').set(as(token));
  const confirmed = await request(app).post('/v1/admin/staff/me/totp/confirm').set(as(token)).send({ code: totpAt(setup.body.secret, totpCounter()) });
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
  return token;
}

export function deniedFor(res: request.Response, permission: string) {
  expect(res.status, JSON.stringify(res.body)).toBe(403);
  expect(res.body.error).toMatchObject({ code: 'PERMISSION_DENIED', details: { permission } });
}

import { validate } from '../../middleware/validate.js';
import { guardedRouter } from '../staff/guard.js';
import {
  createJob,
  createJobBody,
  deleteJob,
  getJob,
  getRun,
  listCron,
  listRuns,
  previewBody,
  previewSchedule,
  resetJob,
  runJobNow,
  runScriptBody,
  runScriptNow,
  runsQuery,
  updateJob,
  updateJobBody,
  type RunsQuery,
} from './cron.service.js';

/**
 * Scheduled jobs and the script catalogue (spec: cron-jobs §6). Looking is
 * `jobs.view`, "Run now" is `jobs.run`, changing a schedule is `jobs.edit`;
 * a script that moves coins or deletes data also needs `jobs.dangerous`,
 * which the service checks against the script itself.
 */
export const adminCronRouter = guardedRouter();

adminCronRouter.get('/admin/cron', async (_req, res) => {
  res.json(await listCron());
});

adminCronRouter.get('/admin/cron/jobs/:jobId', async (req, res) => {
  res.json(await getJob(String(req.params.jobId)));
});

adminCronRouter.post('/admin/cron/jobs', validate('body', createJobBody), async (req, res) => {
  res.status(201).json(await createJob(req.ctx.staff, req.ctx.adminActor!, req.body));
});

adminCronRouter.put('/admin/cron/jobs/:jobId', validate('body', updateJobBody), async (req, res) => {
  res.json(await updateJob(req.ctx.staff, req.ctx.adminActor!, String(req.params.jobId), req.body));
});

adminCronRouter.post('/admin/cron/jobs/:jobId/reset', async (req, res) => {
  res.json(await resetJob(req.ctx.staff, req.ctx.adminActor!, String(req.params.jobId)));
});

adminCronRouter.delete('/admin/cron/jobs/:jobId', async (req, res) => {
  res.json(await deleteJob(req.ctx.staff, req.ctx.adminActor!, String(req.params.jobId)));
});

/** 202: the run is recorded as queued for the worker; the panel polls the run for how it ends. */
adminCronRouter.post('/admin/cron/jobs/:jobId/run', async (req, res) => {
  res.status(202).json(await runJobNow(req.ctx.staff, req.ctx.adminActor!, String(req.params.jobId)));
});

adminCronRouter.post('/admin/cron/scripts/:scriptKey/run', validate('body', runScriptBody), async (req, res) => {
  res.status(202).json(await runScriptNow(req.ctx.staff, req.ctx.adminActor!, String(req.params.scriptKey), req.body));
});

adminCronRouter.get('/admin/cron/runs', validate('query', runsQuery), async (req, res) => {
  res.json(await listRuns(req.query as unknown as RunsQuery));
});

adminCronRouter.get('/admin/cron/runs/:runId', async (req, res) => {
  res.json(await getRun(String(req.params.runId)));
});

adminCronRouter.post('/admin/cron/preview', validate('body', previewBody), async (req, res) => {
  res.json(previewSchedule(req.body));
});

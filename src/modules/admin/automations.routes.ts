import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { guardedRouter } from '../staff/guard.js';
import {
  automationBody,
  automationKeyOf,
  automationSettingsBody,
  campaignBody,
  createCampaign,
  deleteCampaign,
  listAutomations,
  previewBody,
  resetAutomation,
  tryAutomation,
  updateAutomation,
  updateAutomationSettings,
  updateCampaign,
} from './automations.service.js';
import { audienceBody, getCampaign, interests, listCampaigns, previewAudience, testBody, testCampaign } from './campaigns.service.js';

/**
 * The automated messages and the scheduled ones (RULES M11). Reading is
 * `notifications.view`; changing anything that sends on its own is
 * `notifications.automate`, a permission of its own because a wrong hour
 * here messages the whole base every day until somebody notices.
 */
export const adminAutomationsRouter = guardedRouter();

adminAutomationsRouter.get('/admin/automations', async (_req, res) => {
  res.json(await listAutomations());
});

// Before `/:key`, so "settings" is never read as an automation's name.
adminAutomationsRouter.put('/admin/automations/settings', validate('body', automationSettingsBody), async (req, res) => {
  res.json(await updateAutomationSettings(req.ctx.adminActor!, req.body));
});

adminAutomationsRouter.put('/admin/automations/:key', validate('body', automationBody), async (req, res) => {
  res.json(await updateAutomation(req.ctx.adminActor!, automationKeyOf(String(req.params.key)), req.body));
});

adminAutomationsRouter.delete('/admin/automations/:key', async (req, res) => {
  res.json(await resetAutomation(req.ctx.adminActor!, automationKeyOf(String(req.params.key))));
});

/** What it would say to one member now, from their own figures — and, with `send`, sends them that. */
adminAutomationsRouter.post('/admin/automations/:key/preview', validate('body', previewBody), async (req, res) => {
  res.json(await tryAutomation(req.ctx.adminActor!, automationKeyOf(String(req.params.key)), req.body));
});

// ─── Campaigns (RULES M13) ──────────────────────────────────────────────────

/** Every campaign, with what the builder offers: areas, coupons, placements, links. */
adminAutomationsRouter.get('/admin/campaigns', async (_req, res) => {
  res.json(await listCampaigns());
});

/** Who a segment is — how many, each channel's reach, a few names — before anything is saved. */
adminAutomationsRouter.post('/admin/campaigns/audience', validate('body', audienceBody), async (req, res) => {
  res.json(await previewAudience(req.body));
});

const resultsQuery = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) });

/** One campaign and what it did: reached, read, opened, tapped, ordered, coupon used. */
adminAutomationsRouter.get('/admin/campaigns/:id', validate('query', resultsQuery), async (req, res) => {
  const { days } = req.query as unknown as z.infer<typeof resultsQuery>;
  res.json(await getCampaign(String(req.params.id), days));
});

/** The campaign, now, to one member on every channel it uses — a test, kept out of the results. */
adminAutomationsRouter.post('/admin/campaigns/:id/test', validate('body', testBody), async (req, res) => {
  res.json(await testCampaign(req.ctx.adminActor!, String(req.params.id), req.body));
});

const interestsQuery = z.object({ days: z.coerce.number().int().min(1).max(90).default(14) });

/** Where members spend their time, per area of the app — the audiences a campaign is written for. */
adminAutomationsRouter.get('/admin/activity/areas', validate('query', interestsQuery), async (req, res) => {
  const { days } = req.query as unknown as z.infer<typeof interestsQuery>;
  res.json(await interests(days));
});

adminAutomationsRouter.post('/admin/campaigns', validate('body', campaignBody), async (req, res) => {
  res.status(201).json(await createCampaign(req.ctx.adminActor!, req.body));
});

adminAutomationsRouter.put('/admin/campaigns/:id', validate('body', campaignBody), async (req, res) => {
  res.json(await updateCampaign(req.ctx.adminActor!, String(req.params.id), req.body));
});

const deleteBody = z.object({ note: z.string().trim().max(300).optional() }).strict();

adminAutomationsRouter.delete('/admin/campaigns/:id', validate('body', deleteBody), async (req, res) => {
  res.json(await deleteCampaign(req.ctx.adminActor!, String(req.params.id), req.body.note));
});

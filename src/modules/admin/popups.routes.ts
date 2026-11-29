import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { guardedRouter } from '../staff/guard.js';
import {
  createPopup,
  deletePopup,
  duplicatePopup,
  explainPopup,
  getPopup,
  listPopups,
  orderPopups,
  popupBody,
  popupExplainQuery,
  popupOrderBody,
  popupResultsQuery,
  popupSettingsBody,
  popupSwitchBody,
  popupTestBody,
  switchPopup,
  testPopup,
  updatePopup,
  updatePopupSettings,
} from './popups.service.js';

/**
 * The app-open pop-ups (RULES M14). Reading is `popups.view`; anything that
 * changes what members see when the app opens is `popups.edit`.
 */
export const adminPopupsRouter = guardedRouter();

/** Every pop-up in the order they show, the rules over them, and what shows on an open right now. */
adminPopupsRouter.get('/admin/popups', async (_req, res) => {
  res.json(await listPopups());
});

// Before `/:id`, so "settings" and "order" are never read as a pop-up's id.
adminPopupsRouter.put('/admin/popups/settings', validate('body', popupSettingsBody), async (req, res) => {
  res.json(await updatePopupSettings(req.ctx.adminActor!, req.body));
});

adminPopupsRouter.put('/admin/popups/order', validate('body', popupOrderBody), async (req, res) => {
  res.json(await orderPopups(req.ctx.adminActor!, req.body.ids));
});

adminPopupsRouter.post('/admin/popups', validate('body', popupBody), async (req, res) => {
  res.status(201).json(await createPopup(req.ctx.adminActor!, req.body));
});

/** One pop-up and what it did: views, members, taps, closes, and what a tap led to. */
adminPopupsRouter.get('/admin/popups/:id', validate('query', popupResultsQuery), async (req, res) => {
  const { days } = req.query as unknown as z.infer<typeof popupResultsQuery>;
  res.json(await getPopup(String(req.params.id), days));
});

adminPopupsRouter.put('/admin/popups/:id', validate('body', popupBody), async (req, res) => {
  res.json(await updatePopup(req.ctx.adminActor!, String(req.params.id), req.body));
});

adminPopupsRouter.put('/admin/popups/:id/switch', validate('body', popupSwitchBody), async (req, res) => {
  res.json(await switchPopup(req.ctx.adminActor!, String(req.params.id), req.body.enabled, req.body.note));
});

adminPopupsRouter.post('/admin/popups/:id/duplicate', async (req, res) => {
  res.status(201).json(await duplicatePopup(req.ctx.adminActor!, String(req.params.id)));
});

/** On one member's next app open, for an hour, past every rule — and out of the figures. */
adminPopupsRouter.post('/admin/popups/:id/test', validate('body', popupTestBody), async (req, res) => {
  res.json(await testPopup(req.ctx.adminActor!, String(req.params.id), req.body.identifier));
});

/** Would this member see it now, and if not, which rule stops it. */
adminPopupsRouter.get('/admin/popups/:id/explain', validate('query', popupExplainQuery), async (req, res) => {
  const { identifier } = req.query as unknown as z.infer<typeof popupExplainQuery>;
  res.json(await explainPopup(String(req.params.id), identifier));
});

const deleteBody = z.object({ note: z.string().trim().max(300).optional() }).strict();

adminPopupsRouter.delete('/admin/popups/:id', validate('body', deleteBody), async (req, res) => {
  res.json(await deletePopup(req.ctx.adminActor!, String(req.params.id), req.body.note));
});

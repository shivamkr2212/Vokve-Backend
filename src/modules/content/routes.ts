import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth.js';
import { requireDevice } from '../../middleware/device.js';
import { Errors } from '../../lib/errors.js';
import { CONTENT_TOPICS } from './models.js';
import { referralCards, tipOfTheDay } from './service.js';
import { homeLayout } from './home.service.js';
import { markBanner, memberBanners } from '../notifications/campaigns.service.js';
import { rateLimit } from '../../middleware/rateLimit.js';
import { markPopup, memberPopups } from './popups.service.js';
import { POPUP_TRIGGERS } from './popups.shared.js';

export const contentRouter = Router();
contentRouter.use('/content', requireAuth, requireDevice);

const topic = z.enum(CONTENT_TOPICS);

/** The day's tip — or, for `motivation`, the day's line (BACKEND §6.15). */
contentRouter.get('/content/tips/:topic', async (req, res) => {
  const parsed = topic.safeParse(req.params.topic);
  if (!parsed.success) throw Errors.notFound('That topic');
  res.json(await tipOfTheDay(parsed.data, req.ctx.timezone));
});

/**
 * Every screen's invite card at once (BACKEND §6.15). One request, because
 * ten screens asking separately for a thing that changes once a day is ten
 * round trips to say the same thing.
 */
contentRouter.get('/content/referral-cards', async (req, res) => {
  res.json(await referralCards(req.ctx.timezone));
});

/**
 * Home's blocks, top to bottom (RULES P23): which are switched on, in what
 * order, and the heading over the ones that have one — the panel's App home
 * page, read live. The same for every member; what fills each block (the
 * products, the food, the challenges) is that block's own read.
 */
contentRouter.get('/content/home', async (_req, res) => {
  res.json(await homeLayout());
});

/**
 * This member's campaign banners (RULES M13): the newest live one for each
 * place that carries one (home, shop, nutrition), words already filled in.
 * Empty is the usual answer, and draws nothing.
 */
contentRouter.get('/content/campaign-banners', async (req, res) => {
  res.json(await memberBanners(req.ctx.userId!));
});

const bannerAction = z.enum(['tap', 'dismiss']);

/** The member tapped a banner's button, or closed it — closed, it does not come back. */
contentRouter.post('/content/campaign-banners/:id/:action', async (req, res) => {
  const action = bannerAction.safeParse(req.params.action);
  if (!action.success) throw Errors.notFound('That');
  res.json(await markBanner(req.ctx.userId!, String(req.params.id).slice(0, 80), action.data === 'tap' ? 'tapped' : 'dismissed'));
});

const popupQuery = z.object({ trigger: z.enum(POPUP_TRIGGERS).catch('launch') });

/**
 * What to show as the app opens (RULES M14): the app-open pop-ups this member
 * is due, already chosen, ordered and worded — usually none. `trigger` is
 * `launch` for a cold start and `resume` for a return from the background.
 */
contentRouter.get(
  '/content/popups',
  rateLimit({ name: 'popups-read-user', max: 120, windowSeconds: 3600, by: 'user' }),
  async (req, res) => {
    const { trigger } = popupQuery.parse(req.query);
    res.set('Cache-Control', 'no-store').json(
      await memberPopups({ userId: req.ctx.userId!, platform: req.ctx.platform, appVersion: req.ctx.appVersion }, trigger),
    );
  },
);

const popupAction = z.enum(['view', 'tap', 'close', 'never']);

/** It was put on screen, tapped, closed, or turned down for good. */
contentRouter.post(
  '/content/popups/:id/:action',
  rateLimit({ name: 'popups-mark-user', max: 300, windowSeconds: 3600, by: 'user' }),
  async (req, res) => {
    const action = popupAction.safeParse(req.params.action);
    if (!action.success) throw Errors.notFound('That');
    res.json(await markPopup(req.ctx.userId!, String(req.params.id).slice(0, 80), action.data));
  },
);

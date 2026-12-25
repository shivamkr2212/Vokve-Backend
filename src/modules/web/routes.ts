import { Router, type Request } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { getConfig } from '../../config/remote.js';
import { ApiError, Errors } from '../../lib/errors.js';
import { Memo } from '../../lib/memo.js';
import { requireSiteKey, visitorUserAgent } from '../../lib/siteKey.js';
import { requireAuth } from '../../middleware/auth.js';
import { rateLimit } from '../../middleware/rateLimit.js';
import { validate } from '../../middleware/validate.js';
import { itemForApp } from '../commerce/service.js';
import {
  appleBody, facebookBody, refreshBody, refreshSession, signIn, signInBody, signInWithApple, signInWithFacebook, signInWithGoogle,
  verifyOtp, verifyOtpBody,
} from '../identity/auth.service.js';
import { findLiveChallenge } from '../identity/otp.service.js';
import { endWebSession, isWebSessionId, listWebSessions, removeWebSession } from './sessions.service.js';

/**
 * The website's member area (RULES WB1–WB4, D-151).
 *
 * Signing in here is the app's sign-in — the same password, code, Google,
 * Apple and Facebook checks, through the same services — with two
 * differences. The session it opens is a website session (its own row, a
 * token that only reaches the routes in `access.ts`), and nothing here makes
 * an account: an identity with no account answers `IDENTITY_NOT_LINKED`
 * and the website sends the visitor to the app, where accounts are made.
 *
 * Every route that opens or keeps a session is behind the site key: only the
 * website's own server can mint one, and the browser never holds a token —
 * the website keeps them in its own sealed cookie.
 */
export const webRouter = Router();

const webMeta = (req: Request, sessionId?: string | null) => ({
  ip: req.ip,
  channel: 'web' as const,
  web: { userAgent: visitorUserAgent(req), sessionId: sessionId ?? null },
});

/** The website's sign-in is open (⚙ `web.enabled`). Reads and sign-out never ask. */
async function assertOpen(): Promise<void> {
  const config = await getConfig();
  if (!config.web.enabled) throw new ApiError(503, 'WEB_SIGN_IN_CLOSED', 'Signing in on the website is paused. Please use the VOKVE app.');
}

const ipLimit = (name: string, max = 30) => rateLimit({ name, max, windowSeconds: 600, by: 'ip' });

// ─── What the website needs to draw its sign-in ────────────────────────────

const firstOf = (list: string | undefined) => (list ?? '').split(',').map(v => v.trim()).filter(Boolean);

/**
 * The public ids the website's buttons are made with, read from the same
 * configuration that checks the tokens they produce — so a button can only
 * ever mint a token this server accepts. Nothing secret: each id is in the
 * page source of every site that uses the provider.
 */
export async function webConfig() {
  const config = await getConfig();
  const googleClients = firstOf(env.GOOGLE_WEB_CLIENT_ID);
  const googleClientId = env.WEB_GOOGLE_CLIENT_ID && googleClients.includes(env.WEB_GOOGLE_CLIENT_ID)
    ? env.WEB_GOOGLE_CLIENT_ID
    : googleClients[0] ?? null;
  const appleIds = firstOf(env.APPLE_CLIENT_IDS);
  // The bundle id signs the phone in; the Services ID is the web flow's.
  const appleServicesId = env.WEB_APPLE_SERVICES_ID && appleIds.includes(env.WEB_APPLE_SERVICES_ID)
    ? env.WEB_APPLE_SERVICES_ID
    : appleIds.find(id => id !== 'com.vokve.fitness') ?? null;
  const website = config.support.links.website.replace(/\/+$/, '');
  return {
    enabled: config.web.enabled,
    google: googleClientId ? { clientId: googleClientId } : null,
    apple: appleServicesId ? { servicesId: appleServicesId, redirectUri: env.WEB_APPLE_REDIRECT_URI ?? `${website}/sign-in` } : null,
    facebook: env.FACEBOOK_APP_ID && env.FACEBOOK_APP_SECRET ? { appId: env.FACEBOOK_APP_ID } : null,
    productUrlBase: config.web.productUrlBase,
    sessionDays: config.web.sessionDays,
  };
}

webRouter.get('/web/config', async (_req, res) => {
  res.set('Cache-Control', 'public, max-age=60').json(await webConfig());
});

// ─── Signing in ────────────────────────────────────────────────────────────

webRouter.post('/web/auth/sign-in', requireSiteKey, validate('body', signInBody), ipLimit('web-sign-in-ip'),
  rateLimit({ name: 'sign-in-account', max: 10, windowSeconds: 900, by: req => String(req.body?.email ?? '').trim().toLowerCase() || undefined }),
  async (req, res) => {
    await assertOpen();
    res.json(await signIn(req.body.email, req.body.password, webMeta(req)));
  });

const googleWebBody = z.object({ idToken: z.string().trim().min(1).max(4000) }).strict();

webRouter.post('/web/auth/google', requireSiteKey, validate('body', googleWebBody), ipLimit('web-sign-in-google-ip'), async (req, res) => {
  await assertOpen();
  res.json(await signInWithGoogle(req.body.idToken, webMeta(req), 'ask'));
});

webRouter.post('/web/auth/apple', requireSiteKey, validate('body', appleBody), ipLimit('web-sign-in-apple-ip'), async (req, res) => {
  await assertOpen();
  res.json(await signInWithApple({ ...req.body, ifNew: 'ask' }, webMeta(req)));
});

webRouter.post('/web/auth/facebook', requireSiteKey, validate('body', facebookBody), ipLimit('web-sign-in-facebook-ip'), async (req, res) => {
  await assertOpen();
  res.json(await signInWithFacebook(req.body.proof, webMeta(req), 'ask'));
});

/**
 * A sign-in code, entered on the website. The code itself is requested
 * with `POST /auth/otp/request` like the app's; only the session the right
 * code opens is the website's. Sign-in codes only: a code for anything
 * else belongs to the screen that asked for it.
 */
webRouter.post('/web/auth/otp/verify', requireSiteKey, validate('body', verifyOtpBody), ipLimit('web-otp-verify-ip'), async (req, res) => {
  await assertOpen();
  const challenge = await findLiveChallenge(req.body.verificationId).catch(() => null);
  if (!challenge || challenge.purpose !== 'login') {
    throw new ApiError(400, 'OTP_WRONG_PURPOSE', 'This code cannot be used here.');
  }
  res.json(await verifyOtp(req.body.verificationId, req.body.code, webMeta(req)));
});

// ─── Keeping it ────────────────────────────────────────────────────────────

/** The website's refresh: its session id stands where a phone's device id does (RULES WB1). */
webRouter.post('/web/auth/refresh', requireSiteKey, validate('body', refreshBody), ipLimit('web-refresh-ip', 600), async (req, res) => {
  const sid = req.header('x-vokve-device-id');
  if (!isWebSessionId(sid)) throw Errors.unauthorized();
  res.json(await refreshSession(req.body.refreshToken, { ...webMeta(req, sid), deviceId: sid }));
});

/** Signing this browser out. Always answers: a session already over is signed out. */
webRouter.post('/web/auth/sign-out', requireSiteKey, requireAuth, async (req, res) => {
  if (req.ctx.channel !== 'web' || !req.ctx.webSessionId) throw Errors.forbidden('WEB_ONLY', 'This signs a website session out.');
  await endWebSession(req.ctx.userId!, req.ctx.webSessionId, 'signed_out');
  res.json({ ok: true });
});

// ─── The browsers signed in ────────────────────────────────────────────────

/** From the website or the app alike: a member's own list of the browsers on their account. */
webRouter.get('/web/sessions', requireAuth, async (req, res) => {
  res.json({ data: await listWebSessions(req.ctx.userId!, req.ctx.webSessionId), nextCursor: null });
});

webRouter.delete('/web/sessions/:id', requireAuth, async (req, res) => {
  await removeWebSession(req.ctx.userId!, String(req.params.id));
  res.json({ ok: true });
});

// ─── A shared product, for anybody ─────────────────────────────────────────

/**
 * What the website's `/p/:id` page shows to a visitor who opened a shared
 * product link without the app (RULES WB4): enough to recognise it and want
 * it, nothing about stock levels, shelves or the member who shared it.
 * Public, cached, and open in maintenance like the rest of `/site/*`.
 */
const publicProducts = new Memo<unknown>('site-product', 60_000, 500, { shared: true });

webRouter.get('/site/products/:id', rateLimit({ name: 'site-product-ip', max: 300, windowSeconds: 600, by: 'ip' }), async (req, res) => {
  const id = String(req.params.id);
  if (!/^[\w-]{1,64}$/.test(id)) throw Errors.notFound('That item');
  const product = await publicProducts.get(id, async () => {
    const [item, config] = await Promise.all([itemForApp(id), getConfig()]);
    return {
      id: item.id,
      title: item.title,
      description: item.description,
      images: item.images.slice(0, 8),
      emoji: item.emoji,
      category: item.category,
      coinPrice: item.coinPrice,
      mrpCoins: item.mrpCoins,
      price: item.price,
      mrp: item.mrp,
      currency: item.currency,
      paymentMode: item.paymentMode,
      inStock: item.inStock,
      rating: { average: item.rating.average, count: item.rating.count },
      highlights: item.highlights.slice(0, 6),
      badge: item.badge,
      ribbon: item.ribbon,
      shareUrl: `${config.web.productUrlBase.replace(/\/+$/, '')}/${encodeURIComponent(item.id)}`,
    };
  });
  res.set('Cache-Control', 'public, max-age=60').json(product);
});

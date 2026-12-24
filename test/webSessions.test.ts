import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import jwt from 'jsonwebtoken';
import { env } from '../src/config/env.js';
import { setGoogleVerifier } from '../src/lib/googleIdentity.js';
import { setPushTransport, type PushMessage } from '../src/lib/push.js';
import { RefreshTokenModel, UserModel } from '../src/modules/identity/models.js';
import { NotificationModel } from '../src/modules/notifications/models.js';
import { webAllows } from '../src/modules/web/access.js';
import { WebSessionModel } from '../src/modules/web/models.js';
import { credit } from '../src/modules/economy/service.js';
import { describeUserAgent } from '../src/modules/web/sessions.service.js';
import { app, authed, baseHeaders, signUpAndRegister, type Session } from './helpers.js';

/**
 * The website's member area (RULES WB1–WB4, D-151): its own sessions, which
 * only the website's server can open or use, and which reach only the
 * routes the website is for.
 */

const SITE_KEY = 'site-secret-site-secret';
const VISITOR = '203.0.113.9';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

/** What the website's server sends with every call: its key and the visitor it is for. No app headers. */
const site = { 'x-vokve-site-key': SITE_KEY, 'x-vokve-visitor-ip': VISITOR, 'x-vokve-visitor-ua': UA, 'x-vokve-timezone': 'Asia/Kolkata' };

interface WebSession { accessToken: string; refreshToken: string; sid: string }

async function webSignIn(member: Session): Promise<WebSession> {
  const res = await request(app).post('/v1/web/auth/sign-in').set(site).send({ email: member.email, password: 'walk1000steps' });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const claims = jwt.decode(res.body.tokens.accessToken) as Record<string, unknown>;
  return { accessToken: res.body.tokens.accessToken, refreshToken: res.body.tokens.refreshToken, sid: String(claims.sid) };
}

const asWeb = (web: WebSession) => ({ ...site, authorization: `Bearer ${web.accessToken}`, 'x-vokve-device-id': web.sid });

let member: Session;

beforeEach(async () => {
  env.SITE_REVALIDATE_SECRET = SITE_KEY;
  member = await signUpAndRegister();
});

afterEach(() => {
  env.SITE_REVALIDATE_SECRET = undefined;
  setPushTransport(null);
  setGoogleVerifier(null);
});

describe('opening a website session (WB1)', () => {
  it('is refused without the website key, and opens a web session with it', async () => {
    const bare = await request(app).post('/v1/web/auth/sign-in').send({ email: member.email, password: 'walk1000steps' });
    expect(bare.status).toBe(403);
    expect(bare.body.error.code).toBe('SITE_ONLY');

    const wrongKey = await request(app).post('/v1/web/auth/sign-in').set({ ...site, 'x-vokve-site-key': 'not-the-site-secret!!' })
      .send({ email: member.email, password: 'walk1000steps' });
    expect(wrongKey.status).toBe(403);

    const web = await webSignIn(member);
    expect(web.sid).toMatch(/^web_/);
    const claims = jwt.decode(web.accessToken) as Record<string, unknown>;
    expect(claims.ch).toBe('web');

    const row = await WebSessionModel.findById(web.sid).lean();
    expect(row).toMatchObject({ userId: member.userId, method: 'password', browser: 'Chrome', os: 'macOS', ip: VISITOR, revokedAt: null });
    // The refresh token is bound to the web session, never to the phone.
    const refresh = await RefreshTokenModel.findOne({ userId: member.userId, deviceId: web.sid }).lean();
    expect(refresh).not.toBeNull();
  });

  it('tells the member on their phone that a browser signed in', async () => {
    await webSignIn(member);
    const row = await NotificationModel.findOne({ userId: member.userId, title: 'New sign-in on the VOKVE website' }).lean();
    expect(row?.message).toContain('Chrome on macOS');
  });

  it('never makes an account: an unknown Google identity is sent to the app', async () => {
    setGoogleVerifier(async () => ({ googleId: 'g-new-person', email: 'new.person@example.com', name: 'New Person', picture: null }));
    const res = await request(app).post('/v1/web/auth/google').set(site).send({ idToken: 'google-id-token' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('IDENTITY_NOT_LINKED');
    expect(await UserModel.exists({ email: 'new.person@example.com' })).toBeNull();
  });

  it('serves its public ids for the sign-in buttons', async () => {
    const res = await request(app).get('/v1/web/config');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ enabled: true, productUrlBase: 'https://vokve.com/p' });
  });
});

describe('using a website session (WB1, WB2)', () => {
  it('answers only the website: the same token with no key is no session', async () => {
    const web = await webSignIn(member);
    const fromSite = await request(app).get('/v1/me').set(asWeb(web));
    expect(fromSite.status).toBe(200);
    expect(fromSite.body.email ?? fromSite.body.user?.email).toBe(member.email);

    const lifted = await request(app).get('/v1/me').set({ authorization: `Bearer ${web.accessToken}` });
    expect(lifted.status).toBe(401);
  });

  it('reads the account: profile, wallet, steps by week, orders, notifications', async () => {
    const web = await webSignIn(member);
    for (const path of ['/v1/me/profile', '/v1/wallet', '/v1/wallet/transactions', '/v1/activity/weekly', '/v1/orders', '/v1/notifications', '/v1/wishlist', '/v1/cart', '/v1/me/devices', '/v1/me/sign-in-methods', '/v1/web/sessions']) {
      const res = await request(app).get(path).set(asWeb(web));
      expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200);
    }
    const weeks = await request(app).get('/v1/activity/range').query({ from: '2026-11-02', to: '2026-12-27', granularity: 'week' }).set(asWeb(web));
    expect(weeks.status).toBe(200);
  });

  it('cannot do what only the phone does', async () => {
    const web = await webSignIn(member);
    const tries: [string, string, object?][] = [
      ['patch', '/v1/me', { name: 'Someone Else' }],
      ['post', '/v1/devices/register', {}],
      ['post', '/v1/activity/ingest/nonce', {}],
      ['delete', '/v1/me/sign-in-methods/google'],
      ['post', '/v1/me/email', { email: 'x@example.com' }],
      ['delete', '/v1/me/deletion'],
      ['post', '/v1/streak/freeze', {}],
      ['post', '/v1/me/sessions/revoke-others', {}],
    ];
    for (const [method, path, body] of tries) {
      const res = await (request(app) as unknown as Record<string, (p: string) => request.Test>)[method](path).set(asWeb(web)).send(body ?? {});
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.body.error.code).toBe('WEB_NOT_ALLOWED');
    }
  });

  it('lists only what it should', () => {
    expect(webAllows('GET', '/v1/orders/ord_123')).toBe(true);
    expect(webAllows('POST', '/v1/orders/ord_123/cancel')).toBe(false);
    expect(webAllows('PUT', '/v1/cart/lines')).toBe(true);
    expect(webAllows('POST', '/v1/activity/ingest')).toBe(false);
    expect(webAllows('GET', '/v1/admin/users')).toBe(false);
    expect(webAllows('GET', '/v1/me/export')).toBe(false);
  });

  it('a basket change on the website tells the phone to re-read it (WB3)', async () => {
    const sent: PushMessage[] = [];
    setPushTransport({ async send(tokens, message) { sent.push(message); return { sent: tokens.length, invalid: [] }; } });
    await request(app).patch(`/v1/devices/${member.deviceId}`).set(authed(member)).send({ pushToken: 'fcm-token-phone-1' });
    const items = await request(app).get('/v1/shop/items').query({ limit: 5 }).set(authed(member));
    const item = items.body.data.find((i: { inStock: boolean; sizes: string[]; colors: unknown[] }) => i.inStock && i.sizes.length === 0 && i.colors.length === 0);
    expect(item).toBeTruthy();

    const web = await webSignIn(member);
    const added = await request(app).put('/v1/cart/lines').set(asWeb(web)).send({ itemId: item.id, quantity: 1 });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    // The phone's own read sees what the website put there.
    const phoneCart = await request(app).get('/v1/cart').set(authed(member));
    expect(phoneCart.body.lines.map((l: { item: { id: string } }) => l.item.id)).toContain(item.id);

    await new Promise(resolve => setTimeout(resolve, 50));
    const sync = sent.find(m => m.data.type === 'account_sync');
    expect(sync).toBeTruthy();
    expect(sync?.silent).toBe(true);
    expect(sync?.data.parts).toBe('cart');
    expect(sync?.title).toBeUndefined();
  });
});

describe('signing in with a code on the website (WB1)', () => {
  it('opens a web session with a login code, and refuses a password-reset code', async () => {
    const login = await request(app).post('/v1/auth/otp/request').set(site).send({ identifier: member.email, purpose: 'login' });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const signedIn = await request(app).post('/v1/web/auth/otp/verify').set(site).send({ verificationId: login.body.verificationId, code: login.body.devCode });
    expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
    const claims = jwt.decode(signedIn.body.tokens.accessToken) as Record<string, unknown>;
    expect(claims.ch).toBe('web');
    expect(await WebSessionModel.findById(String(claims.sid)).lean()).toMatchObject({ method: 'otp', userId: member.userId });

    const reset = await request(app).post('/v1/auth/forgot-password').set(site).send({ identifier: member.email });
    const refused = await request(app).post('/v1/web/auth/otp/verify').set(site).send({ verificationId: reset.body.verificationId, code: reset.body.devCode });
    expect(refused.status).toBe(400);
    expect(refused.body.error.code).toBe('OTP_WRONG_PURPOSE');

    const noKey = await request(app).post('/v1/web/auth/otp/verify').send({ verificationId: login.body.verificationId, code: login.body.devCode });
    expect(noKey.status).toBe(403);
  });
});

describe('buying on the website with coins (WB2)', () => {
  it('places the order once, takes the coins once, and the phone sees both', async () => {
    const sent: PushMessage[] = [];
    setPushTransport({ async send(tokens, message) { sent.push(message); return { sent: tokens.length, invalid: [] }; } });
    await request(app).patch(`/v1/devices/${member.deviceId}`).set(authed(member)).send({ pushToken: 'fcm-token-phone-1' });
    await UserModel.updateOne({ _id: member.userId }, { $set: { phoneVerifiedAt: new Date(), emailVerifiedAt: new Date(), name: 'Asha Walker' } });
    await credit({ userId: member.userId, source: 'refund', referenceType: 'test', referenceId: 'fund', amount: 5_000, title: 'Test funds', localDay: '2026-09-14', exemptFromCap: true });

    const web = await webSignIn(member);
    const before = (await request(app).get('/v1/wallet').set(authed(member))).body.balance as number;
    const address = await request(app).post('/v1/me/addresses').set(asWeb(web)).send({
      label: 'Home', name: 'Asha Walker', phone: '+919876543210', line1: '12 MG Road', line2: '', city: 'Bengaluru', state: 'Karnataka', postalCode: '560001', country: 'IN',
    });
    expect(address.status, JSON.stringify(address.body)).toBe(201);
    expect((await request(app).put('/v1/cart/lines').set(asWeb(web)).send({ itemId: 'socks', quantity: 1 })).status).toBe(200);

    const quote = await request(app).post('/v1/checkout/quote').set(asWeb(web)).send({ lines: [{ itemId: 'socks', quantity: 1 }], coins: 'max' });
    expect(quote.status).toBe(200);
    expect(quote.body.paymentMethods).toContain('coins');
    expect(quote.body.payable).toBe(0);

    const key = { ...asWeb(web), 'idempotency-key': 'web:attempt-1' };
    const body = { fromCart: true, addressId: address.body.id, coins: quote.body.coinsMax, paymentMethod: 'coins' };
    const placed = await request(app).post('/v1/checkout').set(key).send(body);
    expect(placed.status, JSON.stringify(placed.body)).toBe(200);
    // A double click is the same order, not a second one.
    const again = await request(app).post('/v1/checkout').set(key).send(body);
    expect(again.body.order.id).toBe(placed.body.order.id);

    // The phone reads the same order and the same lower balance.
    const phoneOrders = await request(app).get('/v1/orders').set(authed(member));
    expect(phoneOrders.body.data.map((o: { id: string }) => o.id)).toEqual([placed.body.order.id]);
    const after = (await request(app).get('/v1/wallet').set(authed(member))).body.balance as number;
    expect(after).toBeCloseTo(before - quote.body.coinsMax, 2);
    const phoneCart = await request(app).get('/v1/cart').set(authed(member));
    expect(phoneCart.body.lines).toHaveLength(0);

    await new Promise(resolve => setTimeout(resolve, 50));
    const parts = sent.filter(m => m.data.type === 'account_sync').flatMap(m => String(m.data.parts).split(','));
    expect(parts).toEqual(expect.arrayContaining(['orders', 'wallet', 'cart']));
  });

  it('cannot cancel an order or spend coins on a streak from the website', async () => {
    const web = await webSignIn(member);
    const cancel = await request(app).post('/v1/orders/ord_x/cancel').set(asWeb(web)).send({});
    expect(cancel.status).toBe(403);
    expect(cancel.body.error.code).toBe('WEB_NOT_ALLOWED');
  });
});

describe('keeping and ending a website session (WB1)', () => {
  it('refreshes only through the website, only as itself', async () => {
    const web = await webSignIn(member);
    const viaApp = await request(app).post('/v1/auth/refresh').set({ ...baseHeaders, 'x-vokve-device-id': web.sid }).send({ refreshToken: web.refreshToken });
    expect(viaApp.status).toBe(401);

    const phoneTokenOnSite = await request(app).post('/v1/web/auth/refresh').set({ ...site, 'x-vokve-device-id': web.sid }).send({ refreshToken: member.refreshToken });
    expect(phoneTokenOnSite.status).toBe(401);

    const refreshed = await request(app).post('/v1/web/auth/refresh').set({ ...site, 'x-vokve-device-id': web.sid }).send({ refreshToken: web.refreshToken });
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
    const claims = jwt.decode(refreshed.body.accessToken) as Record<string, unknown>;
    expect(claims).toMatchObject({ ch: 'web', sid: web.sid });
  });

  it('signing out ends it at once, not when the token runs out', async () => {
    const web = await webSignIn(member);
    expect((await request(app).post('/v1/web/auth/sign-out').set(asWeb(web))).status).toBe(200);
    expect((await request(app).get('/v1/me').set(asWeb(web))).status).toBe(401);
    const refreshed = await request(app).post('/v1/web/auth/refresh').set({ ...site, 'x-vokve-device-id': web.sid }).send({ refreshToken: web.refreshToken });
    expect(refreshed.status).toBe(401);
    // The phone is untouched.
    expect((await request(app).get('/v1/me').set(authed(member))).status).toBe(200);
  });

  it('the app can see and remove a browser', async () => {
    const web = await webSignIn(member);
    const listed = await request(app).get('/v1/web/sessions').set(authed(member));
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0]).toMatchObject({ id: web.sid, label: 'Chrome on macOS', isCurrent: false });

    expect((await request(app).delete(`/v1/web/sessions/${web.sid}`).set(authed(member))).status).toBe(200);
    expect((await request(app).get('/v1/me').set(asWeb(web))).status).toBe(401);
  });

  it('"sign out everywhere" on the phone signs the browsers out too', async () => {
    const web = await webSignIn(member);
    expect((await request(app).post('/v1/me/sessions/revoke-others').set(authed(member))).status).toBe(200);
    expect((await request(app).get('/v1/me').set(asWeb(web))).status).toBe(401);
  });

  it('keeps an account to its browser limit, signing the least recent out', async () => {
    const first = await webSignIn(member);
    for (let i = 0; i < 5; i += 1) await webSignIn(member);
    expect(await WebSessionModel.countDocuments({ userId: member.userId, revokedAt: null })).toBe(5);
    expect((await request(app).get('/v1/me').set(asWeb(first))).status).toBe(401);
  });
});

describe('a shared product (WB4)', () => {
  it('is readable by anybody, with the link it is shared by', async () => {
    const items = await request(app).get('/v1/shop/items').query({ limit: 1 }).set(authed(member));
    const id = items.body.data[0].id;
    const res = await request(app).get(`/v1/site/products/${id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id, shareUrl: `https://vokve.com/p/${id}` });
    expect(res.body).not.toHaveProperty('coinsMax');

    const page = await request(app).get(`/v1/shop/items/${id}`).set(authed(member));
    expect(page.body.shareUrl).toBe(`https://vokve.com/p/${id}`);

    expect((await request(app).get('/v1/site/products/no-such-item')).status).toBe(404);
  });
});

describe('reading a browser off its user agent', () => {
  it('names the common ones', () => {
    expect(describeUserAgent(UA)).toEqual({ browser: 'Chrome', os: 'macOS' });
    expect(describeUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'))
      .toEqual({ browser: 'Safari', os: 'iOS' });
    expect(describeUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0'))
      .toEqual({ browser: 'Edge', os: 'Windows' });
    expect(describeUserAgent(null)).toEqual({ browser: null, os: null });
  });
});

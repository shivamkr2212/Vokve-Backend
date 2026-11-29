import request from 'supertest';
import type { Transporter } from 'nodemailer';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addDays } from '../src/lib/dates.js';
import { setMarketingTransport } from '../src/lib/marketingMail.js';
import { CouponModel, OrderModel } from '../src/modules/commerce/models.js';
import { NotificationPreferencesModel, UserModel } from '../src/modules/identity/models.js';
import { CampaignDeliveryModel, NotificationAutomationModel } from '../src/modules/notifications/automations.models.js';
import { runAutomations } from '../src/modules/notifications/automations.service.js';
import { NotificationModel } from '../src/modules/notifications/models.js';
import { EventModel } from '../src/modules/telemetry/models.js';
import { app, authed, signUpAndRegister, type Session } from './helpers.js';

const ADMIN = { 'x-admin-key': 'test-admin-key-test-admin-key' };
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const MINUTE = 60_000;

/** Today (UTC calendar) at `hour`:05 on an Indian clock. */
function istAt(hour: number, dayOffset = 0): Date {
  const date = addDays(new Date().toISOString().slice(0, 10), dayOffset);
  return new Date(Date.parse(`${date}T00:00:00Z`) + hour * 3_600_000 + 5 * MINUTE - IST_OFFSET_MS);
}

async function member(name: string): Promise<Session> {
  const session = await signUpAndRegister();
  await UserModel.updateOne({ _id: session.userId }, { $set: { name, timezone: 'Asia/Kolkata' } });
  return session;
}

let seq = 0;
/**
 * Screen views as the app sends them: each names the screen opened, and the
 * one before it with how long it was open (`trackScreen`).
 */
async function walk(session: Session, path: [screen: string, minutesThere: number][]) {
  const start = Date.now() - 2 * 60 * MINUTE;
  let at = start;
  let previous: [string, number] | null = null;
  for (const step of path) {
    await EventModel.create({
      _id: `evt_t_${String(++seq).padStart(6, '0')}`,
      userId: session.userId, deviceId: session.deviceId, name: 'screen_view', screen: step[0],
      props: { screen: step[0], ...(previous ? { from: previous[0], fromDurationMs: previous[1] * MINUTE } : {}) },
      at: new Date(at), receivedAt: new Date(at),
    });
    at += step[1] * MINUTE;
    previous = step;
  }
  // The last screen's time arrives with whatever is opened next.
  if (previous) {
    await EventModel.create({
      _id: `evt_t_${String(++seq).padStart(6, '0')}`,
      userId: session.userId, deviceId: session.deviceId, name: 'screen_view', screen: 'Account',
      props: { screen: 'Account', from: previous[0], fromDurationMs: previous[1] * MINUTE },
      at: new Date(at), receivedAt: new Date(at),
    });
  }
}

async function did(session: Session, name: string) {
  await EventModel.create({
    _id: `evt_t_${String(++seq).padStart(6, '0')}`,
    userId: session.userId, deviceId: session.deviceId, name, at: new Date(Date.now() - MINUTE), receivedAt: new Date(),
  });
}

const audience = (segment: Record<string, unknown>, category = 'offer') =>
  request(app).post('/v1/admin/campaigns/audience').set(ADMIN).send({ segment, category });

/** No built-in automation in the way: a test reads its campaign's messages and nothing else. */
async function noAutomations() {
  for (const key of ['morning_motivation', 'afternoon_check', 'goal_reached', 'weekly_summary', 'win_back', 'app_update', 'health_tip', 'wishlist_goal']) {
    await NotificationAutomationModel.updateOne({ _id: key }, { $set: { enabled: false } }, { upsert: true });
  }
}

let mail: { to: string; subject: string; html: string; text: string; headers?: Record<string, string>; list?: unknown }[] = [];
beforeEach(() => {
  mail = [];
  setMarketingTransport({ sendMail: async (message: (typeof mail)[number]) => { mail.push(message); return {}; } } as unknown as Transporter);
});
afterEach(() => setMarketingTransport(null));

describe('campaign audiences from what members do (RULES M13)', () => {
  it('finds the members by the area they spend most time in, a threshold, and what they did and did not do', async () => {
    const asha = await member('Asha Verma');
    const ravi = await member('Ravi Kumar');
    const neha = await member('Neha Singh');
    // Asha shops; Ravi reads nutrition; Neha only passes through Home.
    await walk(asha, [['Home', 1], ['Shop', 12], ['ProductDetail', 8], ['Nutrition', 2]]);
    await walk(ravi, [['Home', 1], ['Nutrition', 9], ['AddMeal', 6], ['Shop', 1]]);
    await walk(neha, [['Home', 3]]);
    await did(neha, 'add_to_cart');

    const shoppers = await audience({ behaviour: { topArea: 'shop' } });
    expect(shoppers.status).toBe(200);
    expect(shoppers.body).toMatchObject({ matched: 1, sample: [{ id: asha.userId, name: 'Asha Verma' }] });

    const readers = await audience({ behaviour: { topArea: 'nutrition' } });
    expect(readers.body.sample.map((row: { id: string }) => row.id)).toEqual([ravi.userId]);

    // Twenty minutes in the shop is Asha; one minute is not enough for Ravi.
    const long = await audience({ behaviour: { area: 'shop', areaMinMinutes: 10 } });
    expect(long.body.sample.map((row: { id: string }) => row.id)).toEqual([asha.userId]);
    const any = await audience({ behaviour: { area: 'shop' } });
    expect(any.body.matched).toBe(2);

    // Put something in the basket and never ordered.
    const abandoned = await audience({ behaviour: { did: 'add_to_cart', didNot: 'order_placed' } });
    expect(abandoned.body.sample.map((row: { id: string }) => row.id)).toEqual([neha.userId]);
    await did(neha, 'order_placed');
    expect((await audience({ behaviour: { did: 'add_to_cart', didNot: 'order_placed' } })).body.matched).toBe(0);

    // The channels: nobody has turned email on yet, so email reaches nobody.
    expect(shoppers.body.reach).toMatchObject({ email: 0, banner: 1 });
    await NotificationPreferencesModel.updateOne({ _id: asha.userId }, { $set: { email: true } }, { upsert: true });
    expect((await audience({ behaviour: { topArea: 'shop' } })).body.reach.email).toBe(1);

    const areas = await request(app).get('/v1/admin/activity/areas').query({ days: 14 }).set(ADMIN);
    expect(areas.status).toBe(200);
    const byKey = Object.fromEntries(areas.body.areas.map((row: { key: string }) => [row.key, row]));
    expect(byKey.shop).toMatchObject({ topOf: 1, members: 2 });
    expect(byKey.nutrition).toMatchObject({ topOf: 1, members: 2 });
    expect(byKey.home.topOf).toBe(1);
    expect(byKey.shop.minutes).toBe(21);
  });

  it('refuses a campaign that reaches nobody, names a coupon it has not got, or repeats without saying when', async () => {
    const base = {
      name: 'Shop offer', category: 'offer', title: 'A gift', message: 'Something for you.',
      schedule: { kind: 'daily', hour: 10 },
    };
    const none = await request(app).post('/v1/admin/campaigns').set(ADMIN)
      .send({ ...base, channels: { push: false, email: false, banner: false } });
    expect(none.status).toBe(422);
    expect(JSON.stringify(none.body)).toContain('at least one way');

    const noCoupon = await request(app).post('/v1/admin/campaigns').set(ADMIN).send({ ...base, message: 'Use {coupon}.' });
    expect(JSON.stringify(noCoupon.body)).toContain('no coupon is attached');

    const unknown = await request(app).post('/v1/admin/campaigns').set(ADMIN).send({ ...base, couponCode: 'NOPE10' });
    expect(JSON.stringify(unknown.body)).toContain('There is no coupon NOPE10');

    const cooldown = await request(app).post('/v1/admin/campaigns').set(ADMIN).send({ ...base, frequency: { kind: 'cooldown' } });
    expect(JSON.stringify(cooldown.body)).toContain('after how many days');

    const http = await request(app).post('/v1/admin/campaigns').set(ADMIN)
      .send({ ...base, channels: { push: false, email: true, banner: false }, email: { ctaLabel: 'Go', ctaUrl: 'http://vokve.com' } });
    expect(http.status).toBe(422);
  });

  it('reaches the shoppers once on every channel, and reports what they did with it', async () => {
    const asha = await member('Asha Verma');
    const ravi = await member('Ravi Kumar');
    await walk(asha, [['Shop', 15], ['Cart', 5]]);
    await walk(ravi, [['Nutrition', 15]]);
    await NotificationPreferencesModel.updateOne({ _id: asha.userId }, { $set: { email: true } }, { upsert: true });
    await NotificationPreferencesModel.updateOne({ _id: ravi.userId }, { $set: { email: true } }, { upsert: true });
    await CouponModel.create({ _id: 'SHOP10', title: '10% off your next reward', kind: 'percent', value: 10, active: true });
    await noAutomations();

    const made = await request(app).post('/v1/admin/campaigns').set(ADMIN).send({
      name: 'Shoppers get 10%', category: 'offer',
      title: 'Hi {firstName}, 10% off', message: 'Use {coupon} on anything in the shop.',
      link: 'shop', segment: { behaviour: { topArea: 'shop', days: 14 } },
      schedule: { kind: 'daily', hour: 10 },
      channels: { push: true, email: true, banner: true },
      email: { subject: 'A gift for you, {firstName}', ctaLabel: 'Shop now', ctaUrl: 'https://vokve.com/shop' },
      banner: { placement: 'shop', ctaLabel: 'Shop now', accent: 'gold', emoji: '🛍️', days: 7 },
      couponCode: 'shop10',
      frequency: { kind: 'once' },
    });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ couponCode: 'SHOP10', channels: { push: true, email: true, banner: true }, frequency: { kind: 'once' } });
    const id = made.body.id as string;

    const now = istAt(10);
    await runAutomations(now);
    await runAutomations(now);
    // `once`: tomorrow at ten she is still in the audience, and gets nothing more.
    await runAutomations(istAt(10, 1));

    const pushes = await NotificationModel.find({ userId: asha.userId, origin: `campaign:${id}` }).lean();
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ title: 'Hi Asha, 10% off', message: 'Use SHOP10 on anything in the shop.', link: 'shop' });
    expect(await NotificationModel.countDocuments({ userId: ravi.userId, origin: `campaign:${id}` })).toBe(0);
    expect(await CampaignDeliveryModel.countDocuments({ campaignId: id })).toBe(1);

    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({ to: asha.email, subject: 'A gift for you, Asha' });
    expect(mail[0].html).toContain('SHOP10');
    expect(mail[0].html).toContain('https://vokve.com/shop');
    expect(mail[0].headers).toMatchObject({ 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });

    const banners = await request(app).get('/v1/content/campaign-banners').set(authed(asha));
    expect(banners.status).toBe(200);
    expect(banners.body.banners).toEqual([
      expect.objectContaining({
        placement: 'shop', title: 'Hi Asha, 10% off', ctaLabel: 'Shop now', link: 'shop', accent: 'gold',
        coupon: { code: 'SHOP10', title: '10% off your next reward' },
      }),
    ]);
    expect((await request(app).get('/v1/content/campaign-banners').set(authed(ravi))).body.banners).toEqual([]);

    const bannerId = banners.body.banners[0].id as string;
    expect((await request(app).post(`/v1/content/campaign-banners/${bannerId}/tap`).set(authed(asha))).status).toBe(200);
    // Somebody else's banner is not theirs to close.
    expect((await request(app).post(`/v1/content/campaign-banners/${bannerId}/dismiss`).set(authed(ravi))).status).toBe(404);
    expect((await request(app).post(`/v1/content/campaign-banners/${bannerId}/dismiss`).set(authed(asha))).status).toBe(200);
    expect((await request(app).get('/v1/content/campaign-banners').set(authed(asha))).body.banners).toEqual([]);

    // She orders with the code an hour after it reached her.
    await OrderModel.create({
      _id: 'ord_campaign', number: 'VKV9', userId: asha.userId, status: 'placed',
      subtotal: 1000, total: 900, payable: 0, discount: 100, coupon: { code: 'SHOP10', title: '10% off', discount: 100 },
      placedAt: new Date(now.getTime() + 60 * MINUTE),
      addressSnapshot: { name: 'Asha Verma', line1: '12 MG Road', city: 'Bengaluru', state: 'Karnataka', postalCode: '560001' },
    });

    const results = await request(app).get(`/v1/admin/campaigns/${id}`).set(ADMIN);
    expect(results.status).toBe(200);
    expect(results.body.results).toMatchObject({
      reached: 1,
      push: { written: 1 },
      email: { sent: 1 },
      banner: { given: 1, shown: 1, tapped: 1, dismissed: 1 },
      after: { orderedWithin7Days: 1, usedCoupon: 1 },
    });
    expect(results.body.results.recent[0].member).toMatchObject({ id: asha.userId, name: 'Asha Verma' });

    // A test to a member outside the audience reaches them and stays out of the figures.
    const test = await request(app).post(`/v1/admin/campaigns/${id}/test`).set(ADMIN).send({ userId: ravi.userId });
    expect(test.status).toBe(200);
    expect(test.body).toMatchObject({ reached: true, push: 'created', email: 'sent', banner: true });
    expect((await request(app).get(`/v1/admin/campaigns/${id}`).set(ADMIN)).body.results.reached).toBe(1);
  });

  it('unsubscribes from the email link with a button, never from opening it, and only with its own signature', async () => {
    const asha = await member('Asha Verma');
    await walk(asha, [['Shop', 15]]);
    await NotificationPreferencesModel.updateOne({ _id: asha.userId }, { $set: { email: true } }, { upsert: true });
    await noAutomations();
    const made = await request(app).post('/v1/admin/campaigns').set(ADMIN).send({
      name: 'Email only', category: 'update', title: 'News', message: 'Something new.',
      schedule: { kind: 'daily', hour: 10 }, channels: { push: false, email: true, banner: false },
    });
    expect(made.status).toBe(201);
    await runAutomations(istAt(10));
    expect(mail).toHaveLength(1);

    const link = /Unsubscribe: (\S+)/.exec(mail[0].text)![1];
    const path = link.replace(/^https?:\/\/[^/]+/, '');
    const opened = await request(app).get(path);
    expect(opened.status).toBe(200);
    expect(opened.text).toContain('<form method="post">');
    expect((await NotificationPreferencesModel.findById(asha.userId).lean())?.email).toBe(true);

    const forged = await request(app).post(path.replace(/t=[^&]+/, 't=forged'));
    expect(forged.status).toBe(400);
    expect((await NotificationPreferencesModel.findById(asha.userId).lean())?.email).toBe(true);

    const done = await request(app).post(path);
    expect(done.status).toBe(200);
    expect((await NotificationPreferencesModel.findById(asha.userId).lean())?.email).toBe(false);

    // And the next run leaves her inbox alone.
    await runAutomations(istAt(10, 1));
    expect(mail).toHaveLength(1);
  });
});

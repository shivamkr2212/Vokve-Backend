import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { CouponModel } from '../src/modules/commerce/models.js';
import { PopupMemberModel, PopupModel, PopupViewModel } from '../src/modules/content/popups.models.js';
import { forgetPopupBehaviour } from '../src/modules/content/popups.service.js';
import { UserModel } from '../src/modules/identity/models.js';
import { forgetMaintenanceBypass } from '../src/modules/platform/maintenance.js';
import { MediaAssetModel } from '../src/modules/platform/models.js';
import { EventModel } from '../src/modules/telemetry/models.js';
import { app, authed, signUpAndRegister, type Session } from './helpers.js';

const ADMIN = { 'x-admin-key': 'test-admin-key-test-admin-key' };
const PICTURE = 'https://cdn.example.com/promo/diwali.jpg';

beforeEach(() => {
  forgetPopupBehaviour();
  forgetMaintenanceBypass();
});

async function member(name = 'Asha Verma'): Promise<Session> {
  const session = await signUpAndRegister();
  await UserModel.updateOne({ _id: session.userId }, { $set: { name, timezone: 'Asia/Kolkata' } });
  return session;
}

/** A live picture pop-up, with whatever the test changes. */
async function popup(fields: Record<string, unknown> = {}) {
  const made = await request(app)
    .post('/v1/admin/popups')
    .set(ADMIN)
    .send({ name: 'Diwali sale', layout: 'image', imageUrl: PICTURE, enabled: true, link: 'shop', ctaLabel: 'Shop now', ...fields });
  if (made.status !== 201) throw new Error(`popup failed: ${JSON.stringify(made.body)}`);
  return made.body as { id: string; state: string };
}

const settings = (body: Record<string, unknown>) => request(app).put('/v1/admin/popups/settings').set(ADMIN).send(body);

const open = (session: Session, trigger = 'launch', headers: Record<string, string> = {}) =>
  request(app).get('/v1/content/popups').query({ trigger }).set(authed(session)).set(headers);

const mark = (session: Session, id: string, action: string) =>
  request(app).post(`/v1/content/popups/${id}/${action}`).set(authed(session));

const ids = (body: { popups: { id: string }[] }) => body.popups.map(row => row.id);

describe('app-open pop-ups as a member meets them (RULES M14)', () => {
  it('shows a live pop-up on launch, worded for the member, and counts what the app says it did', async () => {
    await CouponModel.create({ _id: 'FEST20', title: '20% off', kind: 'percent', value: 20, active: true });
    const made = await popup({
      layout: 'card',
      title: 'Hi {firstName}, the festival sale is on',
      message: 'Use {coupon} — you have {coins} coins.',
      couponCode: 'fest20',
      sponsor: { on: true, name: 'Acme' },
      display: { delaySeconds: 2, closeAfterSeconds: 3, allowNeverAgain: true },
    });
    expect(made.state).toBe('live');
    const asha = await member();

    const first = await open(asha);
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body).toMatchObject({ mode: 'carousel', autoAdvanceSeconds: 5, resumeAfterMinutes: 30 });
    expect(first.body.popups).toHaveLength(1);
    expect(first.body.popups[0]).toMatchObject({
      id: made.id,
      layout: 'card',
      imageUrl: PICTURE,
      title: 'Hi Asha, the festival sale is on',
      message: 'Use FEST20 — you have 0 coins.',
      ctaLabel: 'Shop now',
      sponsor: 'Sponsored · Acme',
      link: 'shop',
      coupon: { code: 'FEST20', title: '20% off' },
      delaySeconds: 2,
      closeAfterSeconds: 3,
      allowNeverAgain: true,
      test: false,
    });

    // Asking is not seeing: nothing is counted until the app says it showed it.
    expect((await PopupModel.findById(made.id).lean())?.counters?.views).toBe(0);
    expect((await mark(asha, made.id, 'view')).status).toBe(200);
    // The same view sent twice is one view.
    await mark(asha, made.id, 'view');
    await mark(asha, made.id, 'tap');
    const row = await PopupModel.findById(made.id).lean();
    expect(row?.counters).toMatchObject({ views: 1, members: 1, taps: 1 });

    // Seen: the gap between two windows (30 minutes) holds the next open.
    expect(ids((await open(asha)).body)).toEqual([]);
    // Past the gap it would be due again tomorrow — but it was tapped, and a tap ends it.
    await PopupMemberModel.updateOne({ _id: asha.userId }, { $set: { lastShownAt: new Date(Date.now() - 3 * 3_600_000) } });
    await PopupViewModel.updateOne({ _id: `${made.id}:${asha.userId}` }, { $set: { lastShownDay: '2000-01-01' } });
    expect(ids((await open(asha)).body)).toEqual([]);
    await request(app)
      .put(`/v1/admin/popups/${made.id}`)
      .set(ADMIN)
      .send({ name: 'Diwali sale', layout: 'card', title: 'Sale', imageUrl: PICTURE, enabled: true, frequency: { kind: 'daily', stopAfterTap: false } });
    expect(ids((await open(asha)).body)).toEqual([made.id]);

    // An unknown action, and an unknown pop-up.
    expect((await mark(asha, made.id, 'explode')).status).toBe(404);
    expect((await mark(asha, 'pop_nope', 'view')).status).toBe(404);
  });

  it('holds to each frequency: once, daily, every N hours, a per-member limit, and "don\'t show again"', async () => {
    await settings({ minMinutesBetween: 0 });
    const once = await popup({ name: 'Once', priority: 4, frequency: { kind: 'once' } });
    const asha = await member();
    expect(ids((await open(asha)).body)).toEqual([once.id]);
    await mark(asha, once.id, 'view');
    expect(ids((await open(asha)).body)).toEqual([]);

    const cooldown = await popup({ name: 'Every 6 hours', frequency: { kind: 'cooldown', hours: 6, stopAfterTap: false } });
    expect(ids((await open(asha)).body)).toEqual([cooldown.id]);
    await mark(asha, cooldown.id, 'view');
    expect(ids((await open(asha)).body)).toEqual([]);
    await PopupViewModel.updateOne({ _id: `${cooldown.id}:${asha.userId}` }, { $set: { lastShownAt: new Date(Date.now() - 7 * 3_600_000) } });
    expect(ids((await open(asha)).body)).toEqual([cooldown.id]);

    await PopupModel.updateOne({ _id: cooldown.id }, { $set: { frequency: { kind: 'every_open', maxViews: 2, stopAfterTap: false } } });
    await PopupViewModel.updateOne({ _id: `${cooldown.id}:${asha.userId}` }, { $set: { lastShownAt: new Date(Date.now() - 60_000) } });
    expect(ids((await open(asha)).body)).toEqual([cooldown.id]);
    await mark(asha, cooldown.id, 'view');
    // Two views is its limit for one member.
    expect(ids((await open(asha)).body)).toEqual([]);

    const forever = await popup({ name: 'Every open', frequency: { kind: 'every_open', stopAfterTap: false }, display: { allowNeverAgain: true } });
    expect(ids((await open(asha)).body)).toEqual([forever.id]);
    await mark(asha, forever.id, 'view');
    // Every open means every open — until the member says never again.
    expect(ids((await open(asha)).body)).toEqual([forever.id]);
    await mark(asha, forever.id, 'never');
    expect(ids((await open(asha)).body)).toEqual([]);
    expect((await PopupModel.findById(forever.id).lean())?.counters?.never).toBe(1);
  });

  it('shares one open by the mode: a carousel by priority, one, or the next one each time — a full-screen ad alone', async () => {
    await settings({ minMinutesBetween: 0, maxPerOpen: 2 });
    const low = await popup({ name: 'Low', priority: 1, frequency: { kind: 'every_open', stopAfterTap: false } });
    const high = await popup({ name: 'High', priority: 9, frequency: { kind: 'every_open', stopAfterTap: false } });
    const mid = await popup({ name: 'Mid', priority: 5, frequency: { kind: 'every_open', stopAfterTap: false } });
    const asha = await member();

    expect(ids((await open(asha)).body)).toEqual([high.id, mid.id]);

    await settings({ mode: 'single' });
    expect(ids((await open(asha)).body)).toEqual([high.id]);

    await settings({ mode: 'rotate' });
    expect(ids((await open(asha)).body)).toEqual([high.id]);
    await mark(asha, high.id, 'view');
    expect(ids((await open(asha)).body)).toEqual([mid.id]);
    await PopupViewModel.updateMany({}, { $set: { lastShownAt: new Date(Date.now() - 60_000) } });
    await mark(asha, mid.id, 'view');
    expect(ids((await open(asha)).body)).toEqual([low.id]);
    await PopupViewModel.updateMany({}, { $set: { lastShownAt: new Date(Date.now() - 60_000) } });
    await mark(asha, low.id, 'view');
    expect(ids((await open(asha)).body)).toEqual([high.id]);

    await settings({ mode: 'carousel' });
    const takeover = await popup({ name: 'Takeover', layout: 'fullscreen', priority: 20, frequency: { kind: 'every_open', stopAfterTap: false } });
    expect(ids((await open(asha)).body)).toEqual([takeover.id]);
    // Below the top, a full-screen ad is never one page of a carousel.
    await PopupModel.updateOne({ _id: takeover.id }, { $set: { priority: 3 } });
    expect(ids((await open(asha)).body)).toEqual([high.id, mid.id]);

    // The order the panel sets is the order they show.
    const reordered = await request(app).put('/v1/admin/popups/order').set(ADMIN).send({ ids: [low.id, mid.id, high.id] });
    expect(reordered.status).toBe(200);
    expect(ids((await open(asha)).body)).toEqual([low.id, mid.id]);
  });

  it('aims by platform, build, how long they have been a member, testers, and what they do in the app', async () => {
    await settings({ minMinutesBetween: 0 });
    const every = { frequency: { kind: 'every_open', stopAfterTap: false } };
    const ios = await popup({ name: 'iOS', ...every, audience: { platform: 'ios' } });
    const newer = await popup({ name: 'Newer build', ...every, audience: { minVersion: '2.0' } });
    const fresh = await popup({ name: 'New members', ...every, audience: { who: 'new', joinedDays: 7 } });
    const old = await popup({ name: 'Old members', ...every, audience: { who: 'existing', joinedDays: 30 } });
    const testers = await popup({ name: 'Testers', ...every, audience: { testersOnly: true } });
    const shoppers = await popup({ name: 'Shoppers', ...every, audience: { behaviour: { topArea: 'shop', days: 14 } } });
    await settings({ maxPerOpen: 5 });
    const asha = await member();

    // Android, build 1.0.0, joined today, not a tester, never shopped.
    expect(ids((await open(asha)).body)).toEqual([fresh.id]);
    expect(ids((await open(asha, 'launch', { 'x-vokve-platform': 'ios' })).body)).toContain(ios.id);
    expect(ids((await open(asha, 'launch', { 'x-vokve-app-version': '2.1.0' })).body)).toContain(newer.id);

    // Past mongoose, which will not let a timestamp be rewritten.
    await UserModel.collection.updateOne({ _id: asha.userId as never }, { $set: { createdAt: new Date(Date.now() - 60 * 86_400_000) } });
    expect(ids((await open(asha)).body)).toEqual([old.id]);

    await UserModel.updateOne({ _id: asha.userId }, { $set: { 'flags.tester': true } });
    forgetMaintenanceBypass();
    expect(ids((await open(asha)).body)).toEqual(expect.arrayContaining([old.id, testers.id]));

    const at = Date.now() - 60 * 60_000;
    await EventModel.create([
      { _id: 'evt_p_1', userId: asha.userId, deviceId: asha.deviceId, name: 'screen_view', screen: 'Shop', props: { screen: 'Shop' }, at: new Date(at), receivedAt: new Date(at) },
      {
        _id: 'evt_p_2', userId: asha.userId, deviceId: asha.deviceId, name: 'screen_view', screen: 'Home',
        props: { screen: 'Home', from: 'Shop', fromDurationMs: 15 * 60_000 }, at: new Date(at + 15 * 60_000), receivedAt: new Date(),
      },
    ]);
    forgetPopupBehaviour();
    expect(ids((await open(asha)).body)).toEqual(expect.arrayContaining([shoppers.id]));

    // The panel says why a member does not see one.
    const why = await request(app).get(`/v1/admin/popups/${ios.id}/explain`).query({ identifier: asha.userId }).set(ADMIN);
    expect(why.status).toBe(200);
    expect(why.body.wouldShow).toBe(false);
    expect(why.body.checks.find((check: { key: string }) => check.key === 'platform')).toMatchObject({ ok: false });
    expect(why.body.member).toMatchObject({ platform: 'android', appVersion: '1.0.0' });
  });

  it('keeps to its dates, days and hours, its impression budget, the switch, quiet hours and returns', async () => {
    await settings({ minMinutesBetween: 0 });
    const every = { frequency: { kind: 'every_open', stopAfterTap: false } };
    await popup({ name: 'Next week', ...every, startsAt: new Date(Date.now() + 7 * 86_400_000).toISOString() });
    const ended = await popup({ name: 'Ended', ...every, startsAt: new Date(Date.now() - 86_400_000).toISOString(), endsAt: new Date(Date.now() + 86_400_000).toISOString() });
    await PopupModel.updateOne({ _id: ended.id }, { $set: { endsAt: new Date(Date.now() - 1000) } });
    // An IST hour window that excludes the hour it is now.
    const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
    await popup({ name: 'Other hours', ...every, hours: { from: (hour + 2) % 24, to: (hour + 4) % 24 } });
    const weekday = (new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())}T00:00:00Z`).getUTCDay() + 6) % 7;
    await popup({ name: 'Other day', ...every, weekdays: [(weekday + 1) % 7] });
    const budget = await popup({ name: 'Sold 1 view', ...every, maxImpressions: 1, hours: { from: hour, to: (hour + 1) % 24 }, weekdays: [weekday] });

    const asha = await member();
    const ravi = await member('Ravi Kumar');
    expect(ids((await open(asha)).body)).toEqual([budget.id]);
    await mark(asha, budget.id, 'view');
    // Its one impression is spent; nobody else gets it.
    expect(ids((await open(ravi)).body)).toEqual([]);
    const list = await request(app).get('/v1/admin/popups').set(ADMIN);
    expect(list.body.popups.find((row: { id: string }) => row.id === budget.id).state).toBe('spent');

    const any = await popup({ name: 'Any time', ...every });
    expect(ids((await open(ravi)).body)).toEqual([any.id]);
    // A return from the background is an open only when the panel says so.
    await settings({ resumeAfterMinutes: 0 });
    expect(ids((await open(ravi, 'resume')).body)).toEqual([]);
    await settings({ resumeAfterMinutes: 30, newMemberQuietHours: 24 });
    expect(ids((await open(ravi)).body)).toEqual([]);
    await settings({ newMemberQuietHours: 0, enabled: false });
    expect(ids((await open(ravi)).body)).toEqual([]);
    await settings({ enabled: true });
    expect(ids((await open(ravi)).body)).toEqual([any.id]);
  });

  it('shows a test on one phone past every rule, and keeps it out of the figures', async () => {
    const draft = await popup({ name: 'Draft', enabled: false, startsAt: new Date(Date.now() + 86_400_000).toISOString() });
    await settings({ enabled: false });
    const asha = await member();
    expect(ids((await open(asha)).body)).toEqual([]);

    const email = (await UserModel.findById(asha.userId).lean())!.email!;
    const test = await request(app).post(`/v1/admin/popups/${draft.id}/test`).set(ADMIN).send({ identifier: email.toUpperCase() });
    expect(test.status).toBe(200);
    expect(test.body.member.id).toBe(asha.userId);

    const shown = await open(asha);
    expect(shown.body.popups).toEqual([expect.objectContaining({ id: draft.id, test: true })]);
    await mark(asha, draft.id, 'view');
    await mark(asha, draft.id, 'close');
    expect((await PopupModel.findById(draft.id).lean())?.counters).toMatchObject({ views: 0, closes: 0 });
    expect(await PopupViewModel.countDocuments()).toBe(0);
    // Shown once: the next open is back to the rules.
    expect(ids((await open(asha)).body)).toEqual([]);
  });
});

describe('app-open pop-ups on the panel (RULES M14)', () => {
  it('refuses a pop-up that cannot be drawn or opens somewhere it should not', async () => {
    const send = (body: Record<string, unknown>) =>
      request(app).post('/v1/admin/popups').set(ADMIN).send({ name: 'Bad', layout: 'image', imageUrl: PICTURE, ...body });
    expect((await send({ imageUrl: null })).status).toBe(422);
    expect((await send({ layout: 'card', imageUrl: null })).status).toBe(422);
    expect((await send({ imageUrl: 'http://cdn.example.com/a.jpg' })).status).toBe(422);
    expect((await send({ link: 'javascript:alert(1)' })).status).toBe(422);
    expect((await send({ link: 'http://example.com' })).status).toBe(422);
    expect((await send({ link: 'https://user:pass@example.com' })).status).toBe(422);
    expect((await send({ layout: 'card', title: 'Hi {nickname}' })).status).toBe(422);
    expect((await send({ couponCode: 'NOPE' })).status).toBe(422);
    expect((await send({ frequency: { kind: 'cooldown' } })).status).toBe(422);
    expect((await send({ display: { closeAfterSeconds: 9 } })).status).toBe(422);
    expect(
      (await send({ startsAt: new Date(Date.now() + 86_400_000).toISOString(), endsAt: new Date().toISOString() })).status,
    ).toBe(422);
    expect((await send({ audience: { minVersion: '3.0', maxVersion: '2.9' } })).status).toBe(422);
    // A product, a screen and a web address are all fine.
    expect((await send({ link: 'product:bottle-750' })).status).toBe(201);
    expect((await send({ link: 'https://partner.example.com/offer?ref=vokve' })).status).toBe(201);
  });

  it('lists them in order with the line-up, switches, copies and deletes, and guards their pictures', async () => {
    await MediaAssetModel.create({
      _id: 'med_promo1', key: 'promo/a.jpg', url: PICTURE, filename: 'diwali.jpg', kind: 'shop', contentType: 'image/jpeg', bytes: 1000, uploadedBy: 'test',
    });
    const first = await popup({ name: 'First', priority: 5 });
    const second = await popup({ name: 'Second', priority: 1 });
    // A picture used by a pop-up moves to the promo shelf, and cannot be deleted from under it.
    expect((await MediaAssetModel.findById('med_promo1').lean())?.kind).toBe('promo');
    const blocked = await request(app).delete('/v1/admin/media/med_promo1').set(ADMIN);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toContain('pop-up');

    const list = await request(app).get('/v1/admin/popups').set(ADMIN);
    expect(list.status).toBe(200);
    expect(ids(list.body)).toEqual([first.id, second.id]);
    expect(list.body.lineUp.firstOpen).toEqual([first.id, second.id]);
    expect(list.body.settings).toMatchObject({ enabled: true, mode: 'carousel' });
    expect(list.body.options.layouts).toEqual(['image', 'card', 'fullscreen']);

    const off = await request(app).put(`/v1/admin/popups/${first.id}/switch`).set(ADMIN).send({ enabled: false });
    expect(off.body).toMatchObject({ enabled: false, state: 'off' });

    const copy = await request(app).post(`/v1/admin/popups/${second.id}/duplicate`).set(ADMIN);
    expect(copy.status).toBe(201);
    expect(copy.body).toMatchObject({ name: 'Second (copy)', enabled: false, counters: { views: 0 } });

    const detail = await request(app).get(`/v1/admin/popups/${second.id}`).query({ days: 7 }).set(ADMIN);
    expect(detail.status).toBe(200);
    expect(detail.body.results.byDay).toHaveLength(7);

    expect((await request(app).put('/v1/admin/popups/settings').set(ADMIN).send({ maxPerOpen: 9 })).status).toBe(422);

    const gone = await request(app).delete(`/v1/admin/popups/${second.id}`).set(ADMIN).send({});
    expect(gone.body).toMatchObject({ deleted: true });
    expect((await request(app).get(`/v1/admin/popups/${second.id}`).set(ADMIN)).status).toBe(404);
  });
});

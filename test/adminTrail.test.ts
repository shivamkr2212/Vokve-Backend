import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { DeviceModel } from '../src/modules/devices/models.js';
import { UserModel } from '../src/modules/identity/models.js';
import { EventModel } from '../src/modules/telemetry/models.js';
import { app, authed, signUpAndRegister, type Session } from './helpers.js';

/** The operator's key, as `test/setup.ts` configures it. */
const ADMIN = { 'x-admin-key': 'test-admin-key-test-admin-key' };
const DAY_MS = 86_400_000;

const localDay = (at: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(at);
const today = () => localDay(new Date());

async function track(session: Session, events: { name: string; screen?: string; at?: string; sessionId?: string }[]) {
  const res = await request(app)
    .post('/v1/events')
    .set(authed(session))
    .send({
      events: events.map(event => ({
        name: event.name,
        at: event.at ?? new Date().toISOString(),
        sessionId: event.sessionId ?? 'ses_1',
        ...(event.screen ? { props: { screen: event.screen } } : {}),
      })),
    });
  expect(res.status).toBe(202);
  expect(res.body.accepted).toBe(events.length);
}

describe('admin: the members behind the dashboard tiles', () => {
  it('lists the accounts the heartbeat saw, most recently here first', async () => {
    const quiet = await signUpAndRegister();
    const earlier = await signUpAndRegister();
    const latest = await signUpAndRegister();
    // Three days ago: in "this week", not in "today".
    await DeviceModel.updateOne({ _id: quiet.deviceId }, { $set: { lastSeenAt: new Date(Date.now() - 3 * DAY_MS) } });
    await DeviceModel.updateOne({ _id: earlier.deviceId }, { $set: { lastSeenAt: new Date(Date.now() - 60 * 60_000) } });

    const todayList = await request(app).get('/v1/admin/users').query({ active: 1, sort: 'seen' }).set(ADMIN);
    expect(todayList.status).toBe(200);
    expect(todayList.body.total).toBe(2);
    expect(todayList.body.data.map((row: { id: string }) => row.id)).toEqual([latest.userId, earlier.userId]);

    // The list is as long as the tile: the same read the dashboard's DAU/WAU is.
    const overview = await request(app).get('/v1/admin/analytics/overview').query({ days: 7 }).set(ADMIN);
    expect(overview.body.engagement.dau).toBe(todayList.body.total);
    const week = await request(app).get('/v1/admin/users').query({ active: 7, sort: 'seen' }).set(ADMIN);
    expect(week.body.total).toBe(overview.body.engagement.wau);
    expect(week.body.data.map((row: { id: string }) => row.id)).toEqual([latest.userId, earlier.userId, quiet.userId]);

    // It narrows with the other filters rather than replacing them.
    const narrowed = await request(app).get('/v1/admin/users').query({ active: 1, q: earlier.email }).set(ADMIN);
    expect(narrowed.body.data.map((row: { id: string }) => row.id)).toEqual([earlier.userId]);
    const nobody = await request(app).get('/v1/admin/users').query({ active: 1, platform: 'ios' }).set(ADMIN);
    expect(nobody.body.total).toBe(0);
  });

  it('pages the most-recently-seen order, and puts accounts never seen last', async () => {
    const first = await signUpAndRegister();
    const second = await signUpAndRegister();
    const unseen = await signUpAndRegister();
    await DeviceModel.updateOne({ _id: first.deviceId }, { $set: { lastSeenAt: new Date(Date.now() - 2 * 60_000) } });
    await DeviceModel.updateOne({ _id: second.deviceId }, { $set: { lastSeenAt: new Date(Date.now() - 60_000) } });
    await DeviceModel.updateOne({ _id: unseen.deviceId }, { $set: { revokedAt: new Date() } });

    const one = await request(app).get('/v1/admin/users').query({ sort: 'seen', limit: 2 }).set(ADMIN);
    expect(one.body.total).toBe(3);
    expect(one.body.data.map((row: { id: string }) => row.id)).toEqual([second.userId, first.userId]);
    const two = await request(app).get('/v1/admin/users').query({ sort: 'seen', limit: 2, offset: 2 }).set(ADMIN);
    expect(two.body.data.map((row: { id: string }) => row.id)).toEqual([unseen.userId]);
  });

  it('lists the accounts that signed up inside the window', async () => {
    const old = await signUpAndRegister();
    const fresh = await signUpAndRegister();
    // Straight to the collection: Mongoose's timestamps keep `createdAt` out of an update.
    await UserModel.collection.updateOne({ _id: old.userId as never }, { $set: { createdAt: new Date(Date.now() - 40 * DAY_MS) } });

    const res = await request(app).get('/v1/admin/users').query({ joined: 30 }).set(ADMIN);
    expect(res.body.data.map((row: { id: string }) => row.id)).toEqual([fresh.userId]);
  });
});

describe('admin: the trail across every member', () => {
  it('counts who opened a screen, and names them', async () => {
    const asha = await signUpAndRegister();
    const ravi = await signUpAndRegister();
    const neha = await signUpAndRegister();
    await track(asha, [
      { name: 'screen_view', screen: 'Home', sessionId: 'ses_a1' },
      { name: 'screen_view', screen: 'Home', sessionId: 'ses_a2' },
      { name: 'water_logged', screen: 'Home', sessionId: 'ses_a2' },
    ]);
    await track(ravi, [{ name: 'screen_view', screen: 'Home', sessionId: 'ses_r1' }]);
    await track(neha, [{ name: 'screen_view', screen: 'Shop', sessionId: 'ses_n1' }]);

    const summary = await request(app).get('/v1/admin/activity/summary').query({ screen: 'Home', days: 7 }).set(ADMIN);
    expect(summary.status).toBe(200);
    expect(summary.body.window).toMatchObject({ to: today(), days: 7, timezone: 'Asia/Kolkata' });
    expect(summary.body).toMatchObject({ events: 4, screenViews: 3, members: 2, sessions: 3 });
    // Every day of the window, the quiet ones as zeros.
    expect(summary.body.byDay).toHaveLength(7);
    expect(summary.body.byDay.at(-1)).toEqual({ date: today(), members: 2, events: 4 });
    // The pickers are the whole window, not narrowed by the pick.
    expect(summary.body.screens).toEqual([
      { screen: 'Home', views: 3, members: 2 },
      { screen: 'Shop', views: 1, members: 1 },
    ]);
    expect(summary.body.actions).toEqual([
      { name: 'screen_view', count: 4, members: 3 },
      { name: 'water_logged', count: 1, members: 1 },
    ]);

    const members = await request(app).get('/v1/admin/activity/members').query({ screen: 'Home', sort: 'most' }).set(ADMIN);
    expect(members.status).toBe(200);
    expect(members.body.total).toBe(2);
    expect(members.body.data[0]).toMatchObject({
      member: { id: asha.userId, email: asha.email, deleted: false },
      events: 3,
      screenViews: 2,
      visits: 2,
    });
    expect(members.body.data[1]).toMatchObject({ member: { id: ravi.userId }, events: 1, visits: 1 });

    // Opens alone: the event narrows with the screen.
    const opens = await request(app)
      .get('/v1/admin/activity/members')
      .query({ screen: 'Home', name: 'screen_view' })
      .set(ADMIN);
    expect(opens.body.data.map((row: { events: number }) => row.events).sort()).toEqual([1, 2]);
  });

  it('lists the matching events newest first, each naming its member, and pages them', async () => {
    const asha = await signUpAndRegister();
    const ravi = await signUpAndRegister();
    await track(asha, [{ name: 'screen_view', screen: 'Home' }]);
    await track(ravi, [{ name: 'screen_view', screen: 'Home' }]);
    await track(ravi, [{ name: 'screen_view', screen: 'Shop' }]);

    const first = await request(app).get('/v1/admin/activity').query({ screen: 'Home', limit: 1 }).set(ADMIN);
    expect(first.status).toBe(200);
    expect(first.body.data).toHaveLength(1);
    expect(first.body.data[0]).toMatchObject({ name: 'screen_view', screen: 'Home', member: { id: ravi.userId } });
    expect(first.body.nextCursor).toBeTruthy();

    const second = await request(app)
      .get('/v1/admin/activity')
      .query({ screen: 'Home', limit: 1, cursor: first.body.nextCursor })
      .set(ADMIN);
    expect(second.body.data[0].member.id).toBe(asha.userId);
    expect(second.body.nextCursor).toBeNull();

    // Sent late from offline: it arrived last, and it is listed where it happened.
    const anHourAgo = new Date(Date.now() - 60 * 60_000).toISOString();
    await track(ravi, [{ name: 'screen_view', screen: 'Home', at: anHourAgo }]);
    const all = await request(app).get('/v1/admin/activity').query({ screen: 'Home' }).set(ADMIN);
    expect(all.body.data.map((row: { at: string }) => row.at).at(-1)).toBe(anHourAgo);

    const forged = await request(app).get('/v1/admin/activity').query({ cursor: 'not-a-cursor' }).set(ADMIN);
    expect(forged.status).toBe(422);
  });

  it('reads a window of local days, and the platform it was on', async () => {
    const asha = await signUpAndRegister();
    const yesterday = new Date(Date.now() - DAY_MS);
    await track(asha, [
      { name: 'screen_view', screen: 'Home', at: yesterday.toISOString() },
      { name: 'screen_view', screen: 'Home' },
    ]);
    await EventModel.create({
      _id: 'evt_ios_1', userId: asha.userId, deviceId: asha.deviceId, name: 'screen_view', screen: 'Home',
      at: new Date(), receivedAt: new Date(), platform: 'ios',
    });

    const day = localDay(yesterday);
    const oneDay = await request(app).get('/v1/admin/activity/summary').query({ from: day, to: day }).set(ADMIN);
    expect(oneDay.body.window).toMatchObject({ from: day, to: day, days: 1 });
    expect(oneDay.body.events).toBe(1);

    const ios = await request(app).get('/v1/admin/activity/summary').query({ platform: 'ios', days: 1 }).set(ADMIN);
    expect(ios.body).toMatchObject({ events: 1, members: 1 });
  });

  it('refuses a window that is backwards, too long, or not a day', async () => {
    const backwards = await request(app).get('/v1/admin/activity/summary').query({ from: '2026-05-10', to: '2026-05-01' }).set(ADMIN);
    expect(backwards.status).toBe(422);
    const tooLong = await request(app).get('/v1/admin/activity/members').query({ from: '2026-01-01', to: '2026-06-01' }).set(ADMIN);
    expect(tooLong.status).toBe(422);
    const notADay = await request(app).get('/v1/admin/activity').query({ from: '2026-02-31' }).set(ADMIN);
    expect(notADay.status).toBe(422);
  });

  it('answers the admin key alone', async () => {
    expect((await request(app).get('/v1/admin/activity/summary')).status).toBe(401);
    expect((await request(app).get('/v1/admin/activity/members')).status).toBe(401);
    expect((await request(app).get('/v1/admin/activity')).status).toBe(401);
  });
});

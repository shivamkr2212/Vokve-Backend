import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { hashToken } from '../src/lib/tokens.js';
import { DeviceModel } from '../src/modules/devices/models.js';
import { RefreshTokenModel, SessionEndModel } from '../src/modules/identity/models.js';
import { app, authed, baseHeaders, signUpAndRegister, type Session } from './helpers.js';

/**
 * The sign-out log (D-146): every way a phone stops being signed in says
 * why, at the moment the phone is turned away.
 */

const ADMIN = { 'x-admin-key': 'test-admin-key-test-admin-key' };
const PASSWORD = 'walk1000steps';

let installs = 0;

/** The same account signed in on another phone (or a fresh install of one). */
async function anotherPhone(session: Session, vendorId = `other-vendor-${Date.now()}-${(installs += 1)}`) {
  const signIn = await request(app).post('/v1/auth/sign-in').set(baseHeaders).send({ email: session.email, password: PASSWORD });
  expect(signIn.status).toBe(200);
  const register = await request(app).post('/v1/devices/register').set(baseHeaders)
    .set('authorization', `Bearer ${signIn.body.tokens.accessToken}`)
    .set('x-vokve-refresh-token', signIn.body.tokens.refreshToken)
    .send({ installId: `install-b-${Date.now()}-${installs}`, vendorId, platform: 'android',
      profile: { brand: 'Xiaomi', model: 'Redmi 12', osVersion: '14', isEmulator: false, app: { version: '1.2.0', build: '4' } } });
  expect(register.status).toBe(200);
  return {
    ...session,
    accessToken: signIn.body.tokens.accessToken as string,
    refreshToken: signIn.body.tokens.refreshToken as string,
    deviceId: register.body.deviceId as string,
  };
}

const refresh = (s: { refreshToken: string; deviceId?: string }) =>
  request(app).post('/v1/auth/refresh').set({ ...baseHeaders, ...(s.deviceId ? { 'x-vokve-device-id': s.deviceId } : {}) })
    .send({ refreshToken: s.refreshToken });

const endsOf = (userId: string) => SessionEndModel.find({ userId }).sort({ at: -1 }).lean();

describe('sign-out log (D-146)', () => {
  it('records the sign-out the member asked for, with where they pressed it', async () => {
    const s = await signUpAndRegister();
    const out = await request(app).post('/v1/auth/sign-out').set(authed(s)).send({ reason: 'signed_out', screen: 'account' });
    expect(out.status).toBe(200);
    const [end] = await endsOf(s.userId);
    expect(end).toMatchObject({ reason: 'signed_out', source: 'server', deviceId: s.deviceId, detail: 'Pressed on account' });
    expect((await RefreshTokenModel.findOne({ tokenHash: hashToken(s.refreshToken) }).lean())?.revokedReason).toBe('signed_out');
  });

  it('never refuses a sign-out for what it said about itself', async () => {
    const s = await signUpAndRegister();
    const out = await request(app).post('/v1/auth/sign-out').set(authed(s)).send({ reason: 'from_a_future_build', screen: 42 });
    expect(out.status).toBe(200);
    expect((await endsOf(s.userId))[0]).toMatchObject({ reason: 'signed_out' });
    const bare = await signUpAndRegister();
    expect((await request(app).post('/v1/auth/sign-out').set(authed(bare))).status).toBe(200);
  });

  it('keeps the Apple disconnect the phone saw', async () => {
    const s = await signUpAndRegister();
    await request(app).post('/v1/auth/sign-out').set(authed(s)).send({ reason: 'apple_disconnected' });
    expect((await endsOf(s.userId))[0]).toMatchObject({ reason: 'apple_disconnected' });
  });

  it('tells a password changed on one phone apart when the other phone is turned away', async () => {
    const a = await signUpAndRegister();
    const b = await anotherPhone(a);
    expect((await request(app).put('/v1/me/password').set(authed(a)).send({ currentPassword: PASSWORD, newPassword: 'newpass123' })).status).toBe(200);
    // Nothing is logged until phone B actually finds out.
    expect(await endsOf(a.userId)).toHaveLength(0);

    expect((await refresh(b)).status).toBe(401);
    const [end] = await endsOf(a.userId);
    expect(end).toMatchObject({ reason: 'password_changed', deviceId: b.deviceId, method: 'password', appVersion: '1.0.0' });
    expect(end.endedAt).toBeInstanceOf(Date);

    // The app asking again with the same dead token does not write it twice.
    expect((await refresh(b)).status).toBe(401);
    expect(await endsOf(a.userId)).toHaveLength(1);
  });

  it('says which other-phone action ended it: sign out others, remove a device', async () => {
    const a = await signUpAndRegister();
    const b = await anotherPhone(a);
    await request(app).post('/v1/me/sessions/revoke-others').set(authed(a));
    await refresh(b);
    expect((await endsOf(a.userId))[0]).toMatchObject({ reason: 'signed_out_elsewhere' });

    const c = await signUpAndRegister();
    const d = await anotherPhone(c);
    expect((await request(app).delete(`/v1/me/devices/${d.deviceId}`).set(authed(c))).status).toBe(200);
    await refresh(d);
    expect((await endsOf(c.userId))[0]).toMatchObject({ reason: 'device_removed', deviceId: d.deviceId });
  });

  it('records a session that ran out', async () => {
    const s = await signUpAndRegister();
    await RefreshTokenModel.updateOne({ tokenHash: hashToken(s.refreshToken) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await refresh(s)).status).toBe(401);
    expect((await endsOf(s.userId))[0]).toMatchObject({ reason: 'expired' });
  });

  it('records a token the server has no record of — but only for a phone it knows', async () => {
    const s = await signUpAndRegister();
    expect((await refresh({ refreshToken: 'never-issued-token-xyz', deviceId: s.deviceId })).status).toBe(401);
    expect((await endsOf(s.userId))[0]).toMatchObject({ reason: 'session_not_found', deviceId: s.deviceId });

    const before = await SessionEndModel.countDocuments();
    expect((await refresh({ refreshToken: 'made-up-token', deviceId: 'dev_made_up' })).status).toBe(401);
    expect((await refresh({ refreshToken: 'made-up-token-2' })).status).toBe(401);
    expect(await SessionEndModel.countDocuments()).toBe(before);
  });

  it('records a token presented twice as reuse', async () => {
    const s = await signUpAndRegister();
    const next = await refresh(s);
    expect((await refresh({ refreshToken: next.body.refreshToken, deviceId: s.deviceId })).status).toBe(200);
    // The first token comes back after its 30 s and its successor was used.
    await RefreshTokenModel.updateOne({ tokenHash: hashToken(s.refreshToken) }, { $set: { supersededAt: new Date(Date.now() - 31_000) } });
    expect((await refresh(s)).status).toBe(401);
    expect((await endsOf(s.userId))[0]).toMatchObject({ reason: 'token_reuse' });
  });

  it('records a refresh from a phone that lost its device id as a mismatch', async () => {
    const s = await signUpAndRegister();
    expect((await refresh({ refreshToken: s.refreshToken })).status).toBe(401);
    const [end] = await endsOf(s.userId);
    expect(end).toMatchObject({ reason: 'device_mismatch', deviceId: s.deviceId });
    expect(end.detail).toContain('no device id');
  });

  describe('what a refusal says about counting (D-147)', () => {
    const openPeriods = async (deviceId: string) =>
      (await DeviceModel.findById(deviceId, { counting: 1 }).lean())?.counting?.filter(period => !period.to).length;

    it('nothing, when the session was only lost — the phone\'s counting is still open', async () => {
      const ran = await signUpAndRegister();
      await RefreshTokenModel.updateOne({ tokenHash: hashToken(ran.refreshToken) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      const expired = await refresh(ran);
      expect(expired.status).toBe(401);
      expect(expired.body.error.details).toBeNull();
      expect(await openPeriods(ran.deviceId)).toBe(1);

      const a = await signUpAndRegister();
      const b = await anotherPhone(a);
      await request(app).put('/v1/me/password').set(authed(a)).send({ currentPassword: PASSWORD, newPassword: 'newpass123' });
      expect((await refresh(b)).body.error.details).toBeNull();
      expect(await openPeriods(b.deviceId)).toBe(1);
    });

    it('that it stopped, when the member ended it — and it did', async () => {
      const a = await signUpAndRegister();
      const b = await anotherPhone(a);
      await request(app).post('/v1/me/sessions/revoke-others').set(authed(a));
      expect((await refresh(b)).body.error.details).toEqual({ countingStopped: true });
      expect(await openPeriods(b.deviceId)).toBe(0);

      const c = await signUpAndRegister();
      const d = await anotherPhone(c);
      await request(app).delete(`/v1/me/devices/${d.deviceId}`).set(authed(c));
      expect((await refresh(d)).body.error.details).toEqual({ countingStopped: true });
      expect(await openPeriods(d.deviceId)).toBe(0);
    });

    it('signing back in after a lost session carries on with the same period', async () => {
      const s = await signUpAndRegister();
      await RefreshTokenModel.updateOne({ tokenHash: hashToken(s.refreshToken) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      await refresh(s);
      const before = (await DeviceModel.findById(s.deviceId, { counting: 1 }).lean())?.counting;
      const back = await request(app).post('/v1/auth/sign-in').set({ ...baseHeaders, 'x-vokve-device-id': s.deviceId })
        .send({ email: s.email, password: PASSWORD });
      expect(back.status).toBe(200);
      expect((await DeviceModel.findById(s.deviceId, { counting: 1 }).lean())?.counting).toEqual(before);
    });
  });

  it('infers a cleared or reinstalled app from a fresh install of the same phone', async () => {
    const s = await signUpAndRegister();
    // Same ANDROID_ID as the first install (the helper's vendor id), new install id.
    const { DeviceModel } = await import('../src/modules/devices/models.js');
    const first = await DeviceModel.findById(s.deviceId).lean();
    const fresh = await anotherPhone(s, first!.vendorId!);
    const ends = await endsOf(s.userId);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ reason: 'app_data_cleared', deviceId: s.deviceId });
    // A second sign-in on another fresh install does not repeat it.
    await anotherPhone(fresh, first!.vendorId!);
    expect((await endsOf(s.userId)).filter(end => end.deviceId === s.deviceId)).toHaveLength(1);
  });

  it('does not infer anything when the old install had signed out', async () => {
    const s = await signUpAndRegister();
    await request(app).post('/v1/auth/sign-out').set(authed(s));
    const { DeviceModel } = await import('../src/modules/devices/models.js');
    const first = await DeviceModel.findById(s.deviceId).lean();
    await anotherPhone(s, first!.vendorId!);
    expect((await endsOf(s.userId)).map(end => end.reason)).toEqual(['signed_out']);
  });

  describe('what only the phone could see', () => {
    const report = (userId: string, id = `rep-${Date.now()}-${Math.random()}`) => ({
      id, userId, reason: 'keychain_error', at: new Date(Date.now() - 3_600_000).toISOString(),
      detail: 'KeyStoreException: Could not decrypt', appVersion: '1.2.0',
    });

    it('keeps its own account\'s reports once, and drops another account\'s', async () => {
      const s = await signUpAndRegister();
      const own = report(s.userId);
      const res = await request(app).post('/v1/me/session-ends').set(authed(s))
        .send({ reports: [own, own, report('usr_somebody_else')] });
      expect(res.status).toBe(200);
      expect(res.body.accepted).toBe(2);
      const ends = await endsOf(s.userId);
      expect(ends).toHaveLength(1);
      expect(ends[0]).toMatchObject({ reason: 'keychain_error', source: 'app', detail: 'KeyStoreException: Could not decrypt' });
      expect(await SessionEndModel.countDocuments({ userId: 'usr_somebody_else' })).toBe(0);
    });

    it('refuses a reason the server would know itself', async () => {
      const s = await signUpAndRegister();
      const res = await request(app).post('/v1/me/session-ends').set(authed(s))
        .send({ reports: [{ ...report(s.userId), reason: 'password_changed' }] });
      expect(res.status).toBe(422);
    });
  });

  describe('the panel', () => {
    it('lists one member\'s sign-outs with the phone behind each', async () => {
      const a = await signUpAndRegister();
      const b = await anotherPhone(a);
      await request(app).post('/v1/me/sessions/revoke-others').set(authed(a));
      await refresh(b);
      const res = await request(app).get(`/v1/admin/users/${a.userId}/sign-outs`).set(ADMIN);
      expect(res.status).toBe(200);
      expect(res.body.total).toBe(1);
      expect(res.body.data[0]).toMatchObject({ reason: 'signed_out_elsewhere', model: 'Redmi 12', deviceId: b.deviceId });
    });

    it('counts the fleet by reason and leaves chosen sign-outs out of "auto"', async () => {
      const a = await signUpAndRegister();
      await request(app).post('/v1/auth/sign-out').set(authed(a));
      const s = await signUpAndRegister();
      await refresh({ refreshToken: 'never-issued-for-fleet', deviceId: s.deviceId });

      const auto = await request(app).get('/v1/admin/sign-outs').query({ days: 1 }).set(ADMIN);
      expect(auto.status).toBe(200);
      expect(auto.body.data.every((row: { reason: string }) => row.reason !== 'signed_out')).toBe(true);
      expect(auto.body.data.some((row: { member: { id: string } | null }) => row.member?.id === s.userId)).toBe(true);
      const tiles = new Map(auto.body.byReason.map((entry: { reason: string; chosen: boolean }) => [entry.reason, entry]));
      expect(tiles.get('signed_out')).toMatchObject({ chosen: true });
      expect(tiles.get('session_not_found')).toMatchObject({ chosen: false });

      const chosen = await request(app).get('/v1/admin/sign-outs').query({ days: 1, kind: 'chosen' }).set(ADMIN);
      expect(chosen.body.data.every((row: { reason: string }) => row.reason === 'signed_out' || row.reason === 'signed_out_offline')).toBe(true);
    });
  });
});

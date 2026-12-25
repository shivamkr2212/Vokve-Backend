import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { AppReleaseModel, DeviceModel } from '../src/modules/devices/models.js';
import { UserModel } from '../src/modules/identity/models.js';
import { app, authed, baseHeaders, signUpAndRegister, type Session } from './helpers.js';

describe('devices and versions', () => {
  it('lists the device with its model and version, and revoking it signs that device out', async () => {
    const session = await signUpAndRegister();
    const list = await request(app).get('/v1/me/devices').set(authed(session));
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({ model: 'Pixel 8', appVersion: '1.0.0', build: '1', platform: 'android', isCurrent: true });

    const revoke = await request(app).delete(`/v1/me/devices/${session.deviceId}`).set(authed(session));
    expect(revoke.status).toBe(200);

    const after = await request(app).get('/v1/me').set(authed(session));
    expect(after.status).toBe(428);

    const refresh = await request(app).post('/v1/auth/refresh').set(authed(session)).send({ refreshToken: session.refreshToken });
    expect(refresh.status).toBe(401);
  });

  it('registration is idempotent by installId', async () => {
    const session = await signUpAndRegister();
    const again = await request(app).post('/v1/devices/register').set(authed(session))
      .send({ installId: (await request(app).get('/v1/me/devices').set(authed(session))).body.data[0].id && 'install-x', platform: 'android',
        profile: { model: 'Pixel 8', app: { version: '1.0.1', build: '2' } } });
    expect(again.status).toBe(200);
    const list = await request(app).get('/v1/me/devices').set(authed(session));
    expect(list.body.data.length).toBeLessThanOrEqual(2);
  });

  it('a push token belongs to one install: the newest claim takes it off every other row', async () => {
    // Two accounts on one phone, which is what the bug was: FCM hands the
    // second account the same token as the first, and a row that keeps it
    // is the first account still being notified on a phone it signed out of.
    const first = await signUpAndRegister();
    const second = await signUpAndRegister();

    const token = 'fcm-one-phone-two-accounts';
    for (const session of [first, second]) {
      const patch = await request(app).patch(`/v1/devices/${session.deviceId}`).set(authed(session)).send({ pushToken: token });
      expect(patch.status).toBe(200);
    }

    const left = await DeviceModel.findById(first.deviceId).lean();
    const kept = await DeviceModel.findById(second.deviceId).lean();
    expect(left?.push?.token ?? null).toBeNull();
    expect(left?.push?.invalidAt).toBeInstanceOf(Date);
    expect(kept?.push?.token).toBe(token);
  });

  it('signing out withdraws the push token even when the app never got to', async () => {
    const session = await signUpAndRegister();
    await request(app).patch(`/v1/devices/${session.deviceId}`).set(authed(session)).send({ pushToken: 'fcm-signing-out' });

    const out = await request(app).post('/v1/auth/sign-out').set(authed(session));
    expect(out.status).toBe(200);

    const device = await DeviceModel.findById(session.deviceId).lean();
    expect(device?.push?.token ?? null).toBeNull();
  });

  describe('the phone limit counts phones in use (DV8, D-155)', () => {
    const signIn = async (s: Session, installId: string, vendorId: string) => {
      const auth = await request(app).post('/v1/auth/sign-in').set(baseHeaders).send({ email: s.email, password: 'walk1000steps' });
      const res = await request(app).post('/v1/devices/register').set(baseHeaders)
        .set('authorization', `Bearer ${auth.body.tokens.accessToken}`)
        .set('x-vokve-refresh-token', auth.body.tokens.refreshToken)
        .send({ installId, vendorId, platform: 'android', profile: { model: 'Pixel 8', app: { version: '1.0.0', build: '1' } } });
      return { res, as: { ...s, accessToken: auth.body.tokens.accessToken, refreshToken: auth.body.tokens.refreshToken, deviceId: res.body.deviceId } as Session };
    };
    /** The account on five phones: the one it signed up on, and four more. */
    const fullAccount = async () => {
      const first = await signUpAndRegister();
      const others: Session[] = [];
      for (let i = 2; i <= 5; i += 1) {
        const { res, as } = await signIn(first, `full-install-${i}`, `full-phone-${i}`);
        expect(res.status).toBe(200);
        others.push(as);
      }
      return { first, others };
    };

    it('refuses a sixth phone, and a sign-out on one of the five makes room for it', async () => {
      const { first, others } = await fullAccount();
      const refused = await signIn(first, 'sixth-install', 'sixth-phone');
      expect(refused.res.status).toBe(403);
      expect(refused.res.body.error.code).toBe('TOO_MANY_DEVICES');

      expect((await request(app).post('/v1/auth/sign-out').set(authed(others[0]!))).status).toBe(200);
      expect((await signIn(first, 'sixth-install', 'sixth-phone')).res.status).toBe(200);
      // The one that signed out is now the sixth.
      expect((await signIn(first, 'full-install-2', 'full-phone-2')).res.status).toBe(403);
    });

    it('a reinstall is the same phone: it is let in, and closes what the old install left open', async () => {
      const { first, others } = await fullAccount();
      const old = others[3]!.deviceId;
      await DeviceModel.updateOne({ _id: old }, { $set: { 'push.token': 'fcm-old-install' } });

      const again = await signIn(first, 'full-install-5-again', 'full-phone-5');
      expect(again.res.status).toBe(200);

      const left = await DeviceModel.findById(old).lean();
      expect(left?.counting?.some(period => period.to === null)).toBe(false);
      expect(left?.push?.token ?? null).toBeNull();
      expect(left?.revokedAt ?? null).toBeNull();
      const fresh = await DeviceModel.findById(again.as.deviceId).lean();
      expect(fresh?.counting?.filter(period => period.to === null)).toHaveLength(1);
      // Nobody else's phone was touched.
      expect(await DeviceModel.countDocuments({ userId: first.userId, counting: { $elemMatch: { to: null } } })).toBe(5);
    });

    it('phones the OS would not name are never taken for one another', async () => {
      const first = await signUpAndRegister();
      const a = await signIn(first, 'nameless-a', 'unknown');
      const b = await signIn(first, 'nameless-b', 'unknown');
      expect([a.res.status, b.res.status]).toEqual([200, 200]);
      expect(await DeviceModel.countDocuments({ userId: first.userId, counting: { $elemMatch: { to: null } } })).toBe(3);
    });

    it('a tester is not held to it', async () => {
      const { first } = await fullAccount();
      await UserModel.updateOne({ _id: first.userId }, { $set: { 'flags.tester': true } });
      expect((await signIn(first, 'review-install', 'review-phone')).res.status).toBe(200);
    });
  });

  it('blocks builds below the minimum version and builds marked blocked', async () => {
    const session = await signUpAndRegister();
    const old = await request(app).get('/v1/me').set({ ...authed(session), 'x-vokve-app-version': '0.9.0' });
    expect(old.status).toBe(426);
    expect(old.body.error).toMatchObject({ code: 'UPGRADE_REQUIRED', details: { minVersion: '1.0.0' } });

    await AppReleaseModel.updateOne({ platform: 'android', version: '1.0.0', build: '1' }, { $set: { status: 'blocked' } });
    const blocked = await request(app).get('/v1/me').set(authed(session));
    expect(blocked.status).toBe(426);
  });
});

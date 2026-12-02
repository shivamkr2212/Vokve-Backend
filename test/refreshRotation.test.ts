import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { hashToken } from '../src/lib/tokens.js';
import { RefreshTokenModel } from '../src/modules/identity/models.js';
import { AuditLogModel } from '../src/modules/platform/models.js';
import { app, authed, baseHeaders, signUpAndRegister } from './helpers.js';

/**
 * Refresh-token rotation (RULES Z1): every refresh retires the token it was
 * given, a retired token is answered again only when that cannot be theft,
 * and a token presented twice ends the session on that phone.
 */

const refresh = (refreshToken: string, deviceId?: string) =>
  request(app).post('/v1/auth/refresh').set({ ...baseHeaders, ...(deviceId ? { 'x-vokve-device-id': deviceId } : {}) }).send({ refreshToken });

/** Moves a retired token past its 30 s window, as if the phone came back later. */
const afterGrace = (token: string) =>
  RefreshTokenModel.updateOne({ tokenHash: hashToken(token) }, { $set: { supersededAt: new Date(Date.now() - 31_000) } });

const reuseLogged = (userId: string) => AuditLogModel.exists({ action: 'session.refresh_reuse', subjectId: userId });

describe('refresh rotation (RULES Z1)', () => {
  it('answers with a new pair, and the new access token works', async () => {
    const s = await signUpAndRegister();
    const next = await refresh(s.refreshToken, s.deviceId);
    expect(next.status).toBe(200);
    expect(next.body.refreshToken).not.toBe(s.refreshToken);
    const me = await request(app).get('/v1/me').set({ ...authed(s), authorization: `Bearer ${next.body.accessToken}` });
    expect(me.status).toBe(200);
  });

  it('answers the old token again inside 30 s — a request that raced the refresh', async () => {
    const s = await signUpAndRegister();
    expect((await refresh(s.refreshToken, s.deviceId)).status).toBe(200);
    expect((await refresh(s.refreshToken, s.deviceId)).status).toBe(200);
    expect(await reuseLogged(s.userId)).toBeNull();
  });

  describe('an answer that never reached the phone', () => {
    it('is recovered later from the old token while the new one was never used', async () => {
      const s = await signUpAndRegister();
      const lost = await refresh(s.refreshToken, s.deviceId);
      expect(lost.status).toBe(200);
      await afterGrace(s.refreshToken);

      const again = await refresh(s.refreshToken, s.deviceId);
      expect(again.status).toBe(200);
      // The recovered session goes on rotating normally.
      expect((await refresh(again.body.refreshToken, s.deviceId)).status).toBe(200);
      expect(await reuseLogged(s.userId)).toBeNull();
      expect(await AuditLogModel.exists({ action: 'session.refresh_recovered', subjectId: s.userId })).toBeTruthy();
      // The token in the lost answer is out of use.
      const replaced = await RefreshTokenModel.findOne({ tokenHash: hashToken(lost.body.refreshToken) }).lean();
      expect(replaced).toMatchObject({ revokedReason: 'replaced' });
    });

    it('is recovered again when the recovery\'s own answer is lost too', async () => {
      const s = await signUpAndRegister();
      expect((await refresh(s.refreshToken, s.deviceId)).status).toBe(200);
      await afterGrace(s.refreshToken);
      expect((await refresh(s.refreshToken, s.deviceId)).status).toBe(200);
      await afterGrace(s.refreshToken);
      const third = await refresh(s.refreshToken, s.deviceId);
      expect(third.status).toBe(200);
      expect((await refresh(third.body.refreshToken, s.deviceId)).status).toBe(200);
    });

    it('answers the app asking again right after a recovery', async () => {
      const s = await signUpAndRegister();
      expect((await refresh(s.refreshToken, s.deviceId)).status).toBe(200);
      await afterGrace(s.refreshToken);
      expect((await refresh(s.refreshToken, s.deviceId)).status).toBe(200);
      // Its first try timed out on the phone, so it asks again at once.
      const retry = await refresh(s.refreshToken, s.deviceId);
      expect(retry.status).toBe(200);
      expect((await refresh(retry.body.refreshToken, s.deviceId)).status).toBe(200);
    });

    it('is not recovered from another device', async () => {
      const s = await signUpAndRegister();
      const kept = await refresh(s.refreshToken, s.deviceId);
      await afterGrace(s.refreshToken);
      expect((await refresh(s.refreshToken, 'dev_not_this_phone')).status).toBe(401);
      // Treated as the copy it is: the session on the phone ends with it.
      expect((await refresh(kept.body.refreshToken, s.deviceId)).status).toBe(401);
      expect(await reuseLogged(s.userId)).toBeTruthy();
    });
  });

  describe('a token presented twice', () => {
    it('ends the session when the old one comes back after the new one was used', async () => {
      const s = await signUpAndRegister();
      const second = await refresh(s.refreshToken, s.deviceId);
      const third = await refresh(second.body.refreshToken, s.deviceId);
      expect(third.status).toBe(200);
      await afterGrace(s.refreshToken);

      expect((await refresh(s.refreshToken, s.deviceId)).status).toBe(401);
      // Everything on that phone goes, the newest token included.
      expect((await refresh(third.body.refreshToken, s.deviceId)).status).toBe(401);
      expect(await reuseLogged(s.userId)).toBeTruthy();
    });

    it('ends it when somebody who copied the old token wins a refresh and the member then refreshes', async () => {
      const s = await signUpAndRegister();
      // The member refreshes and has the new token…
      const member = await refresh(s.refreshToken, s.deviceId);
      await afterGrace(s.refreshToken);
      // …a copy of the old one is presented before the member uses theirs,
      // and looks exactly like a lost answer, so it is answered…
      const copy = await refresh(s.refreshToken, s.deviceId);
      expect(copy.status).toBe(200);
      // …and the member's next refresh shows there are two holders.
      expect((await refresh(member.body.refreshToken, s.deviceId)).status).toBe(401);
      expect((await refresh(copy.body.refreshToken, s.deviceId)).status).toBe(401);
      expect(await reuseLogged(s.userId)).toBeTruthy();
    });

    it('leaves the member\'s other phones alone', async () => {
      const s = await signUpAndRegister();
      const other = await request(app).post('/v1/auth/sign-in').set(baseHeaders).send({ email: s.email, password: 'walk1000steps' });
      expect(other.status).toBe(200);
      const second = await refresh(s.refreshToken, s.deviceId);
      await refresh(second.body.refreshToken, s.deviceId);
      await afterGrace(s.refreshToken);
      expect((await refresh(s.refreshToken, s.deviceId)).status).toBe(401);
      expect((await refresh(other.body.tokens.refreshToken)).status).toBe(200);
    });
  });

  it('a token ended by signing out is refused without ending anything else', async () => {
    const s = await signUpAndRegister();
    expect((await request(app).post('/v1/auth/sign-out').set(authed(s))).status).toBe(200);
    expect((await refresh(s.refreshToken, s.deviceId)).status).toBe(401);
    expect(await reuseLogged(s.userId)).toBeNull();
  });

  it('a row from before `supersededAt` was recorded still has its window, from `updatedAt`', async () => {
    const s = await signUpAndRegister();
    const next = await refresh(s.refreshToken, s.deviceId);
    await refresh(next.body.refreshToken, s.deviceId);
    await RefreshTokenModel.collection.updateOne(
      { tokenHash: hashToken(s.refreshToken) },
      { $set: { supersededAt: null, updatedAt: new Date(Date.now() - 31_000) } },
    );
    expect((await refresh(s.refreshToken, s.deviceId)).status).toBe(401);
    expect(await reuseLogged(s.userId)).toBeTruthy();
  });
});

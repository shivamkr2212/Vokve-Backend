import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { checkSignIn, hashPassword, isPasswordHash, needsRehash, passwordTiming, verifyPassword } from '../src/lib/passwords.js';
import { UserModel } from '../src/modules/identity/models.js';
import { StaffModel } from '../src/modules/staff/models.js';
import { app, baseHeaders, signUpAndRegister } from './helpers.js';

/** RULES Z2: Argon2id for every new password, and the bcrypt ones still good until their owner signs in. */
afterEach(() => {
  passwordTiming.refusalFloorMs = 0;
});

describe('password hashes', () => {
  it('writes Argon2id and checks both kinds', async () => {
    const fresh = await hashPassword('walk1000steps');
    expect(fresh).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword('walk1000steps', fresh)).toBe(true);
    expect(await verifyPassword('walk1000step', fresh)).toBe(false);

    const old = await bcrypt.hash('walk1000steps', 4);
    expect(await verifyPassword('walk1000steps', old)).toBe(true);
    expect(await verifyPassword('something else', old)).toBe(false);
    expect([needsRehash(old), needsRehash(fresh)]).toEqual([true, false]);
  });

  it('never matches a string that is not a password, nor a missing account', async () => {
    for (const stored of ['google:123', 'claimed:usr_1:1', 'deleted:1', '', '$argon2id$broken', null]) {
      expect(await verifyPassword('google:123', stored)).toBe(false);
    }
    expect(['google:1', 'deleted:1'].some(isPasswordHash)).toBe(false);
  });

  it('refuses in the same time whatever refused it', async () => {
    passwordTiming.refusalFloorMs = 120;
    const fresh = await hashPassword('walk1000steps');
    for (const stored of [null, 'google:1', fresh]) {
      const startedAt = performance.now();
      expect(await checkSignIn('wrong', stored)).toBe(false);
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(115);
    }
  });
});

describe('signing in with an older hash', () => {
  it('signs a member in and rewrites their hash, once', async () => {
    const session = await signUpAndRegister();
    const old = await bcrypt.hash('older1password', 4);
    await UserModel.updateOne({ _id: session.userId }, { $set: { passwordHash: old } });

    const signIn = (password: string) => request(app).post('/v1/auth/sign-in').set(baseHeaders).send({ email: session.email, password });
    expect((await signIn('wrong1password')).status).toBe(401);
    expect((await UserModel.findById(session.userId).lean())!.passwordHash).toBe(old);

    expect((await signIn('older1password')).status).toBe(200);
    const upgraded = (await UserModel.findById(session.userId).lean())!.passwordHash;
    expect(upgraded).toMatch(/^\$argon2id\$/);
    expect((await signIn('older1password')).status).toBe(200);
    expect((await UserModel.findById(session.userId).lean())!.passwordHash).toBe(upgraded);
  });

  it('does the same for staff', async () => {
    await StaffModel.create({ _id: 'stf_old', email: 'old@vokve.test', name: 'Old', role: 'admin', passwordHash: await bcrypt.hash('older1password', 4) });
    const res = await request(app).post('/v1/admin/staff/login').send({ email: 'old@vokve.test', password: 'older1password' });
    expect(res.status).toBe(200);
    expect((await StaffModel.findById('stf_old').lean())!.passwordHash).toMatch(/^\$argon2id\$/);
  });
});

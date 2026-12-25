import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { invalidateConfig } from '../src/config/remote.js';
import { localDayOf, addDays } from '../src/lib/dates.js';
import { setPlayIntegrityDecoder, type IntegrityTokenPayload } from '../src/lib/playIntegrity.js';
import {
  ActivityDailyModel,
  ActivitySampleModel,
  DeviceDayModel,
  IngestNonceModel,
  MotionWindowModel,
  StepSnapshotModel,
  StepUploadModel,
} from '../src/modules/activity/models.js';
import { DeviceModel } from '../src/modules/devices/models.js';
import { CoinBalanceModel, CoinHoldModel, CoinLedgerModel } from '../src/modules/economy/models.js';
import { releaseDueHolds, settleInstantStepCredits } from '../src/modules/economy/holds.service.js';
import { debit } from '../src/modules/economy/service.js';
import { creditStepsForDay } from '../src/modules/activity/service.js';
import { resummariseDeviceDay } from '../src/modules/activity/ingest.service.js';
import { dismissFlag, rescoreDay } from '../src/modules/admin/fraud.service.js';
import { FraudFlagModel } from '../src/modules/integrity/models.js';
import { setTrustedAttestationRoots } from '../src/modules/integrity/service.js';
import { AppConfigModel, AuditLogModel } from '../src/modules/platform/models.js';
import { attestKey, makeCa, signSnapshot, snapshotPayload, type DayShape, type TestCa, type TestKey } from './attestation.js';
import { app, authed, signUpAndRegister, type Session } from './helpers.js';

let ca: TestCa;

beforeAll(() => {
  ca = makeCa();
});

afterEach(() => {
  setTrustedAttestationRoots(null);
  setPlayIntegrityDecoder(null);
});

const today = () => localDayOf(new Date(), 'Asia/Kolkata');

async function setConfig(key: string, value: Record<string, unknown>) {
  await AppConfigModel.updateOne({ _id: key }, { $set: { value } }, { upsert: true });
  invalidateConfig();
}

/** A signed-up user whose phone has attested a key through the real routes. */
async function attested(session?: Session): Promise<{ session: Session; key: TestKey }> {
  setTrustedAttestationRoots(new Set([ca.rootSpkiSha256]));
  const s = session ?? (await signUpAndRegister());
  const issued = await request(app).post(`/v1/devices/${s.deviceId}/attestation/challenge`).set(authed(s));
  const key = attestKey(ca, { challenge: issued.body.challenge });
  const res = await request(app).post(`/v1/devices/${s.deviceId}/attestation`).set(authed(s)).send(key.attestation);
  if (res.status !== 200) throw new Error(`attestation failed: ${JSON.stringify(res.body)}`);
  return { session: s, key };
}

async function nonceFor(session: Session): Promise<string> {
  const res = await request(app).post('/v1/activity/ingest/nonce').set(authed(session));
  if (res.status !== 200) throw new Error(`nonce failed: ${JSON.stringify(res.body)}`);
  return res.body.nonce;
}

type Shape = Omit<DayShape, 'nonce' | 'date'> & { date?: string; nonce?: string };

async function snapshotFor(session: Session, key: TestKey, shape: Shape) {
  const date = shape.date ?? today();
  const nonce = shape.nonce ?? (await nonceFor(session));
  return { date, snapshot: signSnapshot(key, snapshotPayload({ ...shape, date, nonce })) };
}

function post(session: Session, body: Record<string, unknown>) {
  return request(app).post('/v1/activity/ingest').set({ ...authed(session), 'idempotency-key': randomUUID() }).send(body);
}

const passingToken = (requestHash: string): IntegrityTokenPayload => ({
  requestDetails: { requestPackageName: 'com.vokve.fitness', requestHash, timestampMillis: String(Date.now()) },
  appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED', packageName: 'com.vokve.fitness' },
  deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
  accountDetails: { appLicensingVerdict: 'LICENSED' },
});

describe('step ingest: signed snapshots (BACKEND §7.3)', () => {
  it('hands out single-use nonces bound to the device that asked', async () => {
    const session = await signUpAndRegister();
    const res = await request(app).post('/v1/activity/ingest/nonce').set(authed(session));
    expect(res.status).toBe(200);
    expect(res.body.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await IngestNonceModel.findById(res.body.nonce).lean()).toMatchObject({ userId: session.userId, deviceId: session.deviceId });
  });

  it('verifies, stores and scores a day — the phone’s own count, less what it recovered or flagged, is what verifies', async () => {
    const { session, key } = await attested();
    const body = await snapshotFor(session, key, { deviceSteps: 6400, recoveredSteps: 200, suspectSteps: 100 });

    const res = await post(session, body);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      duplicate: false,
      coinsHeld: 0,
      releaseAfter: null,
      day: { date: body.date, steps: 6400, verifiedSteps: 6100, source: 'device', verified: true },
    });
    expect(res.body.day.activeMinutes).toBe(64);
    expect(res.body.day.distanceKm).toBeGreaterThan(4);

    const daily = await ActivityDailyModel.findById(`${session.userId}:${body.date}`).lean();
    expect(daily).toMatchObject({ pedometerSteps: 6400, deviceCount: 1, hardRejects: [] });
    expect(daily?.plausibility).toBeGreaterThanOrEqual(50);
    expect(daily?.layers).toMatchObject({ L0: 100, L6: 100 });
    expect(daily?.hourly?.[9]).toBe(6000);

    expect(await StepUploadModel.countDocuments({ userId: session.userId })).toBe(1);
    const stored = await StepSnapshotModel.findById(`${session.deviceId}:${body.date}`).lean();
    expect(stored?.signedPayload).toBe(body.snapshot.signedPayload);
    expect(await DeviceDayModel.countDocuments({ userId: session.userId })).toBe(1);
    expect(await IngestNonceModel.countDocuments({ userId: session.userId })).toBe(0);

    // This install has reported, so the nudge job's clock starts again
    // (RULES A28) — the one field that says a phone that counts also speaks.
    const device = await DeviceModel.findById(session.deviceId, { stepSync: 1 }).lean();
    expect(device?.stepSync?.uploadedAt).toBeTruthy();
    expect(device?.stepSync?.nudgedAt ?? null).toBeNull();

    // And the wallet's idle window with it (RULES E9): this upload minted
    // nothing — step coins are off by default — and restarted the clock
    // anyway, because reporting is what the window measures.
    const wallet = await CoinBalanceModel.findById(session.userId).lean();
    expect(wallet?.lastStepSyncAt?.getTime()).toBe(device?.stepSync?.uploadedAt?.getTime());
    expect(wallet?.lastCreditAt ?? null).toBeNull();
  });

  it('answers the same snapshot again as it did the first time, and refuses a spent nonce', async () => {
    const { session, key } = await attested();
    const body = await snapshotFor(session, key, { deviceSteps: 3000 });
    const first = await post(session, body);
    const again = await post(session, body);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ duplicate: true, day: first.body.day });

    const replay = await snapshotFor(session, key, { deviceSteps: 9000, nonce: JSON.parse(body.snapshot.signedPayload).nonce });
    const refused = await post(session, replay);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('NONCE_INVALID');
  });

  it('asks a device with no key on file to attest, before the nonce is spent', async () => {
    const session = await signUpAndRegister();
    const unknownKey = attestKey(ca, { challenge: 'never-issued' });
    const body = await snapshotFor(session, unknownKey, { deviceSteps: 2000 });

    const refused = await post(session, body);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('ATTESTATION_REQUIRED');
    expect(await IngestNonceModel.countDocuments({ userId: session.userId })).toBe(1);

    // Once the key is on file, the very same snapshot goes through.
    await DeviceModel.updateOne({ _id: session.deviceId }, {
      $set: { attestation: { keyId: unknownKey.attestation.keyId, publicKey: unknownKey.attestation.publicKey, attested: true, verifiedBootState: 'verified', deviceLocked: true } },
    });
    expect((await post(session, body)).status).toBe(200);
  });

  it('refuses what cannot be fixed by sending again, as 422s the phone drops', async () => {
    const { session, key } = await attested();

    const forged = await snapshotFor(session, key, { deviceSteps: 2000 });
    const tampered = forged.snapshot.signedPayload.replace('"deviceSteps":2000', '"deviceSteps":20000');
    const forgedRes = await post(session, {
      ...forged,
      snapshot: { ...forged.snapshot, signedPayload: tampered, payloadSha256: createHash('sha256').update(tampered).digest('hex') },
    });
    expect(forgedRes.status).toBe(422);
    expect(forgedRes.body.error.code).toBe('SNAPSHOT_SIGNATURE_INVALID');
    expect(await AuditLogModel.countDocuments({ action: 'ingest.bad_signature', subjectId: session.deviceId })).toBe(1);

    const damaged = await snapshotFor(session, key, { deviceSteps: 2000 });
    const damagedRes = await post(session, { ...damaged, snapshot: { ...damaged.snapshot, payloadSha256: 'a'.repeat(64) } });
    expect(damagedRes.body.error.code).toBe('SNAPSHOT_INVALID');

    // A day past the ingest window (⚙ `activity.maxAgeDays`, now three weeks).
    const old = await snapshotFor(session, key, { deviceSteps: 2000, date: addDays(today(), -22) });
    const oldRes = await post(session, old);
    expect(oldRes.status).toBe(422);
    expect(oldRes.body.error.code).toBe('SNAPSHOT_DATE_OUT_OF_RANGE');

    const future = await snapshotFor(session, key, { deviceSteps: 2000, date: addDays(today(), 1) });
    expect((await post(session, future)).body.error.code).toBe('SNAPSHOT_DATE_OUT_OF_RANGE');
  });

  it('asks for a Play Integrity verdict when one is due, takes the same snapshot with a token, and records it', async () => {
    await setConfig('integrity', { playIntegrity: { cloudProjectNumber: 42 } });
    let lastHash = '';
    setPlayIntegrityDecoder({ decode: async () => passingToken(lastHash) });
    const { session, key } = await attested();
    const body = await snapshotFor(session, key, { deviceSteps: 4000 });
    lastHash = body.snapshot.payloadSha256;

    const asked = await post(session, body);
    expect(asked.status).toBe(403);
    expect(asked.body.error).toMatchObject({ code: 'INTEGRITY_REQUIRED', details: { cloudProjectNumber: 42 } });

    const res = await post(session, { ...body, integrity: { token: 'play-token' } });
    expect(res.status).toBe(200);
    expect(res.body.day.verified).toBe(true);
    expect((await DeviceModel.findById(session.deviceId).lean())?.playIntegrity).toMatchObject({ verdict: 'pass' });

    // The verdict stands for a while: the next snapshot needs no token.
    const next = await snapshotFor(session, key, { deviceSteps: 4500 });
    expect((await post(session, next)).status).toBe(200);
  });

  it('a device Play does not vouch for makes the day unverified', async () => {
    await setConfig('integrity', { playIntegrity: { cloudProjectNumber: 42 } });
    let hash = '';
    setPlayIntegrityDecoder({ decode: async () => ({ ...passingToken(hash), deviceIntegrity: { deviceRecognitionVerdict: [] } }) });
    const { session, key } = await attested();
    const body = await snapshotFor(session, key, { deviceSteps: 5000 });
    hash = body.snapshot.payloadSha256;

    const res = await post(session, { ...body, integrity: { token: 'play-token' } });
    expect(res.status).toBe(200);
    expect(res.body.day).toMatchObject({ verified: false, verifiedSteps: 0, steps: 5000 });
    expect(await FraudFlagModel.findOne({ userId: session.userId, kind: 'play_integrity_failed' }).lean())
      .toMatchObject({ severity: 'hard', layer: 'L0' });
  });

  it('a phone that cannot get a token still syncs; why is on the record', async () => {
    await setConfig('integrity', { playIntegrity: { cloudProjectNumber: 42 } });
    const { session, key } = await attested();
    const body = await snapshotFor(session, key, { deviceSteps: 3000 });
    const res = await post(session, { ...body, integrity: { error: 'PLAY_STORE_NOT_FOUND', retryable: false } });
    expect(res.status).toBe(200);
    expect(res.body.day.verified).toBe(true);
    expect((await DeviceModel.findById(session.deviceId).lean())?.playIntegrity).toMatchObject({ verdict: 'unavailable', reasons: ['PLAY_STORE_NOT_FOUND'] });
  });
});

describe('step ingest: the fraud layers (RULES A14–A20, shadow mode)', () => {
  const watch = (steps: number, manualSteps = 0) => ({
    packageName: 'com.fitbit.FitbitMobile', appName: 'Fitbit', kind: 'watch', steps, distance: steps * 0.75, calories: 0,
    lastRecordAt: Date.now(), isSelf: false, isWearable: true, trustedWearable: true, isPlatform: false, manualSteps,
    unknownMethodSteps: 0, recordingMethods: { active: 0, automatic: steps - manualSteps, manual: manualSteps, unknown: 0 },
    lateWrittenSteps: 0, hourlySteps: [], activeCalories: -1, distanceSource: 'health_connect',
  });

  it('an allowlisted watch that counted more answers for the day — typed-in steps excluded, never added to the phone', async () => {
    const { session, key } = await attested();
    const body = await snapshotFor(session, key, { deviceSteps: 7000, sources: [watch(9000, 1000)] });
    const res = await post(session, body);
    expect(res.body.day).toMatchObject({ verifiedSteps: 8000, source: 'health_connect', verified: true });
    expect(await FraudFlagModel.exists({ userId: session.userId, kind: 'manual_entries' })).not.toBeNull();
  });

  it('a source far above the phone does not count (A15): the day falls back on the phone', async () => {
    const { session, key } = await attested();
    const body = await snapshotFor(session, key, { deviceSteps: 5000, sources: [watch(20_000)] });
    const res = await post(session, body);
    expect(res.body.day).toMatchObject({ verifiedSteps: 5000, source: 'device' });
    expect(await FraudFlagModel.findOne({ userId: session.userId, kind: 'pedometer_mismatch' }).lean())
      .toMatchObject({ layer: 'L3', details: { hard: true } });
  });

  it('another app on the same phone with fewer steps is a note; a watch with fewer is still a question (D-155)', async () => {
    const own = { ...watch(400), packageName: 'com.android.healthconnect.phone.abc', appName: 'Phone', kind: 'phone', isWearable: false, trustedWearable: false, isPlatform: true };
    const severity = async (sources: unknown[]) => {
      const { session, key } = await attested();
      const res = await post(session, await snapshotFor(session, key, { deviceSteps: 5000, sources }));
      expect(res.body.day).toMatchObject({ verifiedSteps: 5000, verified: true });
      return (await FraudFlagModel.findOne({ userId: session.userId, kind: 'pedometer_mismatch' }).lean())?.severity;
    };
    expect(await severity([own])).toBe('info');
    expect(await severity([watch(400)])).toBe('soft');
    // Both on one day: the worse of the two is the one kept, whatever the order.
    expect(await severity([watch(400), own])).toBe('soft');
    expect(await severity([own, watch(400)])).toBe('soft');
  });

  it('a phone shaken through most of the day loses the shaken minutes, not the day (D-145); an emulator is a hard reject', async () => {
    const shaken = await attested();
    const shake = { hz: 4.2, variance: 30, steps: 200 };
    const shakeBody = await snapshotFor(shaken.session, shaken.key, {
      deviceSteps: 8000, windows: [shake, { hz: 4.5, variance: 28, steps: 210 }, shake, shake, { hz: 1.9, variance: 4, steps: 170 }],
    });
    const shakeRes = await post(shaken.session, shakeBody);
    // Samples at 09:00–09:15, each standing for 2½ minutes either side:
    // 09:00–09:17 is out (18 minutes of 100), the rest of the walk stands.
    expect(shakeRes.body.day).toMatchObject({ verified: true, verifiedSteps: 6200 });
    const shakenDay = await ActivityDailyModel.findById(`${shaken.session.userId}:${shakeBody.date}`).lean();
    expect(shakenDay?.hardRejects).toEqual([]);
    expect(await FraudFlagModel.findOne({ userId: shaken.session.userId, kind: 'motion_shaken' }).lean()).toMatchObject({ severity: 'soft' });

    const emulator = await attested();
    const emuBody = await snapshotFor(emulator.session, emulator.key, { deviceSteps: 8000, emulator: true });
    expect((await post(emulator.session, emuBody)).body.day.verified).toBe(false);
  });

  // D-139: the owner's member whose evening walks (phone in a trouser pocket)
  // read as "still" and cost them the whole day.
  const walk = { hz: 1.9, variance: 6, steps: 19 };
  const pocket = { hz: 0.9, variance: 12, steps: 18 };
  const lying = { hz: 0.4, variance: 0.2, steps: 20 };
  const picked = { hz: 0, variance: 0, steps: 1 };
  const shaken = { hz: 4.2, variance: 30, steps: 60 };

  it('a walk felt once per stride is walking, and a step or two says nothing', async () => {
    const { session, key } = await attested();
    const body = await snapshotFor(session, key, { deviceSteps: 8000, windows: [walk, pocket, pocket, picked, pocket, walk] });
    const res = await post(session, body);
    expect(res.body.day).toMatchObject({ verified: true, verifiedSteps: 8000 });
    const daily = await ActivityDailyModel.findById(`${session.userId}:${body.date}`).lean();
    expect(daily).toMatchObject({ hardRejects: [], layers: { L4: 100 } });
    expect(await MotionWindowModel.countDocuments({ userId: session.userId, class: 'walk' })).toBe(5);
    expect(await MotionWindowModel.countDocuments({ userId: session.userId, class: 'idle' })).toBe(1);
  });

  it('a phone counting while it lay still costs those minutes, not the day', async () => {
    const { session, key } = await attested();
    // Half the samples still: the whole day used to be refused for it. The
    // two cost the minutes 2½ either side of them — 09:02 to 09:12 — and
    // the rest of the walk stands.
    const body = await snapshotFor(session, key, { deviceSteps: 8000, windows: [walk, lying, lying, walk] });
    const res = await post(session, body);
    expect(res.body.day).toMatchObject({ steps: 8000, verified: true, verifiedSteps: 6900 });
    const daily = await ActivityDailyModel.findById(`${session.userId}:${body.date}`).lean();
    expect(daily?.hardRejects).toEqual([]);
    expect((daily?.breakdown as { devices: { cut: unknown }[] }).devices[0].cut).toEqual({
      steps: 1100, shake: 0, still: 2, impossible: 0, unplaced: 0, uncorroborated: 0, minutes: 11,
    });
    expect(await FraudFlagModel.findOne({ userId: session.userId, kind: 'steps_cut' }).lean()).toMatchObject({ severity: 'info' });

    const report = (await request(app).get(`/v1/activity/sources?date=${body.date}`).set(authed(session))).body;
    expect(report.explanation).toContain('1,100 steps from moments when the phone was counting while it lay still are left out.');
  });

  // D-145: the owner's own week — one ten-second shaken sample on each of
  // three days (a run for a bus, an auto ride) refused the whole third day.
  it('shaken on three days of the week costs each day its shaken minutes and nothing more', async () => {
    const { session, key } = await attested();
    // Signed in on the phone since before the first of the three (D-56).
    await DeviceModel.updateOne({ _id: session.deviceId }, { $set: { counting: [{ from: new Date(Date.now() - 8 * 86_400_000), to: null }] } });
    const windows = [walk, walk, shaken, walk, walk];
    for (const back of [2, 1, 0]) {
      const res = await post(session, await snapshotFor(session, key, { date: addDays(today(), -back), deviceSteps: 6000, windows }));
      expect(res.body.day).toMatchObject({ verified: true, verifiedSteps: 5400 });
    }
    expect((await ActivityDailyModel.findById(`${session.userId}:${today()}`).lean())?.hardRejects).toEqual([]);
    // On the record, at no cost: nothing waits for a person and no trust is lost.
    expect(await FraudFlagModel.findOne({ userId: session.userId, localDay: today(), kind: 'shake_repeated' }).lean())
      .toMatchObject({ severity: 'info', details: { days: 3 } });
    expect(await FraudFlagModel.findOne({ userId: session.userId, localDay: today(), kind: 'shake_windows' }).lean())
      .toMatchObject({ severity: 'info' });
    expect(await FraudFlagModel.countDocuments({
      userId: session.userId, kind: { $in: ['shake_windows', 'shake_repeated', 'motion_shaken'] }, severity: { $in: ['hard', 'soft'] },
    })).toBe(0);
  });

  it('builds a stored day again from its raw snapshot, and the re-score lets it stand', async () => {
    const { session, key } = await attested();
    const body = await snapshotFor(session, key, { deviceSteps: 8000, windows: [walk, pocket, pocket, pocket, walk] });
    await post(session, body);
    // The day as it was stored before D-139: no samples kept, and the pocket
    // walk counted as still, so the old rule refused it.
    const id = `${session.deviceId}:${body.date}`;
    await DeviceDayModel.updateOne({ _id: id }, {
      $unset: { 'evidence.motion.samples': 1 },
      $set: { 'evidence.motion.walk': 2, 'evidence.motion.still': 3 },
    });
    await MotionWindowModel.updateMany({ userId: session.userId, dominantFrequencyHz: 0.9 }, { $set: { class: 'still' } });

    const dry = await resummariseDeviceDay(session.deviceId, body.date, false);
    expect(dry).toMatchObject({ before: { still: 3 }, after: { walk: 5, still: 0 }, windowsReclassified: 3 });
    expect((await DeviceDayModel.findById(id).lean())?.evidence).not.toHaveProperty('motion.samples');

    await resummariseDeviceDay(session.deviceId, body.date, true);
    expect((await DeviceDayModel.findById(id).lean())?.evidence).toHaveProperty('motion.samples');
    expect(await MotionWindowModel.countDocuments({ userId: session.userId, class: 'still' })).toBe(0);
    const scored = await rescoreDay('test-admin', session.userId, body.date);
    expect(scored.after).toMatchObject({ verified: true, verifiedSteps: 8000, hardRejects: [] });
  });

  /** A second phone on the same account, attested. */
  async function secondPhone(first: { session: Session }, model = 'Pixel 7') {
    const second = await request(app).post('/v1/devices/register').set(authed(first.session))
      .send({ installId: `second-${Date.now()}`, platform: 'android', profile: { model, app: { version: '1.0.0', build: '1' } } });
    // Signed in on it since before the day's walks, like the first (D-56).
    await DeviceModel.updateOne(
      { _id: second.body.deviceId },
      { $set: { counting: [{ from: new Date(Date.now() - 8 * 86_400_000), to: null }] } },
    );
    return attested({ ...first.session, deviceId: second.body.deviceId });
  }

  it('two phones carried on the same walk: a minute both counted counts once', async () => {
    const first = await attested();
    const other = await secondPhone(first);

    await post(first.session, await snapshotFor(first.session, first.key, { deviceSteps: 6000 }));
    const res = await post(other.session, await snapshotFor(other.session, other.key, { deviceSteps: 4000 }));
    expect(res.body.day).toMatchObject({ steps: 6000, verifiedSteps: 6000 });
    expect((await ActivityDailyModel.findById(`${first.session.userId}:${today()}`).lean())?.deviceCount).toBe(2);

    const report = (await request(app).get(`/v1/activity/sources?date=${today()}`).set(authed(first.session))).body;
    expect(report.explanation[0]).toContain('they make 6,000, no more than');
  });

  it('two phones on different walks: added minute by minute (D-53)', async () => {
    // 629 on one phone in the morning; 72 on the other in the afternoon.
    const first = await attested();
    const other = await secondPhone(first);

    await post(first.session, await snapshotFor(first.session, first.key, { deviceSteps: 629, perMinute: 37, walkingMinutes: 17 }));
    const res = await post(other.session, await snapshotFor(other.session, other.key, {
      deviceSteps: 72, perMinute: 72, walkingMinutes: 1, walkStartHour: 15,
    }));
    expect(res.body.day).toMatchObject({ steps: 701, verifiedSteps: 701, verified: true });

    const report = (await request(app).get(`/v1/activity/sources?date=${today()}`).set(authed(first.session))).body;
    expect(report.explanation[0]).toContain('Their steps are added minute by minute');
    expect(report.explanation[0]).toContain('so the day has 701');
    expect(report.devices.map((d: { answeredForDay: boolean }) => d.answeredForDay)).toEqual([true, true]);

    // The day's hours are both walks.
    const hours = await request(app).get(`/v1/activity/range?from=${today()}&to=${today()}&granularity=hour`).set(authed(first.session));
    expect(hours.body.points[9].steps).toBe(629);
    expect(hours.body.points[15].steps).toBe(72);
  });

  it("tells each phone its own share of the day, so neither guesses what the other added (D-134)", async () => {
    const first = await attested();
    const other = await secondPhone(first);

    const morning = await post(first.session, await snapshotFor(first.session, first.key, { deviceSteps: 629, perMinute: 37, walkingMinutes: 17 }));
    expect(morning.body.day).toMatchObject({ steps: 629, ownSteps: 629 });
    // The other phone has sent nothing yet: all of the day is another phone's.
    const before = await request(app).get(`/v1/activity/day?date=${today()}`).set(authed(other.session));
    expect(before.body).toMatchObject({ steps: 629, ownSteps: 0 });

    const afternoon = await post(other.session, await snapshotFor(other.session, other.key, {
      deviceSteps: 72, perMinute: 72, walkingMinutes: 1, walkStartHour: 15,
    }));
    expect(afternoon.body.day).toMatchObject({ steps: 701, ownSteps: 72 });

    const week = (await request(app).get('/v1/activity/weekly').set(authed(first.session))).body;
    expect(week.at(-1)).toMatchObject({ date: today(), steps: 701, ownSteps: 629 });
    expect(week[0]).toMatchObject({ steps: 0, ownSteps: 0 });
    expect((await request(app).get('/v1/activity/today').set(authed(other.session))).body.ownSteps).toBe(72);

    // A range is no one phone's answer.
    const range = await request(app).get(`/v1/activity/range?from=${today()}&to=${today()}&granularity=day`).set(authed(first.session));
    expect(range.status).toBe(200);
    expect(JSON.stringify(range.body)).not.toContain('ownSteps');
  });

  it('a day with no per-phone record says so, and the phone keeps its own reckoning', async () => {
    const { session } = await attested();
    await request(app).post('/v1/dev/steps').set(authed(session)).send({ steps: 4000, date: today() });
    const res = await request(app).get(`/v1/activity/day?date=${today()}`).set(authed(session));
    expect(res.body).toMatchObject({ steps: 4000, ownSteps: null });
  });

  it('a phone that does not verify adds to what the day shows, never to what it verifies', async () => {
    const first = await attested();
    const other = await secondPhone(first);

    await post(first.session, await snapshotFor(first.session, first.key, { deviceSteps: 629, perMinute: 37, walkingMinutes: 17 }));
    const res = await post(other.session, await snapshotFor(other.session, other.key, {
      deviceSteps: 72, perMinute: 72, walkingMinutes: 1, walkStartHour: 15, emulator: true,
    }));
    expect(res.body.day).toMatchObject({ steps: 701, verifiedSteps: 629 });
  });

  it("leaves Vokve's own records — the phone's count written out (D-57) — off the sources page's apps", async () => {
    const { session, key } = await attested();
    const record = (id: string, packageName: string, count: number) => ({
      id, clientRecordId: null, clientRecordVersion: 0, packageName, recordingMethod: 'automatic',
      device: { type: 'phone', manufacturer: 'Google', model: 'Pixel 8' }, startTime: Date.now() - 3_600_000, endTime: Date.now() - 3_000_000,
      startZoneOffsetSeconds: 19800, endZoneOffsetSeconds: 19800, lastModifiedTime: Date.now(), recordType: 'steps', count,
    });
    await post(session, await snapshotFor(session, key, {
      deviceSteps: 3000, records: [record('own', 'com.vokve.fitness', 3000), record('fit', 'com.fitbit.FitbitMobile', 800)],
    }));

    const report = (await request(app).get(`/v1/activity/sources?date=${today()}`).set(authed(session))).body;
    expect(report.records.map((r: { packageName: string }) => r.packageName)).toEqual(['com.fitbit.FitbitMobile']);
  });

  it('keeps raw Health Connect records and motion windows once each, adding only what is new', async () => {
    const { session, key } = await attested();
    const record = (id: string, modified: number) => ({
      id, clientRecordId: null, clientRecordVersion: 0, packageName: 'com.fitbit.FitbitMobile', recordingMethod: 'automatic',
      device: { type: 'watch', manufacturer: 'Google', model: 'Pixel Watch' }, startTime: Date.now() - 3_600_000, endTime: Date.now() - 3_000_000,
      startZoneOffsetSeconds: 19800, endZoneOffsetSeconds: 19800, lastModifiedTime: modified, recordType: 'steps', count: 800,
    });
    await post(session, await snapshotFor(session, key, { deviceSteps: 3000, records: [record('r1', 1000), record('r2', 2000)] }));
    await post(session, await snapshotFor(session, key, { deviceSteps: 3200, records: [record('r1', 1000), record('r2', 2000), record('r3', 3000)] }));

    expect(await ActivitySampleModel.countDocuments({ userId: session.userId })).toBe(3);
    expect(await MotionWindowModel.countDocuments({ userId: session.userId })).toBe(2);
    expect(await MotionWindowModel.findOne({ userId: session.userId }).lean()).toMatchObject({ class: 'walk' });
    expect(await StepUploadModel.countDocuments({ userId: session.userId })).toBe(2);
  });
});

describe('step coins (Phase 2: off; RULES E15)', () => {
  it('a scored day mints nothing while step coins are off', async () => {
    const { session, key } = await attested();
    const res = await post(session, await snapshotFor(session, key, { deviceSteps: 12_000 }));
    expect(res.body).toMatchObject({ coinsHeld: 0, releaseAfter: null });
    expect(await CoinHoldModel.countDocuments({ userId: session.userId })).toBe(0);
  });

  it('with paying at once off, a verified day is held, and the hourly job pays it out once its window has passed', async () => {
    await setConfig('coins', { steps: { enabled: true, instant: false } });
    const { session, key } = await attested();
    const res = await post(session, await snapshotFor(session, key, { deviceSteps: 12_000 }));
    expect(res.body.coinsHeld).toBeCloseTo(11.4, 5);
    expect(new Date(res.body.releaseAfter).getTime()).toBeGreaterThan(Date.now() + 71 * 3_600_000);

    const early = await releaseDueHolds(new Date());
    expect(early.released).toBe(0);
    const due = await releaseDueHolds(new Date(Date.now() + 73 * 3_600_000));
    expect(due).toMatchObject({ released: 1, voided: 0 });
    // The step coins, released; the day's challenge bonuses are their own rows.
    const steps = await CoinLedgerModel.find({ userId: session.userId, source: 'steps' }).lean();
    expect(steps.reduce((total, row) => total + row.amountMc, 0)).toBe(11_400);
    expect((await CoinBalanceModel.findById(session.userId).lean())?.pendingMc).toBe(0);
  });

  it('out of shadow mode, a hold whose day has since been found wanting is voided', async () => {
    await setConfig('coins', { steps: { enabled: true, instant: false } });
    await setConfig('trust', { shadow: false });
    const { session, key } = await attested();
    await post(session, await snapshotFor(session, key, { deviceSteps: 10_000 }));
    expect(await CoinHoldModel.countDocuments({ userId: session.userId, status: 'held' })).toBe(1);

    // A later snapshot of the same day comes from an emulator.
    await post(session, await snapshotFor(session, key, { deviceSteps: 10_500, emulator: true }));
    const result = await releaseDueHolds(new Date(Date.now() + 8 * 24 * 3_600_000));
    expect(result).toMatchObject({ released: 0, voided: 1 });
    expect(await CoinHoldModel.findOne({ userId: session.userId }).lean()).toMatchObject({ status: 'voided', reason: 'day_unverified' });
    expect(await CoinLedgerModel.countDocuments({ userId: session.userId, source: 'steps' })).toBe(0);
    expect((await CoinBalanceModel.findById(session.userId).lean())?.pendingMc).toBe(0);
  });
});

describe('step coins: a day shaken through most of it goes to a person (D-139, D-145, RULES A27)', () => {
  const walk = { hz: 1.9, variance: 6, steps: 19 };
  const shake = { hz: 4.2, variance: 30, steps: 60 };
  const once = [walk, walk, shake, walk, walk];
  const mostly = [shake, shake, shake, walk, shake];

  it('out of shadow mode a sample or two shaken costs its minutes, and the hold is paid on time', async () => {
    await setConfig('coins', { steps: { enabled: true, instant: false } });
    await setConfig('trust', { shadow: false });
    const { session, key } = await attested();
    const res = await post(session, await snapshotFor(session, key, { deviceSteps: 8000, windows: once }));
    // The shaken sample's six minutes are out; the rest is held as usual.
    expect(res.body.day).toMatchObject({ verified: true, verifiedSteps: 7400 });
    expect(res.body.coinsHeld).toBeGreaterThan(0);

    const paid = await releaseDueHolds(new Date(Date.now() + 73 * 3_600_000));
    expect(paid).toMatchObject({ released: 1, voided: 0, awaitingReview: 0 });
  });

  it('out of shadow mode a mostly shaken day waits until the flag is dismissed, then is paid', async () => {
    await setConfig('coins', { steps: { enabled: true } });
    await setConfig('trust', { shadow: false });
    const { session, key } = await attested();
    const res = await post(session, await snapshotFor(session, key, { deviceSteps: 8000, windows: mostly }));
    // 09:00–09:12 and 09:17–09:22 are out (19 minutes); the rest is held —
    // with paying at once on, as it is here: a day that waits for a person
    // is not a clean day (D-150).
    expect(res.body.day).toMatchObject({ verified: true, verifiedSteps: 6100 });
    expect(res.body.coinsCredited).toBe(0);
    expect(res.body.coinsHeld).toBeGreaterThan(0);

    const waiting = await releaseDueHolds(new Date(Date.now() + 73 * 3_600_000));
    expect(waiting).toMatchObject({ released: 0, voided: 0, awaitingReview: 1 });

    const flag = await FraudFlagModel.findOne({ userId: session.userId, kind: 'motion_shaken' }).lean();
    await dismissFlag('test-admin', flag!._id);
    const paid = await releaseDueHolds(new Date(Date.now() + 74 * 3_600_000));
    expect(paid).toMatchObject({ released: 1, awaitingReview: 0 });
  });

  it('in shadow mode the hold is paid, and the wait it would have had is counted', async () => {
    await setConfig('coins', { steps: { enabled: true } });
    const { session, key } = await attested();
    await post(session, await snapshotFor(session, key, { deviceSteps: 8000, windows: mostly }));
    const result = await releaseDueHolds(new Date(Date.now() + 73 * 3_600_000));
    expect(result).toMatchObject({ released: 1, awaitingReview: 0, wouldAwaitReview: 1 });
  });
});

describe('step coins: a flag that arrives after the hold (paying at once off)', () => {
  it('voids the hold when another of the user’s phones turns out to be an emulator, though the day itself stays verified', async () => {
    await setConfig('coins', { steps: { enabled: true, instant: false } });
    await setConfig('trust', { shadow: false });
    const first = await attested();
    await post(first.session, await snapshotFor(first.session, first.key, { deviceSteps: 9000 }));
    expect(await CoinHoldModel.countDocuments({ userId: first.session.userId, status: 'held' })).toBe(1);

    const second = await request(app).post('/v1/devices/register').set(authed(first.session))
      .send({ installId: `emu-${Date.now()}`, platform: 'android', profile: { model: 'sdk_gphone64', app: { version: '1.0.0', build: '1' } } });
    const emulator = await attested({ ...first.session, deviceId: second.body.deviceId });
    const res = await post(emulator.session, await snapshotFor(emulator.session, emulator.key, { deviceSteps: 4000, emulator: true }));
    expect(res.body.day).toMatchObject({ verified: true, verifiedSteps: 9000 });

    const result = await releaseDueHolds(new Date(Date.now() + 8 * 24 * 3_600_000));
    expect(result).toMatchObject({ released: 0, voided: 1 });
    expect(await CoinHoldModel.findOne({ userId: first.session.userId }).lean()).toMatchObject({ status: 'voided', reason: 'new_flag' });
  });

  it('in shadow mode the same hold is paid, and what would have happened is counted', async () => {
    await setConfig('coins', { steps: { enabled: true, instant: false } });
    const first = await attested();
    await post(first.session, await snapshotFor(first.session, first.key, { deviceSteps: 9000 }));
    const second = await request(app).post('/v1/devices/register').set(authed(first.session))
      .send({ installId: `emu-${Date.now()}`, platform: 'android', profile: { model: 'sdk_gphone64', app: { version: '1.0.0', build: '1' } } });
    const emulator = await attested({ ...first.session, deviceId: second.body.deviceId });
    await post(emulator.session, await snapshotFor(emulator.session, emulator.key, { deviceSteps: 4000, emulator: true }));

    const result = await releaseDueHolds(new Date(Date.now() + 8 * 24 * 3_600_000));
    expect(result).toMatchObject({ released: 1, voided: 0, wouldVoid: 1 });
  });
});

describe('step coins paid at once (D-150, RULES E15a)', () => {
  const reversalOf = (userId: string, date: string) =>
    CoinLedgerModel.findOne({ userId, source: 'refund', referenceType: 'adjustment', referenceId: `reversal:activity_day:${date}` }).lean();
  /** The books still add up (RULES E3): the balance is its own rows. */
  async function expectBalancedBooks(userId: string) {
    const rows = await CoinLedgerModel.find({ userId }, { amountMc: 1 }).lean();
    const balance = await CoinBalanceModel.findById(userId).lean();
    expect(balance?.balanceMc).toBe(rows.reduce((total, row) => total + row.amountMc, 0));
  }

  it('a clean day pays straight into the wallet with each upload, and nothing waits in escrow', async () => {
    // The seeded challenges a 12,000-step day completes would otherwise fill
    // the daily ceiling (E8) before the second upload's steps get to it.
    await setConfig('coins', { steps: { enabled: true }, dailyCap: 10_000 });
    const { session, key } = await attested();
    const first = await post(session, await snapshotFor(session, key, { deviceSteps: 12_000 }));
    expect(first.body).toMatchObject({ coinsHeld: 0, releaseAfter: null });
    expect(first.body.coinsCredited).toBeCloseTo(11.4, 5);

    const more = await post(session, await snapshotFor(session, key, { deviceSteps: 14_000 }));
    expect(more.body.coinsCredited).toBeCloseTo(1.9, 5);

    const steps = await CoinLedgerModel.find({ userId: session.userId, source: 'steps' }).lean();
    expect(steps.reduce((total, row) => total + row.amountMc, 0)).toBe(13_300);
    expect(steps.every(row => row.holdId === null)).toBe(true);
    expect(await CoinHoldModel.countDocuments({ userId: session.userId })).toBe(0);
    expect((await CoinBalanceModel.findById(session.userId).lean())?.pendingMc ?? 0).toBe(0);

    const wallet = await request(app).get('/v1/wallet').set(authed(session));
    expect(wallet.body).toMatchObject({ pending: 0, pendingReleaseAt: null });
    expect(wallet.body.balance).toBeGreaterThanOrEqual(13.3);
    await expectBalancedBooks(session.userId);
  });

  it('out of shadow mode, a day later found unverified gives its coins back, once', async () => {
    await setConfig('coins', { steps: { enabled: true } });
    await setConfig('trust', { shadow: false });
    const { session, key } = await attested();
    const date = today();
    const paid = await post(session, await snapshotFor(session, key, { deviceSteps: 10_000 }));
    expect(paid.body.coinsCredited).toBeCloseTo(9.5, 5);

    // A later snapshot of the same day comes from an emulator.
    const bad = await post(session, await snapshotFor(session, key, { deviceSteps: 10_500, emulator: true }));
    expect(bad.body.day.verified).toBe(false);
    expect(bad.body).toMatchObject({ coinsCredited: 0, coinsHeld: 0 });

    expect(await reversalOf(session.userId, date)).toMatchObject({ amountMc: -9_500, title: expect.stringContaining('Step coins reversed') });
    expect((await ActivityDailyModel.findById(`${session.userId}:${date}`).lean())?.clawback)
      .toMatchObject({ reason: 'day_unverified', owedMc: 9_500, takenMc: 9_500, shortMc: 0 });

    // Scored again, it is not taken twice.
    await post(session, await snapshotFor(session, key, { deviceSteps: 10_800, emulator: true }));
    expect(await CoinLedgerModel.countDocuments({ userId: session.userId, source: 'refund' })).toBe(1);
    await expectBalancedBooks(session.userId);

    // And the history says which day it was about (E17).
    const history = await request(app).get('/v1/wallet/transactions?source=refund').set(authed(session));
    expect(history.body.data[0]).toMatchObject({ amount: -9.5, earnedFor: { start: date, end: date } });
  });

  it('in shadow mode the coins stay where they are, and nothing is stamped', async () => {
    await setConfig('coins', { steps: { enabled: true } });
    const { session, key } = await attested();
    await post(session, await snapshotFor(session, key, { deviceSteps: 10_000 }));
    await post(session, await snapshotFor(session, key, { deviceSteps: 10_500, emulator: true }));
    expect(await reversalOf(session.userId, today())).toBeNull();
    expect((await ActivityDailyModel.findById(`${session.userId}:${today()}`).lean())?.clawback).toBeUndefined();
    const steps = await CoinLedgerModel.find({ userId: session.userId, source: 'steps' }).lean();
    expect(steps.reduce((total, row) => total + row.amountMc, 0)).toBe(9_500);
  });

  it('a hard flag from another phone after the coins were paid takes back what it paid, and the day’s later coins wait in escrow', async () => {
    await setConfig('coins', { steps: { enabled: true } });
    await setConfig('trust', { shadow: false });
    const first = await attested();
    const date = today();
    await post(first.session, await snapshotFor(first.session, first.key, { deviceSteps: 9000 }));

    const second = await request(app).post('/v1/devices/register').set(authed(first.session))
      .send({ installId: `emu-${Date.now()}`, platform: 'android', profile: { model: 'sdk_gphone64', app: { version: '1.0.0', build: '1' } } });
    const emulator = await attested({ ...first.session, deviceId: second.body.deviceId });
    const res = await post(emulator.session, await snapshotFor(emulator.session, emulator.key, { deviceSteps: 4000, emulator: true }));
    expect(res.body.day).toMatchObject({ verified: true, verifiedSteps: 9000 });

    expect(await reversalOf(first.session.userId, date)).toMatchObject({ amountMc: -8_550 });
    expect((await ActivityDailyModel.findById(`${first.session.userId}:${date}`).lean())?.clawback).toMatchObject({ reason: 'new_flag' });

    // The honest phone walks on: those coins are held, not paid at once.
    const later = await post(first.session, await snapshotFor(first.session, first.key, { deviceSteps: 11_000 }));
    expect(later.body.coinsCredited).toBe(0);
    expect(later.body.coinsHeld).toBeCloseTo(1.9, 5);
    await expectBalancedBooks(first.session.userId);
  });

  it('coins already spent are not taken twice over: the balance gives what it has, and the rest is recorded as short', async () => {
    await setConfig('coins', { steps: { enabled: true } });
    await setConfig('trust', { shadow: false });
    const { session, key } = await attested();
    const date = today();
    await post(session, await snapshotFor(session, key, { deviceSteps: 10_000 }));
    const before = (await CoinBalanceModel.findById(session.userId).lean())!.balanceMc;
    await debit({ userId: session.userId, source: 'purchase', referenceType: 'order', referenceId: 'ord_spent', amount: (before - 2_000) / 1000, title: 'Bottle' });

    await post(session, await snapshotFor(session, key, { deviceSteps: 10_500, emulator: true }));
    expect(await reversalOf(session.userId, date)).toMatchObject({ amountMc: -2_000 });
    expect((await ActivityDailyModel.findById(`${session.userId}:${date}`).lean())?.clawback)
      .toMatchObject({ owedMc: 9_500, takenMc: 2_000, shortMc: 7_500 });
    expect((await CoinBalanceModel.findById(session.userId).lean())?.balanceMc).toBe(0);
    await expectBalancedBooks(session.userId);
  });

  it('a row is answerable for the hold window it would have waited, and no longer', async () => {
    await setConfig('coins', { steps: { enabled: true } });
    await setConfig('trust', { shadow: false });
    const { session, key } = await attested();
    const date = today();
    await post(session, await snapshotFor(session, key, { deviceSteps: 10_000 }));
    await ActivityDailyModel.updateOne({ _id: `${session.userId}:${date}` }, { $set: { verified: false } });

    const lapsed = await settleInstantStepCredits(session.userId, date, { now: new Date(Date.now() + 73 * 3_600_000) });
    expect(lapsed.outcome).toBe('none');
    const inside = await settleInstantStepCredits(session.userId, date, { now: new Date(Date.now() + 71 * 3_600_000) });
    expect(inside).toMatchObject({ outcome: 'clawed_back', reason: 'day_unverified', owed: 9.5, taken: 9.5, short: 0 });
  });

  it('a watch tier out of shadow mode is still held for its own window', async () => {
    await setConfig('trust', { shadow: false });
    const session = await signUpAndRegister();
    const result = await creditStepsForDay(session.userId, today(), 10_000, 'watch');
    expect(result.status).toBe('held');
    expect(result.releaseAfter!.getTime()).toBeGreaterThan(Date.now() + 167 * 3_600_000);
    const trusted = await creditStepsForDay(session.userId, addDays(today(), -1), 10_000, 'trusted');
    expect(trusted.status).toBe('credited');
  });
});

describe('reading steps back: config, ranges and sources', () => {
  const watch = (steps: number, manualSteps = 0, hourly: number[] = []) => ({
    packageName: 'com.fitbit.FitbitMobile', appName: 'Fitbit', kind: 'watch', steps, distance: steps * 0.75, calories: 0,
    lastRecordAt: Date.now(), isSelf: false, isWearable: true, trustedWearable: true, isPlatform: false, manualSteps,
    unknownMethodSteps: 0, lateWrittenSteps: 0, hourlySteps: hourly, activeCalories: -1, distanceSource: 'health_connect',
  });
  const stranger = (steps: number) => ({ ...watch(steps), packageName: 'com.example.stepper', appName: 'Stepper', kind: 'app', isWearable: false, trustedWearable: false, distanceSource: 'derived' });

  it('serves the tracker config, with only the record types the app declares and the privacy link', async () => {
    await setConfig('activity', { tracker: { healthConnectReadTypes: ['distance', 'totalCalories'] }, sync: { intervalMinutes: 3 } });
    const session = await signUpAndRegister();
    const res = await request(app).get('/v1/activity/config').set(authed(session));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      tracker: {
        healthConnectReadTypes: ['steps', 'distance'], healthConnectWriteEnabled: true, healthConnectWriteGranularity: 'minute',
        gapRecovery: 'split', privacyPolicyUrl: 'https://vokve.com/privacy',
        wearableTrust: 'catalog', wearableAllowlist: ['com.google.android.apps.fitness'],
      },
      sync: { intervalMinutes: 3, maxAgeDays: 21, include: ['minutes', 'motionWindows', 'healthConnectRecords'] },
      playIntegrity: { cloudProjectNumber: null },
    });
  });

  it('answers any day, and a range by hour, day, week and month', async () => {
    const { session, key } = await attested();
    const date = today();
    await post(session, await snapshotFor(session, key, { deviceSteps: 6000 }));
    await ActivityDailyModel.create({ _id: `${session.userId}:${addDays(date, -1)}`, userId: session.userId, localDay: addDays(date, -1), steps: 9000, verifiedSteps: 8000 });

    const day = await request(app).get(`/v1/activity/day?date=${addDays(date, -1)}`).set(authed(session));
    expect(day.body).toMatchObject({ date: addDays(date, -1), steps: 9000, verifiedSteps: 8000 });

    const hours = await request(app).get(`/v1/activity/range?from=${date}&to=${date}&granularity=hour`).set(authed(session));
    expect(hours.status).toBe(200);
    expect(hours.body.points).toHaveLength(24);
    expect(hours.body.points[9]).toMatchObject({ start: `${date}T09:00`, steps: 6000, verifiedSteps: 6000 });

    const days = await request(app).get(`/v1/activity/range?from=${addDays(date, -6)}&to=${date}&granularity=day`).set(authed(session));
    expect(days.body.points).toHaveLength(7);
    expect(days.body.points.slice(-2).map((p: { steps: number }) => p.steps)).toEqual([9000, 6000]);
    expect(days.body.totals).toMatchObject({ steps: 15000, verifiedSteps: 14000, activeDays: 2 });
    expect(days.body.best).toEqual({ date: addDays(date, -1), steps: 9000 });

    const weeks = await request(app).get(`/v1/activity/range?from=${addDays(date, -13)}&to=${date}&granularity=week`).set(authed(session));
    expect(weeks.body.points).toHaveLength(2);
    expect(weeks.body.points[1]).toMatchObject({ start: addDays(date, -6), end: date, steps: 15000 });

    const months = await request(app).get(`/v1/activity/range?from=${date.slice(0, 4)}-01-01&to=${date.slice(0, 4)}-12-31&granularity=month`).set(authed(session));
    expect(months.body.points).toHaveLength(12);

    const bad = await request(app).get(`/v1/activity/range?from=${addDays(date, -1)}&to=${date}&granularity=hour`).set(authed(session));
    expect(bad.status).toBe(422);
  });

  it('says where the day came from and how it was matched, source by source', async () => {
    const hourly = Array.from({ length: 24 }, (_, h) => (h === 8 ? 8500 : 0));
    const { session, key } = await attested();
    await post(session, await snapshotFor(session, key, {
      deviceSteps: 7000, recoveredSteps: 300,
      sources: [watch(9500, 1000, hourly), stranger(12_000), { ...watch(30_000), packageName: 'com.sec.android.app.shealth', appName: 'Samsung Health' }],
    }));

    const res = await request(app).get(`/v1/activity/sources?date=${today()}`).set(authed(session));
    expect(res.status).toBe(200);
    const report = res.body;
    expect(report.day).toMatchObject({ steps: 8500, verifiedSteps: 8500, source: 'health_connect' });
    expect(report.devices).toHaveLength(1);
    const [device] = report.devices;
    expect(device).toMatchObject({ isCurrent: true, answeredForDay: true, name: 'Google Pixel 8', counted: 8500, phone: { counted: 7000, recovered: 300, clean: 6700 }, proof: { keyAttested: true, bootVerified: true } });
    const byName = Object.fromEntries(device.sources.map((s: { appName: string }) => [s.appName, s]));
    expect(byName.Fitbit).toMatchObject({ status: 'used', steps: 9500, manualSteps: 1000, countable: 8500 });
    expect(byName.Stepper).toMatchObject({ status: 'unverified' });
    expect(byName['Samsung Health']).toMatchObject({ status: 'not_counted' });
    expect(report.explanation.join(' ')).toContain('Fitbit answers for the day');
    expect(report.explanation.join(' ')).toContain('Samsung Health recorded 30,000');
    expect(report.uploads).toHaveLength(1);
    expect(report.checks.layers).toHaveLength(7);
    expect(report.checks.flags.map((f: { kind: string }) => f.kind)).toContain('manual_entries');

    // The hours are the watch's own, since the watch answered.
    const hours = await request(app).get(`/v1/activity/range?from=${today()}&to=${today()}&granularity=hour`).set(authed(session));
    expect(hours.body.points[8].steps).toBe(8500);
  });

  it('tells the member in plain words why an hour in a bus added nothing (A29)', async () => {
    const { session, key } = await attested();
    // 5,000 walked, 3,600 the phone held back as a vehicle shaking it.
    const res = await post(session, await snapshotFor(session, key, { deviceSteps: 8_600, gatedSteps: 3_600 }));
    expect(res.body.day).toMatchObject({ steps: 5_000, verifiedSteps: 5_000 });

    const report = (await request(app).get(`/v1/activity/sources?date=${today()}`).set(authed(session))).body;
    expect(report.devices[0]).toMatchObject({ phone: { counted: 5_000, gated: 3_600, clean: 5_000 } });
    // The upload row reads as the day does, not as the raw sensor figure.
    expect(report.uploads[0]).toMatchObject({ phoneSteps: 5_000 });
    const said = report.explanation.join(' ');
    expect(said).toContain('counted 5,000 steps with its own sensor');
    expect(said).toContain('reported 3,600 steps while the phone could tell you were riding');
  });

  it('a watch relayed by Google Fit, its steps with no recording method: the day shows it, the phone’s count verifies, and the page says why (D-51)', async () => {
    // The phone counted the morning; the watch alone saw a 200-step walk at 14:00.
    const hourly = Array.from({ length: 24 }, (_, h) => (h === 9 ? 1000 : h === 14 ? 200 : 0));
    const googleFit = {
      ...watch(1200, 0, hourly), packageName: 'com.google.android.apps.fitness', appName: 'Google Fit', kind: 'app',
      isWearable: false, unknownMethodSteps: 1200, distance: 0, distanceSource: 'none',
    };
    const { session, key } = await attested();
    const res = await post(session, await snapshotFor(session, key, {
      deviceSteps: 1000, resolvedSteps: 1200, resolvedBy: { packageName: googleFit.packageName, appName: 'Google Fit', kind: 'app' },
      sources: [googleFit],
    }));
    expect(res.body.day).toMatchObject({ steps: 1200, verifiedSteps: 1000, source: 'device', verified: true });

    const report = (await request(app).get(`/v1/activity/sources?date=${today()}`).set(authed(session))).body;
    const [row] = report.devices[0].sources;
    expect(row).toMatchObject({ appName: 'Google Fit', status: 'lower', steps: 1200, countable: 0 });
    expect(row.note).toContain('do not say how they were recorded');
    const explanation = report.explanation.join(' ');
    expect(explanation).toContain('Google Fit recorded 1,200, more than the phone, so the day shows 1,200 steps.');
    expect(explanation).toContain('Google Fit does not say how its steps were recorded, so they are not verified.');
    expect(explanation).toContain('1,000 steps are verified');
    expect(explanation).not.toContain('No trusted app counted more');

    // The day's hours are the ones it shows: the watch's walk is in them.
    const hours = await request(app).get(`/v1/activity/range?from=${today()}&to=${today()}&granularity=hour`).set(authed(session));
    expect(hours.body.points[9].steps).toBe(1000);
    expect(hours.body.points[14].steps).toBe(200);
  });

  it('hides the fraud layers where config says so, and explains an empty day', async () => {
    await setConfig('activity', { inspector: { showChecks: false } });
    const session = await signUpAndRegister();
    const res = await request(app).get(`/v1/activity/sources?date=${today()}`).set(authed(session));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ checks: null, devices: [], scoredAt: null });
    expect(res.body.explanation[0]).toContain('Nothing has been synced');
  });
});

describe('the dev step route is unaffected', () => {
  it('still credits directly, so the economy can be exercised without a phone', async () => {
    const session = await signUpAndRegister();
    const res = await request(app).post('/v1/dev/steps').set(authed(session)).send({ steps: 1000 });
    expect(res.status).toBe(200);
    // A day with no flags is a clean day: paid at once (D-150).
    expect(res.body.result.status).toBe('credited');

    await setConfig('coins', { steps: { instant: false } });
    const held = await request(app).post('/v1/dev/steps').set(authed(session)).send({ steps: 2000 });
    expect(held.body.result.status).toBe('held');
  });
});

describe('steps and the streak (D-44)', () => {
  it('a verified day at or above the goal earns the streak day; one below does not', async () => {
    const { session, key } = await attested();
    const yesterday = addDays(today(), -1);

    const short = await snapshotFor(session, key, { deviceSteps: 6400, date: yesterday });
    const first = await post(session, short);
    expect(first.status).toBe(200);
    expect(first.body.streakEarned).toBe(false);
    let streak = await request(app).get('/v1/streak').set(authed(session));
    expect(streak.body.completedDays).toEqual([]);

    const enough = await snapshotFor(session, key, { deviceSteps: 10_400 });
    const res = await post(session, enough);
    expect(res.body).toMatchObject({ streakEarned: true, day: { verifiedSteps: 10_400, verified: true } });
    streak = await request(app).get('/v1/streak').set(authed(session));
    expect(streak.body).toMatchObject({ completedDays: [today()], currentStreak: 1, todayCovered: true });
  });
});

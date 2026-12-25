import { z } from 'zod';
import { getConfig } from '../../config/remote.js';
import { Errors } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { compareVersions } from '../../middleware/version.js';
import { AuditLogModel } from '../platform/models.js';
import { RefreshTokenModel, UserModel } from '../identity/models.js';
import { countingAfter, recordAbandonedInstalls, recordSessionEnd } from '../identity/sessionEnds.service.js';
import { DeviceModel } from './models.js';
import { getKV } from '../../db/redis.js';
import { heartbeatKey } from '../../middleware/device.js';

export const registerDeviceBody = z.object({
  installId: z.string().min(8).max(128),
  vendorId: z.string().max(128).optional().nullable(),
  platform: z.enum(['ios', 'android']),
  profile: z.object({
    brand: z.string().optional(), manufacturer: z.string().optional(), model: z.string().optional(),
    deviceName: z.string().optional(), osVersion: z.string().optional(),
    isEmulator: z.boolean().optional(), isTablet: z.boolean().optional(),
    totalMemoryMb: z.number().optional(), carrier: z.string().optional(),
    locale: z.string().optional(), timezone: z.string().optional(),
    screen: z.object({ w: z.number(), h: z.number(), scale: z.number() }).optional(),
    hasBiometrics: z.boolean().optional(),
    app: z.object({ version: z.string(), build: z.string(), bundleId: z.string().optional() }),
  }),
  integrity: z.object({ provider: z.enum(['play_integrity', 'app_attest']), token: z.string() }).optional().nullable(),
  signals: z
    .object({ rooted: z.boolean().optional(), debugBuild: z.boolean().optional(), hookingFramework: z.boolean().optional(),
      mockLocation: z.boolean().optional(), developerMode: z.boolean().optional() })
    .optional(),
  pushToken: z.string().optional().nullable(),
});
export type RegisterDeviceBody = z.infer<typeof registerDeviceBody>;

/**
 * Idempotent by (user, installId). Attestation verification is a stub until
 * Phase 2 wires Play Integrity / App Attest; the verdict is recorded as
 * `unverified` so nothing downstream mistakes "not checked" for "passed".
 */
export async function registerDevice(userId: string, body: RegisterDeviceBody, refreshTokenHash?: string, sessionIssuedAt?: Date) {
  const config = await getConfig();

  // An install the member removed comes back only through a sign-in made
  // after the removal. Registering clears `revokedAt`, so a session from
  // before it — the one on the phone that was lost — used to bring the
  // device straight back (security audit 2026-11-27, L-1).
  if (sessionIssuedAt) {
    const removed = await DeviceModel.findOne({ userId, installId: body.installId, revokedAt: { $ne: null } }, { revokedAt: 1 }).lean();
    if (removed?.revokedAt && sessionIssuedAt.getTime() < removed.revokedAt.getTime() - 1000) {
      await recordSessionEnd({
        userId, deviceId: removed._id, reason: 'device_removed', source: 'server',
        detail: 'This phone was removed from Account → Devices', endedAt: removed.revokedAt,
        platform: body.platform, appVersion: body.profile.app.version,
        key: `removed:${removed._id}:${sessionIssuedAt.getTime()}`,
      });
      throw Errors.unauthorized(countingAfter('device_removed'));
    }
  }

  const vendorId = phoneIdOf(body.vendorId);
  const active = await otherPhonesInUse(userId, body.installId, vendorId);
  if (active >= config.devices.maxPerAccount && !(await isTester(userId))) {
    // A launch on a phone already signed in ends its session on this, and a
    // sign-in is refused by it: either way "why can't they get in" (D-146).
    const known = await DeviceModel.findOne({ userId, installId: body.installId }, { _id: 1 }).lean();
    await recordSessionEnd({
      userId, deviceId: known?._id ?? null, reason: 'too_many_devices', source: 'server',
      detail: `${active} other phones already signed in; the limit is ${config.devices.maxPerAccount}`
        + (known ? '' : ' (refused at sign-in)'),
      platform: body.platform, appVersion: body.profile.app.version,
    });
    throw Errors.forbidden('TOO_MANY_DEVICES', `You can use VOKVE on up to ${config.devices.maxPerAccount} devices. Remove one from Account → Devices.`);
  }

  const now = new Date();
  const device = await DeviceModel.findOneAndUpdate(
    { userId, installId: body.installId },
    {
      $setOnInsert: { _id: newId('dev'), firstSeenAt: now, 'app.firstVersion': body.profile.app.version },
      $set: {
        vendorId: body.vendorId ?? undefined,
        platform: body.platform,
        info: {
          brand: body.profile.brand, manufacturer: body.profile.manufacturer, model: body.profile.model,
          deviceName: body.profile.deviceName, osVersion: body.profile.osVersion,
          isEmulator: body.profile.isEmulator ?? false, isTablet: body.profile.isTablet ?? false,
          totalMemoryMb: body.profile.totalMemoryMb, carrier: body.profile.carrier,
          locale: body.profile.locale, timezone: body.profile.timezone, screen: body.profile.screen,
          hasBiometrics: body.profile.hasBiometrics,
        },
        'app.version': body.profile.app.version,
        'app.build': body.profile.app.build,
        'app.bundleId': body.profile.app.bundleId,
        ...(body.pushToken ? { push: { token: body.pushToken, provider: 'fcm', updatedAt: now } } : {}),
        integrity: body.integrity
          ? { provider: body.integrity.provider, verdict: 'unverified', checkedAt: now }
          : { verdict: 'none', checkedAt: now },
        signals: { ...(body.signals ?? {}), emulator: body.profile.isEmulator ?? false },
        lastSeenAt: now,
        revokedAt: null,
      },
    },
    { upsert: true, new: true },
  ).lean();

  // One FCM token, one install (RULES DV7): a registration carrying one
  // takes it off every other row.
  if (body.pushToken) await claimPushToken(body.pushToken, device._id);

  // Device sharing (L6): the same install or vendor id on several accounts.
  const shared = await DeviceModel.countDocuments({
    $or: [{ installId: body.installId }, ...(body.vendorId ? [{ vendorId: body.vendorId }] : [])],
    userId: { $ne: userId },
  });
  if (shared + 1 >= config.devices.flagAtAccountsPerDevice) {
    await AuditLogModel.create({ actorType: 'system', action: 'device.shared', subjectType: 'user', subjectId: userId,
      deviceId: device._id, after: { accounts: shared + 1 } });
  }

  // A fresh install on a phone whose old install never signed out: its data
  // was cleared or it was reinstalled (D-146). Only on the first sight of
  // this install, which is the sign-in on it.
  if (device.firstSeenAt && new Date(device.firstSeenAt).getTime() === now.getTime()) {
    await recordAbandonedInstalls(userId, { deviceId: device._id, installId: body.installId, vendorId: body.vendorId },
      { platform: body.platform, appVersion: body.profile.app.version });
  }

  // Whatever this phone had before this install is gone from it (D-155).
  if (vendorId) await retireOldInstalls(userId, device._id, vendorId, now);

  // Bind the session that made this call to the device (RULES DV7).
  if (refreshTokenHash) {
    // Only this member's own token: the hash alone would bind anybody's.
    await RefreshTokenModel.updateOne({ tokenHash: refreshTokenHash, userId, revokedAt: null }, { $set: { deviceId: device._id } });
  }

  // Registering is an authenticated call, so the account is signed in on
  // this install by definition: counting is open from now (D-56).
  // `startCounting` only pushes where no period is open, so a launch
  // restoring a session carries on with the one it has rather than starting
  // a second.
  //
  // Unconditional, where this used to ask whether the row had just been
  // inserted or the session had just met the install. Either test missing
  // left the install with no period at all until its next sign-in, and
  // `countingWindow` reads "no periods" as "the whole day counts" — so an
  // upload arriving in that gap was credited a day walked before Vokve was
  // on the phone, and lost it again the moment the period landed. The floor
  // in `activity/counting.ts` is the other half of that fix; this is the
  // half that stops the gap existing.
  await startCounting(userId, device._id, now, body.profile.app.version);

  const min = config.app.minVersion[body.platform];
  return {
    deviceId: device._id,
    trustTier: 'normal' as const,
    mustUpgrade: compareVersions(body.profile.app.version, min) < 0,
    minVersion: min,
  };
}

/** The phone behind an install, or null where the OS would not say (`getUniqueId` answers "unknown"). */
const phoneIdOf = (vendorId: string | null | undefined): string | null =>
  vendorId && vendorId !== 'unknown' ? vendorId : null;

/**
 * How many other phones this account is in use on (RULES DV8, D-155).
 *
 * Phones, not rows: a sign-out leaves its row for the member's device list
 * and a reinstall adds a second one for the same phone, and counting those
 * filled the limit with phones nobody was signed in on. A row that never
 * kept counting periods (before D-56) cannot say it signed out, so it counts.
 */
async function otherPhonesInUse(userId: string, installId: string, vendorId: string | null): Promise<number> {
  const installs = await DeviceModel.find(
    {
      userId,
      revokedAt: null,
      installId: { $ne: installId },
      $or: [{ counting: { $elemMatch: { to: null } } }, { 'counting.0': { $exists: false } }],
    },
    { vendorId: 1 },
  ).lean();
  const phones = new Set(installs.map(install => phoneIdOf(install.vendorId) ?? install._id));
  if (vendorId) phones.delete(vendorId);
  return phones.size;
}

/**
 * Testers are not held to the limit (D-155): a store's reviewers sign in to
 * one account on a new phone every review and never sign out of the last.
 */
async function isTester(userId: string): Promise<boolean> {
  return (await UserModel.exists({ _id: userId, 'flags.tester': true })) !== null;
}

/**
 * Closes what an earlier install on this same phone left open (D-155). Its
 * data went with it, so it can neither count nor sync again; left open, it
 * read as a signed-in phone that had stopped reporting, and was pushed,
 * alarmed on and counted against the limit. Not revoked: should it ever
 * come back, its next registration opens it again.
 */
async function retireOldInstalls(userId: string, deviceId: string, vendorId: string, at: Date): Promise<void> {
  const old = await DeviceModel.find(
    { userId, vendorId, _id: { $ne: deviceId }, revokedAt: null, counting: { $elemMatch: { to: null } } },
    { _id: 1 },
  ).lean();
  for (const install of old) {
    await stopCounting(userId, { deviceId: install._id }, at);
    await clearPushToken(userId, install._id);
  }
}

export async function listDevices(userId: string) {
  const devices = await DeviceModel.find({ userId, revokedAt: null }).sort({ lastSeenAt: -1 }).lean();
  return devices.map(d => ({
    id: d._id,
    platform: d.platform,
    model: d.info?.model ?? null,
    brand: d.info?.brand ?? null,
    osVersion: d.info?.osVersion ?? null,
    appVersion: d.app?.version ?? null,
    build: d.app?.build ?? null,
    firstSeenAt: d.firstSeenAt?.toISOString() ?? null,
    lastSeenAt: d.lastSeenAt?.toISOString() ?? null,
  }));
}

/**
 * One FCM token, one install (RULES DV7).
 *
 * The token FCM mints belongs to the *install*, not to the account signed in
 * on it: a second account signing in on the same phone is handed the same
 * string. Rows here are per (user, install), so that left the token on both
 * of them — and `pushRow` addresses a message to every row the account has a
 * token on. The account that signed out went on being notified, on a phone
 * that is no longer theirs, and the first thing it said was "Your steps are
 * not reaching us" (the sync nudge, A28) about steps somebody else is
 * walking.
 *
 * So the newest claim wins and every other row holding the token gives it
 * up. The token is cleared rather than only marked invalid: `invalidAt` is
 * the provider's verdict on a dead string, and this one is alive — it has
 * simply stopped being this account's way of reaching that phone.
 *
 * Called from both paths a token arrives by — registration and the device
 * heartbeat — because either may be the first to see a token that has
 * changed hands.
 */
export async function claimPushToken(token: string, deviceId: string): Promise<void> {
  await DeviceModel.updateMany(
    { 'push.token': token, _id: { $ne: deviceId } },
    { $set: { 'push.token': null, 'push.invalidAt': new Date() } },
  );
}

/**
 * A sign-out: this account can no longer be pushed on these installs.
 *
 * The app withdraws its own token first (`unregisterFromPush`), over a
 * network that may not be there and from a process the user may kill. This
 * is the half that cannot fail — and the half that runs when the sign-out
 * was somebody else's, from another phone.
 *
 * One install, or every install of the account when no id is given, which is
 * what signing out everywhere has to mean.
 */
export async function clearPushToken(userId: string, deviceId?: string): Promise<void> {
  await DeviceModel.updateMany(
    { userId, ...(deviceId ? { _id: deviceId } : {}), 'push.token': { $type: 'string' } },
    { $set: { 'push.token': null, 'push.invalidAt': new Date() } },
  );
}

/** Periods kept per install: weeks of signing in and out, far past the days still open to sync. */
const MAX_COUNTING_PERIODS = 50;

/**
 * A sign-in on this install: its steps are the account's from now (D-56).
 * A period already open — a second sign-in path for the same session, or a
 * sign-out the server never heard about — carries on instead.
 */
export async function startCounting(
  userId: string,
  deviceId: string,
  at = new Date(),
  appVersion?: string,
): Promise<void> {
  await DeviceModel.updateOne(
    { _id: deviceId, userId, counting: { $not: { $elemMatch: { to: null } } } },
    { $push: { counting: { $each: [{ from: at, to: null, appVersion: appVersion ?? null }], $slice: -MAX_COUNTING_PERIODS } } },
  );
}

/**
 * A sign-out: the account's steps on these installs stop here (D-56). One
 * install, every install but one (signing the others out), or all of them.
 * An install that never kept periods has none open, and is left alone.
 */
export async function stopCounting(
  userId: string,
  which: { deviceId?: string; except?: string } = {},
  at = new Date(),
): Promise<void> {
  await DeviceModel.updateMany(
    {
      userId,
      ...(which.deviceId ? { _id: which.deviceId } : which.except ? { _id: { $ne: which.except } } : {}),
      counting: { $elemMatch: { to: null } },
    },
    { $set: { 'counting.$[open].to': at } },
    { arrayFilters: [{ 'open.to': null }] },
  );
}

export async function revokeDevice(userId: string, deviceId: string, actorDeviceId?: string) {
  const device = await DeviceModel.findOneAndUpdate(
    { _id: deviceId, userId, revokedAt: null },
    { $set: { revokedAt: new Date(), 'push.invalidAt': new Date() } },
  ).lean();
  if (!device) throw Errors.notFound('That device');
  // Revocation must be immediate — drop the heartbeat debounce so the next request re-checks the DB.
  await getKV().del(heartbeatKey(deviceId, userId));
  await RefreshTokenModel.updateMany({ userId, deviceId, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: 'device_removed' } });
  await stopCounting(userId, { deviceId });
  await AuditLogModel.create({ actorType: 'user', actorId: userId, deviceId: actorDeviceId, action: 'device.revoke',
    subjectType: 'device', subjectId: deviceId });
}

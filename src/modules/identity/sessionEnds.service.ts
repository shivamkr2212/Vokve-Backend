import { z } from 'zod';
import { env } from '../../config/env.js';
import { newId } from '../../lib/ids.js';
import { logger } from '../../lib/logger.js';
import { DeviceModel } from '../devices/models.js';
import {
  APP_SESSION_END_REASONS,
  RefreshTokenModel,
  SessionEndModel,
  type RevokedReason,
  type SessionEndReason,
} from './models.js';

/**
 * The sign-out log (D-146): why a phone stopped being signed in.
 *
 * Diagnostics, never a gate — every write here is caught, because a sign-out
 * log that failed to write must never be the reason a refresh or a sign-out
 * fails.
 */

export interface SessionEndEntry {
  userId: string | null;
  deviceId?: string | null;
  reason: SessionEndReason;
  source: 'server' | 'app';
  detail?: string | null;
  method?: string | null;
  sessionSince?: Date | null;
  endedAt?: Date | null;
  platform?: string | null;
  appVersion?: string | null;
  otaUpdate?: string | null;
  at?: Date;
  /** Makes the write idempotent: a second report of the same event is dropped. */
  key?: string;
}

/** What a request says about the phone that made it. */
export interface PhoneMeta {
  deviceId?: string;
  platform?: string;
  appVersion?: string;
  otaUpdate?: string;
}

export async function recordSessionEnd(entry: SessionEndEntry): Promise<void> {
  const row = {
    userId: entry.userId,
    deviceId: entry.deviceId ?? null,
    reason: entry.reason,
    source: entry.source,
    detail: entry.detail ? entry.detail.slice(0, 300) : null,
    method: entry.method ?? null,
    sessionSince: entry.sessionSince ?? null,
    endedAt: entry.endedAt ?? null,
    platform: entry.platform ?? null,
    appVersion: entry.appVersion ?? null,
    otaUpdate: entry.otaUpdate ?? null,
    at: entry.at ?? new Date(),
  };
  try {
    if (entry.key) {
      await SessionEndModel.updateOne(
        { key: entry.key },
        { $setOnInsert: { _id: newId('se'), ...row, key: entry.key } },
        { upsert: true },
      );
    } else {
      await SessionEndModel.create({ _id: newId('se'), ...row });
    }
  } catch (error) {
    // A duplicate key is the same event arriving twice at once: already kept.
    if ((error as { code?: number }).code === 11000) return;
    logger.warn({ err: error, reason: entry.reason, userId: entry.userId }, 'session_end.record_failed');
  }
}

/** What a refresh token row says about why it no longer works. */
export function reasonForRevoked(reason: RevokedReason | null | undefined): SessionEndReason {
  if (!reason) return 'revoked';
  if (reason === 'reuse' || reason === 'replaced') return 'token_reuse';
  return reason;
}

/** The endings somebody chose: this phone's counting period closed with them (D-56), or the account is gone. */
const COUNTING_STOPPED_BY: ReadonlySet<SessionEndReason> = new Set([
  'signed_out',
  'signed_out_elsewhere',
  'device_removed',
  'account_claimed',
  'account_deleted',
  'apple_revoked',
]);

/**
 * What a refusal tells the phone about its counting (D-147). An app whose
 * session merely ran out keeps counting for the member until they sign in
 * again, and those steps are theirs — the period here is still open. When it
 * was ended on purpose nothing counted since would be, so the phone is told
 * to stop. Null otherwise: why a session was refused is not said.
 */
export function countingAfter(reason: SessionEndReason | null): { countingStopped: true } | null {
  return reason && COUNTING_STOPPED_BY.has(reason) ? { countingStopped: true } : null;
}

/**
 * A refresh the server refused, recorded as the moment that phone was
 * signed out.
 *
 * With no row for the token the server cannot say whose it was, so the
 * phone's own device id stands in — but only a device the server knows:
 * a made-up token from a made-up device is not anybody's sign-out, and
 * writing one for it would let anybody fill this log. A device last seen
 * longer ago than a session lives is a session that ran out; one seen
 * recently with a token nobody has heard of is the case worth an alarm
 * (a database moved or restored without its sessions).
 */
export async function recordRefusedRefresh(
  tokenHash: string,
  row: {
    userId: string;
    deviceId?: string | null;
    method?: string | null;
    authAt?: Date | null;
    revokedAt?: Date | null;
  } | null,
  reason: SessionEndReason | null,
  meta: PhoneMeta,
  detail?: string,
): Promise<void> {
  const phone = { platform: meta.platform, appVersion: meta.appVersion, otaUpdate: meta.otaUpdate };
  if (row) {
    await recordSessionEnd({
      userId: row.userId,
      deviceId: row.deviceId ?? meta.deviceId ?? null,
      reason: reason ?? 'revoked',
      source: 'server',
      detail,
      method: row.method,
      sessionSince: row.authAt,
      endedAt: row.revokedAt,
      ...phone,
      key: `refused:${tokenHash}`,
    });
    return;
  }
  if (!meta.deviceId) return;
  try {
    const device = await DeviceModel.findById(meta.deviceId, { userId: 1, lastSeenAt: 1 }).lean();
    if (!device) return;
    const lastSeen = device.lastSeenAt?.getTime() ?? 0;
    const ranOut = Date.now() - lastSeen > env.REFRESH_TOKEN_TTL_DAYS * 86_400_000;
    await recordSessionEnd({
      userId: device.userId,
      deviceId: device._id,
      reason: ranOut ? 'expired' : 'session_not_found',
      source: 'server',
      detail: ranOut
        ? `Not opened for over ${env.REFRESH_TOKEN_TTL_DAYS} days`
        : 'The server holds no record of this session',
      ...phone,
      key: `refused:${tokenHash}`,
    });
  } catch (error) {
    logger.warn({ err: error }, 'session_end.attribution_failed');
  }
}

/**
 * Sign-ins on a fresh install of a phone that already had a live session
 * for this account (D-146).
 *
 * Android keeps `ANDROID_ID` (our `vendorId`) through a reinstall and
 * through Settings → Clear storage, while our install id and the saved
 * tokens go — so a new install with the same vendor id, next to an old
 * install whose session nobody ended, is the app's data having been wiped.
 * Recorded once per old install. The old session is only noted, not
 * revoked: if two phones ever shared a vendor id, revoking would sign out a
 * real one.
 */
export async function recordAbandonedInstalls(
  userId: string,
  fresh: { deviceId: string; installId: string; vendorId?: string | null },
  meta: PhoneMeta,
): Promise<void> {
  if (!fresh.vendorId) return;
  try {
    const old = await DeviceModel.find(
      { userId, vendorId: fresh.vendorId, installId: { $ne: fresh.installId }, revokedAt: null },
      { _id: 1, lastSeenAt: 1, platform: 1, app: 1 },
    ).lean();
    for (const install of old) {
      const live = await RefreshTokenModel.findOne(
        { userId, deviceId: install._id, revokedAt: null, expiresAt: { $gt: new Date() } },
        { method: 1, authAt: 1 },
      ).sort({ createdAt: -1 }).lean();
      if (!live) continue;
      await recordSessionEnd({
        userId,
        deviceId: install._id,
        reason: 'app_data_cleared',
        source: 'server',
        detail: `Signed in again on a new install of the same phone (${fresh.deviceId})`,
        method: live.method,
        sessionSince: live.authAt,
        // When the old install was last heard from: the wipe was after that.
        endedAt: install.lastSeenAt ?? null,
        platform: install.platform ?? meta.platform,
        appVersion: install.app?.version ?? null,
        key: `abandoned:${install._id}`,
      });
    }
  } catch (error) {
    logger.warn({ err: error, userId }, 'session_end.abandoned_check_failed');
  }
}

/** One report the app kept on disk about a sign-out only the phone could see. */
export const appSessionEndReportSchema = z.object({
  /** The app's own id for the event, so a report sent twice is kept once. */
  id: z.string().min(8).max(64),
  /** Whose session it was. Kept only when it is the account sending it. */
  userId: z.string().min(1).max(64),
  reason: z.enum(APP_SESSION_END_REASONS),
  at: z.string().datetime({ offset: true }),
  detail: z.string().max(300).nullable().optional(),
  appVersion: z.string().max(32).nullable().optional(),
  otaUpdate: z.string().max(64).nullable().optional(),
});
export const appSessionEndsBody = z.object({ reports: z.array(appSessionEndReportSchema).max(10) });

/**
 * Stores what the app reports, for the account that is reporting.
 *
 * A report about another account — somebody else signed in on this phone
 * after the one who lost their session — is dropped: an account may only
 * write its own history. The time is the phone's, held inside the log's own
 * window so a wrong clock cannot place it in the future or past the TTL.
 */
export async function recordAppSessionEnds(
  userId: string,
  body: z.infer<typeof appSessionEndsBody>,
  meta: PhoneMeta,
): Promise<{ accepted: number }> {
  let accepted = 0;
  const now = Date.now();
  for (const report of body.reports) {
    if (report.userId !== userId) continue;
    const at = Math.min(Math.max(new Date(report.at).getTime(), now - 179 * 86_400_000), now);
    await recordSessionEnd({
      userId,
      deviceId: meta.deviceId ?? null,
      reason: report.reason,
      source: 'app',
      detail: report.detail ?? null,
      platform: meta.platform,
      appVersion: report.appVersion ?? null,
      otaUpdate: report.otaUpdate ?? null,
      at: new Date(at),
      key: `app:${userId}:${report.id}`,
    });
    accepted += 1;
  }
  return { accepted };
}

import { getConfig } from '../../config/remote.js';
import { getKV } from '../../db/redis.js';
import { checked } from '../../lib/kvSafe.js';
import { Errors } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { logger } from '../../lib/logger.js';
import { RefreshTokenModel } from '../identity/models.js';
import { notify } from '../notifications/service.js';
import { AuditLogModel } from '../platform/models.js';
import { WebSessionModel } from './models.js';

/**
 * Website sessions (RULES WB1, D-151): opening one when a member signs in on
 * vokve.com, checking it on every request, listing and ending them.
 */

export const WEB_SESSION_PREFIX = 'web_';

export const isWebSessionId = (id: string | null | undefined): id is string =>
  typeof id === 'string' && id.startsWith(WEB_SESSION_PREFIX);

/** The mark that this session was checked against the database a moment ago — the device gate's heartbeat, for a browser. */
const liveKey = (sid: string, userId: string) => `hbw:${sid}:${userId}`;
const LIVE_SECONDS = 120;

// ─── What the browser is ───────────────────────────────────────────────────

/**
 * "Chrome on macOS", read from the user agent for the member to recognise
 * their own browser by. Nothing is decided on it — a user agent is whatever
 * the browser says — so a wrong guess costs a label and nothing else.
 */
export function describeUserAgent(ua: string | null | undefined): { browser: string | null; os: string | null } {
  if (!ua) return { browser: null, os: null };
  const browser =
    /Edg(e|A|iOS)?\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
    : /SamsungBrowser\//.test(ua) ? 'Samsung Internet'
    : /Firefox\/|FxiOS\//.test(ua) ? 'Firefox'
    : /CriOS\/|Chrome\//.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) && /Version\//.test(ua) ? 'Safari'
    : null;
  const os =
    /iPhone|iPad|iPod/.test(ua) ? 'iOS'
    : /Android/.test(ua) ? 'Android'
    : /Windows NT/.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
    : /CrOS/.test(ua) ? 'ChromeOS'
    : /Linux/.test(ua) ? 'Linux'
    : null;
  return { browser, os };
}

export const browserLabel = (s: { browser?: string | null; os?: string | null }) =>
  [s.browser ?? 'A browser', s.os ? `on ${s.os}` : null].filter(Boolean).join(' ');

// ─── Opening ───────────────────────────────────────────────────────────────

export interface WebSignIn {
  userId: string;
  method: string | null;
  userAgent: string | null;
  ip: string | null;
  /**
   * The session a code was passed inside, when there is one: a step-up
   * on the website continues that session rather than opening a second.
   */
  sessionId?: string | null;
}

/**
 * The session a sign-in on the website opens (RULES WB1). An account over ⚙
 * `web.maxSessions` loses its least recently used browser to make room —
 * the member signing in now is the one who is here.
 */
export async function openWebSession(input: WebSignIn): Promise<{ id: string; expiresAt: Date }> {
  const config = await getConfig();
  if (input.sessionId) {
    const existing = await WebSessionModel.findOne({ _id: input.sessionId, userId: input.userId, revokedAt: null }).lean();
    if (existing && existing.expiresAt > new Date()) return { id: existing._id, expiresAt: existing.expiresAt };
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.web.sessionDays * 86_400_000);
  const { browser, os } = describeUserAgent(input.userAgent);
  const id = newId('web');
  await WebSessionModel.create({
    _id: id, userId: input.userId, method: input.method, browser, os,
    userAgent: input.userAgent, ip: input.ip, lastSeenAt: now, expiresAt,
  });

  const live = await WebSessionModel.find({ userId: input.userId, revokedAt: null }, { _id: 1 }).sort({ lastSeenAt: -1 }).lean();
  for (const old of live.slice(Math.max(1, config.web.maxSessions))) {
    await endWebSession(input.userId, old._id, 'too_many_sessions');
  }

  await AuditLogModel.create({
    actorType: 'user', actorId: input.userId, deviceId: id, action: 'user.web_signin',
    subjectType: 'user', subjectId: input.userId, after: { method: input.method, browser, os, ip: input.ip },
  });

  if (config.web.newSignInAlert) {
    // The one message a member must never miss, so it is not switched off
    // with the tips: someone else signing in is a security matter (RULES WB1).
    await notify({
      userId: input.userId,
      topic: 'system',
      title: 'New sign-in on the VOKVE website',
      message: `${browserLabel({ browser, os })} signed in to your account. Not you? Open Account → Security in the app and change your password.`,
      dedupeKey: `web-signin:${id}`,
      exemptFromQuietHours: true,
    }).catch(error => logger.warn({ err: error }, 'web.signin_alert_failed'));
  }
  return { id, expiresAt };
}

// ─── Checking ──────────────────────────────────────────────────────────────

/**
 * Whether a website session may still be used (the device gate for a
 * browser, RULES WB1). Checked against the database at most every two
 * minutes per session; ending one drops the mark, so the next request is
 * refused at once.
 */
export async function webSessionLive(sid: string, userId: string): Promise<boolean> {
  if (await checked.has(liveKey(sid, userId))) return true;
  const now = new Date();
  const row = await WebSessionModel.findOneAndUpdate(
    { _id: sid, userId, revokedAt: null, expiresAt: { $gt: now } },
    { $set: { lastSeenAt: now } },
    { projection: { _id: 1 } },
  ).lean();
  if (!row) return false;
  await checked.set(liveKey(sid, userId), LIVE_SECONDS);
  return true;
}

/**
 * Before a refresh is answered for a website session: still open, inside
 * its hard end, and used within ⚙ `web.idleDays`. A session that fails
 * any of them is ended here, so the list never shows a dead one as live.
 */
export async function assertWebSessionRefreshable(sid: string, userId: string): Promise<void> {
  const config = await getConfig();
  if (!config.web.enabled) {
    await endWebSession(userId, sid, 'web_closed');
    throw Errors.unauthorized();
  }
  const row = await WebSessionModel.findOne({ _id: sid, userId }).lean();
  if (!row || row.revokedAt) throw Errors.unauthorized();
  const now = Date.now();
  if (row.expiresAt.getTime() <= now) {
    await endWebSession(userId, sid, 'expired');
    throw Errors.unauthorized();
  }
  if (now - new Date(row.lastSeenAt).getTime() > config.web.idleDays * 86_400_000) {
    await endWebSession(userId, sid, 'idle');
    throw Errors.unauthorized();
  }
  await WebSessionModel.updateOne({ _id: sid }, { $set: { lastSeenAt: new Date(now) } });
}

// ─── Listing ───────────────────────────────────────────────────────────────

export interface WebSessionView {
  id: string;
  browser: string | null;
  os: string | null;
  label: string;
  method: string | null;
  ip: string | null;
  signedInAt: string;
  lastSeenAt: string;
  isCurrent: boolean;
}

/** The browsers signed in to this account, newest use first. The address is shown to its owner only. */
export async function listWebSessions(userId: string, currentSid?: string | null): Promise<WebSessionView[]> {
  const rows = await WebSessionModel.find({ userId, revokedAt: null, expiresAt: { $gt: new Date() } }).sort({ lastSeenAt: -1 }).lean();
  return rows.map(row => ({
    id: row._id,
    browser: row.browser ?? null,
    os: row.os ?? null,
    label: browserLabel(row),
    method: row.method ?? null,
    ip: row.ip ?? null,
    signedInAt: new Date((row as { createdAt?: Date }).createdAt ?? row.lastSeenAt).toISOString(),
    lastSeenAt: new Date(row.lastSeenAt).toISOString(),
    isCurrent: row._id === currentSid,
  }));
}

// ─── Ending ────────────────────────────────────────────────────────────────

/**
 * Ends one website session: the row, every refresh token bound to it, and
 * the mark that let its requests through — so its very next request is a
 * 401 it cannot refresh out of. Idempotent.
 */
export async function endWebSession(userId: string, sid: string, reason: string): Promise<boolean> {
  const now = new Date();
  const ended = await WebSessionModel.updateOne(
    { _id: sid, userId, revokedAt: null },
    { $set: { revokedAt: now, revokedReason: reason } },
  );
  await RefreshTokenModel.updateMany({ userId, deviceId: sid, revokedAt: null }, { $set: { revokedAt: now, revokedReason: reason } });
  await getKV().del(liveKey(sid, userId));
  if (ended.modifiedCount === 1) {
    await AuditLogModel.create({
      actorType: 'user', actorId: userId, deviceId: sid, action: 'user.web_signout',
      subjectType: 'user', subjectId: userId, after: { reason },
    });
  }
  return ended.modifiedCount === 1;
}

/** A member ending a browser of theirs, from the website or the app. Another member's id is "not found". */
export async function removeWebSession(userId: string, sid: string): Promise<void> {
  const exists = await WebSessionModel.exists({ _id: sid, userId, revokedAt: null });
  if (!exists) throw Errors.notFound('That session');
  await endWebSession(userId, sid, 'removed');
}

/**
 * Every browser at once — "sign out everywhere", a password reset, the
 * account deleted. The one named in `except` is kept.
 */
export async function endAllWebSessions(userId: string, reason: string, except?: string | null): Promise<number> {
  const rows = await WebSessionModel.find({ userId, revokedAt: null, ...(except ? { _id: { $ne: except } } : {}) }, { _id: 1 }).lean();
  for (const row of rows) await endWebSession(userId, row._id, reason);
  return rows.length;
}

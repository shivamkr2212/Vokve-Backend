import { getKV } from '../../db/redis.js';
import { logger } from '../../lib/logger.js';
import { isPushConfigured, sendPush } from '../../lib/push.js';
import { DeviceModel } from '../devices/models.js';
import type { SyncPart } from './access.js';

/**
 * "Something changed on the website" (RULES WB3, D-151).
 *
 * Everything the website writes — the basket, the wishlist, an order, a
 * meal — is written to the server, which is the app's source for all of
 * it, so the app shows it on its next read whatever happens here. This
 * makes that read happen now: a silent data message (no title, nothing on
 * screen) naming what changed, which an open app answers by re-reading
 * those caches. A build from before this ignores it — a message with no
 * text is drawn as nothing and the background handler only knows the step
 * sync ping — so sending it to every phone is safe.
 *
 * At most one message per part every few seconds per member: a stepper
 * pressed five times on the website is one refresh on the phone.
 */
const THROTTLE_SECONDS = 4;

export const ACCOUNT_SYNC_TYPE = 'account_sync';

export async function sendAccountSync(userId: string, parts: SyncPart[]): Promise<void> {
  if (parts.length === 0 || !isPushConfigured()) return;
  const kv = getKV();
  const fresh: SyncPart[] = [];
  for (const part of new Set(parts)) {
    if (await kv.setIfAbsent(`acct-sync:${userId}:${part}`, THROTTLE_SECONDS)) fresh.push(part);
  }
  if (fresh.length === 0) return;
  const devices = await DeviceModel.find(
    { userId, revokedAt: null, 'push.token': { $type: 'string' }, 'push.invalidAt': null },
    { 'push.token': 1 },
  ).lean();
  const tokens = devices.map(d => d.push?.token).filter((t): t is string => typeof t === 'string' && t.length > 0);
  if (tokens.length === 0) return;
  const result = await sendPush(tokens, {
    silent: true,
    data: { type: ACCOUNT_SYNC_TYPE, parts: fresh.join(',') },
    // A refresh is only worth doing while it is news.
    ttlSeconds: 600,
  });
  if (result.invalid.length > 0) {
    await DeviceModel.updateMany({ 'push.token': { $in: result.invalid } }, { $set: { 'push.invalidAt': new Date() } });
  }
}

/** Fire and forget, after the answer has gone: a refresh hint never holds up or fails a request. */
export function queueAccountSync(userId: string, parts: SyncPart[]): void {
  if (parts.length === 0) return;
  setImmediate(() => {
    sendAccountSync(userId, parts).catch(error => logger.warn({ err: error, parts }, 'web.account_sync_failed'));
  });
}

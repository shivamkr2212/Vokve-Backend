import { z } from 'zod';
import type { SiteWaitlistBody } from '../../contracts/site.js';
import { getKV } from '../../db/redis.js';
import { Errors } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { logger } from '../../lib/logger.js';
import { UserModel } from '../identity/models.js';
import { AuditLogModel } from '../platform/models.js';
import { SiteWaitlistModel } from './models.js';

/**
 * The launch waitlist (RULES P22): the website's "Notify me" form on
 * /coming-soon and the home page. Nothing is mailed when somebody joins —
 * the support mailbox shares its daily allowance with sign-in codes (P20) —
 * so the list is read and downloaded on the panel, and the launch email is
 * sent from there in one go.
 *
 * The answer is the same for a new address, one already on the list and a
 * bot's, so the form cannot be used to find out who has joined.
 */

const LIMITS = [
  { key: (ip: string) => `rl:site-waitlist-hour:${ip}`, max: 8, seconds: 60 * 60 },
  { key: (ip: string) => `rl:site-waitlist-day:${ip}`, max: 25, seconds: 24 * 60 * 60 },
] as const;
const ALL_PER_DAY = 5_000;

async function overLimit(ip: string): Promise<number | null> {
  const kv = getKV();
  for (const limit of LIMITS) {
    if ((await kv.incrWithTtl(limit.key(ip), limit.seconds)) > limit.max) return limit.seconds;
  }
  if ((await kv.incrWithTtl(`rl:site-waitlist-all:${new Date().toISOString().slice(0, 10)}`, 26 * 60 * 60)) > ALL_PER_DAY) {
    logger.warn({ ceiling: ALL_PER_DAY }, 'site.waitlist_daily_ceiling');
    return 60 * 60;
  }
  return null;
}

export async function joinWaitlist(body: SiteWaitlistBody, ip: string) {
  if (body.website && body.website.trim() !== '') {
    logger.info('site.waitlist_honeypot');
    return { joined: true };
  }
  const wait = await overLimit(ip);
  if (wait) throw Errors.rateLimited(wait);

  const email = body.email.toLowerCase();
  const member = await UserModel.findOne({ email: body.email }, { _id: 1 })
    .collation({ locale: 'en', strength: 2 })
    .lean();
  const set: Record<string, unknown> = { userId: member ? String(member._id) : null };
  // Asking again may name the phone or the name they left out the first time; it never blanks one.
  if (body.platform) set.platform = body.platform;
  if (body.name) set.name = body.name;

  await SiteWaitlistModel.updateOne(
    { email },
    { $set: set, $setOnInsert: { _id: newId('wl'), email, page: body.page ?? null, ...(body.name ? {} : { name: null }), ...(body.platform ? {} : { platform: null }) } },
    { upsert: true },
  ).catch((error: unknown) => {
    // Two joins with one address at once: the second meets the first's row, which is what it wanted.
    if ((error as { code?: number }).code !== 11000) throw error;
  });
  return { joined: true };
}

// ─── The panel ─────────────────────────────────────────────────────────────

const iso = (at: Date | null | undefined) => at?.toISOString() ?? null;
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const waitlistQuery = z.object({
  q: z.string().max(160).default(''),
  platform: z.enum(['any', 'android', 'ios', 'unknown']).default('any'),
  limit: z.coerce.number().int().min(1).max(5000).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

type WaitlistRow = {
  _id: string;
  email: string;
  name?: string | null;
  platform?: string | null;
  page?: string | null;
  userId?: string | null;
  createdAt?: Date;
};

export async function listWaitlist(query: z.infer<typeof waitlistQuery>) {
  const filter: Record<string, unknown> = {};
  if (query.platform === 'unknown') filter.platform = null;
  else if (query.platform !== 'any') filter.platform = query.platform;
  const q = query.q.trim();
  if (q) {
    const pattern = new RegExp(escape(q), 'i');
    filter.$or = [{ email: pattern }, { name: pattern }];
  }

  const [total, rows, byPlatform, sinceWeek] = await Promise.all([
    SiteWaitlistModel.countDocuments(filter),
    SiteWaitlistModel.find(filter).sort({ createdAt: -1, _id: -1 }).skip(query.offset).limit(query.limit).lean<WaitlistRow[]>(),
    SiteWaitlistModel.aggregate<{ _id: string | null; count: number }>([{ $group: { _id: '$platform', count: { $sum: 1 } } }]),
    SiteWaitlistModel.countDocuments({ createdAt: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) } }),
  ]);
  const counts = { android: 0, ios: 0, unknown: 0 };
  for (const row of byPlatform) {
    if (row._id === 'android' || row._id === 'ios') counts[row._id] += row.count;
    else counts.unknown += row.count;
  }

  return {
    total,
    limit: query.limit,
    offset: query.offset,
    everyone: counts.android + counts.ios + counts.unknown,
    lastWeek: sinceWeek,
    platforms: counts,
    data: rows.map(row => ({
      id: row._id,
      email: row.email,
      name: row.name ?? null,
      platform: row.platform ?? null,
      page: row.page ?? null,
      userId: row.userId ?? null,
      createdAt: iso(row.createdAt),
    })),
  };
}

export async function removeFromWaitlist(actor: string, id: string) {
  const row = await SiteWaitlistModel.findById(id).lean<WaitlistRow>();
  if (!row) throw Errors.notFound('That person');
  await SiteWaitlistModel.deleteOne({ _id: id });
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'site.waitlist_removed',
    subjectType: 'site',
    subjectId: id,
    // Who it was is not kept: removal is what somebody asking to be forgotten gets.
    before: null,
    after: null,
  });
  return { removed: true };
}

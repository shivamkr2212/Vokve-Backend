import { getConfig } from '../../config/remote.js';
import { isValidTimeZone, localDayOf, localHourOf, localWeekdayOf } from '../../lib/dates.js';
import { Errors } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { OrderModel } from '../commerce/models.js';
import { DeviceModel } from '../devices/models.js';
import { NotificationPreferencesModel, UserModel } from '../identity/models.js';
import { AuditLogModel } from '../platform/models.js';
import { CATEGORY_ROUTE, renderTemplate } from './automations.catalog.js';
import { CampaignDeliveryModel, NotificationCampaignModel } from './automations.models.js';
import { basicsOf, person, type ZoneClock } from './automations.service.js';
import {
  BANNER_PLACEMENTS,
  PLACEMENT_LINK,
  campaignOptions,
  emailRecipients,
  liveCoupon,
  type BannerAccent,
  type BannerPlacement,
  type CampaignCategory,
  type CampaignRow,
} from './campaigns.shared.js';
import { NotificationModel } from './models.js';

/**
 * Campaigns as the member meets them, and as the operator reads what they
 * did (RULES M13).
 *
 * The banner is the one channel the app pulls rather than being pushed:
 * the hourly run writes how long a member's banner shows, and the app asks
 * for its live banners when a screen that carries one opens. The words are
 * rendered on that read from the campaign as it is *now*, so an edit, a
 * campaign switched off, or a coupon that has ended reaches every banner
 * at once instead of waiting for them to expire.
 */

const DAY_MS = 86_400_000;

export interface MemberBanner {
  id: string;
  placement: BannerPlacement;
  title: string;
  message: string;
  ctaLabel: string;
  /** Where the button goes — a tap link (RULES M10). Always set: a campaign with none opens its own screen. */
  link: string;
  accent: BannerAccent;
  emoji: string;
  /** The code to show, while the coupon is live; null otherwise. */
  coupon: { code: string; title: string } | null;
}

/** The newest live banner for each place on this member's screens. */
export async function memberBanners(userId: string, now = new Date()): Promise<{ banners: MemberBanner[] }> {
  const deliveries = await CampaignDeliveryModel.find(
    { userId, 'banner.until': { $gt: now }, 'banner.dismissedAt': null },
    { campaignId: 1, banner: 1, at: 1 },
  )
    .sort({ at: -1 })
    .limit(30)
    .lean();
  if (deliveries.length === 0) return { banners: [] };

  const config = await getConfig();
  const [campaigns, user, basics] = await Promise.all([
    NotificationCampaignModel.find({ _id: { $in: [...new Set(deliveries.map(row => row.campaignId))] }, enabled: true }).lean(),
    UserModel.findById(userId, { name: 1, timezone: 1 }).lean(),
    basicsOf([userId]),
  ]);
  if (!user) return { banners: [] };
  const zone = user.timezone && isValidTimeZone(user.timezone) ? user.timezone : config.locale.timezone;
  const clock: ZoneClock = { zone, hour: localHourOf(now, zone), day: localDayOf(now, zone), weekday: localWeekdayOf(now, zone) };
  const byId = new Map((campaigns as unknown as CampaignRow[]).map(row => [row._id, row]));

  const taken = new Set<BannerPlacement>();
  const banners: MemberBanner[] = [];
  const shown: string[] = [];
  for (const delivery of deliveries) {
    const campaign = byId.get(delivery.campaignId);
    if (!campaign) continue;
    const options = campaignOptions(campaign);
    // Switched off as a channel, or the campaign has ended: gone everywhere.
    if (!options.channels.banner || (campaign.endsOn && clock.day > campaign.endsOn)) continue;
    if (taken.has(options.banner.placement)) continue;
    taken.add(options.banner.placement);
    const coupon = await liveCoupon(options.couponCode, now);
    const vars = { ...person({ userId, name: user.name ?? '', clock }, basics.get(userId)), coupon: coupon?.code ?? '' };
    banners.push({
      id: String(delivery._id),
      placement: options.banner.placement,
      title: renderTemplate(campaign.title, vars),
      message: renderTemplate(campaign.message, vars),
      ctaLabel: options.banner.ctaLabel,
      link: campaign.link || PLACEMENT_LINK[options.banner.placement],
      accent: options.banner.accent,
      emoji: options.banner.emoji,
      coupon,
    });
    if (!delivery.banner?.shownAt) shown.push(String(delivery._id));
  }
  if (shown.length > 0) {
    await CampaignDeliveryModel.updateMany({ _id: { $in: shown }, 'banner.shownAt': null }, { $set: { 'banner.shownAt': now } });
  }
  return { banners };
}

/** The member tapped their banner's button, or closed it. Only their own; a second call changes nothing. */
export async function markBanner(userId: string, deliveryId: string, what: 'tapped' | 'dismissed', now = new Date()) {
  const field = what === 'tapped' ? 'banner.tappedAt' : 'banner.dismissedAt';
  const result = await CampaignDeliveryModel.updateOne(
    { _id: deliveryId, userId, 'banner.until': { $ne: null }, [field]: null },
    { $set: { [field]: now } },
  );
  if (result.matchedCount === 0) {
    const exists = await CampaignDeliveryModel.exists({ _id: deliveryId, userId });
    if (!exists) throw Errors.notFound('That banner');
  }
  return { ok: true };
}

// ─── Unsubscribe ───────────────────────────────────────────────────────────

/**
 * The email's unsubscribe link, followed: the app's Email Notifications
 * switch goes off, which is the same switch the member can turn back on.
 * Idempotent, and written to the audit log as the member's own act.
 */
export async function unsubscribeFromEmail(userId: string): Promise<boolean> {
  const user = await UserModel.exists({ _id: userId });
  if (!user) return false;
  const before = await NotificationPreferencesModel.findById(userId, { email: 1 }).lean();
  if (before?.email === false) return true;
  await NotificationPreferencesModel.updateOne({ _id: userId }, { $set: { email: false } }, { upsert: true });
  await AuditLogModel.create({
    actorType: 'user',
    actorId: userId,
    action: 'notifications.email_unsubscribed',
    subjectType: 'user',
    subjectId: userId,
    before: { email: before?.email ?? null },
    after: { email: false, via: 'email_link' },
  });
  logger.info({ userId }, 'mail.unsubscribed');
  return true;
}

// ─── How many each channel can reach ───────────────────────────────────────

/**
 * Of an audience, how many each channel could reach today: a push needs a
 * live install with a token and the subject's switch on; an email a proved
 * address, Email Notifications on and the switch on; a banner only that
 * they open the app — counted as seen in the last 30 days.
 */
export async function channelReach(userIds: string[], category: CampaignCategory, now = new Date()) {
  if (userIds.length === 0) return { push: 0, email: 0, banner: 0 };
  const preference = CATEGORY_ROUTE[category].preference;
  const [pushable, prefs, emails, recent] = await Promise.all([
    DeviceModel.distinct('userId', {
      userId: { $in: userIds },
      revokedAt: null,
      'push.token': { $type: 'string' },
      'push.invalidAt': null,
    }),
    NotificationPreferencesModel.find({ _id: { $in: userIds } }, { categories: 1 }).lean(),
    emailRecipients(userIds, preference),
    DeviceModel.distinct('userId', { userId: { $in: userIds }, revokedAt: null, lastSeenAt: { $gte: new Date(now.getTime() - 30 * DAY_MS) } }),
  ]);
  const off = new Set(
    prefs
      .filter(row => (row.categories as Partial<Record<string, boolean>> | undefined)?.[preference] === false)
      .map(row => String(row._id)),
  );
  return {
    push: (pushable as string[]).filter(id => !off.has(String(id))).length,
    email: emails.size,
    banner: recent.length,
  };
}

// ─── What it did ───────────────────────────────────────────────────────────

/**
 * One campaign's results over the last `days`: who it reached on which
 * channel, what they did with it, and what they did next — an order inside
 * a week of it, and the coupon used.
 */
export async function campaignResults(campaignId: string, days: number, now = new Date()) {
  const campaign = (await NotificationCampaignModel.findById(campaignId).lean()) as unknown as CampaignRow | null;
  if (!campaign) throw Errors.notFound('That campaign');
  const since = new Date(now.getTime() - days * DAY_MS);
  const match = { campaignId, test: false, at: { $gte: since } };

  const [totals, byDay, reads, recent] = await Promise.all([
    CampaignDeliveryModel.aggregate<{
      _id: null; deliveries: number; members: string[]; pushCreated: number; pushed: number; pushCapped: number; pushOff: number;
      emailSent: number; emailNoConsent: number; emailCapped: number; emailFailed: number; emailNotConfigured: number;
      bannerGiven: number; bannerShown: number; bannerTapped: number; bannerDismissed: number;
    }>([
      { $match: match },
      {
        $group: {
          _id: null,
          deliveries: { $sum: 1 },
          members: { $addToSet: '$userId' },
          pushCreated: { $sum: { $cond: [{ $eq: ['$push', 'created'] }, 1, 0] } },
          pushed: { $sum: { $cond: ['$pushed', 1, 0] } },
          pushCapped: { $sum: { $cond: [{ $eq: ['$push', 'capped'] }, 1, 0] } },
          pushOff: { $sum: { $cond: [{ $eq: ['$push', 'switched_off'] }, 1, 0] } },
          emailSent: { $sum: { $cond: [{ $eq: ['$email', 'sent'] }, 1, 0] } },
          emailNoConsent: { $sum: { $cond: [{ $eq: ['$email', 'no_consent'] }, 1, 0] } },
          emailCapped: { $sum: { $cond: [{ $eq: ['$email', 'capped'] }, 1, 0] } },
          emailFailed: { $sum: { $cond: [{ $eq: ['$email', 'failed'] }, 1, 0] } },
          emailNotConfigured: { $sum: { $cond: [{ $eq: ['$email', 'not_configured'] }, 1, 0] } },
          bannerGiven: { $sum: { $cond: [{ $ne: ['$banner.until', null] }, 1, 0] } },
          bannerShown: { $sum: { $cond: [{ $ne: ['$banner.shownAt', null] }, 1, 0] } },
          bannerTapped: { $sum: { $cond: [{ $ne: ['$banner.tappedAt', null] }, 1, 0] } },
          bannerDismissed: { $sum: { $cond: [{ $ne: ['$banner.dismissedAt', null] }, 1, 0] } },
        },
      },
    ]),
    CampaignDeliveryModel.aggregate<{ _id: string; members: number }>([
      { $match: match },
      { $group: { _id: '$day', members: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]),
    NotificationModel.aggregate<{ _id: null; read: number }>([
      { $match: { origin: `campaign:${campaignId}`, createdAt: { $gte: since } } },
      { $group: { _id: null, read: { $sum: { $cond: ['$read', 1, 0] } } } },
    ]),
    CampaignDeliveryModel.find(match).sort({ at: -1 }).limit(25).lean(),
  ]);

  // What they did next: each member's first delivery in the window, then any
  // order inside the seven days after it, and the campaign's coupon on one.
  const firsts = await CampaignDeliveryModel.aggregate<{ _id: string; at: Date }>([
    { $match: match },
    { $group: { _id: '$userId', at: { $min: '$at' } } },
  ]);
  const firstAt = new Map(firsts.map(row => [row._id, row.at]));
  const orders = firsts.length === 0 ? [] : await OrderModel.find(
    { userId: { $in: [...firstAt.keys()] }, placedAt: { $gte: since } },
    { userId: 1, placedAt: 1, coupon: 1 },
  ).lean();
  const ordered = new Set<string>();
  const usedCoupon = new Set<string>();
  const coupon = campaign.couponCode?.toUpperCase() ?? null;
  for (const order of orders) {
    const at = firstAt.get(order.userId as string);
    if (!at || !order.placedAt || order.placedAt < at) continue;
    if (order.placedAt.getTime() - at.getTime() <= 7 * DAY_MS) ordered.add(order.userId as string);
    if (coupon && (order.coupon as { code?: string } | null)?.code?.toUpperCase() === coupon) usedCoupon.add(order.userId as string);
  }

  const people = await UserModel.find({ _id: { $in: recent.map(row => row.userId) } }, { name: 1, email: 1 }).lean();
  const names = new Map(people.map(user => [String(user._id), user]));
  const row = totals[0];
  return {
    id: campaignId,
    days,
    reached: row?.members.length ?? 0,
    deliveries: row?.deliveries ?? 0,
    push: {
      written: row?.pushCreated ?? 0,
      pushed: row?.pushed ?? 0,
      read: reads[0]?.read ?? 0,
      capped: row?.pushCapped ?? 0,
      switchedOff: row?.pushOff ?? 0,
    },
    email: {
      sent: row?.emailSent ?? 0,
      noConsent: row?.emailNoConsent ?? 0,
      capped: row?.emailCapped ?? 0,
      failed: row?.emailFailed ?? 0,
      notConfigured: row?.emailNotConfigured ?? 0,
    },
    banner: {
      given: row?.bannerGiven ?? 0,
      shown: row?.bannerShown ?? 0,
      tapped: row?.bannerTapped ?? 0,
      dismissed: row?.bannerDismissed ?? 0,
    },
    after: { orderedWithin7Days: ordered.size, usedCoupon: usedCoupon.size },
    byDay: byDay.map(day => ({ date: day._id, members: day.members })),
    recent: recent.map(delivery => ({
      id: String(delivery._id),
      member: {
        id: delivery.userId,
        name: names.get(delivery.userId)?.name ?? '',
        email: names.get(delivery.userId)?.email ?? null,
      },
      at: delivery.at.toISOString(),
      push: delivery.push ?? null,
      pushed: Boolean(delivery.pushed),
      email: delivery.email ?? null,
      banner: {
        until: delivery.banner?.until?.toISOString() ?? null,
        shownAt: delivery.banner?.shownAt?.toISOString() ?? null,
        tappedAt: delivery.banner?.tappedAt?.toISOString() ?? null,
        dismissedAt: delivery.banner?.dismissedAt?.toISOString() ?? null,
      },
    })),
  };
}

export { BANNER_PLACEMENTS };

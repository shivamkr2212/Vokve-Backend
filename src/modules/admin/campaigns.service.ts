import { z } from 'zod';
import { getConfig } from '../../config/remote.js';
import { isValidTimeZone, localDayOf, localHourOf, localWeekdayOf } from '../../lib/dates.js';
import { Errors } from '../../lib/errors.js';
import { isMarketingEmailConfigured } from '../../lib/marketingMail.js';
import { CouponModel } from '../commerce/models.js';
import { UserModel } from '../identity/models.js';
import { AREAS, AREA_KEYS, areaFigures } from '../notifications/audience.js';
import { CAMPAIGN_VARIABLES, CATEGORY_ROUTE, LINKS } from '../notifications/automations.catalog.js';
import { NotificationCampaignModel } from '../notifications/automations.models.js';
import { basicsOf, deliverCampaign, type ZoneClock } from '../notifications/automations.service.js';
import { channelReach, campaignResults } from '../notifications/campaigns.service.js';
import {
  BANNER_ACCENTS,
  BANNER_PLACEMENTS,
  FREQUENCIES,
  emailRecipients,
  liveCoupon,
  type CampaignRow,
} from '../notifications/campaigns.shared.js';
import { AuditLogModel } from '../platform/models.js';
import { resolveSegment, segmentSchema } from './broadcast.service.js';
import { listAutomations } from './automations.service.js';

/**
 * The panel's Campaigns page (RULES M13): what the builder needs to offer,
 * the audience counted before anything is saved, one campaign's results,
 * and a test sent to one member.
 *
 * Saving goes through the same `POST/PUT /admin/campaigns` the scheduled
 * messages always used — a campaign *is* a scheduled message that grew an
 * audience, channels and a coupon — so the hourly run has one kind of row.
 */

const CEILING = 5000;

/** Every campaign, and everything the builder offers to choose from. */
export async function listCampaigns() {
  const [data, coupons] = await Promise.all([
    listAutomations(),
    CouponModel.find({ active: true }, { title: 1, endsAt: 1 }).sort({ createdAt: -1 }).limit(100).lean(),
  ]);
  const now = new Date();
  return {
    campaigns: data.campaigns,
    timezone: data.timezone,
    automationsOn: data.settings.enabled,
    maxPerDay: data.settings.maxPerDay,
    emailConfigured: isMarketingEmailConfigured(),
    options: {
      links: [...LINKS],
      variables: CAMPAIGN_VARIABLES,
      placements: [...BANNER_PLACEMENTS],
      accents: [...BANNER_ACCENTS],
      frequencies: [...FREQUENCIES],
      areas: AREA_KEYS.map(key => ({ key, label: AREAS[key].label, screens: [...AREAS[key].screens] })),
      coupons: coupons
        .filter(coupon => !coupon.endsAt || coupon.endsAt > now)
        .map(coupon => ({ code: String(coupon._id), title: coupon.title })),
    },
  };
}

/** One campaign, with what it did over the last `days`. */
export async function getCampaign(id: string, days: number) {
  const all = await listCampaigns();
  const campaign = all.campaigns.find(row => row.id === id);
  if (!campaign) throw Errors.notFound('That campaign');
  return { ...all, campaign, results: await campaignResults(id, days) };
}

export const audienceBody = z
  .object({
    segment: segmentSchema.default({}),
    category: z.enum(['motivation', 'information', 'update', 'offer']).default('offer'),
  })
  .strict();

/**
 * Who a segment is, before anything is saved: how many, how many each
 * channel could reach, and a few of them by name — so "Shop is their top
 * area" is a number and some faces, not a guess.
 */
export async function previewAudience(body: z.infer<typeof audienceBody>) {
  const ids = await resolveSegment(body.segment, CEILING);
  const capped = ids.slice(0, CEILING);
  const [reach, sample] = await Promise.all([
    channelReach(capped, body.category),
    UserModel.find({ _id: { $in: capped.slice(0, 12) } }, { name: 1, email: 1 }).lean(),
  ]);
  return {
    matched: capped.length,
    overflow: ids.length > CEILING,
    ceiling: CEILING,
    reach,
    sample: sample.map(user => ({ id: String(user._id), name: user.name ?? '', email: user.email ?? null })),
  };
}

export const testBody = z.object({ userId: z.string().trim().min(1).max(80) }).strict();

/**
 * The campaign, now, to one member — on every channel it uses, past the
 * daily cap and the frequency, its audience ignored. For trying the push,
 * the email and the banner on your own phone before it goes to anyone.
 * The delivery is marked a test and kept out of the results.
 */
export async function testCampaign(actor: string, id: string, body: z.infer<typeof testBody>) {
  const campaign = (await NotificationCampaignModel.findById(id).lean()) as unknown as CampaignRow | null;
  if (!campaign) throw Errors.notFound('That campaign');
  const user = await UserModel.findById(body.userId, { name: 1, timezone: 1, deletedAt: 1 }).lean();
  if (!user || user.deletedAt) throw Errors.notFound('That member');

  const config = await getConfig();
  const now = new Date();
  const zone = user.timezone && isValidTimeZone(user.timezone) ? user.timezone : config.locale.timezone;
  const clock: ZoneClock = { zone, hour: localHourOf(now, zone), day: localDayOf(now, zone), weekday: localWeekdayOf(now, zone) };
  const preference = CATEGORY_ROUTE[campaign.category].preference;
  const [basics, coupon, emails] = await Promise.all([
    basicsOf([body.userId]),
    liveCoupon(campaign.couponCode ?? null, now),
    emailRecipients([body.userId], preference),
  ]);
  const reach = await deliverCampaign(
    campaign,
    { userId: body.userId, name: user.name ?? '', clock },
    { now, maxPerDay: config.automations.maxPerDay, basics, coupon, emails, test: true },
  );
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'campaigns.test',
    subjectType: 'campaign',
    subjectId: id,
    before: null,
    after: { userId: body.userId, ...reach },
  });
  return reach;
}

/** Where members spend their time, per area — the Activity trail's interests panel. */
export async function interests(days: number) {
  return areaFigures(days);
}

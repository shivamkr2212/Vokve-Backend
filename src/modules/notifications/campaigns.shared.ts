import type { NotificationPreferenceKey } from '../../contracts/index.js';
import { CouponModel } from '../commerce/models.js';
import { NotificationPreferencesModel, UserModel } from '../identity/models.js';

/**
 * What a campaign row means once the fields it may not have are filled in
 * (RULES M13). Shared by the hourly runner, the app's banner read and the
 * panel, and importing none of them, so none of them imports in a circle.
 */

export const BANNER_PLACEMENTS = ['home', 'shop', 'nutrition'] as const;
export type BannerPlacement = (typeof BANNER_PLACEMENTS)[number];
export const BANNER_ACCENTS = ['brand', 'primary', 'success', 'gold'] as const;
export type BannerAccent = (typeof BANNER_ACCENTS)[number];
export const FREQUENCIES = ['every_run', 'once', 'cooldown'] as const;
export type Frequency = (typeof FREQUENCIES)[number];

export type CampaignCategory = 'motivation' | 'information' | 'update' | 'offer';

export interface CampaignRow {
  _id: string;
  name?: string;
  category: CampaignCategory;
  title: string;
  message: string;
  link?: string | null;
  segment?: Record<string, unknown>;
  schedule: { kind: 'once' | 'daily' | 'weekly'; date?: string | null; weekdays?: number[] | null; hour: number };
  startsOn?: string | null;
  endsOn?: string | null;
  enabled?: boolean;
  channels?: { push?: boolean | null; email?: boolean | null; banner?: boolean | null } | null;
  email?: { subject?: string | null; ctaLabel?: string | null; ctaUrl?: string | null } | null;
  banner?: {
    placement?: string | null;
    ctaLabel?: string | null;
    accent?: string | null;
    emoji?: string | null;
    days?: number | null;
  } | null;
  couponCode?: string | null;
  frequency?: { kind?: string | null; days?: number | null } | null;
  lastRunAt?: Date | null;
}

export interface CampaignOptions {
  channels: { push: boolean; email: boolean; banner: boolean };
  email: { subject: string | null; ctaLabel: string | null; ctaUrl: string | null };
  banner: { placement: BannerPlacement; ctaLabel: string; accent: BannerAccent; emoji: string; days: number };
  couponCode: string | null;
  frequency: { kind: Frequency; days: number | null };
}

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  (allowed as readonly unknown[]).includes(value) ? (value as T) : fallback;

/** A row written before channels existed is a push-only message sent every time it is due — what it always was. */
export function campaignOptions(campaign: CampaignRow): CampaignOptions {
  return {
    channels: {
      push: campaign.channels?.push ?? true,
      email: campaign.channels?.email ?? false,
      banner: campaign.channels?.banner ?? false,
    },
    email: {
      subject: campaign.email?.subject ?? null,
      ctaLabel: campaign.email?.ctaLabel ?? null,
      ctaUrl: campaign.email?.ctaUrl ?? null,
    },
    banner: {
      placement: oneOf(campaign.banner?.placement, BANNER_PLACEMENTS, 'home'),
      ctaLabel: campaign.banner?.ctaLabel || 'Open',
      accent: oneOf(campaign.banner?.accent, BANNER_ACCENTS, 'brand'),
      emoji: campaign.banner?.emoji || '\u{1F381}',
      days: campaign.banner?.days ?? 7,
    },
    couponCode: campaign.couponCode ?? null,
    frequency: {
      kind: oneOf(campaign.frequency?.kind, FREQUENCIES, 'every_run'),
      days: campaign.frequency?.days ?? null,
    },
  };
}

/** Where a banner's button goes when the campaign names no link: the screen it is on. */
export const PLACEMENT_LINK: Record<BannerPlacement, string> = { home: 'home', shop: 'shop', nutrition: 'nutrition' };

/**
 * The members of `userIds` a campaign email may go to, with the address:
 * a proved email, the app's own Email Notifications switch on (it is off
 * until they turn it on — RULES M13 reads it as consent), the campaign's
 * subject switch on, and the account not deleted.
 */
export async function emailRecipients(
  userIds: string[],
  preference: NotificationPreferenceKey,
): Promise<Map<string, string>> {
  if (userIds.length === 0) return new Map();
  const [users, prefs] = await Promise.all([
    UserModel.find(
      { _id: { $in: userIds }, deletedAt: null, emailVerifiedAt: { $ne: null }, email: { $type: 'string' } },
      { email: 1 },
    ).lean(),
    NotificationPreferencesModel.find({ _id: { $in: userIds } }, { email: 1, categories: 1 }).lean(),
  ]);
  const byUser = new Map(prefs.map(row => [String(row._id), row]));
  const out = new Map<string, string>();
  for (const user of users) {
    const own = byUser.get(String(user._id));
    if (!own?.email) continue;
    const switchOn = (own.categories as Partial<Record<string, boolean>> | undefined)?.[preference];
    if ((switchOn ?? preference !== 'health') && user.email) out.set(String(user._id), user.email);
  }
  return out;
}

/** The coupon a campaign names, if it is still one a member could use today. */
export async function liveCoupon(code: string | null, now = new Date()): Promise<{ code: string; title: string } | null> {
  if (!code) return null;
  const coupon = await CouponModel.findById(code.trim().toUpperCase(), { title: 1, active: 1, startsAt: 1, endsAt: 1 }).lean();
  if (!coupon || !coupon.active) return null;
  if (coupon.startsAt && coupon.startsAt > now) return null;
  if (coupon.endsAt && coupon.endsAt < now) return null;
  return { code: String(coupon._id), title: coupon.title };
}

import { z } from 'zod';
import { behaviourSchema, type Behaviour } from '../notifications/audience.js';
import { CAMPAIGN_VARIABLES, LINKS, linkSchema } from '../notifications/automations.catalog.js';

/**
 * What a pop-up row means once the fields it may not have are filled in
 * (RULES M14). Shared by the app's read and the panel, importing neither.
 */

export const POPUP_LAYOUTS = ['image', 'card', 'fullscreen'] as const;
export type PopupLayout = (typeof POPUP_LAYOUTS)[number];

/** Width:height. The app reserves the space before the picture arrives. */
export const POPUP_ASPECTS = ['1:1', '4:5', '3:4', '2:3', '9:16', '16:9'] as const;
export type PopupAspect = (typeof POPUP_ASPECTS)[number];

export const POPUP_ACCENTS = ['brand', 'primary', 'success', 'gold'] as const;
export type PopupAccent = (typeof POPUP_ACCENTS)[number];

/** How often one member may see one pop-up. */
export const POPUP_FREQUENCIES = ['every_open', 'once', 'daily', 'cooldown'] as const;
export type PopupFrequency = (typeof POPUP_FREQUENCIES)[number];

/** How several live pop-ups share one app open (⚙ `popups.mode`). */
export const POPUP_MODES = ['single', 'carousel', 'rotate'] as const;
export type PopupMode = (typeof POPUP_MODES)[number];

/** Why the app is asking: a cold start, or a return from the background. */
export const POPUP_TRIGGERS = ['launch', 'resume'] as const;
export type PopupTrigger = (typeof POPUP_TRIGGERS)[number];

export const POPUP_WHO = ['everyone', 'new', 'existing'] as const;

/** The `{names}` a pop-up's words may use — the campaigns' own. */
export const POPUP_VARIABLES = CAMPAIGN_VARIABLES;

/**
 * Where a tap may go: the notification links the app knows (RULES M10), a
 * product, or a web address — the one a sponsor's ad usually needs. Only
 * https: a pop-up is the app vouching for the page it opens.
 */
export const popupLinkSchema = z
  .string()
  .trim()
  .max(500)
  .refine(value => linkSchema.safeParse(value).success || isWebLink(value), {
    message: `A link is one of ${LINKS.join(', ')}, product:<item id>, or an https:// address.`,
  });

export function isWebLink(value: string): boolean {
  if (!/^https:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

const version = z
  .string()
  .trim()
  .regex(/^\d{1,4}(\.\d{1,4}){0,3}$/, 'A version looks like 1.4 or 1.4.2');

export const popupAudienceSchema = z
  .object({
    /** Everyone, members who joined lately, or members who have been here a while. */
    who: z.enum(POPUP_WHO).default('everyone'),
    /** `new`: joined within this many days. `existing`: joined at least this long ago. */
    joinedDays: z.coerce.number().int().min(1).max(3650).nullable().default(null),
    platform: z.enum(['android', 'ios']).nullable().default(null),
    minVersion: version.nullable().default(null),
    maxVersion: version.nullable().default(null),
    tier: z.enum(['trusted', 'normal', 'watch', 'restricted', 'banned']).nullable().default(null),
    /** What they do in the app, read from the trail (RULES M13). */
    behaviour: behaviourSchema.nullable().default(null),
    /** Only testers and staff — for checking it on real phones before it goes to anyone. */
    testersOnly: z.boolean().default(false),
  })
  .strict();
export type PopupAudience = z.infer<typeof popupAudienceSchema>;

export const popupFrequencySchema = z
  .object({
    kind: z.enum(POPUP_FREQUENCIES).default('daily'),
    /** `cooldown`: at most once in this many hours. */
    hours: z.coerce.number().int().min(1).max(24 * 90).nullable().default(null),
    /** At most this many times for one member, ever. Null is no limit. */
    maxViews: z.coerce.number().int().min(1).max(1000).nullable().default(null),
    /** A member who tapped it has had what it offered; it does not come back. */
    stopAfterTap: z.boolean().default(true),
  })
  .strict();
export type PopupFrequencyRule = z.infer<typeof popupFrequencySchema>;

export const popupDisplaySchema = z
  .object({
    /** Seconds after Home appears before it opens. */
    delaySeconds: z.coerce.number().int().min(0).max(10).default(1),
    /** Seconds before the close button can be used. Short on purpose: a trapped member is a lost one. */
    closeAfterSeconds: z.coerce.number().int().min(0).max(5).default(0),
    /** A tap outside closes it. */
    backdropCloses: z.boolean().default(true),
    /** Offers "Don't show this again". */
    allowNeverAgain: z.boolean().default(false),
  })
  .strict();
export type PopupDisplay = z.infer<typeof popupDisplaySchema>;

export interface PopupRow {
  _id: string;
  name: string;
  enabled?: boolean;
  priority?: number;
  layout?: string;
  imageUrl?: string | null;
  aspect?: string;
  title?: string | null;
  message?: string | null;
  ctaLabel?: string | null;
  dismissLabel?: string | null;
  accent?: string;
  emoji?: string | null;
  sponsor?: { on?: boolean; name?: string | null } | null;
  link?: string | null;
  couponCode?: string | null;
  startsAt?: Date | null;
  endsAt?: Date | null;
  weekdays?: number[];
  hours?: { from?: number | null; to?: number | null } | null;
  audience?: Record<string, unknown> | null;
  frequency?: Record<string, unknown> | null;
  display?: Record<string, unknown> | null;
  maxImpressions?: number | null;
  counters?: { views?: number; members?: number; taps?: number; closes?: number; never?: number } | null;
  createdBy?: string | null;
  updatedBy?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  (allowed as readonly unknown[]).includes(value) ? (value as T) : fallback;

/** A row with every default filled in. An audience the schema no longer accepts reads as everyone. */
export function resolvePopup(row: PopupRow) {
  const audience = popupAudienceSchema.safeParse(row.audience ?? {});
  const frequency = popupFrequencySchema.safeParse(row.frequency ?? {});
  const display = popupDisplaySchema.safeParse(row.display ?? {});
  const from = row.hours?.from;
  const to = row.hours?.to;
  return {
    id: row._id,
    name: row.name,
    enabled: row.enabled ?? false,
    priority: row.priority ?? 0,
    layout: oneOf(row.layout, POPUP_LAYOUTS, 'image'),
    imageUrl: row.imageUrl ?? null,
    aspect: oneOf(row.aspect, POPUP_ASPECTS, '4:5'),
    title: row.title ?? null,
    message: row.message ?? null,
    ctaLabel: row.ctaLabel ?? null,
    dismissLabel: row.dismissLabel ?? null,
    accent: oneOf(row.accent, POPUP_ACCENTS, 'brand'),
    emoji: row.emoji ?? null,
    sponsor: { on: Boolean(row.sponsor?.on), name: row.sponsor?.name ?? null },
    link: row.link ?? null,
    couponCode: row.couponCode ?? null,
    startsAt: row.startsAt ?? null,
    endsAt: row.endsAt ?? null,
    weekdays: (row.weekdays ?? []).filter(day => Number.isInteger(day) && day >= 0 && day <= 6),
    hours:
      typeof from === 'number' && typeof to === 'number' && from !== to ? { from, to } : null,
    audience: audience.success ? audience.data : popupAudienceSchema.parse({}),
    frequency: frequency.success ? frequency.data : popupFrequencySchema.parse({}),
    display: display.success ? display.data : popupDisplaySchema.parse({}),
    maxImpressions: row.maxImpressions ?? null,
    counters: {
      views: row.counters?.views ?? 0,
      members: row.counters?.members ?? 0,
      taps: row.counters?.taps ?? 0,
      closes: row.counters?.closes ?? 0,
      never: row.counters?.never ?? 0,
    },
  };
}
export type ResolvedPopup = ReturnType<typeof resolvePopup>;

/** Whether `hour` falls inside a window that may wrap past midnight (22 → 2). */
export function hourInWindow(hour: number, window: { from: number; to: number } | null): boolean {
  if (!window) return true;
  return window.from < window.to ? hour >= window.from && hour < window.to : hour >= window.from || hour < window.to;
}

/** Where a pop-up stands right now, as the panel says it. */
export function popupState(popup: ResolvedPopup, now = new Date()): 'live' | 'scheduled' | 'ended' | 'off' | 'spent' {
  if (!popup.enabled) return 'off';
  if (popup.endsAt && popup.endsAt <= now) return 'ended';
  if (popup.maxImpressions !== null && popup.counters.views >= popup.maxImpressions) return 'spent';
  if (popup.startsAt && popup.startsAt > now) return 'scheduled';
  return 'live';
}

export type { Behaviour };

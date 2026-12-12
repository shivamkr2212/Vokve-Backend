import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AppConfig } from '../../config/defaults.js';
import { getConfig } from '../../config/remote.js';
import {
  HOME_SECTION_ANCHORS,
  homeAnchorOf,
  normaliseHomeLayout,
  aboutEditSchema,
  aboutPageSchema,
  contactEditSchema,
  contactPageSchema,
  deletionEditSchema,
  deletionGuideSchema,
  faqEditSchema,
  faqPageSchema,
  homeEditSchema,
  homePageSchema,
  inviteEditSchema,
  invitePageSchema,
  legalDocumentSchema,
  legalIndexEditSchema,
  legalIndexSchema,
  licensesEditSchema,
  licensesPageSchema,
  photoCreditsEditSchema,
  photoCreditsPageSchema,
  siteConfigEditSchema,
  siteConfigSchema,
  siteDocumentEditSchema,
  comingSoonEditSchema,
  comingSoonPageSchema,
  siteBannersEditSchema,
  siteFestiveEditSchema,
  siteSeasonalSchema,
  type SiteBannersEdit,
  type SiteDocumentEdit,
  type SiteFestiveEdit,
} from '../../contracts/site.js';
import { addDays, localDayOf, localMidnightUtc } from '../../lib/dates.js';
import { logger } from '../../lib/logger.js';
import { SupportFaqModel } from '../account/models.js';
import { ChallengeDefinitionModel } from '../challenges/models.js';
import { ShopItemModel } from '../commerce/models.js';
import { FoodItemModel } from '../nutrition/models.js';
import { MediaAssetModel } from '../platform/models.js';
import { SITE_DEFAULTS_WRITTEN_AT, SITE_DOCUMENT_DEFAULTS, SITE_PAGE_DEFAULTS } from './defaults/index.js';
import { SiteDocumentModel, SitePageModel, SiteWaitlistModel } from './models.js';

/**
 * The public website's content (RULES P22): what is stored, what ships, and
 * what `GET /site/*` serves.
 *
 * A page is its saved row merged over the shipped copy — so a field added to
 * a page in a later build arrives with its shipped words instead of making
 * every saved copy invalid — and then held to the edited shape. A saved copy
 * that no longer fits (the shape tightened since it was saved) is logged and
 * the shipped copy is served instead: a stale edit must never take a page of
 * the public site down. The panel shows the same fault on the page's editor.
 */

// ─── The pages ─────────────────────────────────────────────────────────────

export const SITE_PAGE_KEYS = [
  'config', 'home', 'comingSoon', 'festive', 'banners', 'about', 'faq', 'contact', 'legal', 'deletion', 'licenses',
  'photoCredits', 'invite',
] as const;
export type SitePageKey = (typeof SITE_PAGE_KEYS)[number];

export interface SitePageSpec {
  label: string;
  /** Where it shows on the site; null for the frame every page shares. */
  path: string | null;
  caption: string;
  /** What the website must re-read after a save (its `/api/revalidate` tags). */
  tags: string[];
  schema: z.ZodType;
}

export const SITE_PAGES: Record<SitePageKey, SitePageSpec> = {
  config: {
    label: 'Header, footer & SEO',
    path: null,
    caption: 'The menu, the footer columns, the announcement bar, search defaults and the small words on every page.',
    tags: ['site:config'],
    schema: siteConfigEditSchema,
  },
  home: {
    label: 'Home',
    path: '/',
    caption: 'Hero, numbers, How it works, Features, Challenges, Fair play, Privacy, Questions, Download.',
    // The frame drops its menu links to a section the home page switches off.
    tags: ['site:home', 'site:config'],
    schema: homeEditSchema,
  },
  comingSoon: {
    label: 'Coming soon',
    path: '/coming-soon',
    caption: 'The app’s launch: the countdown, the waitlist form, the features on the way — and the short version on Home.',
    tags: ['site:coming-soon'],
    schema: comingSoonEditSchema,
  },
  festive: {
    label: 'Festive looks',
    path: null,
    caption: 'New Year, Holi, Eid, Diwali and the rest: which look the site wears on which days, and the greeting it shows.',
    tags: ['site:seasonal'],
    schema: siteFestiveEditSchema,
  },
  banners: {
    label: 'Banners',
    path: null,
    caption: 'The strip above the header, cards on Home and the corner popup — with dates, countdowns and festivals.',
    tags: ['site:seasonal'],
    schema: siteBannersEditSchema,
  },
  about: {
    label: 'About',
    path: '/about',
    caption: 'The story, the numbers, values, milestones, team.',
    tags: ['site:about'],
    schema: aboutEditSchema,
  },
  faq: {
    label: 'FAQ',
    path: '/faq',
    caption: 'The page around the questions. The questions themselves are the Help centre’s articles.',
    tags: ['site:faq'],
    schema: faqEditSchema,
  },
  contact: {
    label: 'Contact',
    path: '/contact',
    caption: 'The ways to reach us and the contact form’s words. The details themselves are on Contact & links.',
    tags: ['site:contact'],
    schema: contactEditSchema,
  },
  legal: {
    label: 'Legal hub',
    path: '/legal',
    caption: 'The page that lists every policy. The policies are under Documents.',
    tags: ['site:legal'],
    schema: legalIndexEditSchema,
  },
  deletion: {
    label: 'Delete your account',
    path: '/delete-account',
    caption: 'The page Google Play and Meta link to: how deletion works, what is erased and kept.',
    tags: ['site:deletion'],
    schema: deletionEditSchema,
  },
  licenses: {
    label: 'Open-source licences',
    path: '/licenses',
    caption: 'The open-source projects the app is built with.',
    tags: ['site:licenses'],
    schema: licensesEditSchema,
  },
  photoCredits: {
    label: 'Photo credits',
    path: '/photo-credits',
    caption: 'Who took the photos in the app that are not ours. The list fills itself from the Images page; only the words around it are edited here.',
    tags: ['site:photo-credits'],
    schema: photoCreditsEditSchema,
  },
  invite: {
    label: 'Invite link',
    path: '/r/CODE',
    caption: 'Where a member’s share link lands: the reward, the steps, the code.',
    tags: ['site:invite'],
    schema: inviteEditSchema,
  },
};

export function isSitePageKey(value: string): value is SitePageKey {
  return (SITE_PAGE_KEYS as readonly string[]).includes(value);
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * `over` laid on `base`: objects merge key by key, everything else —
 * arrays, strings, null — is taken from `over` whole. So a list an editor
 * shortened stays short, and a section they emptied stays empty.
 */
export function mergeOver(base: unknown, over: unknown): unknown {
  if (over === undefined) return base;
  if (!isPlainObject(base) || !isPlainObject(over)) return over;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) merged[key] = mergeOver(base[key], value);
  return merged;
}

export interface LoadedContent<T = Record<string, unknown>> {
  content: T;
  revision: number;
  /** Nothing saved: this is the shipped copy. */
  isDefault: boolean;
  updatedAt: Date;
  updatedBy: string | null;
  /** The saved copy no longer fits the page's shape, so the shipped one is in use. */
  invalid: string | null;
}

/**
 * A saved copy brought up to this build before it is checked: what a later
 * build added in a way merging cannot (a new home section inside the saved
 * list of sections) is put in, so an old save keeps working.
 */
export function upgradeSaved(key: SitePageKey, content: unknown, { keepFaults = false } = {}): unknown {
  if (key === 'home' && content && typeof content === 'object' && 'layout' in content) {
    const layout = normaliseHomeLayout((content as { layout: unknown }).layout, { keepFaults });
    return { ...(content as Record<string, unknown>), layout };
  }
  return content;
}

export async function loadPage(key: SitePageKey): Promise<LoadedContent> {
  const spec = SITE_PAGES[key];
  const shipped = spec.schema.parse(SITE_PAGE_DEFAULTS[key]) as Record<string, unknown>;
  const row = await SitePageModel.findById(key).lean();
  if (!row) {
    return { content: shipped, revision: 0, isDefault: true, updatedAt: new Date(SITE_DEFAULTS_WRITTEN_AT), updatedBy: null, invalid: null };
  }
  const parsed = spec.schema.safeParse(upgradeSaved(key, mergeOver(SITE_PAGE_DEFAULTS[key], row.content)));
  const updatedAt = (row as { updatedAt?: Date }).updatedAt ?? new Date();
  if (!parsed.success) {
    const invalid = z.prettifyError(parsed.error);
    logger.error({ page: key, revision: row.revision, invalid }, 'site.page_invalid');
    return { content: shipped, revision: row.revision, isDefault: false, updatedAt, updatedBy: row.updatedBy, invalid };
  }
  return {
    content: parsed.data as Record<string, unknown>,
    revision: row.revision,
    isDefault: false,
    updatedAt,
    updatedBy: row.updatedBy,
    invalid: null,
  };
}

// ─── The documents ─────────────────────────────────────────────────────────

/** The two every app store and payment provider asks for: never deleted, never hidden. */
export const CORE_DOCUMENTS = ['privacy', 'terms'] as const;

/**
 * Addresses a document cannot take: the site's own pages and files. A
 * document at `/about` would never be reached — the site's About page
 * answers first — so the panel refuses it rather than letting it vanish.
 */
export const RESERVED_SLUGS = new Set([
  'about', 'faq', 'contact', 'legal', 'licenses', 'photo-credits', 'delete-account', 'r', 'api', 'icon', 'apple-icon',
  'opengraph-image', 'sitemap', 'sitemap.xml', 'robots', 'robots.txt', 'manifest', 'manifest.webmanifest',
  'index', 'home', 'not-found', 'error', 'favicon.ico', 'static', 'public', 'assets', 'admin', 'login', 'app',
  'coming-soon', 'waitlist',
]);

export interface LoadedDocument extends LoadedContent<SiteDocumentEdit> {
  slug: string;
  /** One of the policies the site shipped with: it can be hidden, never deleted. */
  shipped: boolean;
  core: boolean;
  createdAt: Date | null;
}

function documentFrom(slug: string, row: { content: unknown; revision: number; updatedBy: string; createdAt?: Date; updatedAt?: Date } | null): LoadedDocument | null {
  const base = SITE_DOCUMENT_DEFAULTS[slug];
  const shipped = Boolean(base);
  const core = (CORE_DOCUMENTS as readonly string[]).includes(slug);
  if (!row) {
    if (!base) return null;
    return {
      slug,
      shipped,
      core,
      content: siteDocumentEditSchema.parse(base),
      revision: 0,
      isDefault: true,
      updatedAt: new Date(SITE_DEFAULTS_WRITTEN_AT),
      updatedBy: null,
      invalid: null,
      createdAt: null,
    };
  }
  const parsed = siteDocumentEditSchema.safeParse(base ? mergeOver(base, row.content) : row.content);
  const updatedAt = row.updatedAt ?? new Date();
  if (!parsed.success) {
    const invalid = z.prettifyError(parsed.error);
    logger.error({ document: slug, revision: row.revision, invalid }, 'site.document_invalid');
    if (!base) {
      // Nothing shipped to fall back on: the document stays off the site until it is fixed.
      return null;
    }
    return { slug, shipped, core, content: siteDocumentEditSchema.parse(base), revision: row.revision, isDefault: false, updatedAt, updatedBy: row.updatedBy, invalid, createdAt: row.createdAt ?? null };
  }
  return { slug, shipped, core, content: parsed.data, revision: row.revision, isDefault: false, updatedAt, updatedBy: row.updatedBy, invalid: null, createdAt: row.createdAt ?? null };
}

export async function loadDocument(slug: string): Promise<LoadedDocument | null> {
  const row = await SiteDocumentModel.findById(slug).lean();
  return documentFrom(slug, row as never);
}

/** Every document: the shipped five (saved or not) and everything created since, in hub order. */
export async function loadDocuments(): Promise<LoadedDocument[]> {
  const rows = await SiteDocumentModel.find().lean();
  const bySlug = new Map(rows.map(row => [row._id, row]));
  const slugs = new Set([...Object.keys(SITE_DOCUMENT_DEFAULTS), ...bySlug.keys()]);
  const docs = [...slugs].flatMap(slug => {
    const doc = documentFrom(slug, (bySlug.get(slug) ?? null) as never);
    return doc ? [doc] : [];
  });
  return docs.sort(
    (a, b) => a.content.listing.sort - b.content.listing.sort || a.content.title.localeCompare(b.content.title),
  );
}

// ─── Tokens ────────────────────────────────────────────────────────────────

const TOKEN = /\{\{([a-zA-Z]+)\}\}/g;

/**
 * The tokens the website fills itself from `GET /site/company` (RULES P21).
 * The server leaves them as written. Kept in step with
 * `vokve-frontend/src/lib/content/details.ts`.
 */
export const CONTACT_TOKENS = [
  'email', 'phone', 'phoneDisplay', 'whatsapp', 'whatsappDisplay', 'whatsappLink', 'hours', 'responseTime',
  'company', 'grievanceEmail', 'grievanceName', 'website',
] as const;

/** `+919876543210` → `+91 98765 43210`, as the website shows it. */
function formatPhone(e164: string): string {
  const india = /^\+91([6-9]\d{4})(\d{5})$/.exec(e164);
  return india ? `+91 ${india[1]} ${india[2]}` : e164;
}

const grouped = (n: number) => n.toLocaleString('en-IN');

/** 25 → "₹0.25", 4900 → "₹49", 99900 → "₹999". */
function rupees(paise: number): string {
  const value = paise / 100;
  return `₹${Number.isInteger(value) ? grouped(value) : value.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Challenges that are switched on and not over — the ones the board shows. */
async function runningChallenges() {
  const today = localDayOf(new Date(), (await getConfig()).locale.timezone);
  const rows = await ChallengeDefinitionModel.find({ active: true }).lean();
  return rows.filter(row => !row.endsOn || row.endsOn >= today);
}

/** ["a", "b", "c"] → "a, b and c". */
function joinWithAnd(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? '';
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** 1 → "1st", 2 → "2nd", 11 → "11th", 23 → "23rd". */
function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/** "15 coins at 7 days, 30 at 15, … and 300 at 180" — ⚙ `coins.streakMilestones`. */
function streakMilestoneWords(milestones: AppConfig['coins']['streakMilestones']): string {
  const paying = milestones.filter(m => m.coins > 0).sort((a, b) => a.days - b.days);
  if (paying.length === 0) return 'None at the moment';
  return joinWithAnd(paying.map((m, i) => (i === 0 ? `${grouped(m.coins)} coins at ${m.days} days` : `${grouped(m.coins)} at ${m.days}`)));
}

/** "100 coins for 1st, 60 for 2nd–3rd and 30 for 4th–10th" — ⚙ `leaderboard.tiers`. */
function leaderboardPrizeWords(tiers: AppConfig['leaderboard']['tiers']): string {
  const paying = tiers.filter(t => t.coins > 0).sort((a, b) => a.fromRank - b.fromRank);
  if (paying.length === 0) return 'No coin prizes at the moment';
  const places = (t: (typeof paying)[number]) =>
    t.fromRank === t.toRank ? ordinal(t.fromRank) : `${ordinal(t.fromRank)}–${ordinal(t.toRank)}`;
  return joinWithAnd(paying.map((t, i) => `${grouped(t.coins)}${i === 0 ? ' coins' : ''} for ${places(t)}`));
}

/**
 * The challenge the home page's hero card shows: the easiest running daily
 * steps challenge, with what it pays today. Without one the card falls back
 * to what 10,000 steps earn on their own, which is still true.
 */
async function heroChallenge(coins: AppConfig['coins'], running: Awaited<ReturnType<typeof runningChallenges>>) {
  const daily = running
    .filter(row => row.cadence === 'daily' && row.metric === 'steps')
    .sort((a, b) => a.goal - b.goal)[0];
  if (daily) return { title: daily.title, reward: grouped(daily.rewardCoins) };
  const tenThousand = Math.round((10_000 / coins.steps.unitSteps) * coins.steps.coinsPerUnit * 100) / 100;
  return { title: 'Walk 10,000 steps', reward: grouped(tenThousand) };
}

/**
 * Figures the server knows and fills in on the way out, so the words cannot
 * drift from what the app does: change ⚙ `account.deletionGraceDays` and
 * every "14 days" on the site changes with it — and the same for every coin
 * amount the Coins & Fair Play policy and the home page state.
 */
export async function configTokens(): Promise<Record<string, string>> {
  const config = await getConfig();
  const { coins, commerce } = config;
  const min = commerce.deliveryDaysMin;
  const max = commerce.deliveryDaysMax;
  const running = await runningChallenges();
  const hero = await heroChallenge(coins, running);
  return {
    graceDays: String(config.account.deletionGraceDays),
    coinValue: rupees(commerce.coinValuePaise),
    dailyCoinCap: grouped(coins.dailyCap),
    stepsCoinCap: grouped(coins.sourceCaps.steps),
    coinExpiryDays: String(coins.expiryDays),
    inviteReward: grouped(coins.referral.invitee),
    inviterReward: grouped(coins.referral.inviter),
    inviteWindowDays: String(coins.referral.applyWindowDays),
    deliveryDays: min === max ? String(min) : `${min}–${max}`,
    returnWindowDays: String(commerce.returnWindowDays),
    shippingFee: rupees(commerce.shippingFeePaise),
    freeShippingAbove: rupees(commerce.freeShippingAbovePaise),
    challengeCount: String(running.length),
    stepCoins: coins.steps.coinsPerUnit.toLocaleString('en-IN', { maximumFractionDigits: 3 }),
    stepUnit: grouped(coins.steps.unitSteps),
    workoutCoins: grouped(coins.workout),
    workoutMinMinutes: String(coins.workoutMinMinutes),
    workoutCoinCap: grouped(coins.sourceCaps.workout ?? coins.dailyCap),
    streakMilestones: streakMilestoneWords(coins.streakMilestones),
    leaderboardPrizes: leaderboardPrizeWords(config.leaderboard.tiers),
    dailyStepsChallenge: hero.title,
    dailyStepsChallengeReward: hero.reward,
  };
}

/** Every token, what it stands for today, and who fills it — for the panel's editor. */
export async function tokenGuide() {
  const [figures, config] = await Promise.all([configTokens(), getConfig()]);
  const { support } = config;
  const contact: Record<(typeof CONTACT_TOKENS)[number], string | null> = {
    email: support.email,
    phone: support.phone,
    phoneDisplay: support.phone ? formatPhone(support.phone) : null,
    whatsapp: support.whatsapp,
    whatsappDisplay: support.whatsapp ? formatPhone(support.whatsapp) : null,
    whatsappLink: support.whatsapp ? `https://wa.me/${support.whatsapp.replace(/\D/g, '')}` : null,
    hours: support.hours,
    responseTime: support.responseTime,
    company: support.company,
    grievanceEmail: support.grievanceOfficer.email ?? support.email,
    grievanceName: support.grievanceOfficer.name,
    website: support.links.website,
  };
  return [
    ...Object.entries(figures).map(([name, value]) => ({ name, value, source: 'config' as const })),
    ...Object.entries(contact).map(([name, value]) => ({ name, value, source: 'contact' as const })),
  ];
}

/** Content with the server's own tokens filled; the website's are left for it. */
export function fillTokens<T>(value: T, tokens: Record<string, string>): T {
  if (typeof value === 'string') {
    return value.replace(TOKEN, (match, name: string) => (name in tokens ? tokens[name]! : match)) as T;
  }
  if (Array.isArray(value)) return value.map(item => fillTokens(item, tokens)) as T;
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillTokens(item, tokens)])) as T;
  }
  return value;
}

/** Every `{{token}}` the content uses that nobody fills, by where it is — refused on save. */
export function unknownTokens(value: unknown, known: ReadonlySet<string>, path: string[] = []): Record<string, string> {
  const found: Record<string, string> = {};
  if (typeof value === 'string') {
    for (const [, name] of value.matchAll(TOKEN)) {
      if (!known.has(name!)) {
        found[path.join('.') || '_'] = `{{${name}}} is not a token the site knows. Known: ${[...known].map(t => `{{${t}}}`).join(', ')}.`;
      }
    }
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => Object.assign(found, unknownTokens(item, known, [...path, String(index)])));
  } else if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) Object.assign(found, unknownTokens(item, known, [...path, key]));
  }
  return found;
}

export async function knownTokens(): Promise<Set<string>> {
  return new Set([...Object.keys(await configTokens()), ...CONTACT_TOKENS]);
}

// ─── What the website is served ────────────────────────────────────────────

const SOCIAL_KINDS = ['instagram', 'facebook', 'x', 'youtube', 'linkedin'] as const;
const SOCIAL_LABELS: Record<(typeof SOCIAL_KINDS)[number], string> = {
  instagram: 'Instagram',
  facebook: 'Facebook',
  x: 'X',
  youtube: 'YouTube',
  linkedin: 'LinkedIn',
};

const CHALLENGE_ICONS: Record<string, string> = {
  steps: 'footprints',
  calories: 'flame',
  minutes: 'timer',
  days: 'target',
  workouts: 'dumbbell',
};
const CADENCE_ORDER = ['daily', 'weekly', 'monthly'];

async function activeFaqs() {
  // Showing in the help centre, and not kept to the app (the article's own website switch).
  const rows = await SupportFaqModel.find({ active: { $ne: false }, website: { $ne: false } }).sort({ sort: 1, _id: 1 }).lean();
  return rows.map(row => ({
    id: String(row._id),
    category: row.category,
    question: row.question,
    answer: row.answer,
    tags: row.tags ?? [],
  }));
}

/** The `#anchors` of the home sections switched off — links to them go nowhere. */
async function hiddenHomeAnchors(): Promise<Set<string>> {
  const home = (await loadPage('home')).content as z.infer<typeof homeEditSchema>;
  return new Set(
    home.layout.flatMap(entry => {
      const anchor = HOME_SECTION_ANCHORS[entry.id];
      return !entry.show && anchor ? [anchor] : [];
    }),
  );
}

/** Whether a link leads to a home section that is switched off. */
const leadsNowhere = (hidden: Set<string>, href: string) => {
  const anchor = homeAnchorOf(href);
  return anchor !== null && hidden.has(anchor);
};

async function servedConfig() {
  const { content } = await loadPage('config');
  const edit = content as z.infer<typeof siteConfigEditSchema>;
  const [{ support, app }, hidden] = await Promise.all([getConfig(), hiddenHomeAnchors()]);
  const { grievanceOfficerTitle, stores, ...frame } = edit;
  return siteConfigSchema.parse({
    ...frame,
    // A home section switched off takes its menu, footer and announcement links with it.
    nav: frame.nav.filter(link => !leadsNowhere(hidden, link.href)),
    footer: {
      ...frame.footer,
      columns: frame.footer.columns.map(column => ({
        ...column,
        links: column.links.filter(link => !leadsNowhere(hidden, link.href)),
      })),
    },
    announcement:
      frame.announcement?.link && leadsNowhere(hidden, frame.announcement.link.href)
        ? { ...frame.announcement, link: null }
        : frame.announcement,
    company: {
      legalName: support.company,
      email: support.email,
      phone: support.phone,
      whatsapp: support.whatsapp,
      hours: support.hours,
      responseTime: support.responseTime,
      address: support.address,
      grievanceOfficer: grievanceOfficerTitle
        ? { title: grievanceOfficerTitle, name: support.grievanceOfficer.name, email: support.grievanceOfficer.email ?? support.email }
        : null,
    },
    stores: {
      android: { ...stores.android, url: app.storeListed.android ? app.storeUrl.android : null },
      ios: { ...stores.ios, url: app.storeListed.ios ? app.storeUrl.ios : null },
    },
    social: SOCIAL_KINDS.flatMap(kind => {
      const url = support.social[kind];
      return url ? [{ kind, url, label: SOCIAL_LABELS[kind] }] : [];
    }),
  });
}

async function servedHome() {
  const { content } = await loadPage('home');
  const edit = content as z.infer<typeof homeEditSchema>;
  const { live, liveWords, items: manualItems, ...board } = edit.challenges;

  let items = manualItems;
  if (live) {
    const rows = await runningChallenges();
    const cadenceWord = { daily: liveWords.daily, weekly: liveWords.weekly, monthly: liveWords.monthly } as Record<string, string>;
    items = rows
      .sort(
        (a, b) =>
          CADENCE_ORDER.indexOf(a.cadence) - CADENCE_ORDER.indexOf(b.cadence) ||
          (a.sort ?? 0) - (b.sort ?? 0) ||
          String(a._id).localeCompare(String(b._id)),
      )
      .map(row => ({
        id: String(row._id),
        icon: CHALLENGE_ICONS[row.metric] ?? 'trophy',
        title: row.title,
        description: row.description ?? '',
        cadence: cadenceWord[row.cadence] ?? row.cadence,
        rewardLabel: liveWords.reward.replace('{coins}', grouped(row.rewardCoins)),
        badgeLabel: row.rewardsBadge ? liveWords.badge : null,
      }));
  }

  const faqs = await activeFaqs();
  const byId = new Map(faqs.map(faq => [faq.id, faq]));
  const { itemIds, ...faqHead } = edit.faq;

  const hidden = new Set(
    edit.layout.flatMap(entry => {
      const anchor = HOME_SECTION_ANCHORS[entry.id];
      return !entry.show && anchor ? [anchor] : [];
    }),
  );
  const { secondaryCta } = edit.hero;

  return homePageSchema.parse({
    ...edit,
    sections: edit.layout.filter(entry => entry.show).map(entry => entry.id),
    // The second button is optional: one pointing at a hidden section is left off.
    hero: { ...edit.hero, secondaryCta: secondaryCta && leadsNowhere(hidden, secondaryCta.href) ? null : secondaryCta },
    challenges: { ...board, items },
    faq: { ...faqHead, items: itemIds.flatMap(id => byId.get(id) ?? []) },
  });
}

async function servedFaqPage() {
  const { content } = await loadPage('faq');
  return faqPageSchema.parse({ ...content, items: await activeFaqs() });
}

/**
 * Every picture in the image library that carries a credit (D-142), named
 * by what it shows in the app. The credit is read from the file when it
 * lands and again when it is replaced, so this is never typed and never
 * stale: a photo swapped for one of ours has no credit and is not here.
 */
async function photoCredits(): Promise<z.infer<typeof photoCreditsPageSchema>['photos']> {
  const assets = await MediaAssetModel.find({ credit: { $ne: null } }, { url: 1, filename: 1, credit: 1 })
    .lean<{ url: string; filename: string; credit: { title?: string | null; author?: string | null; licence: string; licenceUrl?: string | null; sourceUrl?: string | null } }[]>();
  if (assets.length === 0) return [];
  const urls = assets.map(asset => asset.url);
  const [foods, products] = await Promise.all([
    FoodItemModel.find({ imageUrl: { $in: urls } }, { name: 1, imageUrl: 1, active: 1 }).lean<{ name: string; imageUrl: string; active?: boolean }[]>(),
    ShopItemModel.find({ $or: [{ imageUrl: { $in: urls } }, { images: { $in: urls } }] }, { title: 1, imageUrl: 1, images: 1 })
      .lean<{ title: string; imageUrl?: string | null; images?: string[] }[]>(),
  ]);
  const shows = new Map<string, string[]>();
  const add = (url: string | null | undefined, name: string) => {
    if (!url) return;
    const names = shows.get(url) ?? [];
    if (!names.includes(name)) names.push(name);
    shows.set(url, names);
  };
  for (const food of foods.sort((a, b) => Number(b.active !== false) - Number(a.active !== false))) add(food.imageUrl, food.name);
  for (const product of products) for (const url of new Set([product.imageUrl, ...(product.images ?? [])])) add(url, product.title);

  return assets
    .map(asset => ({
      imageUrl: asset.url,
      usedFor: shows.get(asset.url)?.join(', ') ?? asset.filename,
      title: asset.credit.title ?? null,
      author: asset.credit.author ?? null,
      licence: asset.credit.licence,
      licenceUrl: asset.credit.licenceUrl ?? null,
      sourceUrl: asset.credit.sourceUrl ?? null,
    }))
    .sort((a, b) => a.usedFor.localeCompare(b.usedFor, 'en', { sensitivity: 'base' }));
}

/** The words get their tokens; the credits, which are other people's words, are left exactly as they came. */
async function servedPhotoCredits(tokens: Record<string, string>) {
  const { content } = await loadPage('photoCredits');
  return photoCreditsPageSchema.parse({ ...fillTokens(content, tokens), photos: await photoCredits() });
}

async function servedDeletion() {
  const { content } = await loadPage('deletion');
  return deletionGuideSchema.parse({ ...content, graceDays: (await getConfig()).account.deletionGraceDays });
}

/** The website's shape has no `published` or `listing`: the parse leaves them behind. */
const servedDocument = (doc: LoadedDocument) => legalDocumentSchema.parse({ ...doc.content, slug: doc.slug });

/** When a page linked from the legal hub last changed, for its "updated" line. */
async function updatedAtOf(href: string, fallback: Date): Promise<string> {
  const key = Object.entries(SITE_PAGES).find(([, spec]) => spec.path === href)?.[0] as SitePageKey | undefined;
  if (!key) return fallback.toISOString();
  const page = await loadPage(key);
  const own = (page.content as { updatedAt?: unknown }).updatedAt;
  return typeof own === 'string' ? own : page.updatedAt.toISOString();
}

async function servedLegalIndex() {
  const [page, docs] = await Promise.all([loadPage('legal'), loadDocuments()]);
  const edit = page.content as z.infer<typeof legalIndexEditSchema>;
  const listed = docs
    .filter(doc => doc.content.published && doc.content.listing.show)
    .map(doc => ({
      slug: doc.slug,
      title: doc.content.title,
      summary: doc.content.listing.summary.trim() || doc.content.summary,
      href: `/${doc.slug}`,
      icon: doc.content.listing.icon,
      updatedAt: doc.content.updatedAt,
    }));
  const extra = await Promise.all(
    edit.extraLinks.map(async link => ({
      slug: link.href.replace(/^\/+/, '').replace(/[^a-z0-9-]+/gi, '-').toLowerCase() || 'link',
      title: link.title,
      summary: link.summary,
      href: link.href,
      icon: link.icon,
      updatedAt: await updatedAtOf(link.href, page.updatedAt),
    })),
  );
  return legalIndexSchema.parse({ seo: edit.seo, hero: edit.hero, documents: [...listed, ...extra] });
}

// ─── Festive looks, banners, the launch ────────────────────────────────────

/** A banner's words, boiled down: a visitor who closed it sees it again once they change. */
function fingerprint(banner: SiteBannersEdit['banners'][number]): string {
  const words = JSON.stringify([banner.badge, banner.title, banner.text, banner.link, banner.image, banner.countdownTo]);
  return createHash('sha256').update(words).digest('hex').slice(0, 8);
}

/**
 * What the site wears right now: the festive look (from "Show a look right
 * now", else the first calendar entry whose days include today, India
 * time), the banners that are on — the first bar and the first popup, every
 * home card — and when any of that next changes by itself, so the website
 * can re-read at that moment instead of up to an hour late.
 */
export async function serveSeasonal(now = new Date()) {
  const [festivePage, bannersPage, config, tokens] = await Promise.all([loadPage('festive'), loadPage('banners'), getConfig(), configTokens()]);
  const festive = festivePage.content as SiteFestiveEdit;
  const { banners, words } = bannersPage.content as SiteBannersEdit;
  const timeZone = config.locale.timezone;
  const today = localDayOf(now, timeZone);
  const day = (value: string) => value.slice(0, 10);
  const startOf = (value: string) => localMidnightUtc(day(value), timeZone);
  const endOf = (value: string) => localMidnightUtc(addDays(day(value), 1), timeZone);

  const changes: Date[] = [];
  const watch = (at: Date) => {
    if (at > now) changes.push(at);
  };

  const shown = festive.calendar.filter(entry => entry.show);
  let look: (typeof shown)[number] | null = null;
  if (festive.on) {
    if (festive.showNow) {
      // Its greeting is the one for the coming (or current) dates of that festival, if the calendar has it.
      const same = shown.filter(entry => entry.festival === festive.showNow);
      const entry = same.find(e => day(e.to) >= today) ?? same[0] ?? null;
      look = { festival: festive.showNow, from: today, to: today, greeting: entry?.greeting ?? null, link: entry?.link ?? null, show: true };
    } else {
      for (const entry of shown) {
        watch(startOf(entry.from));
        watch(endOf(entry.to));
        if (!look && day(entry.from) <= today && today <= day(entry.to)) look = entry;
      }
    }
  }

  const on = banners.filter(banner => {
    if (!banner.show) return false;
    if (banner.from) watch(startOf(banner.from));
    if (banner.to) watch(endOf(banner.to));
    if (banner.from && day(banner.from) > today) return false;
    if (banner.to && day(banner.to) < today) return false;
    if (banner.festival && banner.festival !== look?.festival) return false;
    return true;
  });
  const firstBar = on.find(banner => banner.placement === 'bar');
  const firstPopup = on.find(banner => banner.placement === 'popup');
  const served = on
    .filter(banner => banner.placement === 'home' || banner === firstBar || banner === firstPopup)
    .map(banner => {
      const countdown = banner.countdownTo ? startOf(banner.countdownTo) : null;
      if (countdown) watch(countdown);
      return {
        key: `${banner.id}-${fingerprint(banner)}`,
        placement: banner.placement,
        style: banner.style,
        badge: banner.badge,
        title: banner.title,
        text: banner.text,
        link: banner.link,
        image: banner.image,
        icon: banner.icon,
        countdownTo: countdown && countdown > now ? countdown.toISOString() : null,
        dismissible: banner.dismissible,
        homeOnly: banner.homeOnly,
        delaySeconds: banner.delaySeconds,
      };
    });

  const next = changes.length > 0 ? new Date(Math.min(...changes.map(at => at.getTime()))) : null;
  return fillTokens(
    siteSeasonalSchema.parse({
      festive: look
        ? { festival: look.festival, greeting: look.greeting, link: look.link, strength: festive.strength, where: festive.where }
        : null,
      banners: served,
      words,
      nextChangeAt: next ? next.toISOString() : null,
    }),
    tokens,
  );
}

/** How many have asked to hear about the launch. */
export const waitlistSize = () => SiteWaitlistModel.countDocuments();

async function servedComingSoon(now = new Date()) {
  const { content } = await loadPage('comingSoon');
  const edit = content as z.infer<typeof comingSoonEditSchema>;
  const at = edit.launch.date ? localMidnightUtc(edit.launch.date.slice(0, 10), (await getConfig()).locale.timezone) : null;
  const waitlist = edit.waitlist;
  const count = waitlist?.countText ? await waitlistSize() : 0;
  return comingSoonPageSchema.parse({
    ...edit,
    launch: { ...edit.launch, at: at ? at.toISOString() : null, launched: at ? at <= now : false },
    waitlist: waitlist ? { ...waitlist, count: waitlist.countText && count >= waitlist.countMinimum ? count : null } : null,
  });
}

/** The public reads, by what the website asks for. Each answer has its tokens filled. */
export async function servePage(key: SitePageKey): Promise<unknown> {
  const tokens = await configTokens();
  switch (key) {
    case 'comingSoon':
      return fillTokens(await servedComingSoon(), tokens);
    case 'festive':
    case 'banners':
      return serveSeasonal();
    case 'config':
      return fillTokens(await servedConfig(), tokens);
    case 'home':
      return fillTokens(await servedHome(), tokens);
    case 'faq':
      return fillTokens(await servedFaqPage(), tokens);
    case 'deletion':
      return fillTokens(await servedDeletion(), tokens);
    case 'legal':
      return fillTokens(await servedLegalIndex(), tokens);
    case 'about':
      return fillTokens(aboutPageSchema.parse((await loadPage('about')).content), tokens);
    case 'contact':
      return fillTokens(contactPageSchema.parse((await loadPage('contact')).content), tokens);
    case 'licenses':
      return fillTokens(licensesPageSchema.parse((await loadPage('licenses')).content), tokens);
    case 'photoCredits':
      return servedPhotoCredits(tokens);
    case 'invite':
      return fillTokens(invitePageSchema.parse((await loadPage('invite')).content), tokens);
  }
}

/** A published document as the website reads it; null for one that does not exist or is hidden. */
export async function serveDocument(slug: string): Promise<unknown | null> {
  const doc = await loadDocument(slug);
  if (!doc || !doc.content.published) return null;
  return fillTokens(servedDocument(doc), await configTokens());
}

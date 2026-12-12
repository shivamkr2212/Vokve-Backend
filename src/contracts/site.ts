/**
 * The public website's content (RULES P22).
 *
 * Two families of shapes live here:
 *
 *   - **Served** (`site*Schema`, `*PageSchema`) — exactly what the website
 *     parses: a copy of `vokve-frontend/src/lib/content/schemas.ts`, which is
 *     the contract. Every public `GET /site/*` answer is held to one of these
 *     before it leaves, so a mistake here is a 500 on our side rather than a
 *     broken page on theirs.
 *   - **Edited** (`*EditSchema`) — what the panel writes and what is stored.
 *     Mostly the served shape itself; where a value is the server's to know
 *     (the contact details, the deletion grace days, the help-centre
 *     articles, the challenge board, the list of policies) the edited shape
 *     leaves it out and the server fills it in on the way out, so nobody types
 *     a second copy of a number that already lives somewhere.
 *
 * `.meta()` notes are for the panel's editor and change nothing about what
 * parses: `widget` picks a special input (`icon`, `date`, `numbers`,
 * `faq-ids`), `multiline` asks for a text area, `title`/`description` label
 * the box. The editor is drawn from `z.toJSONSchema()` of the edited shape,
 * so a field added here appears on the panel with no panel change.
 */
import { z } from 'zod';

// ─── Shared pieces ──────────────────────────────────────────────────────────

/** The glyphs the website can draw (`vokve-frontend/src/components/ui/Icon.tsx`). Others draw a plain circle. */
export const SITE_ICONS = [
  'activity', 'badge-check', 'bell', 'building-2', 'calendar-days', 'camera', 'circle-help', 'clock', 'code', 'coins',
  'compass', 'database', 'download', 'droplets', 'dumbbell', 'eye', 'file-text', 'fingerprint', 'flame',
  'footprints', 'gift', 'globe', 'handshake', 'heart', 'heart-pulse', 'hourglass', 'key-round', 'leaf',
  'life-buoy', 'lock', 'mail', 'map-pin', 'medal', 'message-circle', 'package', 'phone', 'receipt', 'rocket',
  'rotate-ccw', 'route', 'salad', 'scale', 'scan-face', 'shield-check', 'shopping-bag', 'sliders-horizontal',
  'smartphone', 'sparkles', 'star', 'target', 'timer', 'trash-2', 'trophy', 'truck', 'undo-2', 'users',
  'user-x', 'wallet', 'zap',
] as const;

/** An internal path (`/privacy`, `/#features`) or an absolute/mailto/tel URL. Tokens are allowed: `mailto:{{email}}`. */
const href = z
  .string()
  .trim()
  .min(1)
  .refine(
    v => v.startsWith('/') || v.startsWith('#') || /^(https?:|mailto:|tel:)/.test(v) || /^\{\{[a-zA-Z]+\}\}$/.test(v),
    'Must be a path (/about), an #anchor, or an http(s), mailto: or tel: link',
  )
  .meta({ widget: 'href' });

const isoDate = z
  .string()
  .refine(v => !Number.isNaN(Date.parse(v)), 'Must be a date (2026-11-21)')
  .meta({ widget: 'date' });

/** Lucide icon name in kebab-case; unknown names render a fallback glyph. */
const iconName = z.string().min(1).meta({ widget: 'icon' });

const text = z.string().meta({ multiline: true });

export const siteToneSchema = z
  .enum(['brand', 'orange', 'blue', 'violet', 'gold', 'green', 'cyan', 'pink'])
  .catch('brand');

export const siteLinkSchema = z.object({ label: z.string().min(1), href });

/** A picture's web address, from the Images page or anywhere public. */
const imageUrl = z.url().meta({ widget: 'image' });

const seoSchema = z
  .object({
    title: z.string().min(1).meta({ description: 'The browser tab and the search result headline. Best under 60 characters.' }),
    description: z
      .string()
      .min(1)
      .meta({ multiline: true })
      .meta({ description: 'The line under the headline in search results and link previews. Best between 70 and 160 characters.' }),
    image: imageUrl
      .nullable()
      .default(null)
      .meta({ title: 'Share picture', description: 'Shown when this page is shared on WhatsApp, Facebook or X — 1200 × 630 works best. Empty uses the site’s own.' }),
    noindex: z
      .boolean()
      .default(false)
      .meta({ title: 'Keep out of search results', description: 'On: Google and Bing are asked not to list this page, and it leaves the sitemap.' }),
  })
  .meta({ title: 'Search & sharing' });

const sectionHead = z.object({
  eyebrow: z.string().nullable().meta({ description: 'A short section name above the title ("How it works"). Empty for none.' }),
  title: z.string().min(1),
  subtitle: text.nullable(),
});

export const siteFaqItemSchema = z.object({
  id: z.string().min(1),
  category: z.string().min(1),
  question: z.string().min(1),
  answer: text,
  tags: z.array(z.string()).default([]),
});

// ─── /site/config — every page's frame ─────────────────────────────────────

const storeWords = z.object({
  label: z.string().min(1).meta({ description: '"Google Play", "App Store".' }),
  caption: z.string().min(1).meta({ description: 'The small line above it: "Get it on".' }),
  note: z.string().nullable().meta({ description: 'Shown instead of a link while the listing is not live ("Coming soon").' }),
});

const servedStore = storeWords.extend({ url: z.url().nullable() });

const labelsSchema = z
  .object({
    skipToContent: z.string(),
    menu: z.string(),
    close: z.string(),
    themeToggle: z.string(),
    onThisPage: z.string(),
    lastUpdated: z.string(),
    effectiveFrom: z.string(),
    version: z.string(),
    shortVersion: z.string(),
    searchPlaceholder: z.string(),
    allCategories: z.string(),
    noResults: z.string(),
    copy: z.string(),
    copied: z.string(),
    readMore: z.string(),
    notFoundTitle: z.string(),
    notFoundBody: z.string(),
    backHome: z.string(),
    questionsTitle: z.string(),
    questionsBody: z.string(),
  })
  .meta({ title: 'Small words', description: 'The words of the header, footer and buttons that every page shares.' });

const siteFrame = z.object({
  brand: z.object({
    name: z.string().min(1),
    tagline: z.string().min(1),
    description: z.string().min(1).meta({ multiline: true }),
  }),
  seo: z
    .object({
      siteUrl: z.url(),
      titleTemplate: z.string().includes('%s').meta({ description: '%s is replaced by each page’s own title.' }),
      defaultTitle: z.string().min(1),
      description: z.string().min(1).meta({ multiline: true }),
      keywords: z.array(z.string()),
      shareImage: imageUrl
        .nullable()
        .default(null)
        .meta({ title: 'Share picture', description: 'The picture a shared link shows when its page has none of its own — 1200 × 630. Empty draws one from the name and tagline.' }),
      twitterHandle: z
        .string()
        .trim()
        .regex(/^@?[A-Za-z0-9_]{1,15}$/, 'An X handle, like @vokve')
        .nullable()
        .default(null)
        .meta({ title: 'X (Twitter) handle', description: 'Credited on link previews in X, like @vokve. Empty for none.' }),
      indexing: z
        .boolean()
        .default(true)
        .meta({ title: 'Let search engines list the site', description: 'Off: every page asks Google and Bing not to list it and robots.txt turns them away — for a site not ready to be found.' }),
      verification: z
        .object({
          google: z.string().trim().max(120).nullable().default(null).meta({ title: 'Google Search Console code', description: 'The content="…" part of the meta tag Search Console gives you. Empty for none.' }),
          bing: z.string().trim().max(120).nullable().default(null).meta({ title: 'Bing Webmaster code', description: 'The content="…" part of Bing’s msvalidate.01 tag. Empty for none.' }),
        })
        .default({ google: null, bing: null })
        .meta({ title: 'Prove the site is ours', description: 'So Search Console and Bing Webmaster Tools can show how the site does in search.' }),
      structuredData: z
        .object({
          show: z.boolean().default(true).meta({ title: 'Describe us to search engines', description: 'Tells Google, in its own format, who we are, that VOKVE is a free app, and the FAQ’s questions — what can earn the richer search results.' }),
          appCategory: z
            .enum(['HealthApplication', 'SportsApplication', 'LifestyleApplication'])
            .default('HealthApplication')
            .meta({ title: 'App category' }),
        })
        .default({ show: true, appCategory: 'HealthApplication' })
        .meta({ title: 'Structured data' }),
    })
    .meta({ title: 'Search engines (SEO)' }),
  announcement: z
    .object({ badge: z.string().nullable(), text: z.string().min(1), link: siteLinkSchema.nullable() })
    .nullable()
    .meta({ description: 'The thin bar above the header. Empty hides it.' }),
  nav: z.array(siteLinkSchema).min(1).meta({ title: 'Header menu' }),
  headerCta: siteLinkSchema.meta({ title: 'Header button' }),
  footer: z.object({
    blurb: text,
    columns: z.array(z.object({ title: z.string(), links: z.array(siteLinkSchema) })),
    copyright: z.string(),
    disclaimer: text.nullable(),
  }),
  labels: labelsSchema,
});

export const siteConfigEditSchema = siteFrame.extend({
  /** The title over the Grievance Officer's box; the officer themselves is on the Contact & links page. */
  grievanceOfficerTitle: z
    .string()
    .nullable()
    .meta({ description: 'The heading over the Grievance Officer’s details. The name and email are on the Contact & links page. Empty hides the box.' }),
  stores: z
    .object({ android: storeWords, ios: storeWords })
    .meta({ title: 'Store buttons', description: 'Their words. The links, and whether each listing is live, are on the Contact & links page.' }),
});
export type SiteConfigEdit = z.infer<typeof siteConfigEditSchema>;

export const siteConfigSchema = siteFrame.extend({
  company: z.object({
    legalName: z.string().min(1),
    email: z.email(),
    phone: z.string().nullable(),
    whatsapp: z.string().nullable(),
    hours: z.string().nullable(),
    responseTime: z.string().nullable(),
    address: z.array(z.string()),
    grievanceOfficer: z.object({ title: z.string(), name: z.string().nullable(), email: z.email() }).nullable(),
  }),
  stores: z.object({ android: servedStore, ios: servedStore }),
  social: z.array(
    z.object({
      kind: z.enum(['instagram', 'x', 'youtube', 'linkedin', 'facebook']),
      url: z.url(),
      label: z.string(),
    }),
  ),
});

// ─── /site/pages/home ───────────────────────────────────────────────────────

const statSchema = z.object({ value: z.string().min(1), label: z.string().min(1) });

const dayStatusSchema = z.object({
  text: z.string().min(1).meta({ description: 'Written the way the wallet writes a day: "Pending · +7.98 coins".' }),
  state: z.enum(['neutral', 'pending', 'paid']).catch('neutral'),
});

const daySampleSchema = z.object({
  title: z.string().min(1),
  date: z.string().min(1),
  hours: z
    .array(z.number().int().nonnegative())
    .length(24)
    .meta({ widget: 'numbers', description: 'Steps in each hour, midnight to 11 pm — 24 numbers.' }),
  walk: z
    .object({ from: z.number().int().min(0).max(23), to: z.number().int().min(1).max(24), label: z.string() })
    .refine(w => w.to > w.from, 'The walk must end after it starts')
    .meta({ description: 'The hours drawn in red: from (inclusive) to (exclusive).' }),
  stepsLabel: z.string(),
  status: dayStatusSchema,
});

const heroSchema = z.object({
  eyebrow: z.string().nullable(),
  title: z.string().min(1),
  highlight: z.string().nullable().meta({ description: 'A part of the title to set in red. Empty for none.' }),
  subtitle: text,
  primaryCta: siteLinkSchema.meta({ title: 'Main button' }),
  secondaryCta: siteLinkSchema.nullable().meta({ title: 'Second button' }),
  trust: z.array(z.string()).meta({ description: 'Short promises, shown as one quiet line under the numbers.' }),
  scene: z
    .object({
      dayLabel: z.string(),
      verifiedLabel: z.string(),
      steps: z.number().int().nonnegative(),
      goal: z.number().int().positive(),
      stepsLabel: z.string(),
      goalLabel: z.string(),
      metrics: z.array(z.object({ icon: iconName, value: z.string(), label: z.string() })).max(3),
      streak: z.object({ value: z.string(), label: z.string() }),
      challenge: z.object({ title: z.string(), progress: z.number().min(0).max(1), reward: z.string() }),
      rank: z.object({ value: z.string(), label: z.string() }),
      coin: z.object({ value: z.string(), label: z.string() }),
    })
    .meta({ title: 'The “Today” card', description: 'The example day drawn beside the headline.' }),
});

const howItWorksSchema = sectionHead
  .extend({
    steps: z.array(
      z.object({
        icon: iconName,
        title: z.string(),
        body: text,
        status: dayStatusSchema.nullable().default(null),
      }),
    ),
  })
  .meta({ title: 'How it works' });

const featuresSchema = sectionHead
  .extend({
    items: z
      .array(
        z.object({
          icon: iconName,
          title: z.string(),
          body: text,
          tone: siteToneSchema.optional(),
          span: z.enum(['wide', 'regular']).catch('regular').optional(),
        }),
      )
      .meta({ description: 'The first one leads, drawn large; the rest follow as a list.' }),
  })
  .meta({ title: 'Features' });

const challengeItemSchema = z.object({
  id: z.string(),
  icon: iconName.default('trophy'),
  title: z.string(),
  description: z.string(),
  cadence: z.string(),
  rewardLabel: z.string(),
  badgeLabel: z.string().nullable(),
});

const challengesBase = sectionHead.extend({ items: z.array(challengeItemSchema), note: text.nullable() });

const fairPlaySchema = sectionHead
  .extend({
    layers: z.array(z.object({ icon: iconName, title: z.string(), body: text })),
    note: text.nullable(),
    sample: daySampleSchema.nullable().default(null).meta({ title: 'The hour-by-hour chart', description: 'Empty hides the chart.' }),
  })
  .meta({ title: 'Fair play' });

const privacyPointsSchema = sectionHead
  .extend({
    points: z.array(
      z.object({
        icon: iconName,
        tone: siteToneSchema.optional(),
        title: z.string(),
        body: text,
        link: siteLinkSchema.nullable(),
      }),
    ),
  })
  .meta({ title: 'Privacy' });

const downloadSchema = z
  .object({ eyebrow: z.string().nullable(), title: z.string(), subtitle: text, note: text.nullable() })
  .meta({ title: 'Download' });

/**
 * The home page's sections below the hero, in the order they are drawn.
 * The panel can hide one and move them about; the hero always comes first.
 */
export const HOME_SECTION_IDS = ['stats', 'comingSoon', 'howItWorks', 'features', 'challenges', 'fairPlay', 'privacy', 'faq', 'download'] as const;
export type HomeSectionId = (typeof HOME_SECTION_IDS)[number];

/** The `#anchor` each one has on the page — what the menu and footer link to. */
export const HOME_SECTION_ANCHORS: Record<HomeSectionId, string | null> = {
  stats: null,
  comingSoon: 'coming-soon',
  howItWorks: 'how-it-works',
  features: 'features',
  challenges: 'challenges',
  fairPlay: 'fair-play',
  privacy: 'privacy',
  faq: 'faq',
  download: 'download',
};

/**
 * A layout brought up to this build's sections: a section added since it
 * was saved goes in where it ships (after the one it follows), switched on.
 * Without it, every layout saved before a new section existed would fail
 * "each section exactly once" — the home page would fall back to its
 * shipped copy, and a panel tab opened before the deploy could not save.
 *
 * Reading a saved copy (`keepFaults` off) also drops names this build does
 * not know and repeats, so a section retired later cannot break the page;
 * a save keeps them, so the shape can refuse them by name.
 */
export function normaliseHomeLayout(value: unknown, { keepFaults = false } = {}): unknown {
  if (!Array.isArray(value)) return value;
  const known = new Set<string>(HOME_SECTION_IDS);
  const seen = new Set<string>();
  const list: unknown[] = [];
  for (const entry of value) {
    const id = entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined;
    const fits = typeof id === 'string' && known.has(id) && !seen.has(id);
    if (typeof id === 'string') seen.add(id);
    if (fits || keepFaults) list.push(entry);
  }
  const idAt = (index: number) => {
    const entry = list[index];
    return entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined;
  };
  HOME_SECTION_IDS.forEach((id, index) => {
    if (seen.has(id)) return;
    const before = HOME_SECTION_IDS.slice(0, index).reverse().find(other => seen.has(other));
    let at = 0;
    if (before) for (let i = 0; i < list.length; i++) if (idAt(i) === before) at = i + 1;
    list.splice(at, 0, { id, show: true });
    seen.add(id);
  });
  return list;
}

/** `/#features` or `#features` → `features`; anything else → null. */
export function homeAnchorOf(link: string): string | null {
  const match = /^\/?#([a-z0-9-]+)$/.exec(link.trim());
  return match ? match[1]! : null;
}

export const homePageSchema = z.object({
  seo: seoSchema,
  /** Which sections show below the hero, in order. A section not named is not drawn. */
  sections: z.array(z.enum(HOME_SECTION_IDS)),
  hero: heroSchema,
  stats: z.array(statSchema),
  howItWorks: howItWorksSchema,
  features: featuresSchema,
  challenges: challengesBase,
  fairPlay: fairPlaySchema,
  privacy: privacyPointsSchema,
  faq: sectionHead.extend({ items: z.array(siteFaqItemSchema), cta: siteLinkSchema }),
  download: downloadSchema,
});

const homeLayoutSchema = z
  .array(z.object({ id: z.enum(HOME_SECTION_IDS), show: z.boolean() }))
  .refine(
    list => list.length === HOME_SECTION_IDS.length && HOME_SECTION_IDS.every(id => list.filter(entry => entry.id === id).length === 1),
    'Each section appears exactly once',
  )
  .refine(
    list => list.find(entry => entry.id === 'download')?.show !== false,
    'Download is where “Get the app” points, so it can move but not be hidden',
  )
  .default(HOME_SECTION_IDS.map(id => ({ id, show: true })))
  .meta({
    widget: 'order',
    title: 'Sections and their order',
    description: 'Below the hero, top to bottom. Switch one off to hide it — the header, footer and announcement links to it are hidden with it.',
  });

// The edited page names its sections with a switch each (`layout`) instead
// of the served list; the layout sits second so the form shows it near the top.
const { seo: homeSeo, ...homeShape } = homePageSchema.omit({ sections: true }).shape;

export const homeEditSchema = z
  .object({
    seo: homeSeo,
    layout: homeLayoutSchema,
    ...homeShape,
    challenges: challengesBase
      .extend({
        live: z
          .boolean()
          .default(true)
          .meta({ title: 'Show the live challenges', description: 'On: the board lists every running challenge from the Challenges page, in these words. Off: it lists the items below.' }),
        liveWords: z
          .object({
            daily: z.string().min(1),
            weekly: z.string().min(1),
            monthly: z.string().min(1),
            reward: z.string().includes('{coins}').meta({ description: '{coins} is replaced by the reward: "{coins} coins".' }),
            badge: z.string().nullable().meta({ description: 'Shown beside a reward that also unlocks a badge. Empty for nothing.' }),
          })
          .default({ daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly', reward: '{coins} coins', badge: '+ badge' })
          .meta({ title: 'Words for the live board' }),
      })
      .meta({ title: 'Challenges' }),
    faq: sectionHead
      .extend({
        itemIds: z
          .array(z.string().min(1))
          .meta({
            widget: 'faq-ids',
            title: 'Questions',
            description: 'Picked from the Help centre, in this order. Articles hidden there, or kept to the app, are left out.',
          }),
        cta: siteLinkSchema,
      })
      .meta({ title: 'Questions' }),
  })
  .superRefine((home, context) => {
    // The hero's main button must land somewhere: not on a section switched off.
    const hidden = new Set(home.layout.filter(entry => !entry.show).map(entry => HOME_SECTION_ANCHORS[entry.id]));
    const anchor = homeAnchorOf(home.hero.primaryCta.href);
    if (anchor && hidden.has(anchor)) {
      context.addIssue({
        code: 'custom',
        path: ['hero', 'primaryCta', 'href'],
        message: `This button points at a section that is switched off (#${anchor}). Point it somewhere else, or show that section.`,
      });
    }
  });
export type HomeEdit = z.infer<typeof homeEditSchema>;

// ─── /site/pages/about ──────────────────────────────────────────────────────

export const aboutPageSchema = z.object({
  seo: seoSchema,
  hero: sectionHead,
  story: z.object({
    eyebrow: z.string(),
    title: z.string(),
    paragraphs: z.array(text).min(1),
    quote: z.object({ text, attribution: z.string() }).nullable(),
  }),
  numbers: z.array(statSchema),
  values: sectionHead.extend({
    items: z.array(z.object({ icon: iconName, tone: siteToneSchema, title: z.string(), body: text })),
  }),
  milestones: sectionHead.extend({
    items: z.array(z.object({ when: z.string(), title: z.string(), body: text })),
  }),
  team: sectionHead
    .extend({ members: z.array(z.object({ name: z.string(), role: z.string(), photoUrl: z.url().nullable() })) })
    .nullable()
    .meta({ description: 'Empty hides the team section.' }),
  cta: z.object({ title: z.string(), body: text, primary: siteLinkSchema, secondary: siteLinkSchema.nullable() }),
});
export const aboutEditSchema = aboutPageSchema;

// ─── Legal documents ────────────────────────────────────────────────────────

const paragraphBlock = z.object({ type: z.literal('paragraph'), text }).meta({ title: 'Paragraph' });
const listBlock = z
  .object({ type: z.literal('list'), style: z.enum(['bullet', 'number']).catch('bullet'), items: z.array(text).min(1) })
  .meta({ title: 'List' });
const calloutBlock = z
  .object({
    type: z.literal('callout'),
    tone: z.enum(['info', 'warning', 'success']).catch('info'),
    title: z.string().nullable(),
    text,
  })
  .meta({ title: 'Callout' });
const tableBlock = z
  .object({ type: z.literal('table'), columns: z.array(z.string()).min(1), rows: z.array(z.array(z.string())) })
  .meta({ title: 'Table' });
const definitionsBlock = z
  .object({ type: z.literal('definitions'), items: z.array(z.object({ term: z.string(), description: text })) })
  .meta({ title: 'Definitions' });

export const siteLegalBlockSchema = z.discriminatedUnion('type', [
  paragraphBlock,
  listBlock,
  calloutBlock,
  tableBlock,
  definitionsBlock,
]);

const sectionId = z
  .string()
  .regex(/^[a-z0-9-]+$/, 'Lowercase letters, numbers and hyphens (it is the #anchor)')
  .meta({ title: 'Anchor', description: 'The #part of a link to this section (/privacy#your-choices). Keep it when only the words change, so old links still land.' });

const documentBody = z.object({
  title: z.string().min(1),
  eyebrow: z.string(),
  summary: text,
  version: z.string(),
  effectiveAt: isoDate,
  updatedAt: isoDate.meta({ description: 'The “Last updated” date readers see. Move it when the meaning changes, not for a typo.' }),
  highlights: z.array(text).meta({ title: 'The short version', description: 'The points shown in a box at the top.' }),
  sections: z
    .array(z.object({ id: sectionId, title: z.string().min(1), blocks: z.array(siteLegalBlockSchema) }))
    .min(1),
});

export const siteDocumentSlugSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9-]{1,60}$/, 'A web address part: lowercase letters, numbers and hyphens, like cookie-policy');

/** What the panel edits for a policy: its text, and how it is listed. */
export const siteDocumentEditSchema = documentBody.extend({
  published: z
    .boolean()
    .default(true)
    .meta({ title: 'Published', description: 'Off: the page answers “not found” and drops out of the legal hub and the sitemap.' }),
  listing: z
    .object({
      show: z.boolean().default(true).meta({ title: 'List on the legal hub' }),
      summary: z.string().meta({ description: 'The one line under its name on /legal. Empty uses the summary.' }),
      icon: iconName,
      sort: z.number().int().min(-1000).max(1000).default(0).meta({ description: 'Lower comes first.' }),
    })
    .meta({ title: 'On the legal hub' }),
});
export type SiteDocumentEdit = z.infer<typeof siteDocumentEditSchema>;

export const legalDocumentSchema = documentBody.extend({ slug: siteDocumentSlugSchema });

const legalLinkSchema = z.object({
  slug: z.string(),
  title: z.string(),
  summary: z.string(),
  href,
  icon: iconName,
  updatedAt: isoDate,
});

export const legalIndexSchema = z.object({ seo: seoSchema, hero: sectionHead, documents: z.array(legalLinkSchema) });

export const legalIndexEditSchema = z.object({
  seo: seoSchema,
  hero: sectionHead,
  extraLinks: z
    .array(z.object({ title: z.string().min(1), summary: z.string(), href, icon: iconName }))
    .meta({ title: 'More links', description: 'Listed after the policies: pages that are not policies but belong here (account deletion, licences).' }),
});

// ─── /site/account-deletion ─────────────────────────────────────────────────

export const deletionGuideSchema = z.object({
  seo: seoSchema,
  hero: sectionHead,
  updatedAt: isoDate,
  graceDays: z.number().int().positive(),
  timeline: z.array(z.object({ label: z.string(), title: z.string(), body: text })),
  inApp: z.object({
    title: z.string(),
    subtitle: z.string().nullable(),
    path: z.array(z.string()).min(1).meta({ description: 'The taps, in order: Account › Privacy › Delete my account.' }),
    steps: z.array(z.object({ title: z.string(), body: text })).min(1),
  }),
  confirmation: z.object({
    title: z.string(),
    items: z.array(z.object({ icon: iconName, title: z.string(), body: text })),
  }),
  erased: z.object({ title: z.string(), items: z.array(z.string()) }),
  retained: z.object({ title: z.string(), items: z.array(z.object({ item: z.string(), reason: text })) }),
  noAccess: z.object({
    title: z.string(),
    body: text,
    email: z.string().min(1).meta({ description: 'Usually {{email}}, the support address from the Contact & links page.' }),
    subject: z.string(),
    bodyTemplate: text,
    buttonLabel: z.string(),
    note: z.string().nullable(),
  }),
  export: z.object({ title: z.string(), body: text, path: z.array(z.string()) }),
  faqTitle: z.string(),
  faqs: z.array(siteFaqItemSchema),
});

/** Grace days are ⚙ `account.deletionGraceDays`: write {{graceDays}} in the words. */
export const deletionEditSchema = deletionGuideSchema.omit({ graceDays: true });

// ─── /site/faqs ─────────────────────────────────────────────────────────────

const faqCategoriesSchema = z
  .array(z.object({ id: z.string(), title: z.string(), icon: iconName }))
  .meta({ description: 'The topic buttons, by the Help centre’s category ids: account, coins, orders, tracking, payments, privacy, other.' });

export const faqPageSchema = z.object({
  seo: seoSchema,
  hero: sectionHead,
  categories: faqCategoriesSchema,
  items: z.array(siteFaqItemSchema),
  contact: z.object({ title: z.string(), body: text, link: siteLinkSchema }),
});

/** The questions themselves are the Help centre's articles. */
export const faqEditSchema = faqPageSchema.omit({ items: true });

// ─── /site/pages/contact ────────────────────────────────────────────────────

export const contactFormCopySchema = z
  .object({
    title: z.string().min(1),
    subtitle: text.nullable(),
    nameLabel: z.string().min(1),
    emailLabel: z.string().min(1),
    phoneLabel: z.string().nullable().meta({ description: 'Empty leaves the phone box out.' }),
    topicLabel: z.string().min(1),
    topics: z.array(z.string().min(1).max(60)).min(1).max(12).meta({ description: 'What a visitor can pick it is about.' }),
    messageLabel: z.string().min(1),
    messagePlaceholder: z.string().nullable(),
    consent: text.nullable().meta({ description: 'The small print under the button.' }),
    submitLabel: z.string().min(1),
    sendingLabel: z.string().min(1),
    successTitle: z.string().min(1),
    successBody: text,
    errorBody: text.meta({ description: 'When the message could not be sent.' }),
    rateLimitedBody: text.meta({ description: 'When the same visitor has sent too many today.' }),
  })
  .nullable()
  .meta({ title: 'Contact form', description: 'Messages land on the panel’s Enquiries page. Empty hides the form.' });

export const contactPageSchema = z.object({
  seo: seoSchema,
  hero: sectionHead,
  channels: z
    .array(
      z.object({
        icon: iconName,
        tone: siteToneSchema,
        title: z.string(),
        value: z.string(),
        href: href.nullable(),
        note: z.string().nullable(),
      }),
    )
    .meta({ description: 'Write {{email}}, {{phone}}, {{whatsappLink}}… rather than the details themselves. A channel needing a detail that is not set is left out.' }),
  inApp: z.object({ title: z.string(), body: text, path: z.array(z.string()) }),
  companyTitle: z.string(),
  grievanceNote: text.nullable(),
  form: contactFormCopySchema.default(null),
});
export const contactEditSchema = contactPageSchema;

// ─── /site/pages/licenses and /site/pages/invite ───────────────────────────

export const licensesPageSchema = z.object({
  seo: seoSchema,
  hero: sectionHead,
  intro: text,
  packages: z.array(z.object({ name: z.string(), version: z.string(), license: z.string(), url: z.url().nullable() })),
});
export const licensesEditSchema = licensesPageSchema;

// ─── /site/pages/photo-credits ─────────────────────────────────────────────

/**
 * One picture in the app that is somebody else's, and the credit its licence
 * asks for (D-142). Read from the image library, never typed: a picture
 * carries its credit in its file, so this list is exactly the credited
 * pictures uploaded — and a picture replaced with one of our own leaves it.
 */
export const sitePhotoCreditSchema = z.object({
  imageUrl: z.string(),
  /** What it shows in the app — the food or product it is on; the file's own name when it is on none. */
  usedFor: z.string(),
  title: z.string().nullable(),
  author: z.string().nullable(),
  licence: z.string(),
  licenceUrl: z.string().nullable(),
  sourceUrl: z.string().nullable(),
});

export const photoCreditsPageSchema = z.object({
  seo: seoSchema,
  hero: sectionHead,
  intro: text,
  empty: text.meta({ description: 'Shown when no picture in the app is somebody else’s.' }),
  photos: z.array(sitePhotoCreditSchema),
});

/** The credits themselves come from the image library: only the words around them are edited. */
export const photoCreditsEditSchema = photoCreditsPageSchema.omit({ photos: true });

export const invitePageSchema = z.object({
  seo: seoSchema,
  hero: sectionHead,
  reward: z.object({ value: z.string(), label: z.string() }),
  codeLabel: z.string(),
  steps: z.array(z.object({ title: z.string(), body: text })),
  invalid: z.object({ title: z.string(), body: text }),
  codePattern: z
    .string()
    .refine(v => {
      try {
        RegExp(v);
        return true;
      } catch {
        return false;
      }
    }, 'Must be a valid regular expression')
    .meta({ description: 'The shape an invite code must have — the server’s own alphabet and length.' }),
});
export const inviteEditSchema = invitePageSchema;

// ─── Festive looks, banners and the launch (GET /site/seasonal) ────────────

/**
 * The festive looks the website can draw (`vokve-frontend/src/components/festive`):
 * a garland under the header and pieces floating over the page, in the
 * festival's colours. Adding one is a drawing on the site and a name here.
 */
export const SITE_FESTIVALS = ['newyear', 'republic', 'holi', 'eid', 'independence', 'diwali', 'christmas', 'celebration'] as const;
export type SiteFestival = (typeof SITE_FESTIVALS)[number];

const festivalSchema = z.enum(SITE_FESTIVALS).meta({
  title: 'Festival',
  description:
    'newyear: confetti and gold stars · republic and independence: the tricolour and kites · holi: colour powder · eid: crescent, stars and lanterns · diwali: marigolds, diyas and sparks · christmas: lights and snow · celebration: confetti in our colours, for a launch or a birthday.',
});

/** An object with a `from` and a `to` day, the second not before the first. */
const dayRange = <T extends z.ZodRawShape>(shape: T) =>
  z.object(shape).refine(
    (value: unknown) => {
      const { from, to } = value as { from?: string | null; to?: string | null };
      return !from || !to || to.slice(0, 10) >= from.slice(0, 10);
    },
    { message: 'The last day cannot come before the first', path: ['to'] },
  );

export const siteFestiveEditSchema = z.object({
  on: z
    .boolean()
    .default(true)
    .meta({ title: 'Festive looks on', description: 'Off: the site keeps its everyday look whatever the calendar says.' }),
  showNow: festivalSchema
    .nullable()
    .default(null)
    .meta({
      title: 'Show a look right now',
      description: 'Puts this look on the site for everyone straight away, whatever the dates below — to try one out, or for a day not on the calendar. Empty follows the calendar.',
    }),
  strength: z
    .enum(['gentle', 'lively'])
    .default('gentle')
    .meta({ title: 'How much', description: 'gentle: a few pieces drifting by. lively: a fuller sky, best for the big day itself.' }),
  where: z
    .enum(['everywhere', 'home'])
    .default('everywhere')
    .meta({ title: 'Where the pieces float', description: 'The garland under the header is on every page either way.' }),
  calendar: z
    .array(
      dayRange({
        festival: festivalSchema,
        from: isoDate.meta({ title: 'First day', description: 'From midnight, India time.' }),
        to: isoDate.meta({ title: 'Last day', description: 'Until the end of this day, India time.' }),
        greeting: z
          .string()
          .trim()
          .max(120)
          .nullable()
          .default(null)
          .meta({ title: 'Greeting', description: 'One line above the home page’s headline while it is on — “Happy Holi! Walk in colour today.” Empty for none.' }),
        link: siteLinkSchema.nullable().default(null).meta({ title: 'Greeting link', description: 'Where the greeting leads. Empty for no link.' }),
        show: z.boolean().default(true).meta({ title: 'On' }),
      }),
    )
    .max(60)
    .meta({
      title: 'Calendar',
      description: 'Each festival and the days it shows, India time. When two overlap, the one higher in the list wins. Lunar dates (Holi, Eid, Diwali) move every year — check them.',
    }),
});
export type SiteFestiveEdit = z.infer<typeof siteFestiveEditSchema>;

export const SITE_BANNER_PLACEMENTS = ['bar', 'home', 'popup'] as const;

const bannerIdSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9-]{1,39}$/, 'A short name: lowercase letters, numbers and hyphens, like diwali-sale')
  .meta({ title: 'Name', description: 'Only for us. A visitor who closes a banner does not see it again until its words change.' });

export const siteBannerEditSchema = dayRange({
  id: bannerIdSchema,
  show: z.boolean().default(true).meta({ title: 'On' }),
  placement: z.enum(SITE_BANNER_PLACEMENTS).meta({
    title: 'Where',
    description: 'bar: a strip above the header, on every page (the first one on wins). home: a card under the home page’s headline. popup: a small card in the corner a few seconds after a page opens (the first one on wins).',
  }),
  style: z
    .enum(['brand', 'dark', 'soft', 'festive'])
    .default('brand')
    .meta({ title: 'Colours', description: 'brand: our red. dark: near-black. soft: the paper colour with a hairline. festive: the colours of the festival on now (our red when none is).' }),
  badge: z.string().trim().max(24).nullable().default(null).meta({ description: 'A short tag before the title — “New”, “Diwali offer”. Empty for none.' }),
  title: z.string().trim().min(1).max(120),
  text: text.nullable().default(null).meta({ description: 'A line or two under the title (home and popup; the bar shows only the title).' }),
  link: siteLinkSchema.nullable().default(null).meta({ title: 'Button', description: 'Where it leads. Empty for no button.' }),
  image: imageUrl.nullable().default(null).meta({ title: 'Picture', description: 'Home and popup only. Empty for none.' }),
  icon: iconName.nullable().default(null).meta({ description: 'A small line icon beside the title, when there is no picture. Empty for none.' }),
  countdownTo: isoDate
    .nullable()
    .default(null)
    .meta({ title: 'Count down to', description: 'Shows days, hours, minutes and seconds until midnight (India time) at the start of this day. Empty for no countdown; once it passes the countdown goes away.' }),
  from: isoDate.nullable().default(null).meta({ title: 'First day', description: 'Empty: from now.' }),
  to: isoDate.nullable().default(null).meta({ title: 'Last day', description: 'Empty: until it is switched off.' }),
  festival: festivalSchema
    .nullable()
    .default(null)
    .meta({ title: 'Only during', description: 'Shown only while this festival’s look is on. Empty: whatever the look.' }),
  dismissible: z.boolean().default(true).meta({ title: 'Can be closed', description: 'Shows a × — closed, it stays closed in that browser until its words change.' }),
  homeOnly: z.boolean().default(false).meta({ title: 'Home page only', description: 'For a popup: only on the home page.' }),
  delaySeconds: z.number().int().min(0).max(60).default(4).meta({ title: 'Popup delay (seconds)', description: 'How long after the page opens a popup appears.' }),
});

export const siteBannersEditSchema = z.object({
  banners: z
    .array(siteBannerEditSchema)
    .max(30)
    .superRefine((list, context) => {
      const seen = new Set<string>();
      list.forEach((banner, index) => {
        if (seen.has(banner.id)) context.addIssue({ code: 'custom', path: [index, 'id'], message: 'Another banner already has this name' });
        seen.add(banner.id);
      });
    })
    .meta({ title: 'Banners', description: 'Switch one on, give it dates if it should start or stop by itself, and save.' }),
  words: z
    .object({
      days: z.string().min(1),
      hours: z.string().min(1),
      minutes: z.string().min(1),
      seconds: z.string().min(1),
      close: z.string().min(1),
    })
    .default({ days: 'days', hours: 'hrs', minutes: 'min', seconds: 'sec', close: 'Close' })
    .meta({ title: 'Small words', description: 'The countdown’s units and the close button’s name for screen readers.' }),
});
export type SiteBannersEdit = z.infer<typeof siteBannersEditSchema>;

const servedBannerSchema = z.object({
  /** The name plus a fingerprint of the words: a closed banner reappears when they change. */
  key: z.string().min(1),
  placement: z.enum(SITE_BANNER_PLACEMENTS),
  style: z.enum(['brand', 'dark', 'soft', 'festive']),
  badge: z.string().nullable(),
  title: z.string().min(1),
  text: z.string().nullable(),
  link: siteLinkSchema.nullable(),
  image: z.url().nullable(),
  icon: z.string().nullable(),
  /** The instant counted down to; null for none or once it has passed. */
  countdownTo: z.iso.datetime({ offset: true }).nullable(),
  dismissible: z.boolean(),
  homeOnly: z.boolean(),
  delaySeconds: z.number().int().min(0),
});

export const siteSeasonalSchema = z.object({
  festive: z
    .object({
      festival: z.enum(SITE_FESTIVALS),
      greeting: z.string().nullable(),
      link: siteLinkSchema.nullable(),
      strength: z.enum(['gentle', 'lively']),
      where: z.enum(['everywhere', 'home']),
    })
    .nullable(),
  banners: z.array(servedBannerSchema),
  words: siteBannersEditSchema.shape.words.unwrap(),
  /** When what is served here next changes by itself (a festival or a banner starting or ending); null for never. */
  nextChangeAt: z.iso.datetime({ offset: true }).nullable(),
});

// ─── /site/pages/coming-soon — the app's launch and what is on the way ────

export const SITE_FEATURE_STATUSES = ['planned', 'building', 'testing', 'ready'] as const;

const waitlistCopyObject = z
  .object({
    title: z.string().min(1),
    subtitle: text.nullable(),
    emailLabel: z.string().min(1),
    emailPlaceholder: z.string().nullable(),
    nameLabel: z.string().nullable().meta({ description: 'Empty leaves the name box out.' }),
    platformLabel: z.string().nullable().meta({ description: 'The “Which phone?” question. Empty leaves it out.' }),
    androidLabel: z.string().min(1),
    iosLabel: z.string().min(1),
    submitLabel: z.string().min(1),
    sendingLabel: z.string().min(1),
    successTitle: z.string().min(1),
    successBody: text,
    errorBody: text,
    rateLimitedBody: text,
    consent: text.nullable().meta({ description: 'The small print under the button; [links](/privacy) allowed.' }),
    countText: z
      .string()
      .includes('{count}')
      .nullable()
      .meta({ title: 'How many are waiting', description: '{count} is replaced by the number on the list — “{count} people are already waiting”. Empty never shows it.' }),
    countMinimum: z
      .number()
      .int()
      .min(0)
      .default(50)
      .meta({ title: 'Show the number from', description: 'Below this many, the line is left out — a small number does not persuade anybody.' }),
  });

const waitlistCopySchema = waitlistCopyObject
  .nullable()
  .meta({ title: 'Waitlist form', description: 'People leave their email to hear the day the app is out; they land on Website › Waitlist. Empty hides the form.' });

const comingSoonBase = z.object({
  seo: seoSchema,
  hero: z.object({
    eyebrow: z.string().nullable(),
    title: z.string().min(1),
    highlight: z.string().nullable().meta({ description: 'A part of the title to set in red. Empty for none.' }),
    subtitle: text,
  }),
  launch: z
    .object({
      date: isoDate.nullable().meta({ title: 'Launch day', description: 'The countdown runs to midnight, India time, at its start. Empty: no countdown.' }),
      note: z.string().nullable().meta({ description: 'A line under the countdown — “Android first, iPhone soon after”. Empty for none.' }),
      launchedText: z.string().min(1).meta({ title: 'Once the day comes', description: 'Shown instead of the countdown from the launch day on.' }),
      words: z.object({ days: z.string(), hours: z.string(), minutes: z.string(), seconds: z.string() }).meta({ title: 'Countdown words' }),
    })
    .meta({ title: 'Launch' }),
  waitlist: waitlistCopySchema,
  features: sectionHead
    .extend({
      items: z
        .array(
          z.object({
            icon: iconName,
            title: z.string().min(1),
            body: text,
            status: z.enum(SITE_FEATURE_STATUSES).default('planned').meta({ description: 'planned · building · testing · ready (at launch).' }),
            eta: z.string().nullable().default(null).meta({ title: 'When', description: '“Early 2027”, “At launch”. Empty for none.' }),
          }),
        )
        .max(24),
    })
    .meta({ title: 'Coming features' }),
  statusWords: z
    .object({ planned: z.string().min(1), building: z.string().min(1), testing: z.string().min(1), ready: z.string().min(1) })
    .meta({ title: 'Status words' }),
  share: z
    .object({
      title: z.string().min(1),
      body: text.nullable(),
      message: z.string().min(1).meta({ description: 'What is sent with the link when someone shares it.' }),
      buttonLabel: z.string().min(1),
      copiedLabel: z.string().min(1),
    })
    .nullable()
    .meta({ title: 'Tell a friend', description: 'A share button after the form (WhatsApp and the phone’s own share sheet). Empty hides it.' }),
  home: z
    .object({
      eyebrow: z.string().nullable(),
      title: z.string().min(1),
      subtitle: text.nullable(),
      items: z.number().int().min(0).max(6).default(3).meta({ title: 'Features shown', description: 'How many of the coming features the home page lists, from the top.' }),
      cta: siteLinkSchema.meta({ title: 'Button' }),
    })
    .meta({ title: 'On the home page', description: 'The short version under the home page’s headline. Switch it off or move it in Home › Sections.' }),
});

export const comingSoonEditSchema = comingSoonBase;

export const comingSoonPageSchema = comingSoonBase.extend({
  launch: comingSoonBase.shape.launch.extend({
    /** The instant counted down to; null without a date. */
    at: z.iso.datetime({ offset: true }).nullable(),
    launched: z.boolean(),
  }),
  waitlist: waitlistCopyObject
    .extend({
      /** How many are on the list; null below the minimum or with no line to put it in. */
      count: z.number().int().nonnegative().nullable(),
    })
    .nullable(),
});

/** `POST /site/waitlist` — what the website's waitlist form sends. */
export const siteWaitlistBodySchema = z
  .object({
    email: z.email('That email address does not look right').trim().max(160),
    name: z.string().trim().max(80).nullable().optional(),
    platform: z.enum(['android', 'ios']).nullable().optional(),
    page: z.string().trim().max(200).nullable().optional(),
    /** A box people cannot see: anything in it is a bot. */
    website: z.string().max(500).optional(),
  })
  .strict();
export type SiteWaitlistBody = z.infer<typeof siteWaitlistBodySchema>;

// ─── The contact form ───────────────────────────────────────────────────────

/** `POST /site/contact` — what the website's form sends. */
export const siteEnquiryBodySchema = z
  .object({
    name: z.string().trim().min(1, 'Please tell us your name').max(80),
    email: z.email('That email address does not look right').trim().max(160),
    phone: z
      .string()
      .trim()
      .max(20)
      .regex(/^[+\d][\d\s-]{5,19}$/, 'That phone number does not look right')
      .nullable()
      .optional(),
    topic: z.string().trim().max(60).nullable().optional(),
    message: z.string().trim().min(10, 'Please write a little more').max(4000, 'Please keep it under 4,000 characters'),
    /** The page it was sent from. */
    page: z.string().trim().max(200).nullable().optional(),
    /** A box people cannot see: anything in it is a bot. */
    website: z.string().max(500).optional(),
  })
  .strict();
export type SiteEnquiryBody = z.infer<typeof siteEnquiryBodySchema>;

export const SITE_ENQUIRY_STATUSES = ['new', 'open', 'replied', 'closed', 'spam'] as const;
export type SiteEnquiryStatus = (typeof SITE_ENQUIRY_STATUSES)[number];

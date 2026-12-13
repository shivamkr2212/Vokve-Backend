import { z } from 'zod';
import { flushCounters } from '../../lib/counters.js';
import { Errors } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { SHOP_AD_PLACEMENTS, shopAdPlacementSchema } from '../../contracts/index.js';
import { ShopBannerModel, ShopCategoryModel, ShopInventoryModel, ShopItemModel } from '../commerce/models.js';
import { listDepartmentRows } from '../commerce/shelves.js';
import { LINKS } from '../notifications/automations.catalog.js';
import { AuditLogModel } from '../platform/models.js';
import { resolveTileImage } from './categories.service.js';

/**
 * The banners on product pages (RULES R21, D-128), and the shop's
 * sponsored products (D-130), from the panel.
 *
 * Two rows of them: **offers** (a deal, a coupon) high on the page, and
 * **promotions** (a collection, a launch) further down. Each is a picture,
 * or words on a coloured card, aimed at every product or at some — a
 * department, a shelf, a list of products — and scheduled. The figures
 * beside each are what the app reported: how often a page was handed it,
 * how often it was tapped.
 */

const SLUG = /^[a-z0-9][a-z0-9-]{0,79}$/;

/** Where a banner may send a tap: a screen the app knows, a product, a shelf, a department, or the web. */
export const bannerLinkSchema = z
  .string()
  .trim()
  .max(300)
  .refine(
    value =>
      (LINKS as readonly string[]).includes(value) ||
      /^(product|category|department):[a-z0-9][a-z0-9-]{0,79}$/.test(value) ||
      /^https:\/\/\S+$/.test(value),
    { message: `A link is one of ${LINKS.join(', ')}; product:<id>, category:<slug> or department:<slug>; or an https:// address.` },
  );

const when = z
  .string()
  .datetime({ offset: true })
  .nullable()
  .optional()
  .transform((value): Date | null | undefined => (value ? new Date(value) : value === undefined ? undefined : null));

/** Every field a banner has, none defaulted — the patch is built from these. */
const bannerShape = {
  /** Only the team sees it. */
  name: z.string().trim().min(1).max(80),
  /** `ad` is a sponsored product (D-130), shown where `placements` say. */
  kind: z.enum(['offer', 'promotion', 'ad']),
  /** The product an ad advertises — drawn as the ad where there is no picture. */
  itemId: z.string().trim().regex(SLUG).nullable().optional(),
  /** Where an ad shows: the shop's front, lists, searches, product pages. */
  placements: z.array(shopAdPlacementSchema).max(SHOP_AD_PLACEMENTS.length),
  enabled: z.boolean(),
  priority: z.number().int().min(-1000).max(1000),
  /** An image's name from the library, or a full address. */
  imageUrl: z.string().trim().max(500).nullable().optional(),
  title: z.string().trim().max(60).nullable().optional(),
  subtitle: z.string().trim().max(120).nullable().optional(),
  ctaLabel: z.string().trim().max(24).nullable().optional(),
  couponCode: z.string().trim().max(30).nullable().optional(),
  link: bannerLinkSchema.nullable().optional(),
  tone: z.enum(['brand', 'accent', 'success', 'dark']),
  departments: z.array(z.string().trim().regex(SLUG)).max(50),
  categories: z.array(z.string().trim().regex(SLUG)).max(100),
  items: z.array(z.string().trim().regex(SLUG)).max(200),
  startsAt: when,
  endsAt: when,
  note: z.string().trim().max(300).optional(),
};

export const bannerBody = z
  .object({
    ...bannerShape,
    enabled: bannerShape.enabled.default(true),
    priority: bannerShape.priority.default(0),
    tone: bannerShape.tone.default('brand'),
    departments: bannerShape.departments.default([]),
    categories: bannerShape.categories.default([]),
    items: bannerShape.items.default([]),
    placements: bannerShape.placements.default([]),
  })
  .strict();
export type BannerBody = z.input<typeof bannerBody>;

/**
 * A change to some fields. Built from the bare shape rather than from
 * `bannerBody.partial()`: a partial of a defaulted field still fills the
 * default, so switching a banner off would have put its aim, priority and
 * tone back to the defaults as well.
 */
export const bannerPatch = z.object(bannerShape).partial().strict();
export const bannerDeleteBody = z.object({ note: z.string().trim().max(300).optional() }).strict();

type BannerRow = {
  _id: string;
  name: string;
  kind: 'offer' | 'promotion' | 'ad';
  itemId?: string | null;
  placements?: string[];
  enabled: boolean;
  priority: number;
  imageUrl: string | null;
  title: string | null;
  subtitle: string | null;
  ctaLabel: string | null;
  couponCode: string | null;
  link: string | null;
  tone: string;
  departments: string[];
  categories: string[];
  items: string[];
  startsAt: Date | null;
  endsAt: Date | null;
  counters?: { shown?: number; taps?: number };
  createdBy?: string | null;
  updatedBy?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
};

function stateOf(row: BannerRow, now: Date): 'live' | 'scheduled' | 'ended' | 'off' {
  if (!row.enabled) return 'off';
  if (row.endsAt && row.endsAt <= now) return 'ended';
  if (row.startsAt && row.startsAt > now) return 'scheduled';
  return 'live';
}

function toView(row: BannerRow, now: Date) {
  const shown = row.counters?.shown ?? 0;
  const taps = row.counters?.taps ?? 0;
  return {
    id: row._id,
    name: row.name,
    kind: row.kind,
    itemId: row.itemId ?? null,
    placements: row.placements ?? [],
    enabled: row.enabled,
    state: stateOf(row, now),
    priority: row.priority,
    imageUrl: row.imageUrl,
    title: row.title,
    subtitle: row.subtitle,
    ctaLabel: row.ctaLabel,
    couponCode: row.couponCode,
    link: row.link,
    tone: row.tone,
    departments: row.departments ?? [],
    categories: row.categories ?? [],
    items: row.items ?? [],
    startsAt: row.startsAt?.toISOString() ?? null,
    endsAt: row.endsAt?.toISOString() ?? null,
    shown,
    taps,
    /** Taps per page handed the banner, 0–1. */
    tapRate: shown === 0 ? 0 : Math.round((taps / shown) * 1000) / 1000,
    createdBy: row.createdBy ?? null,
    updatedBy: row.updatedBy ?? null,
    updatedAt: row.updatedAt?.toISOString() ?? null,
  };
}

/** Every banner, live first, then by priority; an ad with the product it advertises, as the panel shows it. */
export async function listBanners(now = new Date()) {
  // The shown/tap counts this process is still holding go in first (D-143),
  // so the panel's figures are the ones counted until now.
  await flushCounters();
  const rows = await ShopBannerModel.find({}).sort({ priority: -1, createdAt: -1 }).lean<BannerRow[]>();
  const order = { live: 0, scheduled: 1, off: 2, ended: 3 } as const;
  const itemIds = [...new Set(rows.map(row => row.itemId).filter((id): id is string => Boolean(id)))];
  const [products, stock] = await Promise.all([
    itemIds.length > 0
      ? ShopItemModel.find({ _id: { $in: itemIds } }, { title: 1, emoji: 1, images: 1, imageUrl: 1, active: 1, price: 1, coinPrice: 1 }).lean()
      : Promise.resolve([]),
    itemIds.length > 0 ? ShopInventoryModel.find({ _id: { $in: itemIds } }, { onHand: 1 }).lean() : Promise.resolve([]),
  ]);
  const onHand = new Map(stock.map(row => [row._id, row.onHand]));
  const productOf = new Map(
    products.map(row => [
      row._id,
      {
        id: row._id,
        title: row.title,
        emoji: row.emoji ?? null,
        image: row.images?.[0] ?? row.imageUrl ?? null,
        // An ad for one of these is not shown (`ads.service`), so the panel says so.
        active: row.active ?? true,
        inStock: (onHand.get(row._id) ?? 0) > 0,
      },
    ]),
  );
  const data = rows
    .map(row => ({ ...toView(row, now), item: row.itemId ? productOf.get(row.itemId) ?? null : null }))
    .sort((a, b) => order[a.state] - order[b.state]);
  return {
    data,
    totals: {
      live: data.filter(row => row.state === 'live').length,
      offers: data.filter(row => row.kind === 'offer' && row.state === 'live').length,
      promotions: data.filter(row => row.kind === 'promotion' && row.state === 'live').length,
      ads: data.filter(row => row.kind === 'ad' && row.state === 'live').length,
      shown: data.reduce((sum, row) => sum + row.shown, 0),
      taps: data.reduce((sum, row) => sum + row.taps, 0),
    },
  };
}

/** Every name a banner is aimed at must exist, so a typo is said here rather than aiming it at nothing. */
async function checkAim(body: { departments?: string[]; categories?: string[]; items?: string[] }): Promise<void> {
  const [departments, shelves, items] = await Promise.all([
    body.departments?.length ? listDepartmentRows() : Promise.resolve([]),
    body.categories?.length ? ShopCategoryModel.find({ _id: { $in: body.categories } }, { _id: 1 }).lean() : Promise.resolve([]),
    body.items?.length ? ShopItemModel.find({ _id: { $in: body.items } }, { _id: 1 }).lean() : Promise.resolve([]),
  ]);
  const missing = (asked: string[] | undefined, found: { _id: string }[]) =>
    (asked ?? []).filter(slug => !found.some(row => row._id === slug));
  const noDepartment = missing(body.departments, departments);
  if (noDepartment.length > 0) throw Errors.validation({ departments: `No such department: ${noDepartment.join(', ')}.` });
  const noShelf = missing(body.categories, shelves);
  if (noShelf.length > 0) throw Errors.validation({ categories: `No such shelf: ${noShelf.join(', ')}.` });
  const noItem = missing(body.items, items);
  if (noItem.length > 0) throw Errors.validation({ items: `No such product: ${noItem.join(', ')}.` });
}

function checkShape(row: {
  kind?: string;
  itemId?: string | null;
  placements?: string[];
  imageUrl?: string | null;
  title?: string | null;
  startsAt?: Date | null;
  endsAt?: Date | null;
}): void {
  if (row.kind === 'ad') {
    if (!row.imageUrl && !row.title && !row.itemId) {
      throw Errors.validation({ itemId: 'An ad needs a product, a picture or a title — something to show.' });
    }
    if ((row.placements ?? []).length === 0) {
      throw Errors.validation({ placements: 'Say where the ad shows — the shop, lists, searches or product pages.' });
    }
  } else if (!row.imageUrl && !row.title) {
    throw Errors.validation({ imageUrl: 'A banner needs a picture or a title — something to show.' });
  }
  if (row.startsAt && row.endsAt && row.endsAt <= row.startsAt) {
    throw Errors.validation({ endsAt: 'It has to end after it starts.' });
  }
}

const blankToNull = (value: string | null | undefined) => (value === undefined ? undefined : value?.trim() ? value.trim() : null);

/** The product an ad advertises must exist; off sale is allowed (the ad waits), a typo is not. */
async function checkAdvertised(itemId: string | null | undefined): Promise<void> {
  if (!itemId) return;
  if (!(await ShopItemModel.exists({ _id: itemId }))) throw Errors.validation({ itemId: `No such product: ${itemId}.` });
}

export async function createBanner(actor: string, input: z.infer<typeof bannerBody>, now = new Date()) {
  const { note, ...body } = input;
  await checkAim(body);
  await checkAdvertised(body.itemId);
  const row = {
    _id: newId('bnr'),
    ...body,
    itemId: body.kind === 'ad' ? body.itemId ?? null : null,
    // Only an ad has places; a banner's row is its place.
    placements: body.kind === 'ad' ? [...new Set(body.placements)] : [],
    imageUrl: (await resolveTileImage(body.imageUrl)) ?? null,
    title: blankToNull(body.title) ?? null,
    subtitle: blankToNull(body.subtitle) ?? null,
    ctaLabel: blankToNull(body.ctaLabel) ?? null,
    couponCode: blankToNull(body.couponCode)?.toUpperCase() ?? null,
    link: blankToNull(body.link) ?? null,
    startsAt: body.startsAt ?? null,
    endsAt: body.endsAt ?? null,
    createdBy: actor,
    updatedBy: actor,
  };
  checkShape(row);
  await ShopBannerModel.create(row);
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.banner_created', subjectType: 'shop_banner', subjectId: row._id,
    before: null, after: { ...row, note: note ?? null },
  });
  const created = await ShopBannerModel.findById(row._id).lean<BannerRow>();
  return { banner: toView(created!, now), ...(await listBanners(now)) };
}

export async function updateBanner(actor: string, id: string, input: z.infer<typeof bannerPatch>, now = new Date()) {
  const before = await ShopBannerModel.findById(id).lean<BannerRow | null>();
  if (!before) throw Errors.notFound('That banner');
  const { note, ...body } = input;
  if (Object.keys(body).length === 0) throw Errors.validation({ name: 'Nothing to change.' });
  await checkAim(body);
  await checkAdvertised(body.itemId);
  const set: Record<string, unknown> = { ...body, updatedBy: actor };
  if (body.placements !== undefined) set.placements = [...new Set(body.placements)];
  if ((body.kind ?? before.kind) !== 'ad') {
    set.itemId = null;
    set.placements = [];
  }
  if (body.imageUrl !== undefined) set.imageUrl = (await resolveTileImage(body.imageUrl)) ?? null;
  for (const key of ['title', 'subtitle', 'ctaLabel', 'link'] as const) {
    if (body[key] !== undefined) set[key] = blankToNull(body[key]);
  }
  if (body.couponCode !== undefined) set.couponCode = blankToNull(body.couponCode)?.toUpperCase() ?? null;
  checkShape({ ...before, ...(set as Partial<BannerRow>) });
  await ShopBannerModel.updateOne({ _id: id }, { $set: set });
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.banner_updated', subjectType: 'shop_banner', subjectId: id,
    before: { name: before.name, enabled: before.enabled, imageUrl: before.imageUrl, title: before.title, link: before.link },
    after: { ...set, note: note ?? null },
  });
  const after = await ShopBannerModel.findById(id).lean<BannerRow>();
  return { banner: toView(after!, now), ...(await listBanners(now)) };
}

export async function deleteBanner(actor: string, id: string, note?: string, now = new Date()) {
  await flushCounters();
  const before = await ShopBannerModel.findById(id).lean<BannerRow | null>();
  if (!before) throw Errors.notFound('That banner');
  await ShopBannerModel.deleteOne({ _id: id });
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.banner_deleted', subjectType: 'shop_banner', subjectId: id,
    before: { name: before.name, kind: before.kind, shown: before.counters?.shown ?? 0, taps: before.counters?.taps ?? 0 },
    after: { deleted: true, note: note ?? null },
  });
  return { deleted: true, ...(await listBanners(now)) };
}

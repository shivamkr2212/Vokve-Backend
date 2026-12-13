import { getConfig } from '../../config/remote.js';
import { countLater } from '../../lib/counters.js';
import { Memo } from '../../lib/memo.js';
import { shopAdSchema, shopAdsSchema, type ShopAd, type ShopAdPlacement, type ShopAds, type ShopItem } from '../../contracts/index.js';
import { ShopBannerModel } from './models.js';
import { shopItemsById } from './service.js';
import { departmentOfShelf } from './shelves.js';

/**
 * Sponsored products (D-130): ads the team places between the shop's rows,
 * every few products in a list or a search, and on product pages.
 *
 * An ad is a `shop_banners` row of kind `ad` — the same picture-or-words
 * card as a banner, the same schedule, aim and counters — with the product
 * it advertises and the places it may show. Where it has no picture, the
 * app draws the product itself as the ad, from the live item sent with it,
 * so an ad needs no artwork to go up.
 *
 * An ad for a product that is off sale or sold out is not shown: sending a
 * member to a product they cannot have is not advertising it.
 */

type AdRow = {
  _id: string;
  imageUrl?: string | null;
  title?: string | null;
  subtitle?: string | null;
  ctaLabel?: string | null;
  link?: string | null;
  tone?: ShopAd['tone'];
  itemId?: string | null;
  placements?: string[];
  departments?: string[];
  categories?: string[];
  items?: string[];
  startsAt?: Date | null;
  endsAt?: Date | null;
};

/**
 * One place's ads not yet over, read once a window (D-143, RULES R28) and
 * dropped by any write on the panel; which of them are showing is decided
 * per request, against the clock, so an ad starts and ends on time.
 */
const placedAds = new Memo<AdRow[]>('shop-ads', 15_000, 10);

/** The live ads for one place, highest priority first. */
async function liveAds(placement: ShopAdPlacement, now: Date): Promise<AdRow[]> {
  const rows = await placedAds.get(placement, () =>
    ShopBannerModel.find({
      kind: 'ad',
      enabled: true,
      placements: placement,
      $or: [{ endsAt: null }, { endsAt: { $gt: now } }],
    })
      .sort({ priority: -1, createdAt: -1 })
      .lean<AdRow[]>()
      .exec(),
  );
  return rows.filter(row => (!row.startsAt || row.startsAt <= now) && (!row.endsAt || row.endsAt > now));
}

const aimedAtNothing = (row: AdRow): boolean =>
  (row.departments ?? []).length === 0 && (row.categories ?? []).length === 0 && (row.items ?? []).length === 0;

/** Whether an ad's aim takes in this place: aimed at nothing, or at one of its departments, shelves or products. */
function fits(row: AdRow, at: { departments: Set<string>; shelves: Set<string>; itemId?: string }): boolean {
  if (aimedAtNothing(row)) return true;
  return (
    (at.itemId !== undefined && (row.items ?? []).includes(at.itemId)) ||
    (row.categories ?? []).some(slug => at.shelves.has(slug)) ||
    (row.departments ?? []).some(slug => at.departments.has(slug))
  );
}

/** Every word of a search lands somewhere on the advertised product. */
function matchesSearch(item: ShopItem | null, q: string): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!item || words.length === 0) return false;
  const text = [item.title, item.subcategory ?? '', ...item.tags].join(' ').toLowerCase();
  return words.every(word => text.includes(word));
}

function toAd(row: AdRow, item: ShopItem | null): ShopAd {
  return shopAdSchema.parse({
    id: row._id,
    imageUrl: row.imageUrl ?? null,
    title: row.title ?? null,
    subtitle: row.subtitle ?? null,
    ctaLabel: row.ctaLabel ?? null,
    // An ad for a product opens it unless the team pointed it elsewhere.
    link: row.link ?? (row.itemId ? `product:${row.itemId}` : null),
    tone: row.tone ?? 'brand',
    item,
  });
}

/**
 * The rows as ads: each with its product as it is now, the ones for a
 * product off sale or sold out dropped, at most `limit`, and the ones
 * handed out counted as shown.
 */
async function present(rows: AdRow[], limit: number, keep: (row: AdRow, item: ShopItem | null) => boolean = () => true): Promise<ShopAd[]> {
  const ids = [...new Set(rows.map(row => row.itemId).filter((id): id is string => Boolean(id)))];
  const items = ids.length > 0 ? await shopItemsById(ids) : new Map<string, ShopItem>();
  const out: ShopAd[] = [];
  for (const row of rows) {
    if (out.length >= limit) break;
    const item = row.itemId ? items.get(row.itemId) ?? null : null;
    if (row.itemId && (!item || !item.inStock)) continue;
    if (!row.imageUrl && !row.title && !item) continue;
    if (!keep(row, item)) continue;
    out.push(toAd(row, item));
  }
  // Written with the next batch of counts (D-143), not one write per screen.
  for (const ad of out) countLater(ShopBannerModel, ad.id, 'counters.shown');
  return out;
}

/**
 * The ads for the shop's front, a list or a search.
 *
 * - **The front** takes every ad placed there: it is the whole shop.
 * - **A list** takes the ads aimed at its department or shelf, and those
 *   aimed at nothing; a list of everything takes them all.
 * - **A search** takes the ads whose product the words find first, then
 *   those aimed at nothing.
 */
export async function adsFor(
  placement: 'shop' | 'browse' | 'search',
  at: { department?: string; category?: string; q?: string } = {},
  now = new Date(),
): Promise<ShopAds> {
  const config = (await getConfig()).shopAds;
  const reply = (ads: ShopAd[]): ShopAds =>
    shopAdsSchema.parse({ ads, label: config.label, every: config.gridEvery, seconds: config.seconds });
  if (!config.enabled) return reply([]);

  const rows = await liveAds(placement, now);
  if (rows.length === 0) return reply([]);

  if (placement === 'shop') return reply(await present(rows, config.perList));

  if (placement === 'browse') {
    if (!at.department && !at.category) return reply(await present(rows, config.perList));
    const departmentOf = await departmentOfShelf();
    const shelves = new Set<string>();
    const departments = new Set<string>();
    if (at.category) {
      shelves.add(at.category);
      const department = departmentOf.get(at.category);
      if (department) departments.add(department);
    }
    if (at.department) {
      departments.add(at.department);
      for (const [shelf, department] of departmentOf) if (department === at.department) shelves.add(shelf);
    }
    return reply(await present(rows.filter(row => fits(row, { departments, shelves })), config.perList));
  }

  // A search: the ads its words find, then the ones for anybody.
  const q = (at.q ?? '').trim();
  const ids = [...new Set(rows.map(row => row.itemId).filter((id): id is string => Boolean(id)))];
  const items = ids.length > 0 ? await shopItemsById(ids) : new Map<string, ShopItem>();
  const found = q ? rows.filter(row => matchesSearch(row.itemId ? items.get(row.itemId) ?? null : null, q)) : [];
  const general = rows.filter(row => aimedAtNothing(row) && !found.includes(row));
  return reply(await present([...found, ...general], config.perList));
}

/**
 * The ads for one product's page (RULES R21): those aimed at nothing or at
 * one of its places, never an ad for the product itself.
 */
export async function productPageAds(
  itemId: string,
  shelves: Set<string>,
  departments: Set<string>,
  now = new Date(),
): Promise<{ ads: ShopAd[]; label: string }> {
  const config = (await getConfig()).shopAds;
  if (!config.enabled) return { ads: [], label: config.label };
  const rows = (await liveAds('product', now)).filter(row => row.itemId !== itemId && fits(row, { departments, shelves, itemId }));
  return { ads: await present(rows, config.perList), label: config.label };
}

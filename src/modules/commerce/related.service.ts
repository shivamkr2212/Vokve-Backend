import { CONFIG_DEFAULTS, type AppConfig } from '../../config/defaults.js';
import { countLater } from '../../lib/counters.js';
import { getConfig } from '../../config/remote.js';
import {
  PRODUCT_PAGE_SECTION_IDS,
  PRODUCT_PAGE_TITLED_SECTIONS,
  productRelatedSchema,
  type ProductPageSection,
  type ProductRelated,
  type ShopBanner,
  type ShopItem,
} from '../../contracts/index.js';
import { Errors } from '../../lib/errors.js';
import { Memo } from '../../lib/memo.js';
import { normaliseSections, sectionTitle } from '../../lib/sections.js';
import { OrderModel, ShopBannerModel, ShopItemModel, ShopItemViewModel } from './models.js';
import { productPageAds } from './ads.service.js';
import { suggestShopItems } from './recommend.service.js';
import { BOUGHT_STATUSES, shopItemsById } from './service.js';
import { departmentOfShelf, placementsOf, type Placement } from './shelves.js';

/**
 * A product page below the item itself (RULES R21, D-128): the layout the
 * operator chose, the banners that apply to this product, and four shelves
 * — similar, bought with it, picked for this member, and what they looked
 * at lately.
 *
 * Rules, not a model, for the reason R19 gives: a shop this size has too
 * few baskets for a learned recommender to say anything but noise. Each
 * shelf is a rule a member could check for themselves ("same kind of
 * thing, close in price"; "people who bought this also bought"), and no
 * product appears on two of the three recommendation shelves.
 */

type Row = AppConfig['productPage']['sections'][number];

/** The parts switched on, in order, under their headings. */
export function productPageLayoutOf(config: AppConfig): ProductPageSection[] {
  const shipped = CONFIG_DEFAULTS.productPage.sections;
  return normaliseSections<Row>(config.productPage.sections, shipped, PRODUCT_PAGE_SECTION_IDS)
    .filter(row => row.enabled)
    .map(row => ({ id: row.id, title: sectionTitle(row, shipped, PRODUCT_PAGE_TITLED_SECTIONS) }));
}

/** Exported for the panel, which shows the operator the list the app draws. */
export function normaliseProductPageSections(stored: readonly Row[]): Row[] {
  return normaliseSections<Row>(stored, CONFIG_DEFAULTS.productPage.sections, PRODUCT_PAGE_SECTION_IDS);
}

type ItemFacts = {
  _id: string;
  category: string;
  subcategory?: string | null;
  alsoIn?: Placement[];
  price: number;
  tags?: string[];
  popularity?: number;
};

const FACTS = { category: 1, subcategory: 1, alsoIn: 1, price: 1, tags: 1, popularity: 1 } as const;

/** The places an item is listed, as `shelf` and `shelf › subcategory` keys. */
function placeKeys(row: ItemFacts): { shelves: Set<string>; subs: Set<string> } {
  const shelves = new Set<string>();
  const subs = new Set<string>();
  for (const place of placementsOf(row)) {
    shelves.add(place.category);
    if (place.subcategory) subs.add(`${place.category}\u0000${place.subcategory.toLowerCase()}`);
  }
  return { shelves, subs };
}

/**
 * The same kind of thing: listed on the same subcategory first, then the
 * same shelf, then the same department — and, within each, closest in
 * price, with a shared tag as the tie-break. Scored rather than filtered,
 * so a product alone on its subcategory still gets a shelf of neighbours.
 */
async function similarTo(item: ItemFacts, departments: ReadonlyMap<string, string | null>, limit: number): Promise<string[]> {
  const mine = placeKeys(item);
  const myDepartments = new Set([...mine.shelves].map(shelf => departments.get(shelf)).filter((d): d is string => Boolean(d)));
  const nearShelves = [...departments].filter(([, dept]) => dept && myDepartments.has(dept)).map(([shelf]) => shelf);
  const shelves = [...new Set([...mine.shelves, ...nearShelves])];

  const candidates = await ShopItemModel.find(
    { _id: { $ne: item._id }, active: true, $or: [{ category: { $in: shelves } }, { 'alsoIn.category': { $in: shelves } }] },
    FACTS,
  )
    .limit(400)
    .lean<ItemFacts[]>();

  const tags = new Set((item.tags ?? []).map(tag => tag.toLowerCase()));
  return candidates
    .map(row => {
      const theirs = placeKeys(row);
      let score = 0;
      if ([...theirs.subs].some(key => mine.subs.has(key))) score += 6;
      if ([...theirs.shelves].some(shelf => mine.shelves.has(shelf))) score += 3;
      if ([...theirs.shelves].some(shelf => myDepartments.has(departments.get(shelf) ?? ''))) score += 1;
      // Up to 2 for the same price, nothing past double or half of it.
      score += 2 * Math.max(0, 1 - Math.abs(row.price - item.price) / Math.max(item.price, 1));
      score += Math.min(2, (row.tags ?? []).filter(tag => tags.has(tag.toLowerCase())).length * 0.5);
      return { id: row._id, score, popularity: row.popularity ?? 0 };
    })
    .sort((a, b) => b.score - a.score || b.popularity - a.popularity)
    .slice(0, limit)
    .map(row => row.id);
}

/**
 * Bought in the same orders as this one, most often first; then, to fill
 * the shelf, the best sellers of the departments it is in. Never one of
 * `skip` — the similar shelf already shows those.
 */
async function boughtWith(item: ItemFacts, departments: ReadonlyMap<string, string | null>, skip: Set<string>, limit: number): Promise<string[]> {
  const together = await OrderModel.aggregate<{ _id: string; orders: number }>([
    { $match: { 'items.itemId': item._id, status: { $in: [...BOUGHT_STATUSES] } } },
    { $sort: { createdAt: -1 } },
    { $limit: 500 },
    { $unwind: '$items' },
    { $match: { 'items.itemId': { $ne: item._id } } },
    { $group: { _id: '$items.itemId', orders: { $sum: 1 } } },
    { $sort: { orders: -1, _id: 1 } },
    { $limit: 60 },
  ]);
  const out = together.map(row => row._id).filter(id => !skip.has(id));
  if (out.length >= limit) return out.slice(0, limit);

  const myDepartments = new Set(
    placementsOf(item)
      .map(place => departments.get(place.category))
      .filter((d): d is string => Boolean(d)),
  );
  const shelves = [...departments].filter(([, dept]) => dept && myDepartments.has(dept)).map(([shelf]) => shelf);
  const taken = new Set([...out, ...skip, item._id]);
  const popular = await ShopItemModel.find(
    {
      _id: { $nin: [...taken] },
      active: true,
      ...(shelves.length > 0 ? { $or: [{ category: { $in: shelves } }, { 'alsoIn.category': { $in: shelves } }] } : {}),
    },
    { _id: 1 },
  )
    .sort({ popularity: -1, sort: 1, _id: 1 })
    .limit(limit * 2)
    .lean<{ _id: string }[]>();
  return [...out, ...popular.map(row => row._id)].slice(0, limit);
}

/** Whether a banner is meant for this product: aimed at nothing in particular, or at one of its places. */
function bannerFits(
  banner: { departments?: string[]; categories?: string[]; items?: string[] },
  itemId: string,
  shelves: Set<string>,
  inDepartments: Set<string>,
): boolean {
  const departments = banner.departments ?? [];
  const categories = banner.categories ?? [];
  const items = banner.items ?? [];
  if (departments.length === 0 && categories.length === 0 && items.length === 0) return true;
  return (
    items.includes(itemId) || categories.some(slug => shelves.has(slug)) || departments.some(slug => inDepartments.has(slug))
  );
}

type BannerRow = {
  _id: string;
  kind: 'offer' | 'promotion';
  imageUrl?: string | null;
  title?: string | null;
  subtitle?: string | null;
  ctaLabel?: string | null;
  couponCode?: string | null;
  link?: string | null;
  tone?: ShopBanner['tone'];
  departments?: string[];
  categories?: string[];
  items?: string[];
  startsAt?: Date | null;
  endsAt?: Date | null;
};

/** Whether a banner's dates take in `now`: started (or never set to), not yet ended. */
const showingAt = (row: BannerRow, now: Date): boolean =>
  (!row.startsAt || row.startsAt <= now) && (!row.endsAt || row.endsAt > now);

const toBanner = (row: BannerRow): ShopBanner => ({
  id: row._id,
  kind: row.kind,
  imageUrl: row.imageUrl ?? null,
  title: row.title ?? null,
  subtitle: row.subtitle ?? null,
  ctaLabel: row.ctaLabel ?? null,
  couponCode: row.couponCode ?? null,
  link: row.link ?? null,
  tone: row.tone ?? 'brand',
});

/** The most banners one row turns through. */
const BANNERS_PER_ROW = 8;

/**
 * What a product's page shows every member alike (D-143): the product, its
 * similar and bought-with shelves as they are now, and where it is listed.
 * A sale sends everyone to the same few pages, and this was most of each
 * page's reads.
 */
type SharedShelves = {
  item: ItemFacts;
  similar: string[];
  moreForYou: string[];
  loaded: ReadonlyMap<string, ShopItem>;
  shelves: Set<string>;
  inDepartments: Set<string>;
};

/**
 * Kept 15 seconds, like the product itself (RULES R28), and dropped by any
 * write on the panel. A missing product is not kept: the throw goes out.
 */
const sharedShelves = new Memo<SharedShelves>('product-shelves', 15_000, 1000);

/**
 * The offer and promotion banners not yet over, read once a window for all
 * products; which of them are showing is decided per request, against the
 * clock, so one that ends or starts inside the window does so on time.
 */
const pageBanners = new Memo<BannerRow[]>('product-page-banners', 15_000, 1);

async function readSharedShelves(itemId: string, wantsShelves: boolean, wantsMore: boolean, limit: number): Promise<SharedShelves> {
  const item = await ShopItemModel.findOne({ _id: itemId, active: true }, FACTS).lean<ItemFacts | null>();
  if (!item) throw Errors.notFound('That item');
  const departments = await departmentOfShelf();
  const shelves = new Set(placementsOf(item).map(place => place.category));
  const inDepartments = new Set([...shelves].map(shelf => departments.get(shelf)).filter((d): d is string => Boolean(d)));
  const similar = wantsShelves ? await similarTo(item, departments, limit) : [];
  // No product on two of the three recommendation shelves: similar first,
  // then bought-with, then picked-for-you, each skipping what came before.
  const moreForYou = wantsMore ? await boughtWith(item, departments, new Set(similar), limit) : [];
  const loaded = await shopItemsById([...similar, ...moreForYou]);
  return { item, similar, moreForYou, loaded, shelves, inDepartments };
}

/**
 * Everything a product page draws under the item, for one member — and
 * the open itself, noted for their "Recently viewed" and the panel's view
 * counts.
 */
export async function relatedFor(itemId: string, userId: string, now = new Date()): Promise<ProductRelated> {
  const config = await getConfig();
  const page = config.productPage;
  const sections = productPageLayoutOf(config);
  const on = new Set(sections.map(section => section.id));
  const limit = page.shelfLimit;
  const wantsShelves = on.has('similar') || on.has('moreForYou') || on.has('recommended');
  const wantsMore = on.has('moreForYou');
  const since = new Date(now.getTime() - page.recentlyViewedDays * 24 * 3600 * 1000);

  // The product first: one that is not there is a 404 before anything of
  // the member's is read or written.
  const shared = await sharedShelves.get(`${itemId}|${wantsShelves ? 1 : 0}|${wantsMore ? 1 : 0}|${limit}`, () =>
    readSharedShelves(itemId, wantsShelves, wantsMore, limit),
  );
  const { similar, moreForYou, shelves, inDepartments } = shared;

  const [banners, suggestions, viewed] = await Promise.all([
    on.has('offers') || on.has('promotions')
      ? pageBanners.get('all', () =>
          ShopBannerModel.find({
            enabled: true,
            kind: { $in: ['offer', 'promotion'] },
            $or: [{ endsAt: null }, { endsAt: { $gt: now } }],
          })
            .sort({ priority: -1, createdAt: -1 })
            .lean<BannerRow[]>()
            .exec(),
        )
      : Promise.resolve([] as BannerRow[]),
    on.has('recommended') ? suggestShopItems(userId) : Promise.resolve({ data: [] }),
    on.has('recentlyViewed')
      ? ShopItemViewModel.find({ userId, itemId: { $ne: itemId }, viewedAt: { $gte: since } }, { itemId: 1 })
          .sort({ viewedAt: -1 })
          .limit(limit * 2)
          .lean<{ itemId: string }[]>()
      : Promise.resolve([]),
  ]);

  const shown = new Set([itemId, ...similar, ...moreForYou]);
  const recommended = suggestions.data
    .map(entry => entry.itemId)
    .filter(id => !shown.has(id))
    .slice(0, limit);
  const recent = viewed.map(row => row.itemId);

  // Only this member's products are read here; the shared shelves came loaded.
  const theirs = [...new Set([...recommended, ...recent])].filter(id => !shared.loaded.has(id));
  const [mine, sponsored] = await Promise.all([
    theirs.length > 0 ? shopItemsById(theirs) : Promise.resolve(new Map<string, ShopItem>()),
    on.has('ads') ? productPageAds(itemId, shelves, inDepartments, now) : Promise.resolve(null),
    // The open itself, for "Recently viewed" and the panel's view counts —
    // read above before this write, so the item is never in its own list.
    ShopItemViewModel.updateOne(
      { _id: `${userId}:${itemId}` },
      { $set: { userId, itemId, viewedAt: now }, $inc: { views: 1 } },
      { upsert: true },
    ),
  ]);
  const items = (ids: string[], max = limit): ShopItem[] =>
    ids
      .map(id => shared.loaded.get(id) ?? mine.get(id))
      .filter((entry): entry is ShopItem => Boolean(entry))
      .slice(0, max);

  const fitting = banners.filter(row => showingAt(row, now) && bannerFits(row, itemId, shelves, inDepartments));
  const offers = on.has('offers') ? fitting.filter(row => row.kind === 'offer').slice(0, BANNERS_PER_ROW) : [];
  const promotions = on.has('promotions') ? fitting.filter(row => row.kind === 'promotion').slice(0, BANNERS_PER_ROW) : [];
  // Counted, and written with the next batch (D-143): the sale's banner is
  // on every product page, so a write each was every member at once on one
  // banner's row.
  for (const row of [...offers, ...promotions]) countLater(ShopBannerModel, row._id, 'counters.shown');

  return productRelatedSchema.parse({
    sections,
    bannerSeconds: page.bannerSeconds,
    offers: offers.map(toBanner),
    promotions: promotions.map(toBanner),
    similar: on.has('similar') ? items(similar) : [],
    moreForYou: items(moreForYou),
    recommended: items(recommended),
    recentlyViewed: items(recent),
    questionsShown: page.questionsShown,
    reviewsShown: page.reviewsShown,
    ads: sponsored?.ads ?? [],
    adLabel: sponsored?.label ?? config.shopAds.label,
  });
}

/** A member tapped a banner. Counted, never refused — a banner taken down since is simply not counted. */
export async function tapBanner(bannerId: string): Promise<void> {
  countLater(ShopBannerModel, bannerId, 'counters.taps');
}

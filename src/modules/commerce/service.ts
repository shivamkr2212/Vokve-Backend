import { z } from 'zod';
import { env } from '../../config/env.js';
import { getConfig } from '../../config/remote.js';
import { withTransaction } from '../../db/mongo.js';
import { getKV } from '../../db/redis.js';
import { spendStepUpToken } from '../identity/stepUp.js';
import { toCoins, toMilli } from '../../lib/coins.js';
import { localDayOf } from '../../lib/dates.js';
import { ApiError, Errors } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { logger } from '../../lib/logger.js';
import { countLater } from '../../lib/counters.js';
import { Memo } from '../../lib/memo.js';
import { IMAGE_TYPES, sniffImage } from '../../lib/storage.js';
import {
  capturedPayments, createGatewayOrder, itemModeInForce, knownMethods, methodsForOrder, moneyPaymentsAccepted, offeredMethods, paymentKeyId, paymentProvider,
  shopModeInForce, spendsCoins, verifyPaymentProof,
  type PaymentMethod, type PaymentProof,
} from '../../lib/payments.js';
import { isWhatsAppUsable, sendWhatsApp } from '../../lib/whatsapp.js';
import { assertNoRudeWords } from '../../lib/wordFilter.js';
import {
  addressSchema,
  cartSchema,
  checkoutResultSchema,
  deliveryPreferencesSchema,
  orderSchema,
  productDeliverySchema,
  quoteSchema,
  reorderResultSchema,
  reviewPageSchema,
  reviewReportReasonSchema,
  reviewSchema,
  shopCategorySummarySchema,
  shopConfigSchema,
  shopDepartmentSummarySchema,
  shopItemSchema,
  type Address,
  type AppliedCoupon,
  type Cart,
  type CheckoutResult,
  type DeliveryPreferences,
  type Order,
  type OrderFilter,
  type OrderTimelineEntry,
  type PaymentMode,
  type ProductDelivery,
  type ReorderResult,
  type TrackingChannel,
  type OrderStatus,
  type PurchaseLine,
  type Quote,
  type Review,
  type ReviewPage,
  type ShopCategory,
  type ShopCategorySummary,
  type ShopDepartmentSummary,
  type ShopConfig,
  type ShopItem,
  type ShopSort,
} from '../../contracts/index.js';
import { MediaModel } from '../account/models.js';
import { CoinBalanceModel, CoinLedgerModel } from '../economy/models.js';
import { UserModel } from '../identity/models.js';
import { checkRedemption } from '../integrity/economic.service.js';
import { notify } from '../notifications/service.js';
import { AuditLogModel } from '../platform/models.js';
import {
  AddressModel, CartModel, CouponModel, CouponUsageModel, DeliveryPreferencesModel, OrderModel, OrderNumberDayModel, ReviewModel, ShopInventoryModel,
  ShopItemModel, WishlistModel,
} from './models.js';
import { announceOrderSoon, newsDue } from './orderNews.service.js';
import { attemptRefund, queueRefund, type RefundOutcome } from './refunds.service.js';
import { departmentOfShelf, ensureShelves, listDepartmentRows, listedOn, placementsOf } from './shelves.js';
import { blockedIdsOf } from '../account/blocks.service.js';

// ─── Config ────────────────────────────────────────────────────────────────

type CommerceConfig = Awaited<ReturnType<typeof getConfig>>['commerce'] & {
  stepUpThreshold: number;
  /** ⚙ `support.company` — the seller where neither the product nor ⚙ `commerce.sellerName` names one (D-130). */
  companyName: string;
};

async function commerceConfig(): Promise<CommerceConfig> {
  const config = await getConfig();
  const { commerce } = config;
  // No gateway, no money (D-109): the shop and every item in it sell for
  // coins alone, and coins are the one way the payment page offers.
  const coinsOnly = !moneyPaymentsAccepted();
  return {
    ...commerce,
    paymentMode: shopModeInForce(commerce.paymentMode),
    paymentMethods: coinsOnly ? ['coins'] : commerce.paymentMethods,
    stepUpThreshold: config.coins.stepUpThreshold,
    companyName: config.support.company,
  };
}

/**
 * The share of the goods coins must and may cover, as the mode means it:
 * all of it in a coins-only shop, none in a money-only one, and the two
 * ⚙ shares in a mixed one.
 */
function sharesOf(cfg: CommerceConfig): { min: number; max: number } {
  if (cfg.paymentMode === 'coins') return { min: 1, max: 1 };
  if (cfg.paymentMode === 'money') return { min: 0, max: 0 };
  return { min: cfg.coinShareMin, max: cfg.coinShareMax };
}

/** The till's rules, for the app (RULES R11–R13, R16). The shares are the ones the mode puts in force. */
export async function shopConfig(): Promise<ShopConfig> {
  const cfg = await commerceConfig();
  const shares = sharesOf(cfg);
  return shopConfigSchema.parse({
    currency: cfg.currency,
    coinValuePaise: cfg.coinValuePaise,
    paymentMode: cfg.paymentMode,
    coinShareMin: shares.min,
    coinShareMax: shares.max,
    shippingFeePaise: cfg.shippingFeePaise,
    freeShippingAbovePaise: cfg.freeShippingAbovePaise,
    maxQuantityPerLine: cfg.maxQuantityPerLine,
    paymentProvider: paymentProvider(),
    paymentKeyId: paymentKeyId(),
    paymentMethods: offeredMethods(cfg.paymentMode, cfg.paymentMethods),
    stepUpThreshold: cfg.stepUpThreshold,
    deliveryEstimate: cfg.deliveryEstimate,
    returnPolicy: cfg.returnPolicy,
    couponsEnabled: cfg.couponsEnabled,
    deliveryNotice: cfg.deliveryNotice,
    offersWhatsAppUpdates: offersWhatsApp(cfg),
  });
}

/** WhatsApp updates are offered when the owner allows them and the channel can deliver them (RULES R17). */
function offersWhatsApp(cfg: CommerceConfig): boolean {
  return cfg.whatsappUpdates && isWhatsAppUsable();
}

/**
 * `paise` in whole coins, rounded up: what a thing costs when coins pay
 * all of it. Up, because a coins-only order has no money to make up a
 * shortfall.
 */
function coinsFor(paise: number, cfg: CommerceConfig): number {
  return Math.ceil(paise / cfg.coinValuePaise);
}

/**
 * How one item may be bought (RULES R11): its own setting where it has
 * one, the shop's ⚙ `commerce.paymentMode` where it has none. An item's
 * own mode wins, so a coins-only reward can sit on the same shelf as a
 * money-only one and a shop-wide mode is only the default. With no gateway
 * every item is coins-only, whatever it was set to (D-109).
 */
function modeOf(item: { paymentMode?: string | null }, cfg: CommerceConfig): PaymentMode {
  return itemModeInForce(item.paymentMode, cfg.paymentMode);
}

/** The shares a mode puts in force for one line's worth of goods. */
function sharesForMode(mode: PaymentMode, cfg: CommerceConfig): { min: number; max: number } {
  if (mode === 'coins') return { min: 1, max: 1 };
  if (mode === 'money') return { min: 0, max: 0 };
  return { min: cfg.coinShareMin, max: cfg.coinShareMax };
}

/**
 * What one unit of an item costs when coins pay all of it.
 *
 * The item's own figure where an operator set one — a reward meant to cost
 * a round 2,000 coins — and the price in coins otherwise. Every coins-only
 * sum below goes through here rather than through `coinsFor(price)`, which
 * is what makes the figure on the card the figure the till charges.
 */
function coinPriceOf(item: { price: number; coinPrice?: number | null }, cfg: CommerceConfig): number {
  return item.coinPrice ?? coinsFor(item.price, cfg);
}

/**
 * The most coins that may go towards `paise` worth of goods bought this
 * way. `whenAll` is what those goods cost in coins where coins pay all of
 * them — the item's own coin price, which only a coins-only line has.
 */
function coinsCapFor(paise: number, mode: PaymentMode, cfg: CommerceConfig, whenAll?: number): number {
  if (mode === 'coins') return whenAll ?? coinsFor(paise, cfg);
  if (mode === 'money') return 0;
  return Math.floor((paise * sharesForMode(mode, cfg).max) / cfg.coinValuePaise);
}

/**
 * The least coins `paise` worth of goods must take this way. Rounded down
 * like the cap, so a fixed split (floor = cap) is one figure.
 */
function coinsFloorFor(paise: number, mode: PaymentMode, cfg: CommerceConfig, whenAll?: number): number {
  if (mode === 'coins') return whenAll ?? coinsFor(paise, cfg);
  if (mode === 'money') return 0;
  return Math.min(coinsCapFor(paise, mode, cfg), Math.floor((paise * sharesForMode(mode, cfg).min) / cfg.coinValuePaise));
}

/**
 * What saving up for one unit of an item means in coins (RULES R20): the
 * coins the till takes for it ordered on its own, at the most coins it
 * allows. A coins-only item takes its coin price and the delivery in coins;
 * a part-coins item its coin share of the goods; a money-only item none.
 *
 * This is `buildQuote` for one line with no coupon and an unlimited wallet,
 * worked out directly so that a shelf of a hundred items is not quoted a
 * hundred times. The commerce tests hold the two to the same figure in
 * every mode, so the bar a member watches fill and the till that takes the
 * coins cannot drift apart.
 */
function coinGoalFor(price: number, mode: PaymentMode, coinPrice: number, cfg: CommerceConfig): number {
  if (mode === 'money') return 0;
  const shipping = cfg.freeShippingAbovePaise !== null && price >= cfg.freeShippingAbovePaise ? 0 : cfg.shippingFeePaise;
  if (mode === 'coins') return coinPrice + coinsFor(shipping, cfg);
  return Math.min(coinsCapFor(price, mode, cfg, coinPrice), Math.ceil((price + shipping) / cfg.coinValuePaise));
}

/**
 * Splits `amount` across `weights` in proportion, the last part carrying
 * whatever the rounding left over, so the parts always add back up to the
 * whole. This is how a coupon reaches each line: a line's share of the
 * saving is its share of the bill, and the coins it then takes follow.
 */
function apportion(amount: number, weights: number[]): number[] {
  const total = weights.reduce((sum, w) => sum + w, 0);
  if (total <= 0 || amount <= 0) return weights.map(() => 0);
  const parts = weights.map(w => Math.floor((amount * w) / total));
  const given = parts.reduce((sum, part) => sum + part, 0);
  if (parts.length > 0) parts[parts.length - 1] += amount - given;
  return parts;
}

/**
 * Hands `amount` coins out across the lines, each between its own floor and
 * its own cap (RULES R11): every line takes its floor first, what is left
 * is shared in proportion to the room each has above it, and a last walk
 * settles the coin or two that rounding and the caps leave unplaced — so
 * the parts always add back up to what the member is spending.
 *
 * This is what lets an order say what each product cost in coins rather
 * than only what the basket cost altogether.
 */
function spreadCoins(amount: number, floors: number[], caps: number[]): number[] {
  const given = floors.map((floor, index) => Math.min(floor, caps[index]));
  const sum = (parts: number[]) => parts.reduce((total, part) => total + part, 0);
  const left = amount - sum(given);
  if (left > 0) {
    const headroom = caps.map((cap, index) => Math.max(0, cap - given[index]));
    const extra = apportion(Math.min(left, sum(headroom)), headroom);
    extra.forEach((part, index) => { given[index] = Math.min(caps[index], given[index] + part); });
  }
  let residue = amount - sum(given);
  for (let index = 0; index < given.length && residue !== 0; index += 1) {
    const room = residue > 0 ? caps[index] - given[index] : given[index];
    const step = Math.min(Math.abs(residue), Math.max(0, room));
    given[index] += residue > 0 ? step : -step;
    residue += residue > 0 ? -step : step;
  }
  return given;
}

/**
 * What is left to pay in money on each line's goods, once its coins are
 * counted. A coins-only line rounds its coins up, so they can be worth a
 * few paise more than the goods; that overspill comes off what the other
 * lines owe rather than being lost, so the lines still add up to the money
 * the till actually charges for the goods.
 */
function settleMoney(goods: number[], coinsValue: number[]): number[] {
  const settled = goods.map((amount, index) => Math.max(0, amount - coinsValue[index]));
  let over = goods.reduce((sum, amount, index) => sum + Math.max(0, coinsValue[index] - amount), 0);
  for (let index = 0; index < settled.length && over > 0; index += 1) {
    const take = Math.min(settled[index], over);
    settled[index] -= take;
    over -= take;
  }
  return settled;
}

// ─── Catalogue ─────────────────────────────────────────────────────────────

type ItemRow = {
  _id: string; title: string; description: string; price: number; mrp: number | null; category: string; emoji: string; badge: string | null;
  isDeal: boolean; featured: boolean; subcategory: string | null; tags: string[]; sizes: string[]; popularity: number; listedAt: Date; sort: number;
  /** The other shelves it is listed on (D-127). */
  alsoIn?: { category: string; subcategory?: string | null }[];
  /** What coins alone buy it for, where an operator set that; null is the price in coins. */
  coinPrice?: number | null;
  /** `coins` / `money` / `mixed`, or null to follow the shop (RULES R11). */
  paymentMode?: string | null;
  ratingAverage?: number; ratingCount?: number;
  colors?: { name: string; hex: string }[]; images?: string[]; imageUrl?: string | null; ribbon?: string | null;
  highlights?: { icon: string; label: string; value: string }[]; features?: { icon: string; title: string; caption?: string }[];
  specs?: { icon: string; label: string; value: string }[];
  /** The promises around it (D-130). */
  handlingDays?: number | null;
  sellerName?: string | null;
  returnDays?: number | null;
  warranty?: { summary?: string | null; details?: string | null } | null;
  manufacturerInfo?: Partial<Record<ManufacturerField, string | null>> | null;
};

/** The facts under "Manufacturer info" (D-130), in the order the page lists them. */
export const MANUFACTURER_FIELDS = ['manufacturer', 'packer', 'importer', 'countryOfOrigin', 'genericName', 'netQuantity'] as const;
type ManufacturerField = (typeof MANUFACTURER_FIELDS)[number];

/** Who sells it (D-130): the product's own seller, the shop's, or the company's name. */
function sellerOf(row: Pick<ItemRow, 'sellerName'>, cfg: CommerceConfig): string | null {
  return row.sellerName?.trim() || cfg.sellerName?.trim() || cfg.companyName.trim() || null;
}

/** Days after delivery it may be sent back: its own figure, or the shop's. 0 is "No return". */
function returnDaysOf(row: Pick<ItemRow, 'returnDays'>, cfg: CommerceConfig): number {
  return row.returnDays ?? Math.max(0, cfg.returnWindowDays);
}

function warrantyOf(row: Pick<ItemRow, 'warranty'>): ShopItem['warranty'] {
  const summary = row.warranty?.summary?.trim();
  return summary ? { summary, details: row.warranty?.details?.trim() || null } : null;
}

function manufacturerInfoOf(row: Pick<ItemRow, 'manufacturerInfo'>): ShopItem['manufacturerInfo'] {
  const info = row.manufacturerInfo;
  if (!info) return null;
  const out = Object.fromEntries(MANUFACTURER_FIELDS.map(field => [field, info[field]?.trim() || null])) as Record<ManufacturerField, string | null>;
  return Object.values(out).some(Boolean) ? out : null;
}

/**
 * The list price in coins (D-130), at the rate the coin price was worked
 * out at — so "₹1,199" struck beside "3,196 coins" never compares two
 * different things. Null with no discount.
 */
function mrpCoinsOf(row: Pick<ItemRow, 'price' | 'mrp'>, coinPrice: number): number | null {
  if (row.mrp == null || row.mrp <= row.price || coinPrice <= 0) return null;
  return Math.round((coinPrice * row.mrp) / row.price);
}

/**
 * The departments an item is found in (D-127): its own shelf's first, then
 * those of the other shelves it is listed on, each once.
 */
function departmentsOf(row: ItemRow, places: ReadonlyMap<string, string | null>): string[] {
  const out: string[] = [];
  for (const place of placementsOf(row)) {
    const department = places.get(place.category);
    if (department && !out.includes(department)) out.push(department);
  }
  return out;
}

function toItem(row: ItemRow, onHand: number, cfg: CommerceConfig, places: ReadonlyMap<string, string | null>): ShopItem {
  const mode = modeOf(row, cfg);
  const coinPrice = coinPriceOf(row, cfg);
  return shopItemSchema.parse({
    id: row._id, title: row.title, description: row.description, price: row.price, mrp: row.mrp ?? null, currency: cfg.currency,
    coinsMax: coinsCapFor(row.price, mode, cfg, coinPrice), coinsMin: coinsFloorFor(row.price, mode, cfg, coinPrice),
    coinPrice, coinGoal: coinGoalFor(row.price, mode, coinPrice, cfg),
    paymentMode: mode, category: row.category,
    emoji: row.emoji, badge: row.badge, isDeal: row.isDeal, inStock: onHand > 0,
    featured: row.featured, subcategory: row.subcategory, departments: departmentsOf(row, places), tags: row.tags ?? [], sizes: row.sizes ?? [],
    rating: { average: row.ratingAverage ?? 0, count: row.ratingCount ?? 0 },
    images: row.images?.length ? row.images : row.imageUrl ? [row.imageUrl] : [],
    ribbon: row.ribbon ?? null, colors: row.colors ?? [],
    highlights: row.highlights ?? [], features: row.features ?? [], specs: row.specs ?? [],
    mrpCoins: mrpCoinsOf(row, coinPrice), returnDays: returnDaysOf(row, cfg), seller: sellerOf(row, cfg),
    warranty: warrantyOf(row), manufacturerInfo: manufacturerInfoOf(row),
  });
}

export interface CatalogueQuery {
  /** Everything listed on any shelf under this department (D-127). */
  department?: string;
  /** Listed on this shelf — as its own place or one of its others. */
  category?: ShopCategory;
  subcategory?: string;
  deals?: boolean;
  featured?: boolean;
  /** Free text over title, description, tags and subcategory. */
  q?: string;
  sort?: ShopSort;
  /** Only what can be bought right now. */
  inStock?: boolean;
  /** Paise, inclusive. */
  minPrice?: number;
  maxPrice?: number;
  /** Items rated at least this (1–5); an unrated item never passes. */
  minRating?: number;
  cursor?: string;
  limit?: number;
}

/** The catalogue is small and ordered server-side, so the cursor is simply where the last page ended. */
function offsetOf(cursor: string | undefined): number {
  if (!cursor) return 0;
  const n = Number(Buffer.from(cursor, 'base64url').toString('utf8').replace(/^offset:/, ''));
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}
function cursorFor(offset: number): string {
  return Buffer.from(`offset:${offset}`, 'utf8').toString('base64url');
}

const SORTS: Record<ShopSort, Record<string, 1 | -1>> = {
  popular: { popularity: -1, sort: 1, _id: 1 },
  price_asc: { price: 1, sort: 1, _id: 1 },
  price_desc: { price: -1, sort: 1, _id: 1 },
  newest: { listedAt: -1, sort: 1, _id: 1 },
  rating: { ratingAverage: -1, ratingCount: -1, popularity: -1, _id: 1 },
};

/** The words a search matches on, case-folded; a typed "sho" finds "Shorts" because a prefix is a match. */
function searchFilter(q: string): Record<string, unknown> | null {
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  if (words.length === 0) return null;
  // Every word has to land somewhere on the item, in any field.
  return {
    $and: words.map(word => {
      const re = new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      return { $or: [{ title: re }, { description: re }, { tags: re }, { subcategory: re }, { 'alsoIn.subcategory': re }] };
    }),
  };
}

/**
 * The catalogue, filtered, searched, sorted and paged. `inStock` is the
 * inventory's `onHand > 0` (RULES R8), joined here rather than denormalised:
 * stock is the one thing about an item that changes by the minute.
 *
 * The database does the narrowing, the ordering and the paging, and only
 * the page's items and their stock come back (D-143). It used to read every
 * item that matched and the whole inventory, then cut the page out in
 * memory — a read that grew with the catalogue on every scroll of every
 * member. The in-stock filter is the items whose inventory row holds a unit,
 * asked for by id; the order, the page and `total` are what they were.
 */
export async function listItems(query: CatalogueQuery = {}): Promise<{ data: ShopItem[]; nextCursor: string | null; total: number }> {
  const filter: Record<string, unknown> = { active: true };
  const places = await departmentOfShelf();
  // Where it is listed, not only where it is filed (D-127): a tee on Men ›
  // Clothing that is also listed under Sports › Running is on both pages.
  // Each narrowing is its own clause of an `$and`, because each is an `$or`
  // and two of them on one object would overwrite each other.
  const where: Record<string, unknown>[] = [];
  if (query.category) {
    where.push(listedOn(query.category, query.subcategory ?? null));
  } else if (query.subcategory) {
    where.push({ $or: [{ subcategory: query.subcategory }, { 'alsoIn.subcategory': query.subcategory }] });
  }
  if (query.department) {
    const shelves = [...places.entries()].filter(([, department]) => department === query.department).map(([slug]) => slug);
    where.push(listedOn(shelves));
  }
  if (query.deals) filter.isDeal = true;
  if (query.featured) filter.featured = true;
  if (query.minPrice !== undefined || query.maxPrice !== undefined) {
    filter.price = {
      ...(query.minPrice !== undefined ? { $gte: query.minPrice } : {}),
      ...(query.maxPrice !== undefined ? { $lte: query.maxPrice } : {}),
    };
  }
  if (query.minRating !== undefined) filter.ratingAverage = { $gte: query.minRating };
  const search = query.q ? searchFilter(query.q) : null;
  if (search) where.push(...(search.$and as Record<string, unknown>[]));
  if (where.length > 0) filter.$and = where;

  if (query.inStock) {
    const stocked = await ShopInventoryModel.find({ onHand: { $gt: 0 } }, { _id: 1 }).lean();
    filter._id = { $in: stocked.map(row => row._id) };
  }

  const limit = Math.min(100, Math.max(1, query.limit ?? 20));
  const offset = offsetOf(query.cursor);
  const [cfg, rows, total] = await Promise.all([
    commerceConfig(),
    ShopItemModel.find(filter).sort(SORTS[query.sort ?? 'popular']).skip(offset).limit(limit).lean(),
    ShopItemModel.countDocuments(filter),
  ]);
  const stock = rows.length > 0
    ? await ShopInventoryModel.find({ _id: { $in: rows.map(row => row._id) } }, { onHand: 1 }).lean()
    : [];
  const onHand = new Map(stock.map(s => [s._id, s.onHand]));
  const page = rows.map(row => toItem(row as unknown as ItemRow, onHand.get(row._id) ?? 0, cfg, places));
  const end = offset + page.length;
  return { data: page, nextCursor: end < total ? cursorFor(end) : null, total };
}

// ─── What the app reads, kept a few seconds (D-143) ───────────────────────
//
// The same answer for every member, so one process reads each once per
// window however many phones ask. Members only: the panel reads the
// functions above directly and always sees the database as it is. Up to a
// window old — a unit sold a moment ago can still read as in stock; the
// checkout's own transaction is what decides (RULES R2, R8).

const catalogueCache = new Memo<Awaited<ReturnType<typeof listItems>>>('shop-items', 15_000, 300, { shared: true });
const treeCache = new Memo<Awaited<ReturnType<typeof shopTree>>>('shop-tree', 30_000, 1, { shared: true });
const itemCache = new Memo<ShopItem>('shop-item', 15_000, 2_000, { shared: true });

/** A page of the catalogue, as `GET /shop/items` serves it. */
export function catalogueForApp(query: CatalogueQuery): Promise<Awaited<ReturnType<typeof listItems>>> {
  const key = JSON.stringify([
    query.department ?? null, query.category ?? null, query.subcategory ?? null, Boolean(query.deals), Boolean(query.featured),
    Boolean(query.inStock), query.q ? query.q.trim().toLowerCase().replace(/\s+/g, ' ') : null, query.sort ?? 'popular',
    query.minPrice ?? null, query.maxPrice ?? null, query.minRating ?? null, offsetOf(query.cursor), query.limit ?? 20,
  ]);
  return catalogueCache.get(key, () => listItems(query));
}

/** The shelves and departments, as `GET /shop/categories` serves them. */
export function shopTreeForApp(): ReturnType<typeof shopTree> {
  return treeCache.get('all', () => shopTree());
}

/** One product, as `GET /shop/items/:id` serves it. A product not found is not kept. */
export function itemForApp(id: string): Promise<ShopItem> {
  return itemCache.get(id, () => getItem(id));
}

/**
 * What each shelf holds, for the home tiles and a category page's chips —
 * and the departments the shelves hang under, so one read draws the tree.
 *
 * The shelves are rows an operator writes, so this carries each one's label
 * and icon as well as its counts: the app draws a shelf it has never heard
 * of rather than needing a release to learn its name. A retired shelf is
 * left out altogether — it is off the app, not merely empty.
 *
 * Counts are of where an item is *listed* (D-127), so a tee filed on Men ›
 * Clothing and also listed under Sports › Running is one on each shelf —
 * the page the tile opens shows exactly that many. A department counts
 * each item once however many of its shelves list it, and a department
 * with nothing under it is left out: a tab that opens on an empty page is
 * a tab that should not be there yet.
 */
export async function shopTree(): Promise<{ categories: ShopCategorySummary[]; departments: ShopDepartmentSummary[] }> {
  const [shelves, departments, rows, stock] = await Promise.all([
    ensureShelves(),
    listDepartmentRows(),
    ShopItemModel.find({ active: true }, { category: 1, subcategory: 1, alsoIn: 1, sort: 1 }).sort({ sort: 1 }).lean(),
    ShopInventoryModel.find({}, { onHand: 1 }).lean(),
  ]);
  const onHand = new Map(stock.map(s => [s._id, s.onHand]));
  const live = new Map(departments.filter(row => row.active).map(row => [row._id, row]));
  const listed = rows.map(row => ({ id: row._id, places: placementsOf(row) }));

  const categories = shelves
    .filter(shelf => shelf.active)
    .map(shelf => {
      const mine = listed.filter(row => row.places.some(place => place.category === shelf._id));
      // The shelf's own order, and only the names it still lists: a
      // subcategory an operator deleted is off the chips even while an
      // item somewhere is being tidied up.
      const subcategories = shelf.subcategories
        .filter(sub => sub.active)
        .map(sub => ({
          name: sub.name,
          count: mine.filter(row => row.places.some(place => place.category === shelf._id && place.subcategory === sub.name)).length,
        }))
        .filter(sub => sub.count > 0);
      return shopCategorySummarySchema.parse({
        category: shelf._id,
        label: shelf.name,
        icon: shelf.icon,
        sort: shelf.sort,
        // A shelf under a retired department reads as unplaced, so it is
        // still somewhere a member can reach.
        department: shelf.department && live.has(shelf.department) ? shelf.department : null,
        imageUrl: shelf.imageUrl,
        count: mine.length,
        inStock: mine.filter(row => (onHand.get(row.id) ?? 0) > 0).length,
        subcategories,
      });
    });

  const tree = [...live.values()]
    .map(department => {
      const under = categories.filter(shelf => shelf.department === department._id);
      const slugs = new Set(under.map(shelf => shelf.category));
      const count = listed.filter(row => row.places.some(place => slugs.has(place.category))).length;
      return shopDepartmentSummarySchema.parse({
        department: department._id,
        label: department.name,
        icon: department.icon,
        imageUrl: department.imageUrl,
        sort: department.sort,
        count,
        categories: under.filter(shelf => shelf.count > 0).map(shelf => shelf.category),
      });
    })
    .filter(department => department.count > 0);

  return { categories, departments: tree };
}

/** The shelves alone, for a caller that has no use for the departments. */
export async function listCategories(): Promise<ShopCategorySummary[]> {
  return (await shopTree()).categories;
}

export async function getItem(id: string): Promise<ShopItem> {
  const [cfg, row, stock] = await Promise.all([
    commerceConfig(), ShopItemModel.findOne({ _id: id, active: true }).lean(), ShopInventoryModel.findById(id).lean(),
  ]);
  if (!row) throw Errors.notFound('That item');
  return toItem(row as unknown as ItemRow, stock?.onHand ?? 0, cfg, await departmentOfShelf());
}

/** Several items at once, with stock, in the order asked for; missing ids are skipped. */
async function loadItems(ids: string[], cfg: CommerceConfig): Promise<Map<string, { item: ShopItem; onHand: number; row: ItemRow }>> {
  const unique = [...new Set(ids)];
  const [rows, stock, places] = await Promise.all([
    ShopItemModel.find({ _id: { $in: unique }, active: true }).lean(),
    ShopInventoryModel.find({ _id: { $in: unique } }, { onHand: 1 }).lean(),
    departmentOfShelf(),
  ]);
  const onHand = new Map(stock.map(s => [s._id, s.onHand]));
  const out = new Map<string, { item: ShopItem; onHand: number; row: ItemRow }>();
  for (const row of rows) {
    const units = onHand.get(row._id) ?? 0;
    out.set(row._id, { item: toItem(row as unknown as ItemRow, units, cfg, places), onHand: units, row: row as unknown as ItemRow });
  }
  return out;
}

// ─── Addresses ─────────────────────────────────────────────────────────────

export const addressBody = addressSchema.omit({ id: true }).strict();
export type AddressBody = z.infer<typeof addressBody>;

type AddressRow = { _id: string; label: string; name: string; phone: string; line1: string; line2: string; city: string; state: string; postalCode: string; country: string; isDefault: boolean };

function toAddress(row: AddressRow): Address {
  return addressSchema.parse({
    id: row._id, label: row.label, name: row.name, phone: row.phone, line1: row.line1, line2: row.line2,
    city: row.city, state: row.state, postalCode: row.postalCode, country: row.country, isDefault: row.isDefault,
  });
}

/**
 * The address as an order keeps it (RULES R4): everything the courier
 * needs and nothing the book owns — no id, no "default" — so an order
 * outlives an edit or a deletion of the row it was copied from.
 */
function snapshotAddress(row: Pick<AddressRow, 'label' | 'name' | 'phone' | 'line1' | 'line2' | 'city' | 'state' | 'postalCode' | 'country'>): Omit<Address, 'id' | 'isDefault'> {
  return {
    label: row.label, name: row.name, phone: row.phone, line1: row.line1, line2: row.line2,
    city: row.city, state: row.state, postalCode: row.postalCode, country: row.country,
  };
}

/** Default first, then newest — the order the picker shows them in. */
/**
 * A product page's "Delivery details" (D-130) for one member: where it
 * would go — the address asked for, else their default, else their newest
 * — when it would get there, who sells it, whether it can go back, and its
 * warranty. The window is the one `checkout` would place an order to that
 * address with today, so the page and the order never promise two dates.
 */
export async function productDelivery(userId: string, itemId: string, addressId?: string, now = new Date()): Promise<ProductDelivery> {
  const [cfg, row, rows] = await Promise.all([
    commerceConfig(),
    ShopItemModel.findOne({ _id: itemId, active: true }).lean<ItemRow | null>(),
    AddressModel.find({ userId, deletedAt: null }).sort({ isDefault: -1, createdAt: -1 }).lean(),
  ]);
  if (!row) throw Errors.notFound('That item');
  const chosen = (addressId ? rows.find(entry => entry._id === addressId) : undefined) ?? rows[0] ?? null;
  const window = deliveryWindowFrom(now, cfg, chosen?.postalCode ?? null, row.handlingDays ?? 0);
  const days = returnDaysOf(row, cfg);
  const seller = sellerOf(row, cfg);
  return productDeliverySchema.parse({
    address: chosen ? toAddress(chosen as AddressRow) : null,
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
    zone: window.zone,
    seller: seller ? { name: seller, note: row.sellerName?.trim() ? null : cfg.sellerNote } : null,
    returns: { days, note: days > 0 ? (days === cfg.returnWindowDays ? cfg.returnsNote : null) : cfg.noReturnNote },
    warranty: warrantyOf(row),
  });
}

export async function listAddresses(userId: string): Promise<Address[]> {
  const rows = await AddressModel.find({ userId, deletedAt: null }).sort({ isDefault: -1, createdAt: -1 }).lean();
  return rows.map(r => toAddress(r as AddressRow));
}

/** The first address is the default whatever the body says: a book with one entry has no other candidate. */
export async function createAddress(userId: string, body: AddressBody): Promise<Address> {
  const count = await AddressModel.countDocuments({ userId, deletedAt: null });
  const isDefault = count === 0 || body.isDefault;
  if (isDefault) await AddressModel.updateMany({ userId, isDefault: true }, { $set: { isDefault: false } });
  const row = await AddressModel.create({ _id: newId('adr'), userId, ...body, isDefault });
  return toAddress(row.toObject() as AddressRow);
}

export async function updateAddress(userId: string, id: string, body: Partial<AddressBody>): Promise<Address> {
  const existing = await AddressModel.findOne({ _id: id, userId, deletedAt: null });
  if (!existing) throw Errors.notFound('That address');
  if (body.isDefault) await AddressModel.updateMany({ userId, isDefault: true, _id: { $ne: id } }, { $set: { isDefault: false } });
  // The default can be moved to another address but never switched off in
  // place: the book must always have one for an order to ship to.
  const isDefault = existing.isDefault || (body.isDefault ?? false);
  Object.assign(existing, { ...body, isDefault });
  await existing.save();
  return toAddress(existing.toObject() as AddressRow);
}

export async function setDefaultAddress(userId: string, id: string): Promise<Address> {
  return updateAddress(userId, id, { isDefault: true });
}

/** Soft delete. If it was the default, the newest survivor takes over so checkout keeps a target. */
export async function deleteAddress(userId: string, id: string): Promise<void> {
  const row = await AddressModel.findOneAndUpdate({ _id: id, userId, deletedAt: null }, { $set: { deletedAt: new Date(), isDefault: false } });
  if (!row) throw Errors.notFound('That address');
  if (row.isDefault) {
    const next = await AddressModel.findOne({ userId, deletedAt: null }).sort({ createdAt: -1 });
    if (next) {
      next.isDefault = true;
      await next.save();
    }
  }
}

// ─── Delivery preferences ──────────────────────────────────────────────────

type DeliveryRow = { instructions?: string; whatsappUpdates?: boolean; leaveAtDoor?: boolean };

/** The member's delivery preferences (RULES R17), or the defaults — nothing asked for. */
export async function getDeliveryPreferences(userId: string): Promise<DeliveryPreferences> {
  const row = (await DeliveryPreferencesModel.findById(userId).lean()) as DeliveryRow | null;
  return deliveryPreferencesSchema.parse({
    instructions: row?.instructions ?? '', whatsappUpdates: row?.whatsappUpdates ?? false, leaveAtDoor: row?.leaveAtDoor ?? false,
  });
}

export const deliveryPreferencesBody = z.object({
  instructions: z.string().trim().max(120).optional(),
  whatsappUpdates: z.boolean().optional(),
  leaveAtDoor: z.boolean().optional(),
}).strict();
export type DeliveryPreferencesBody = z.infer<typeof deliveryPreferencesBody>;

/**
 * Settles what an order — or the saved defaults — asks for: the member's
 * saved preferences with `patch` over them, the instructions trimmed, and
 * WhatsApp updates only where they are offered, so nothing records a
 * promise the server cannot keep.
 */
async function resolveDelivery(userId: string, patch: DeliveryPreferencesBody | undefined, cfg: CommerceConfig): Promise<DeliveryPreferences> {
  const asked = { ...(await getDeliveryPreferences(userId)), ...patch };
  return deliveryPreferencesSchema.parse({
    instructions: asked.instructions.trim(),
    whatsappUpdates: asked.whatsappUpdates && offersWhatsApp(cfg),
    leaveAtDoor: asked.leaveAtDoor,
  });
}

export async function setDeliveryPreferences(userId: string, patch: DeliveryPreferencesBody): Promise<DeliveryPreferences> {
  const next = await resolveDelivery(userId, patch, await commerceConfig());
  await DeliveryPreferencesModel.updateOne({ _id: userId }, { $set: next }, { upsert: true });
  return next;
}

/**
 * Tells the member about their order: in the app, and by WhatsApp too when
 * the order asked for it and the channel can deliver.
 *
 * Never throws. Every caller has already committed what it is telling them
 * about — the order placed, the coins back — and a notifier failing used to
 * turn that into a 500. The app reads a 500 as "not placed", its retry ran
 * the checkout again, and the member was charged twice for one tap.
 */
async function notifyOrder(
  order: { userId: string; delivery?: { whatsappUpdates?: boolean } | null },
  note: { title: string; message: string; dedupeKey: string },
): Promise<void> {
  try {
    await notify({ userId: order.userId, topic: 'reward', preference: 'orders', ...note });
  } catch (err) {
    logger.error({ err, dedupeKey: note.dedupeKey }, 'commerce.notify_failed');
  }
  if (!order.delivery?.whatsappUpdates || !isWhatsAppUsable()) return;
  try {
    const user = await UserModel.findById(order.userId, { phone: 1 }).lean();
    if (user?.phone) await sendWhatsApp(user.phone, `${note.title}: ${note.message}`);
  } catch (err) {
    logger.warn({ err, dedupeKey: note.dedupeKey }, 'commerce.whatsapp_failed');
  }
}

// ─── Wishlist ──────────────────────────────────────────────────────────────

/** Saved items, newest save first, with stock and price as they are now. */
export async function listWishlist(userId: string): Promise<ShopItem[]> {
  const rows = await WishlistModel.find({ userId }).sort({ addedAt: -1 }).lean();
  const cfg = await commerceConfig();
  const items = await loadItems(rows.map(r => r.itemId), cfg);
  return rows.flatMap(r => {
    const found = items.get(r.itemId);
    return found ? [found.item] : [];
  });
}

export async function wishlistIds(userId: string): Promise<string[]> {
  const rows = await WishlistModel.find({ userId }, { itemId: 1 }).sort({ addedAt: -1 }).lean();
  return rows.map(r => r.itemId);
}

/**
 * Saving twice is one save: the key is the pair. An item saved when the
 * wallet already covers it starts disarmed (RULES M12) — the member can see
 * they can afford it; the alert is for the day the wallet gets there.
 */
export async function addToWishlist(userId: string, itemId: string): Promise<void> {
  const exists = await ShopItemModel.exists({ _id: itemId, active: true });
  if (!exists) throw Errors.notFound('That item');
  const cfg = await commerceConfig();
  const [found, balance] = await Promise.all([loadItems([itemId], cfg), wholeCoins(userId)]);
  const item = found.get(itemId)?.item;
  await WishlistModel.updateOne(
    { _id: `${userId}:${itemId}` },
    { $setOnInsert: { userId, itemId, addedAt: new Date(), goalArmed: !(item && coinGoalReached(item, balance)), goalAlertedAt: null } },
    { upsert: true },
  );
}

/**
 * Whether the wallet covers a saved item in the sense an alert means
 * (RULES M12): coins are what it takes (its goal is required, not a
 * discount), it is in stock, and the whole coins reach its goal.
 */
export function coinGoalReached(item: Pick<ShopItem, 'coinGoal' | 'coinsMin' | 'inStock'>, balance: number): boolean {
  return item.coinGoal > 0 && item.coinsMin > 0 && item.inStock && balance >= item.coinGoal;
}

/** The items behind some ids, as a shelf shows them — for the wishlist's goal alerts. */
export async function shopItemsById(ids: string[]): Promise<Map<string, ShopItem>> {
  const loaded = await loadItems(ids, await commerceConfig());
  return new Map([...loaded].map(([id, found]) => [id, found.item]));
}

/** Whole coins in the wallet, as the till counts them. */
export function spendableCoins(userId: string): Promise<number> {
  return wholeCoins(userId);
}

export async function removeFromWishlist(userId: string, itemId: string): Promise<void> {
  await WishlistModel.deleteOne({ _id: `${userId}:${itemId}` });
}

// ─── Reviews ───────────────────────────────────────────────────────────────

export const reviewBody = z.object({
  rating: z.number().int().min(1).max(5),
  title: z.string().trim().max(80).optional().nullable(),
  body: z.string().trim().min(10, 'Say a little more — at least ten characters.').max(1000),
  /**
   * The photos, by the ids `POST /shop/items/:id/reviews/photos` gave back,
   * in the order they are shown (D-130). Left out, the photos stay as they
   * were — a build from before photos edits the words without losing them.
   */
  photos: z.array(z.string().trim().min(1).max(64)).max(10).optional(),
}).strict();
export type ReviewBody = z.infer<typeof reviewBody>;

export type ReviewSort = 'recent' | 'top';

type ReviewPhotoRow = { id: string; status: 'approved' | 'pending' | 'rejected'; at?: Date };
type ReviewRow = {
  _id: string; itemId: string; userId: string; authorName: string; rating: number; title: string | null; body: string; verified: boolean;
  photos?: ReviewPhotoRow[]; createdAt: Date; updatedAt: Date;
};

/** Where the app fetches a review photo from (D-130). Served without a session, like an avatar (RULES P10). */
export function reviewPhotoUrl(id: string): string {
  return `${env.PUBLIC_BASE_URL.replace(/\/+$/, '')}/v1/media/reviews/${id}`;
}

/** The photos a reader may see: the approved ones, and all of their own. */
function photosFor(row: ReviewRow, readerId: string | null): Review['photos'] {
  const mine = row.userId === readerId;
  return (row.photos ?? [])
    .filter(photo => mine || photo.status === 'approved')
    .map(photo => ({ id: photo.id, url: reviewPhotoUrl(photo.id), status: photo.status }));
}

function toReview(row: ReviewRow, readerId: string | null): Review {
  return reviewSchema.parse({
    id: row._id, itemId: row.itemId, rating: row.rating, title: row.title ?? null, body: row.body, authorName: row.authorName,
    verified: row.verified, mine: row.userId === readerId, photos: photosFor(row, readerId),
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  });
}

/** The newest published photos on an item, and how many there are — the "Customer photos" strip (D-130). */
async function customerPhotos(itemId: string, readerId: string | null, blocked: string[] = [], limit = 12): Promise<{ photos: ReviewPage['photos']; photoCount: number }> {
  const [result] = await ReviewModel.aggregate<{ latest: { _id: string; id: string }[]; total: { n: number }[] }>([
    { $match: { itemId, 'photos.status': 'approved', ...shownTo(readerId, blocked) } },
    { $unwind: '$photos' },
    { $match: { 'photos.status': 'approved' } },
    { $sort: { 'photos.at': -1, _id: 1 } },
    { $facet: { latest: [{ $limit: limit }, { $project: { _id: 1, id: '$photos.id' } }], total: [{ $count: 'n' }] } },
  ]);
  return {
    photos: (result?.latest ?? []).map(entry => ({ url: reviewPhotoUrl(entry.id), reviewId: entry._id })),
    photoCount: result?.total[0]?.n ?? 0,
  };
}

/** What the write page may attach (⚙ `productPage.reviewPhoto*`). */
async function photoRules(): Promise<ReviewPage['photoRules']> {
  const page = (await getConfig()).productPage;
  return { max: page.reviewPhotosMax, maxKb: page.reviewPhotoMaxKb, needsApproval: page.reviewPhotosNeedApproval };
}

export const reviewPhotoBody = z.object({
  contentType: z.enum(IMAGE_TYPES),
  /** The photo, base64, without a `data:` prefix — the way an avatar is sent (RULES P10). */
  data: z.string().min(1, 'Choose a photo').max(8_000_000),
}).strict();

/** Loose uploads — sent, never saved on a review — older than this are swept on the member's next upload. */
const LOOSE_PHOTO_MS = 24 * 3600 * 1000;

/**
 * Stores one photo for the member's review of an item (D-130) and hands
 * back its id, which the review then names. The bytes are sniffed like an
 * avatar's: the declared type is a header anybody can write. A member may
 * have a couple of reviews' worth waiting to be saved and no more, so the
 * endpoint is not a free image host.
 */
export async function uploadReviewPhoto(userId: string, itemId: string, body: z.infer<typeof reviewPhotoBody>, now = new Date()): Promise<{ id: string; url: string }> {
  const page = (await getConfig()).productPage;
  if (page.reviewPhotosMax <= 0) throw new ApiError(403, 'REVIEW_PHOTOS_OFF', 'Photos cannot be added to reviews right now.');
  if (!(await ShopItemModel.exists({ _id: itemId, active: true }))) throw Errors.notFound('That item');

  const buffer = Buffer.from(body.data, 'base64');
  if (buffer.length === 0) throw Errors.validation({ data: 'That photo could not be read.' });
  if (buffer.length > page.reviewPhotoMaxKb * 1024) {
    throw new ApiError(413, 'PHOTO_TOO_LARGE', `Photos must be under ${page.reviewPhotoMaxKb} KB.`, { maxKb: page.reviewPhotoMaxKb, bytes: buffer.length });
  }
  const actual = sniffImage(buffer);
  if (!actual || actual !== body.contentType) throw Errors.validation({ data: 'That file is not a JPEG, PNG or WebP image.' });

  const review = await ReviewModel.findOne({ itemId, userId }, { photos: 1 }).lean<{ photos?: ReviewPhotoRow[] } | null>();
  const onReview = new Set((review?.photos ?? []).map(photo => photo.id));
  const mine = await MediaModel.find({ userId, kind: 'review', ref: itemId }, { _id: 1, createdAt: 1 }).lean<{ _id: string; createdAt: Date }[]>();
  const loose = mine.filter(row => !onReview.has(row._id));
  const stale = loose.filter(row => now.getTime() - row.createdAt.getTime() > LOOSE_PHOTO_MS).map(row => row._id);
  if (stale.length > 0) await MediaModel.deleteMany({ _id: { $in: stale } });
  if (loose.length - stale.length >= page.reviewPhotosMax * 2) {
    throw new ApiError(429, 'TOO_MANY_PHOTOS', 'Save your review with the photos you have added first.');
  }

  const id = newId('rvp');
  await MediaModel.create({ _id: id, userId, kind: 'review', ref: itemId, contentType: actual, bytes: buffer.length, data: buffer });
  return { id, url: reviewPhotoUrl(id) };
}

const REVIEW_SORTS: Record<ReviewSort, Record<string, 1 | -1>> = {
  recent: { createdAt: -1, _id: -1 },
  top: { rating: -1, createdAt: -1, _id: -1 },
};

/** The stars, how many, and how they fall — one aggregate, for the item's summary and the page's histogram. */
async function summarise(itemId: string): Promise<{ average: number; count: number; histogram: number[] }> {
  const groups = await ReviewModel.aggregate<{ _id: number; n: number }>([{ $match: { itemId } }, { $group: { _id: '$rating', n: { $sum: 1 } } }]);
  const histogram = [0, 0, 0, 0, 0];
  let count = 0;
  let sum = 0;
  for (const g of groups) {
    histogram[g._id - 1] = g.n;
    count += g.n;
    sum += g._id * g.n;
  }
  return { average: count === 0 ? 0 : Math.round((sum / count) * 10) / 10, count, histogram };
}

/**
 * The same recount, for a caller outside this module.
 *
 * The operator's panel can delete somebody else's review (a review that is
 * abuse, or an obvious mistake), and the denormalised figures on the item
 * are what every list and every sort reads (RULES R15) — so a delete that
 * did not recount would leave a four-star average with nothing behind it.
 */
export async function recomputeItemRating(itemId: string): Promise<void> {
  await recomputeRating(itemId);
}

/** Writes the summary onto the item, so lists and sorts never touch `reviews` (RULES R15). */
async function recomputeRating(itemId: string): Promise<void> {
  const { average, count } = await summarise(itemId);
  await ShopItemModel.updateOne({ _id: itemId }, { $set: { ratingAverage: average, ratingCount: count } });
}

/**
 * The reviews a reader is shown (D-140): their own whatever happens to it,
 * and anybody else's that is not hidden, that they have not reported, and
 * whose writer they have not blocked (D-144). A report takes the review
 * away from its reporter at once; enough of them take it away from everyone
 * until the team looks.
 *
 * The stars still count while a review is hidden. The words are the
 * problem, and a review the team takes down is recounted then.
 */
function shownTo(readerId: string | null, blocked: string[] = []): Record<string, unknown> {
  const others = {
    hiddenAt: null,
    ...(readerId ? { 'reports.userId': { $ne: readerId } } : {}),
    ...(blocked.length > 0 ? { userId: { $nin: blocked } } : {}),
  };
  return readerId ? { $or: [{ userId: readerId }, others] } : others;
}

export async function listReviews(itemId: string, readerId: string | null, sort: ReviewSort = 'recent', cursor?: string, limit = 10): Promise<ReviewPage> {
  const [exists, blocked] = await Promise.all([ShopItemModel.exists({ _id: itemId, active: true }), blockedIdsOf(readerId)]);
  if (!exists) throw Errors.notFound('That item');
  const offset = offsetOf(cursor);
  const [rows, summary, mine] = await Promise.all([
    ReviewModel.find({ itemId, ...shownTo(readerId, blocked) }).sort(REVIEW_SORTS[sort]).skip(offset).limit(limit + 1).lean(),
    summarise(itemId),
    readerId ? ReviewModel.findOne({ itemId, userId: readerId }).lean() : null,
  ]);
  const page = rows.slice(0, limit);
  const [strip, rules] = await Promise.all([offset === 0 ? customerPhotos(itemId, readerId, blocked) : Promise.resolve(null), photoRules()]);
  return reviewPageSchema.parse({
    data: page.map(r => toReview(r as unknown as ReviewRow, readerId)),
    nextCursor: rows.length > limit ? cursorFor(offset + limit) : null,
    summary,
    mine: mine ? toReview(mine as unknown as ReviewRow, readerId) : null,
    photos: strip?.photos ?? [],
    photoCount: strip?.photoCount ?? 0,
    photoRules: rules,
  });
}

/** What a review is signed with: a first name, never the account. */
export async function authorNameFor(userId: string): Promise<string> {
  const user = await UserModel.findById(userId, { name: 1 }).lean();
  const first = (user?.name ?? '').trim().split(/\s+/)[0];
  return first ? first : 'A VOKVE member';
}

export const BOUGHT_STATUSES: readonly OrderStatus[] = ['placed', 'confirmed', 'shipped', 'delivered'];

/**
 * Creates the reader's review of an item, or replaces it — one per user per
 * item, so a change of mind is an edit rather than a second voice. Whether
 * they bought it is decided now, from their orders, and kept.
 */
export async function upsertReview(userId: string, itemId: string, body: ReviewBody, now = new Date()): Promise<Review> {
  const exists = await ShopItemModel.exists({ _id: itemId, active: true });
  if (!exists) throw Errors.notFound('That item');
  assertNoRudeWords({ title: body.title, body: body.body });
  const [authorName, bought, photos] = await Promise.all([
    authorNameFor(userId),
    OrderModel.exists({ userId, 'items.itemId': itemId, status: { $in: BOUGHT_STATUSES } }),
    body.photos === undefined ? Promise.resolve(undefined) : reviewPhotosFor(userId, itemId, body.photos, now),
  ]);
  const row = await ReviewModel.findOneAndUpdate(
    { itemId, userId },
    {
      $set: { rating: body.rating, title: body.title || null, body: body.body, authorName, verified: Boolean(bought), ...(photos ? { photos } : {}) },
      $setOnInsert: { _id: newId('rev') },
    },
    { upsert: true, new: true },
  ).lean();
  if (photos) {
    // Whatever of theirs for this item the review no longer names — taken
    // off in this edit, or uploaded and never saved — goes now.
    await MediaModel.deleteMany({ userId, kind: 'review', ref: itemId, _id: { $nin: photos.map(photo => photo.id) } });
  }
  await recomputeRating(itemId);
  return toReview(row as unknown as ReviewRow, userId);
}

/**
 * The photos a review is being saved with (D-130), in order. One already on
 * the review keeps the verdict it has; a new one must be this member's own
 * upload for this item, and waits for the team where ⚙ says so.
 */
async function reviewPhotosFor(userId: string, itemId: string, ids: string[], now: Date): Promise<ReviewPhotoRow[]> {
  const page = (await getConfig()).productPage;
  const wanted = [...new Set(ids)];
  if (wanted.length > page.reviewPhotosMax) {
    throw Errors.validation({ photos: page.reviewPhotosMax === 0 ? 'Photos cannot be added to reviews right now.' : `A review can carry up to ${page.reviewPhotosMax} photos.` });
  }
  const existing = await ReviewModel.findOne({ itemId, userId }, { photos: 1 }).lean<{ photos?: ReviewPhotoRow[] } | null>();
  const had = new Map((existing?.photos ?? []).map(photo => [photo.id, photo]));
  const fresh = wanted.filter(id => !had.has(id));
  const owned = fresh.length === 0
    ? []
    : await MediaModel.find({ _id: { $in: fresh }, userId, kind: 'review', ref: itemId }, { _id: 1 }).lean<{ _id: string }[]>();
  if (owned.length !== fresh.length) {
    throw Errors.validation({ photos: 'One of those photos is no longer there. Add it again.' });
  }
  const status: ReviewPhotoRow['status'] = page.reviewPhotosNeedApproval ? 'pending' : 'approved';
  return wanted.map(id => had.get(id) ?? { id, status, at: now });
}

export async function deleteReview(userId: string, itemId: string): Promise<void> {
  const gone = await ReviewModel.deleteOne({ itemId, userId });
  if (gone.deletedCount === 0) throw Errors.notFound('Your review');
  await MediaModel.deleteMany({ userId, kind: 'review', ref: itemId });
  await recomputeRating(itemId);
}

export const reviewReportBody = z.object({
  reason: reviewReportReasonSchema,
  /** Anything more the member wants the team to know. */
  note: z.string().trim().max(300).optional().nullable(),
}).strict();
export type ReviewReportBody = z.infer<typeof reviewReportBody>;

/**
 * A member reports somebody else's review (D-140, App Review guideline 1.2).
 *
 * The reporter never sees it again from now on. The review goes into the
 * panel's queue, and once ⚙ `productPage.reviewReportsToHide` members have
 * reported it since the team last looked, it is hidden from everyone but
 * its writer until the team keeps it or takes it down. Reporting the same
 * review twice is one report. A member cannot report their own.
 */
export async function reportReview(userId: string, itemId: string, reviewId: string, body: ReviewReportBody, now = new Date()): Promise<{ ok: true }> {
  const review = await ReviewModel.findOne({ _id: reviewId, itemId }, { userId: 1, reports: 1, reportsSeenAt: 1, hiddenAt: 1 })
    .lean<{ userId: string; reports?: { userId: string; at: Date }[]; reportsSeenAt?: Date | null; hiddenAt?: Date | null } | null>();
  if (!review) throw Errors.notFound('That review');
  if (review.userId === userId) throw Errors.validation({ reason: 'This is your own review. Edit or delete it instead.' });

  const report = { userId, reason: body.reason, note: body.note?.trim() || null, at: now };
  const added = await ReviewModel.updateOne(
    { _id: reviewId, 'reports.userId': { $ne: userId } },
    { $push: { reports: report }, $set: { reportedAt: now } },
  );
  if (added.modifiedCount === 0) return { ok: true };

  const threshold = (await getConfig()).productPage.reviewReportsToHide;
  if (threshold > 0 && !review.hiddenAt) {
    const seen = review.reportsSeenAt?.getTime() ?? 0;
    const open = [...(review.reports ?? []), report].filter(entry => entry.at.getTime() > seen).length;
    if (open >= threshold) await ReviewModel.updateOne({ _id: reviewId, hiddenAt: null }, { $set: { hiddenAt: now } });
  }
  return { ok: true };
}

// ─── Quote ─────────────────────────────────────────────────────────────────

/** A line as the till sees it: the catalogue row it points at, checked and priced. */
interface PricedLine {
  item: ShopItem;
  row: ItemRow;
  onHand: number;
  quantity: number;
  size: string | null;
  color: string | null;
}

/**
 * Turns requested lines into priced ones: the item must exist and be on
 * sale, the quantity within the per-line cap, and a sized or coloured item
 * must name one of its sizes or colours. Two lines for the same item, size
 * and colour are merged.
 */
async function priceLines(lines: PurchaseLine[], cfg: CommerceConfig): Promise<PricedLine[]> {
  if (lines.length === 0) return [];
  const items = await loadItems(lines.map(l => l.itemId), cfg);
  const merged = new Map<string, PricedLine>();
  for (const line of lines) {
    const found = items.get(line.itemId);
    if (!found) throw new ApiError(404, 'ITEM_UNAVAILABLE', 'One of the items is no longer available.', { itemId: line.itemId });
    const { item } = found;
    let size: string | null = null;
    if (item.sizes.length > 0) {
      if (!line.size) throw new ApiError(422, 'SIZE_REQUIRED', `Pick a size for ${item.title}.`, { itemId: item.id, sizes: item.sizes });
      if (!item.sizes.includes(line.size)) throw new ApiError(422, 'SIZE_INVALID', `${item.title} does not come in ${line.size}.`, { itemId: item.id, sizes: item.sizes });
      size = line.size;
    }
    let color: string | null = null;
    if (item.colors.length > 0) {
      const names = item.colors.map(c => c.name);
      if (!line.color) throw new ApiError(422, 'COLOR_REQUIRED', `Pick a colour for ${item.title}.`, { itemId: item.id, colors: names });
      if (!names.includes(line.color)) throw new ApiError(422, 'COLOR_INVALID', `${item.title} does not come in ${line.color}.`, { itemId: item.id, colors: names });
      color = line.color;
    }
    const key = `${item.id}:${size ?? ''}:${color ?? ''}`;
    const existing = merged.get(key);
    const quantity = (existing?.quantity ?? 0) + line.quantity;
    if (quantity > cfg.maxQuantityPerLine) {
      throw new ApiError(422, 'QUANTITY_LIMIT', `You can order up to ${cfg.maxQuantityPerLine} of ${item.title} at a time.`, { itemId: item.id, max: cfg.maxQuantityPerLine });
    }
    merged.set(key, { item, row: found.row, onHand: found.onHand, quantity, size, color });
  }
  return [...merged.values()];
}

// ─── Coupons ───────────────────────────────────────────────────────────────

/** What the member typed, as a code is stored: trimmed, upper-case. */
export function normaliseCouponCode(code: string): string {
  return code.trim().toUpperCase();
}

/** A sum as the member reads it in this shop: rupees, or coins in a coins-only one. */
function amountWords(paise: number, cfg: CommerceConfig): string {
  if (cfg.paymentMode === 'coins') return `${coinsFor(paise, cfg).toLocaleString('en-IN')} coins`;
  return `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

const subtotalOf = (lines: { item: { price: number }; quantity: number }[]) =>
  lines.reduce((sum, l) => sum + l.item.price * l.quantity, 0);

type CouponRow = {
  _id: string; title: string; kind: 'percent' | 'flat'; value: number; maxDiscount: number | null; minSubtotal: number;
  startsAt: Date | null; endsAt: Date | null; maxRedemptions: number | null; redemptions: number; perUserLimit: number; active: boolean;
};

interface CouponCheck {
  /** The coupon as a quote shows it; `problem` set when it takes nothing off. */
  applied: AppliedCoupon;
  /** The 422 code a checkout or an apply refuses with; null when it applies. */
  errorCode: string | null;
  row: CouponRow | null;
}

/**
 * Whether `code` takes anything off `subtotal` paise of goods for this
 * member, and how much (RULES R16): it must exist and be active, inside its
 * dates, not fully claimed, under the member's own limit, and the goods
 * must reach its minimum. A percent coupon is rounded down and capped; no
 * coupon takes more than the goods.
 */
async function checkCoupon(code: string, userId: string, subtotal: number, cfg: CommerceConfig): Promise<CouponCheck> {
  const [row, usage] = await Promise.all([
    CouponModel.findById(code).lean() as Promise<CouponRow | null>,
    CouponUsageModel.findById(`${code}:${userId}`).lean(),
  ]);
  const refuse = (errorCode: string, problem: string): CouponCheck =>
    ({ applied: { code, title: row?.title ?? code, discount: 0, problem }, errorCode, row });
  const now = Date.now();
  if (!row || !row.active) return refuse('COUPON_INVALID', "That code isn't valid.");
  if (row.startsAt && row.startsAt.getTime() > now) return refuse('COUPON_NOT_STARTED', 'This coupon is not open yet.');
  if (row.endsAt && row.endsAt.getTime() <= now) return refuse('COUPON_EXPIRED', 'This coupon has expired.');
  if (row.maxRedemptions !== null && row.redemptions >= row.maxRedemptions) return refuse('COUPON_USED_UP', 'This coupon has been fully claimed.');
  if ((usage?.count ?? 0) >= row.perUserLimit) {
    return refuse('COUPON_ALREADY_USED', row.perUserLimit === 1 ? "You've already used this coupon." : `You've used this coupon ${row.perUserLimit} times already.`);
  }
  if (subtotal < row.minSubtotal) return refuse('COUPON_MIN_ORDER', `Add ${amountWords(row.minSubtotal - subtotal, cfg)} more to use ${code}.`);
  const off = row.kind === 'percent' ? Math.floor((subtotal * row.value) / 100) : row.value;
  const discount = Math.min(subtotal, row.maxDiscount === null ? off : Math.min(off, row.maxDiscount));
  return { applied: { code, title: row.title, discount, problem: null }, errorCode: null, row };
}

/** How many whole coins the wallet holds — the till never spends a fraction. */
async function wholeCoins(userId: string): Promise<number> {
  const bal = await CoinBalanceModel.findById(userId).lean();
  return Math.floor(toCoins(bal?.balanceMc ?? 0));
}

/** `'max'` asks for as many coins as the order and the wallet allow. */
export type CoinsRequest = number | 'max';

/**
 * The till's arithmetic (RULES R11–R13, R16). The coupon comes off the
 * goods first, shipping is decided on what is left, and then each line's
 * own mode says what coins it takes: a coins-only line takes its whole
 * (discounted) price in coins, a money-only line none, and a mixed one
 * between the share floor and the share cap. The order's floor and cap
 * are those added up, so a basket holding all three kinds is quoted
 * correctly rather than being forced into one mode.
 *
 * An order whose every line is coins-only is read in coins throughout —
 * delivery too — and the rows the app draws add up to what is taken. The
 * wallet clamps the most coins, never the least: a wallet short of the
 * floor is reported as `coinsShort`, and the order cannot be placed.
 */
function buildQuote(lines: PricedLine[], balance: number, coins: CoinsRequest, cfg: CommerceConfig, coupon: AppliedCoupon | null = null): Quote {
  const subtotal = subtotalOf(lines);
  const mrpTotal = lines.reduce((sum, l) => sum + (l.item.mrp ?? l.item.price) * l.quantity, 0);
  const couponOff = coupon && !coupon.problem ? Math.min(coupon.discount, subtotal) : 0;
  const goods = subtotal - couponOff;
  const shipping = lines.length === 0 || (cfg.freeShippingAbovePaise !== null && goods >= cfg.freeShippingAbovePaise) ? 0 : cfg.shippingFeePaise;
  const total = goods + shipping;

  // The coupon reaches each line in proportion to what it costs, so the
  // coins a line then takes are of the price actually paid for it.
  const offPerLine = apportion(couponOff, lines.map(l => l.item.price * l.quantity));
  const perLine = lines.map((l, index) => ({
    mode: modeOf(l.item, cfg),
    goods: l.item.price * l.quantity - offPerLine[index],
  }));
  // Delivery is paid in coins only where there is no money side at all.
  const allCoins = perLine.length > 0 && perLine.every(l => l.mode === 'coins');
  // What each line costs in coins where coins pay all of it: the item's own
  // coin price, less the coins the coupon took off that line. A coins-only
  // line in a basket that also holds money lines is still charged the
  // figure its card showed, which `coinsFor(goods)` would quietly round off.
  const lineCoinPrice = lines.map((l, index) =>
    Math.max(0, l.item.coinPrice * l.quantity - Math.floor(offPerLine[index] / cfg.coinValuePaise)),
  );

  let floor: number;
  let cap: number;
  let inCoins: Quote['inCoins'] = null;
  if (allCoins) {
    const goodsCoins = lines.reduce((sum, l) => sum + l.item.coinPrice * l.quantity, 0);
    const discountCoins = Math.min(goodsCoins, Math.floor(couponOff / cfg.coinValuePaise));
    const shippingCoins = coinsFor(shipping, cfg);
    const totalCoins = goodsCoins - discountCoins + shippingCoins;
    // The list prices in coins (D-130), for the breakdown's MRP row.
    const mrpCoins = lines.reduce((sum, l) => sum + (l.item.mrpCoins ?? l.item.coinPrice) * l.quantity, 0);
    inCoins = { mrp: Math.max(mrpCoins, goodsCoins), goods: goodsCoins, discount: discountCoins, shipping: shippingCoins, total: totalCoins };
    floor = cap = totalCoins;
  } else {
    cap = perLine.reduce((sum, l, index) => sum + coinsCapFor(l.goods, l.mode, cfg, lineCoinPrice[index]), 0);
    floor = perLine.reduce((sum, l, index) => sum + coinsFloorFor(l.goods, l.mode, cfg, lineCoinPrice[index]), 0);
    // Never take more coins than the bill is worth: a big coupon can leave
    // a coins-only line's rounded-up price above what is still owed.
    cap = Math.min(cap, Math.ceil(total / cfg.coinValuePaise));
    floor = Math.min(floor, cap);
  }
  const coinsMax = Math.max(0, Math.min(cap, balance));
  const coinsShort = Math.max(0, floor - balance);
  const coinsApplied = coinsShort > 0 ? floor : coins === 'max' ? coinsMax : Math.max(floor, Math.min(Math.floor(coins), coinsMax));
  const coinsValue = coinsApplied * cfg.coinValuePaise;

  // What each line is being paid with, at the coins this quote applies
  // (RULES R11). In a coins-only order the coins are the price itself,
  // less the coupon in coins — the delivery coins are the order's, not any
  // line's. Everywhere else the coins the member spends are spread across
  // the lines that may take them, and the rest of each line's goods is
  // money.
  const lineCoinsUsed = allCoins
    ? (() => {
        const goodsCoins = lines.map(l => l.item.coinPrice * l.quantity);
        const off = apportion(inCoins!.discount, goodsCoins);
        return goodsCoins.map((amount, index) => amount - off[index]);
      })()
    : spreadCoins(
        coinsApplied,
        perLine.map((l, index) => coinsFloorFor(l.goods, l.mode, cfg, lineCoinPrice[index])),
        perLine.map((l, index) => coinsCapFor(l.goods, l.mode, cfg, lineCoinPrice[index])),
      );
  const lineCoinsValue = lineCoinsUsed.map(used => used * cfg.coinValuePaise);
  const lineMoney = allCoins
    ? lines.map(() => 0)
    : settleMoney(perLine.map(l => l.goods), lineCoinsValue);

  return quoteSchema.parse({
    currency: cfg.currency,
    paymentMode: perLine.length === 0 ? cfg.paymentMode : allCoins ? 'coins' : perLine.every(l => l.mode === 'money') ? 'money' : 'mixed',
    lines: lines.map((l, index) => ({
      itemId: l.item.id, title: l.item.title, emoji: l.item.emoji, image: l.item.images[0] ?? null, quantity: l.quantity, size: l.size, color: l.color,
      price: l.item.price, mrp: l.item.mrp, lineTotal: l.item.price * l.quantity,
      coinPrice: l.item.coinPrice, lineCoins: l.item.coinPrice * l.quantity,
      coinsUsed: lineCoinsUsed[index], coinsValue: lineCoinsValue[index], moneyPaid: lineMoney[index],
      paymentMode: modeOf(l.item, cfg), inStock: l.onHand >= l.quantity,
    })),
    mrpTotal, discount: mrpTotal - subtotal, subtotal,
    coupon: coupon ? { ...coupon, discount: couponOff } : null,
    shipping, total,
    coinValuePaise: cfg.coinValuePaise, coinsMax, coinsMin: floor, coinsShort, coinsApplied, coinsValue,
    paymentMethods: methodsForOrder(cfg.paymentMethods, { coinsMin: floor, coinsMax, total, coinValuePaise: cfg.coinValuePaise }),
    // A coins-only order rounds its coins up, so they can be worth a few paise more than the total.
    payable: Math.max(0, total - coinsValue),
    inCoins,
  });
}

/**
 * The till's arithmetic for some lines, with no side effects (RULES R11–R13,
 * R16). A coupon that does not apply is quoted with its `problem` rather
 * than refused, so the screen can say why.
 */
export async function quote(userId: string, lines: PurchaseLine[], coins: CoinsRequest = 'max', couponCode: string | null = null): Promise<Quote> {
  const cfg = await commerceConfig();
  const [priced, balance] = await Promise.all([priceLines(lines, cfg), wholeCoins(userId)]);
  const coupon = cfg.couponsEnabled && couponCode
    ? (await checkCoupon(normaliseCouponCode(couponCode), userId, subtotalOf(priced), cfg)).applied
    : null;
  return buildQuote(priced, balance, coins, cfg, coupon);
}

// ─── Cart ──────────────────────────────────────────────────────────────────

type CartRow = { lines: { itemId: string; quantity: number; size: string | null; color?: string | null; addedAt: Date }[]; couponCode?: string | null };

/**
 * The basket with its items and a quote at the most coins allowed (RULES
 * R14). A line whose item has since gone off sale is dropped — and the
 * drop written back — rather than shown as an error the user cannot fix.
 * The coupon, if one was applied, is quoted with it (R16).
 */
export async function getCart(userId: string): Promise<Cart> {
  const cfg = await commerceConfig();
  const doc = (await CartModel.findById(userId).lean()) as CartRow | null;
  const lines = doc?.lines ?? [];
  const items = await loadItems(lines.map(l => l.itemId), cfg);
  const kept = lines.filter(l => items.has(l.itemId));
  if (kept.length !== lines.length) {
    await CartModel.updateOne({ _id: userId }, { $set: { lines: kept } });
  }
  const priced = kept.map(l => {
    const found = items.get(l.itemId)!;
    return { item: found.item, row: found.row, onHand: found.onHand, quantity: l.quantity, size: l.size, color: l.color ?? null };
  });
  const balance = await wholeCoins(userId);
  const code = cfg.couponsEnabled ? doc?.couponCode ?? null : null;
  const coupon = code ? (await checkCoupon(code, userId, subtotalOf(priced), cfg)).applied : null;
  return cartSchema.parse({
    lines: kept.map(l => ({ item: items.get(l.itemId)!.item, quantity: l.quantity, size: l.size, color: l.color ?? null, addedAt: l.addedAt.toISOString() })),
    count: kept.reduce((sum, l) => sum + l.quantity, 0),
    quote: buildQuote(priced, balance, 'max', cfg, coupon),
  });
}

/**
 * Sets a line's quantity — adding it if new, removing it at zero. The line
 * is keyed by item, size and colour, so a medium and a large of the same
 * tee are two lines, as they are two things to pack.
 */
export async function setCartLine(userId: string, line: { itemId: string; quantity: number; size?: string | null; color?: string | null }): Promise<Cart> {
  const cfg = await commerceConfig();
  const doc = (await CartModel.findById(userId).lean()) as CartRow | null;
  const lines = [...(doc?.lines ?? [])];
  if (line.quantity > 0) {
    // Price it alone to run the same checks a checkout would — size, colour, cap, existence.
    const [priced] = await priceLines([{ itemId: line.itemId, quantity: line.quantity, size: line.size ?? null, color: line.color ?? null }], cfg);
    const index = lines.findIndex(l => l.itemId === priced.item.id && (l.size ?? null) === priced.size && (l.color ?? null) === priced.color);
    if (index >= 0) lines[index] = { ...lines[index], quantity: priced.quantity };
    else lines.push({ itemId: priced.item.id, quantity: priced.quantity, size: priced.size, color: priced.color, addedAt: new Date() });
  } else {
    const size = line.size ?? null;
    const color = line.color ?? null;
    const index = lines.findIndex(l => l.itemId === line.itemId && (l.size ?? null) === size && (l.color ?? null) === color);
    if (index >= 0) lines.splice(index, 1);
  }
  await CartModel.updateOne({ _id: userId }, { $set: { lines } }, { upsert: true });
  return getCart(userId);
}

export async function removeCartLine(userId: string, itemId: string, size: string | null, color: string | null = null): Promise<Cart> {
  return setCartLine(userId, { itemId, quantity: 0, size, color });
}

export async function clearCart(userId: string): Promise<Cart> {
  await CartModel.updateOne({ _id: userId }, { $set: { lines: [], couponCode: null } }, { upsert: true });
  return getCart(userId);
}

/**
 * Puts a coupon on the basket (RULES R16) — only one that applies to it
 * now, so a typo or a minimum not yet reached is answered at once with the
 * reason (`422 COUPON_*`) instead of sitting on the basket doing nothing.
 * One coupon at a time: a second replaces the first.
 */
export async function applyCoupon(userId: string, rawCode: string): Promise<Cart> {
  const cfg = await commerceConfig();
  if (!cfg.couponsEnabled) throw new ApiError(422, 'COUPONS_DISABLED', 'Coupons are not available right now.');
  const code = normaliseCouponCode(rawCode);
  const cart = await getCart(userId);
  if (cart.lines.length === 0) throw new ApiError(422, 'CART_EMPTY', 'Add something to your cart before applying a coupon.');
  const check = await checkCoupon(code, userId, cart.quote.subtotal, cfg);
  if (check.errorCode) {
    throw new ApiError(422, check.errorCode, check.applied.problem ?? "That code isn't valid.", {
      code, ...(check.errorCode === 'COUPON_MIN_ORDER' && check.row ? { minSubtotal: check.row.minSubtotal } : {}),
    });
  }
  await CartModel.updateOne({ _id: userId }, { $set: { couponCode: code } }, { upsert: true });
  return getCart(userId);
}

export async function removeCoupon(userId: string): Promise<Cart> {
  await CartModel.updateOne({ _id: userId }, { $set: { couponCode: null } }, { upsert: true });
  return getCart(userId);
}

// ─── Orders ────────────────────────────────────────────────────────────────

const CANCELLABLE: readonly OrderStatus[] = ['pending_payment', 'placed', 'confirmed'];

/** The address may be moved until the parcel is packed and labelled (RULES R5). */
const ADDRESS_CHANGEABLE: readonly OrderStatus[] = ['pending_payment', 'placed'];

/** The stops an order makes on its way to the door, in order (RULES R5). */
const JOURNEY: readonly OrderStatus[] = ['placed', 'confirmed', 'shipped', 'delivered'];

/** What each state is called on the timeline — the member's word for it. */
const STOP_TITLE: Record<OrderStatus, string> = {
  pending_payment: 'Awaiting Payment',
  placed: 'Order Placed',
  confirmed: 'Packed',
  shipped: 'Shipped',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
  refunded: 'Refunded',
};

/** The one line the order page leads with, for every state it can be in. */
const HEADLINE: Record<OrderStatus, string> = {
  pending_payment: 'Your order is held, waiting for payment.',
  placed: 'Your order is being prepared.',
  confirmed: 'Your order is packed and ready to ship.',
  shipped: 'Your order is on the way!',
  delivered: 'Your order has been delivered.',
  cancelled: 'Your order was cancelled.',
  refunded: 'Your order was refunded.',
};

/**
 * Which states each tab of the orders list holds. A grouping, not a state:
 * an order being paid for, placed or packed is all "processing" to the
 * member waiting for it, and a refund is where they look for an order that
 * never arrived.
 */
const FILTER_STATUSES: Record<OrderFilter, readonly OrderStatus[] | null> = {
  all: null,
  processing: ['pending_payment', 'placed', 'confirmed'],
  shipped: ['shipped'],
  delivered: ['delivered'],
  cancelled: ['cancelled', 'refunded'],
};

type OrderEventRow = { from: string | null; to: string; actor: string; at: Date };

type OrderRow = {
  _id: string; number: string; userId: string; status: string;
  estimatedDelivery?: { from: Date; to: Date } | null; currency: string; subtotal: number; discount: number; shipping: number; total: number;
  coinsUsed: number; coinsValue: number; payable: number;
  payment: { provider: string | null; method?: PaymentMethod | null; status: string; amount: number; currency: string; providerOrderId: string | null; providerPaymentId: string | null; paidAt: Date | null; expiresAt: Date | null };
  placedAt: Date; updatedAt?: Date; trackingRef: string | null;
  items: { itemId: string; title: string; emoji: string; quantity: number; size: string | null; color?: string | null; price: number; mrp: number | null; returnDays?: number | null }[];
  addressSnapshot: Omit<Address, 'id' | 'isDefault'>;
  addressId?: string | null;
  events?: OrderEventRow[];
  coupon?: { code: string; title: string; discount: number } | null;
  inCoins?: Quote['inCoins'];
  delivery?: DeliveryPreferences | null;
  ledgerId?: string | null;
  idempotencyKey?: string | null;
};

/** When the order first reached each state, from the events it kept (RULES R5). */
function reachedAt(row: OrderRow): Map<string, Date> {
  const first = new Map<string, Date>();
  for (const event of row.events ?? []) {
    if (!first.has(event.to)) first.set(event.to, event.at);
  }
  // An order the coins covered is born `placed`; the oldest orders were
  // born before events were kept at all. Either way it was placed when it
  // says it was placed.
  if (!first.has('placed') && row.status !== 'pending_payment') first.set('placed', row.placedAt);
  return first;
}

/**
 * Every stop this order has made, and the ones still ahead. The app draws
 * the list it is given rather than deciding what comes next, so an order
 * that stepped off the path — cancelled, refunded — ends there instead of
 * showing three stops it will never make.
 */
function timelineOf(row: OrderRow, first: Map<string, Date>): OrderTimelineEntry[] {
  const status = row.status as OrderStatus;
  const reached = JOURNEY.indexOf(status);
  const stops = JOURNEY.map((stop, index) => ({
    status: stop,
    title: STOP_TITLE[stop],
    at: first.get(stop)?.toISOString() ?? null,
    done: index <= reached,
  }));
  if (status === 'cancelled' || status === 'refunded') {
    const ended = first.get(status) ?? row.updatedAt ?? row.placedAt;
    return [
      ...stops.filter(stop => stop.at !== null).map(stop => ({ ...stop, done: true })),
      { status, title: STOP_TITLE[status], at: ended.toISOString(), done: true },
    ];
  }
  if (status === 'pending_payment') {
    return [{ status, title: STOP_TITLE[status], at: row.placedAt.toISOString(), done: true }, ...stops];
  }
  return stops;
}

/**
 * What the member may still send back, and until when. A line whose
 * product set its own return days keeps the figure it was ordered with
 * (D-130); every other line follows ⚙ `commerce.returnWindowDays` as it is
 * now. The longest is the order's window, and an order of "No return"
 * products has none.
 */
function returnsOf(row: OrderRow, first: Map<string, Date>, cfg: CommerceConfig): Order['returns'] {
  const days = Math.max(0, ...row.items.map(line => line.returnDays ?? cfg.returnWindowDays));
  if (days <= 0 || !cfg.returnsNote) return null;
  const deliveredAt = first.get('delivered') ?? null;
  const until = deliveredAt ? new Date(deliveredAt.getTime() + days * 86_400_000) : null;
  return {
    eligible: row.status === 'delivered' && until !== null && until.getTime() > Date.now(),
    windowDays: days,
    until: until?.toISOString() ?? null,
    // The shop's sentence names the shop's days; a window its products set
    // differently is said in plain words instead.
    note: days === cfg.returnWindowDays ? cfg.returnsNote : `Returns within ${days} days of delivery (as per policy).`,
  };
}

/** The courier's live page for this parcel; null until there is a reference to open it with. */
function trackingUrlOf(row: OrderRow, cfg: CommerceConfig): string | null {
  if (!cfg.trackingUrlTemplate || !row.trackingRef) return null;
  return cfg.trackingUrlTemplate.replace('{ref}', encodeURIComponent(row.trackingRef));
}

function toOrder(row: OrderRow, cfg: CommerceConfig): Order {
  const first = reachedAt(row);
  const lastEvent = row.events?.[row.events.length - 1]?.at ?? row.placedAt;
  return orderSchema.parse({
    id: row._id, number: row.number, status: row.status, items: row.items, currency: row.currency,
    subtotal: row.subtotal, discount: row.discount, shipping: row.shipping, total: row.total,
    coupon: row.coupon ?? null, inCoins: row.inCoins ?? null,
    coinsUsed: row.coinsUsed, coinsValue: row.coinsValue, payable: row.payable,
    payment: {
      provider: row.payment.provider, method: row.payment.method ?? null, status: row.payment.status, amount: row.payment.amount, currency: row.payment.currency,
      providerOrderId: row.payment.providerOrderId, paidAt: row.payment.paidAt?.toISOString() ?? null, expiresAt: row.payment.expiresAt?.toISOString() ?? null,
    },
    address: row.addressSnapshot,
    delivery: row.delivery ?? null,
    estimatedDelivery: row.estimatedDelivery
      ? { from: row.estimatedDelivery.from.toISOString(), to: row.estimatedDelivery.to.toISOString() }
      : null,
    trackingChannels: trackingChannelsFor((row.delivery as DeliveryPreferences | null) ?? null),
    placedAt: row.placedAt.toISOString(), updatedAt: lastEvent.toISOString(), trackingRef: row.trackingRef,
    trackingUrl: trackingUrlOf(row, cfg),
    timeline: timelineOf(row, first),
    headline: HEADLINE[row.status as OrderStatus],
    returns: returnsOf(row, first, cfg),
    addressChangeable: ADDRESS_CHANGEABLE.includes(row.status as OrderStatus),
    cancellable: CANCELLABLE.includes(row.status as OrderStatus),
  });
}

/**
 * One page of the member's orders, newest first, through one tab of the
 * list. The tab is a filter on the query rather than something the app
 * sifts out of a page it already has: a member on "Cancelled" would
 * otherwise scroll through months of delivered orders to find two.
 */
export async function listOrders(userId: string, cursor: string | undefined, limit = 20, filter: OrderFilter = 'all') {
  const statuses = FILTER_STATUSES[filter];
  const query: Record<string, unknown> = { userId };
  if (statuses) query.status = { $in: statuses };
  if (cursor) query._id = { $lt: cursor }; // uuid v7 ids sort by time
  const [cfg, rows] = await Promise.all([
    commerceConfig(),
    OrderModel.find(query).sort({ _id: -1 }).limit(limit + 1).lean(),
  ]);
  const page = rows.slice(0, limit);
  return { data: page.map(r => toOrder(r as unknown as OrderRow, cfg)), nextCursor: rows.length > limit ? page[page.length - 1]._id : null };
}

export async function getOrder(userId: string, id: string): Promise<Order> {
  const [cfg, row] = await Promise.all([commerceConfig(), OrderModel.findOne({ _id: id, userId }).lean()]);
  if (!row) throw Errors.notFound('That order');
  return toOrder(row as unknown as OrderRow, cfg);
}

/** How many orders the shop's header counts (RULES R7) — an unpaid one is not yet an order. */
export async function countOrders(userId: string): Promise<number> {
  return OrderModel.countDocuments({ userId, status: { $ne: 'pending_payment' } });
}

/**
 * Sends an order to another of the member's addresses, while that is still
 * true (RULES R5): once it is packed the label is printed, and changing it
 * here would promise a door the parcel is not going to.
 *
 * The order takes a fresh snapshot, as it did at checkout — the address
 * book may be edited or the row deleted afterwards and the order must
 * still say where it went.
 */
export async function changeOrderAddress(userId: string, id: string, addressId: string): Promise<Order> {
  const cfg = await commerceConfig();
  const order = await OrderModel.findOne({ _id: id, userId });
  if (!order) throw Errors.notFound('That order');
  if (!ADDRESS_CHANGEABLE.includes(order.status as OrderStatus)) {
    throw new ApiError(409, 'ORDER_ADDRESS_LOCKED', `An order that is ${order.status} is already on its way — contact support to change where it goes.`, { status: order.status });
  }
  const address = await AddressModel.findOne({ _id: addressId, userId, deletedAt: null }).lean();
  if (!address) throw Errors.notFound('That address');
  order.set('addressId', addressId);
  order.set('addressSnapshot', snapshotAddress(address as unknown as AddressRow));
  await order.save();
  return toOrder(order.toObject() as unknown as OrderRow, cfg);
}

/**
 * Puts an order's lines back in the basket (the list's "Buy Again").
 *
 * Each line is priced again as the catalogue stands now rather than as the
 * order remembers it, so a price rise or a size that is gone is answered
 * here and not at the till. A line that cannot go back is skipped with its
 * reason instead of refusing the lot: an order of three things where one
 * is delisted still puts two in the basket.
 */
export async function reorder(userId: string, id: string): Promise<ReorderResult> {
  const cfg = await commerceConfig();
  const row = (await OrderModel.findOne({ _id: id, userId }).lean()) as unknown as OrderRow | null;
  if (!row) throw Errors.notFound('That order');
  const doc = (await CartModel.findById(userId).lean()) as CartRow | null;
  const lines = [...(doc?.lines ?? [])];
  const skipped: { title: string; reason: string }[] = [];
  let added = 0;
  for (const item of row.items) {
    try {
      const [priced] = await priceLines([{ itemId: item.itemId, quantity: item.quantity, size: item.size, color: item.color ?? null }], cfg);
      const index = lines.findIndex(l => l.itemId === priced.item.id && (l.size ?? null) === priced.size && (l.color ?? null) === priced.color);
      if (index >= 0) lines[index] = { ...lines[index], quantity: priced.quantity };
      else lines.push({ itemId: priced.item.id, quantity: priced.quantity, size: priced.size, color: priced.color, addedAt: new Date() });
      added += 1;
    } catch (err) {
      skipped.push({ title: item.title, reason: err instanceof ApiError ? err.message : 'That item is no longer available.' });
    }
  }
  if (added > 0) await CartModel.updateOne({ _id: userId }, { $set: { lines } }, { upsert: true });
  return reorderResultSchema.parse({ cart: await getCart(userId), added, skipped });
}

// ─── Checkout ──────────────────────────────────────────────────────────────

export interface CheckoutInput {
  userId: string;
  /** The lines to buy, or `fromCart` to buy the basket. */
  lines?: PurchaseLine[];
  fromCart?: boolean;
  addressId: string;
  /** The coins to put towards it; the quote said how many may, and how many must. */
  coins: number;
  /**
   * The coupon the member saw taking money off (RULES R16). Sent only then:
   * a coupon the quote showed not applying is left out, and one that stops
   * applying in between is refused rather than quietly charged without.
   */
  couponCode?: string | null;
  /** How the member wants it handed over (RULES R17); their saved preferences fill what is left out. */
  delivery?: DeliveryPreferencesBody;
  /**
   * How the member chose to pay on the payment page (RULES R12). Left out
   * by an older client, which is read as "whatever the coins and the bill
   * come to" — the way the till worked before the page existed.
   */
  paymentMethod?: PaymentMethod;
  /** The step-up proof, when the coins ask for one. */
  stepUpToken?: string;
  idempotencyKey?: string;
  trustTier?: string;
  deviceId?: string;
  appVersion?: string;
  /** The member's own zone, so an L7 flag sits on the day they spent (RULES A19). */
  timezone?: string;
}

/** The tiers that may buy at all, and the ones that must step up to (RULES T5). */
const RESTRICTED_TIERS = new Set(['restricted', 'banned']);
const STEP_UP_TIERS = new Set(['watch']);

/** What the ledger row is called: the one item, or the first and a count. */
function orderTitle(lines: { item: { title: string } }[]): string {
  const [first] = lines;
  if (!first) return 'Order';
  return lines.length > 1 ? `${first.item.title} + ${lines.length - 1} more` : first.item.title;
}

/**
 * Places an order (BACKEND §8.5, RULES R2–R4, R11–R13, R16, T5, O8).
 *
 * The gates run first, outside the transaction, in the order a user can fix
 * them: the tier (nothing to do but appeal), the address (add one), the
 * coupon (remove it), the quote (a size, a quantity, a wallet short of what
 * the mode asks, coins outside the floor and the limit), the step-up (enter
 * a code). Then one transaction: the coupon is claimed — from the pool, and
 * against the member's own limit — the coins part is taken with a `$gte`
 * filter — the overspend guard — the stock with another per line, the
 * order is written, the basket lines and coupon it came from are cleared,
 * and any step failing rolls back the rest. An order that still owes money is born
 * `pending_payment` with its stock and coins held for the payment window;
 * one the coins covered is `placed` at once.
 *
 * The gateway order is created after the transaction, because it is a
 * network call to someone else and a transaction that waits on one is a
 * lock held for as long as they take. If it fails, the order is released
 * again before the error is returned.
 */
/**
 * Checks the method the payment page offered is one this shop takes and
 * one this order can be paid by (RULES R12).
 *
 * The method and the coins have to agree: "Pay with Coins" is only honest
 * when the coins clear the whole bill, "Coins + UPI / Card" only when they
 * cover part of it and something is left, and a gateway-only method only
 * when the order takes no coins at all. The page works these out from the
 * same quote, so a refusal here means the quote moved underneath it — a
 * price change, a coupon running out — and the member is told to look
 * again rather than charged a way they did not pick.
 *
 * A request with no method is the older client, and is read from the sums.
 */
/**
 * The reference a member reads out to support: `VKV` + the day + four
 * digits — `VKV2609191234`. Short enough to say down a phone line, which
 * a uuid is not; the order's `_id` is still what everything keys on.
 *
 * Each day counts its orders (`order_number_days`, one atomic `$inc`) and
 * the count is turned into the digits, so no two orders of a day share a
 * number and none is looked for first (D-143). It used to draw four random
 * digits and ask the orders whether each was taken — up to five reads per
 * checkout, two checkouts in the same instant could both be told "free",
 * and past a few thousand orders in a day nearly every draw was taken. The
 * unique index on `number` is the backstop (RULES D8): an order the old way
 * on the day this shipped can still hold one, and the checkout then takes
 * the next.
 */
async function nextOrderNumber(placedAt: Date, timeZone: string): Promise<string> {
  // The member's own day, not the server's: read off the process's zone this
  // was a day behind on anything placed before 05:30 IST, so the number they
  // read out to support disagreed with the date on their own order.
  const day = localDayOf(placedAt, timeZone).slice(2).replace(/-/g, '');
  const counted = await OrderNumberDayModel.findOneAndUpdate(
    { _id: day },
    { $inc: { seq: 1 } },
    { upsert: true, new: true, projection: { seq: 1 } },
  ).lean();
  return `VKV${day}${orderNumberDigits(counted!.seq)}`;
}

/**
 * The digits for a day's `seq`-th order: the first ten thousand in four
 * digits, the next million in six, then eight — each block walked in a
 * scrambled order (a step coprime to its size visits every value once), so
 * the number does not read off how many orders the shop took that day.
 * Lengths differ between blocks, so two blocks never give one number.
 */
const NUMBER_BLOCKS = [
  { size: 10_000, digits: 4, step: 7_919, start: 4_271 },
  { size: 1_000_000, digits: 6, step: 611_953, start: 284_717 },
  { size: 100_000_000, digits: 8, step: 61_190_533, start: 37_015_489 },
] as const;

export function orderNumberDigits(seq: number): string {
  let index = seq - 1;
  for (const block of NUMBER_BLOCKS) {
    // Below 2^53 throughout: 10^8 × 6.2·10^7 ≈ 6.2·10^15.
    if (index < block.size) return String((index * block.step + block.start) % block.size).padStart(block.digits, '0');
    index -= block.size;
  }
  throw new Error(`order number ${seq} is past what one day can number`);
}

/**
 * How many days delivery takes to a PIN code (D-130): the first ⚙
 * `commerce.deliveryZones` entry with a prefix the code starts with, or
 * the shop-wide ⚙ window. Spaces in a typed PIN are ignored.
 */
export function deliveryDaysFor(
  postalCode: string | null | undefined,
  cfg: Pick<CommerceConfig, 'deliveryZones' | 'deliveryDaysMin' | 'deliveryDaysMax'>,
): { min: number; max: number; zone: string | null } {
  const pin = (postalCode ?? '').replace(/\s+/g, '');
  // The most exact match wins — a zone for 110001 over one for all of 11.
  let zone: (typeof cfg.deliveryZones)[number] | undefined;
  let matched = 0;
  for (const entry of pin ? cfg.deliveryZones ?? [] : []) {
    for (const prefix of entry.pinPrefixes) {
      const start = String(prefix);
      if (pin.startsWith(start) && start.length > matched) {
        zone = entry;
        matched = start.length;
      }
    }
  }
  const min = Math.max(0, zone?.daysMin ?? cfg.deliveryDaysMin);
  return { min, max: Math.max(min, zone?.daysMax ?? cfg.deliveryDaysMax), zone: zone?.name ?? null };
}

/**
 * When the courier should have it: the day it was placed plus the window
 * for where it goes (D-130), and the longest extra time any of its
 * products needs to be sent (`handlingDays`).
 */
function deliveryWindowFrom(
  placedAt: Date,
  cfg: CommerceConfig,
  postalCode: string | null = null,
  handlingDays = 0,
): { from: Date; to: Date; zone: string | null } {
  const day = (days: number) => new Date(placedAt.getTime() + days * 86_400_000);
  const days = deliveryDaysFor(postalCode, cfg);
  const extra = Math.max(0, Math.floor(handlingDays));
  return { from: day(days.min + extra), to: day(days.max + extra), zone: days.zone };
}

/**
 * Where this order's news can actually be sent (RULES R17). Email always,
 * because that is the channel that works; WhatsApp only where the member
 * asked for it *and* a provider can deliver it. SMS is never listed —
 * there is no provider (D-31), and promising one would be a lie on the
 * confirmation screen.
 */
function trackingChannelsFor(delivery: DeliveryPreferences | null): TrackingChannel[] {
  const channels: TrackingChannel[] = ['email'];
  if (delivery?.whatsappUpdates && isWhatsAppUsable()) channels.push('whatsapp');
  return channels;
}

function resolveMethod(chosen: PaymentMethod | undefined, q: Quote, cfg: CommerceConfig): PaymentMethod | null {
  // Two different refusals: one for a way this shop does not take at all,
  // one for a way this particular order is not the shape for. `q.paymentMethods`
  // is what the payment page listed, so it settles what an older client meant.
  const menu = knownMethods(cfg.paymentMethods);
  if (!chosen) {
    if (q.paymentMethods.length === 0) return null;
    const implied: PaymentMethod = q.payable === 0 ? 'coins' : q.coinsApplied > 0 ? 'coins_upi' : 'upi';
    return q.paymentMethods.includes(implied) ? implied : q.paymentMethods[0];
  }
  if (!menu.includes(chosen)) {
    throw new ApiError(422, 'PAYMENT_METHOD_UNAVAILABLE', 'That way of paying is not available right now.', { method: chosen, offered: q.paymentMethods });
  }
  const wrong = (message: string) =>
    new ApiError(422, 'PAYMENT_METHOD_MISMATCH', message, { method: chosen, coins: q.coinsApplied, payable: q.payable });
  if (chosen === 'coins' && q.payable > 0) {
    throw wrong('Your coins do not cover this order. Pick coins with UPI or a card.');
  }
  if (chosen === 'coins_upi' && (q.coinsApplied === 0 || q.payable === 0)) {
    throw wrong('This order is not part coins and part money. Pick another way to pay.');
  }
  if (!spendsCoins(chosen) && q.coinsApplied > 0) {
    throw wrong('This order is set to spend coins. Pick a way to pay that uses them.');
  }
  if (!spendsCoins(chosen) && q.payable === 0) {
    throw wrong('There is nothing left to pay for this order.');
  }
  return chosen;
}

/** Mongo's duplicate-key error, which a unique index raises inside a transaction too. */
function isDuplicateKey(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;
}

/** A duplicate on the order's `number`, not on its idempotency key. */
function isDuplicateOrderNumber(err: unknown): boolean {
  if (!isDuplicateKey(err)) return false;
  const { keyPattern, keyValue } = err as { keyPattern?: Record<string, unknown>; keyValue?: Record<string, unknown> };
  return Boolean(keyPattern && 'number' in keyPattern) || Boolean(keyValue && 'number' in keyValue);
}

/**
 * Asks the gateway for its order, for an order of ours that owes money, and
 * answers with what the app opens the payment sheet with.
 *
 * A gateway that cannot be reached leaves nothing sold: the order is
 * released — coins, stock and coupon back — before the error goes to the
 * member, which is also what frees its idempotency key for their retry.
 */
async function openGatewayOrder(row: OrderRow): Promise<NonNullable<CheckoutResult['payment']>> {
  const p = row.payment;
  try {
    const gateway = await createGatewayOrder({ orderId: row._id, amountPaise: p.amount, currency: p.currency, method: p.method ?? null });
    // Recorded only if none is yet. The proof is checked against the
    // recorded id, so a replay that swapped it under a member already on the
    // payment sheet would make their real payment fail to verify.
    const recorded = await OrderModel.updateOne(
      { _id: row._id, 'payment.providerOrderId': null },
      { $set: { 'payment.providerOrderId': gateway.providerOrderId, 'payment.provider': gateway.provider } },
    );
    let providerOrderId = gateway.providerOrderId;
    let provider = gateway.provider;
    if (recorded.modifiedCount === 0) {
      const current = (await OrderModel.findById(row._id, { payment: 1 }).lean()) as unknown as Pick<OrderRow, 'payment'> | null;
      if (current?.payment.providerOrderId) {
        providerOrderId = current.payment.providerOrderId;
        provider = current.payment.provider as GatewayProviderName;
      }
    }
    p.providerOrderId = providerOrderId;
    p.provider = provider;
    return {
      provider, method: p.method ?? null, orderId: row._id, providerOrderId,
      amount: p.amount, currency: p.currency, keyId: gateway.keyId, expiresAt: p.expiresAt!.toISOString(),
    };
  } catch (err) {
    await releaseOrder(row._id, row.userId, 'system', 'payment_unavailable');
    throw err;
  }
}

/**
 * The answer a checkout already gave, for a retry under the same key
 * (RULES R2).
 *
 * The request-level replay (`idempotent`) covers a retry whose first answer
 * was stored. This covers the rest: an answer lost because the request
 * failed *after* the order was committed, or because the process died
 * mid-request. Either way the order is here under the key, and the member
 * gets it back — with the payment sheet to open, if it still owes money —
 * instead of a second order and a second deduction.
 *
 * Asked before any of the checkout's gates, because a placed order has
 * already changed what they would say: the basket it came from is empty
 * and the wallet is lighter.
 */
async function replayCheckout(userId: string, key: string | undefined, cfg: CommerceConfig): Promise<CheckoutResult | null> {
  if (!key) return null;
  const row = (await OrderModel.findOne({ userId, idempotencyKey: key }).lean()) as unknown as OrderRow | null;
  if (!row) return null;
  let payment: CheckoutResult['payment'] = null;
  if (row.status === 'pending_payment') {
    const p = row.payment;
    payment = p.provider && p.providerOrderId && p.expiresAt
      ? {
          provider: p.provider as GatewayProviderName, method: p.method ?? null, orderId: row._id, providerOrderId: p.providerOrderId,
          amount: p.amount, currency: p.currency, keyId: paymentKeyId(), expiresAt: p.expiresAt.toISOString(),
        }
      // Committed, and the process stopped before the gateway was asked.
      : await openGatewayOrder(row);
  }
  const balance = toCoins((await CoinBalanceModel.findById(userId).lean())?.balanceMc ?? 0);
  logger.info({ userId, orderId: row._id }, 'commerce.checkout_replayed');
  return checkoutResultSchema.parse({ order: toOrder(row, cfg), balance, payment });
}

type GatewayProviderName = NonNullable<CheckoutResult['payment']>['provider'];

export async function checkout(input: CheckoutInput): Promise<CheckoutResult> {
  const cfg = await commerceConfig();
  const config = await getConfig();

  const replayed = await replayCheckout(input.userId, input.idempotencyKey, cfg);
  if (replayed) return replayed;

  const tier = input.trustTier ?? 'normal';
  if (!config.trust.shadow && RESTRICTED_TIERS.has(tier)) {
    throw Errors.forbidden('PURCHASES_RESTRICTED', 'Purchases are paused on your account. Contact support to appeal.');
  }

  const address = await AddressModel.findOne({ _id: input.addressId, userId: input.userId, deletedAt: null }).lean();
  if (!address) throw new ApiError(422, 'ADDRESS_REQUIRED', 'Add a delivery address to place an order.', { addressId: input.addressId });

  let requested: PurchaseLine[] = input.lines ?? [];
  if (input.fromCart) {
    const cart = (await CartModel.findById(input.userId).lean()) as CartRow | null;
    requested = (cart?.lines ?? []).map(l => ({ itemId: l.itemId, quantity: l.quantity, size: l.size ?? null, color: l.color ?? null }));
  }
  if (requested.length === 0) throw new ApiError(422, 'CART_EMPTY', 'There is nothing to order yet.');

  const couponCode = input.couponCode ? normaliseCouponCode(input.couponCode) : null;
  if (couponCode && !cfg.couponsEnabled) {
    throw new ApiError(422, 'COUPONS_DISABLED', 'Coupons are not available right now.', { code: couponCode });
  }
  const priced = await priceLines(requested, cfg);
  const balance = await wholeCoins(input.userId);
  const coupon = couponCode ? await checkCoupon(couponCode, input.userId, subtotalOf(priced), cfg) : null;
  if (coupon?.errorCode) {
    throw new ApiError(422, coupon.errorCode, coupon.applied.problem ?? "That code isn't valid.", { code: couponCode });
  }
  const q = buildQuote(priced, balance, input.coins, cfg, coupon?.applied ?? null);
  if (q.coinsShort > 0) {
    throw new ApiError(422, 'INSUFFICIENT_COINS', `You have ${balance} coins; this order needs ${q.coinsMin}.`, { required: q.coinsMin, balance });
  }
  if (input.coins > q.coinsMax) {
    throw new ApiError(422, 'COINS_OVER_LIMIT', `Up to ${q.coinsMax} coins can go towards this order.`, { coinsMax: q.coinsMax, requested: input.coins });
  }
  if (input.coins < q.coinsMin) {
    throw new ApiError(422, 'COINS_UNDER_MINIMUM',
      q.paymentMode === 'coins' ? `This order takes ${q.coinsMin} coins.` : `At least ${q.coinsMin} coins must go towards this order.`,
      { coinsMin: q.coinsMin, requested: input.coins });
  }
  const soldOut = q.lines.find(l => !l.inStock);
  if (soldOut) throw new ApiError(409, 'OUT_OF_STOCK', `${soldOut.title} is sold out.`, { itemId: soldOut.itemId });

  const paymentMethod = resolveMethod(input.paymentMethod, q, cfg);
  // A backstop: with no gateway every line is already quoted in coins
  // (D-109), so an order owing money cannot be reached — but if it ever
  // were, the mock would "take" it for nothing.
  if (q.payable > 0 && !moneyPaymentsAccepted()) {
    throw new ApiError(503, 'PAYMENT_UNAVAILABLE', 'Paying with money is not available yet. Only items bought with coins can be ordered for now.', { payable: q.payable });
  }

  // Spending coins no longer asks for a code (D-66): coins are the shop's
  // own currency, the app confirms the deduction with the member before it
  // sends anything, and an OTP on every reward only taught members to
  // expect one. The step-up that is left is the trust gate — an account
  // under watch, once enforcement is out of shadow mode (RULES O8, T5).
  if (!config.trust.shadow && STEP_UP_TIERS.has(tier)) {
    await consumeStepUp(input.userId, input.stepUpToken, cfg.stepUpThreshold);
  }

  // L7 (RULES A19): what this redemption shows about the account, raised
  // before the order exists so a farm's first cash-out is on the record
  // even if the payment never completes. Flags only — the gate is the trust
  // tier's (T5), checked above.
  const raised = await checkRedemption({
    userId: input.userId,
    localDay: localDayOf(new Date(), input.timezone ?? config.locale.timezone),
    coinsApplied: q.coinsApplied,
    addressId: input.addressId,
  });
  if (raised.length > 0) {
    logger.info({ userId: input.userId, raised, coins: q.coinsApplied }, 'economic.flags_raised');
  }

  const orderId = newId('ord');
  const now = new Date();
  let number = await nextOrderNumber(now, input.timezone ?? config.locale.timezone);
  const window = deliveryWindowFrom(now, cfg, address.postalCode, Math.max(0, ...priced.map(l => l.row.handlingDays ?? 0)));
  const snapshot = snapshotAddress(address);
  const coinsMc = toMilli(q.coinsApplied);
  const pending = q.payable > 0;
  const status: OrderStatus = pending ? 'pending_payment' : 'placed';
  const expiresAt = pending ? new Date(now.getTime() + cfg.paymentWindowMinutes * 60_000) : null;
  const title = orderTitle(priced);
  const delivery = await resolveDelivery(input.userId, input.delivery, cfg);
  // The member's usage row exists before the transaction, so the claim
  // inside it is a conditional update two racing orders contend on.
  if (coupon) {
    await CouponUsageModel.updateOne(
      { _id: `${coupon.applied.code}:${input.userId}` },
      { $setOnInsert: { code: coupon.applied.code, userId: input.userId, count: 0 } },
      { upsert: true },
    );
  }

  const placeInTransaction = () => withTransaction(async session => {
    let balanceMc = toMilli(balance);
    let ledgerId: string | null = null;
    if (coupon) {
      const code = coupon.applied.code;
      const claimed = await CouponModel.updateOne(
        { _id: code, active: true, $or: [{ maxRedemptions: null }, { $expr: { $lt: ['$redemptions', '$maxRedemptions'] } }] },
        { $inc: { redemptions: 1 } },
        { session },
      );
      if (claimed.modifiedCount === 0) throw new ApiError(422, 'COUPON_USED_UP', 'This coupon has just been fully claimed.', { code });
      const used = await CouponUsageModel.updateOne(
        { _id: `${code}:${input.userId}`, count: { $lt: coupon.row!.perUserLimit } },
        { $inc: { count: 1 } },
        { session },
      );
      if (used.modifiedCount === 0) throw new ApiError(422, 'COUPON_ALREADY_USED', "You've already used this coupon.", { code });
    }
    if (coinsMc > 0) {
      const bal = await CoinBalanceModel.findOneAndUpdate(
        { _id: input.userId, balanceMc: { $gte: coinsMc } },
        { $inc: { balanceMc: -coinsMc } },
        { session, new: true },
      ).lean();
      if (!bal) {
        const current = await CoinBalanceModel.findById(input.userId).session(session).lean();
        const have = Math.floor(toCoins(current?.balanceMc ?? 0));
        throw new ApiError(422, 'INSUFFICIENT_COINS', `You have ${have} coins; this order asks for ${q.coinsApplied}.`, { required: q.coinsApplied, balance: have });
      }
      balanceMc = bal.balanceMc;
      ledgerId = newId('led');
      // The key lives on the order, not on this row: the order is written in
      // this same transaction under a unique (member, key), which refuses a
      // second order and with it this deduction — and a released order can
      // give its key back for the member's next attempt, which a ledger row
      // (written once, never edited) could not.
      await CoinLedgerModel.create([{
        _id: ledgerId, userId: input.userId, amountMc: -coinsMc, source: 'purchase', title,
        referenceType: 'order', referenceId: orderId,
        actor: 'user', deviceId: input.deviceId, appVersion: input.appVersion,
      }], { session });
    }
    for (const line of priced) {
      const stock = await ShopInventoryModel.findOneAndUpdate(
        { _id: line.item.id, onHand: { $gte: line.quantity } },
        { $inc: { onHand: -line.quantity } },
        { session, new: true },
      ).lean();
      if (!stock) throw new ApiError(409, 'OUT_OF_STOCK', `${line.item.title} is sold out.`, { itemId: line.item.id });
      if (stock.onHand <= stock.lowStockAt) logger.warn({ itemId: line.item.id, onHand: stock.onHand }, 'commerce.low_stock');
    }
    const [order] = await OrderModel.create([{
      _id: orderId, number, userId: input.userId, status, currency: q.currency,
      estimatedDelivery: { from: window.from, to: window.to },
      subtotal: q.subtotal, discount: q.discount, shipping: q.shipping, total: q.total,
      coinsUsed: q.coinsApplied, coinsValue: q.coinsValue, payable: q.payable,
      coupon: q.coupon ? { code: q.coupon.code, title: q.coupon.title, discount: q.coupon.discount } : null,
      inCoins: q.inCoins,
      delivery,
      payment: {
        provider: pending ? paymentProvider() : null, method: paymentMethod, status: pending ? 'pending' : 'not_required', amount: q.payable, currency: q.currency,
        providerOrderId: null, providerPaymentId: null, paidAt: null, expiresAt,
      },
      // The quote's lines are these lines, in this order, so each item
      // keeps the split it was charged at (RULES R11) rather than leaving
      // support to divide a total between three products later.
      items: priced.map((l, index) => ({
        itemId: l.item.id, title: l.item.title, emoji: l.item.emoji, image: l.item.images[0] ?? null, coinPrice: l.item.coinPrice,
        quantity: l.quantity, size: l.size, color: l.color, price: l.item.price, mrp: l.item.mrp,
        // Only a product's own figure is kept (D-130); one that follows the
        // shop keeps following it, so the shop-wide switch still reaches it.
        ...(l.row.returnDays != null ? { returnDays: l.row.returnDays } : {}),
        coinsUsed: q.lines[index].coinsUsed, coinsValue: q.lines[index].coinsValue, moneyPaid: q.lines[index].moneyPaid,
      })),
      addressSnapshot: snapshot, addressId: address._id, placedAt: now, ledgerId,
      idempotencyKey: input.idempotencyKey ?? null,
      events: [{ from: null, to: status, actor: 'user', at: now }],
      // One still to be paid for is not an order yet: it is announced when it is.
      ...(pending ? {} : { news: newsDue(now) }),
    }], { session });
    if (input.fromCart) {
      await CartModel.updateOne({ _id: input.userId }, { $set: { lines: [], couponCode: null } }, { session });
    }
    await AuditLogModel.create([{
      actorType: 'user', actorId: input.userId, deviceId: input.deviceId, action: 'order.created',
      subjectType: 'order', subjectId: orderId,
      after: { status, lines: priced.map(l => ({ itemId: l.item.id, quantity: l.quantity })), coinsUsed: q.coinsApplied, payable: q.payable, coupon: couponCode },
    }], { session });
    return { order: order.toObject() as unknown as OrderRow, balance: toCoins(balanceMc) };
  });

  let result: Awaited<ReturnType<typeof placeInTransaction>>;
  for (let attempt = 0; ; attempt += 1) {
    try {
      result = await placeInTransaction();
      break;
    } catch (err) {
      // The number is held by an order numbered the old way (D-143): the
      // transaction rolled back whole, so take the next number and go again.
      if (isDuplicateOrderNumber(err) && attempt < 3) {
        number = await nextOrderNumber(now, input.timezone ?? config.locale.timezone);
        continue;
      }
      // The same key got there first — a retry racing its own original past
      // the request-level guard. That order is the answer; nothing was taken
      // twice, because this transaction rolled back whole.
      if (isDuplicateKey(err)) {
        const again = await replayCheckout(input.userId, input.idempotencyKey, cfg);
        if (again) return again;
      }
      throw err;
    }
  }

  // "Popular" is what sells: one more for each unit (RULES R10). Counted
  // after the commit and written a few seconds later (`lib/counters.ts`),
  // not in the transaction — there it made every checkout of one product
  // conflict on that product's row (D-143).
  for (const line of priced) countLater(ShopItemModel, line.item.id, 'popularity', line.quantity);

  let payment: CheckoutResult['payment'] = null;
  if (pending) {
    payment = await openGatewayOrder(result.order);
  } else {
    announceOrderSoon(orderId);
    await notifyOrder({ userId: input.userId, delivery }, {
      title: 'Order placed',
      message: `${title} is on its way to ${snapshot.name}. ${q.coinsApplied} coins were used.`,
      dedupeKey: `order-placed:${orderId}`,
    });
  }

  return checkoutResultSchema.parse({ order: toOrder(result.order, cfg), balance: result.balance, payment });
}

/**
 * Checks and burns a step-up token (RULES O8): signed by us, for this user,
 * not yet used. The `jti` goes into the KV for the token's own lifetime, so
 * a replay inside the window is refused and nothing needs cleaning up after.
 */
async function consumeStepUp(userId: string, token: string | undefined, threshold: number): Promise<void> {
  const details = { threshold };
  const verdict = await spendStepUpToken(userId, token);
  if (verdict === 'missing') throw Errors.forbidden('STEP_UP_REQUIRED', 'Confirm it is you to use this many coins.');
  if (verdict === 'invalid') throw new ApiError(403, 'STEP_UP_INVALID', 'That confirmation has expired. Please confirm again.', details);
  if (verdict === 'used') throw new ApiError(403, 'STEP_UP_INVALID', 'That confirmation was already used. Please confirm again.', details);
}

/** A sum of paise as the member reads it: ₹373 or ₹373.50. */
function rupees(paise: number): string {
  return `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

/** What became of a payment the gateway took for one of our orders. */
type Settlement =
  /** It paid the order — now, or on an earlier try. */
  | { kind: 'paid'; row: OrderRow }
  /** The order was already paid by another payment; this second one is being sent back. */
  | { kind: 'duplicate'; row: OrderRow; refund: RefundOutcome }
  /** The order had been released (cancelled, expired) before it arrived; it is being sent back. */
  | { kind: 'returned'; row: OrderRow; refund: RefundOutcome };

/**
 * Applies a payment the gateway has captured to its order (RULES R12) —
 * whoever learned of it: the app with its proof, or the unpaid-order sweep
 * asking the gateway.
 *
 * The order moves from `pending_payment` to `placed` in one conditional
 * write, so of a proof, a second proof, a cancel and the sweep arriving
 * together exactly one wins. A payment that loses has been taken from the
 * member and has no order to pay for, so it is refunded rather than kept:
 *
 *   - the order was already paid by another payment → a double charge;
 *   - the order had been released — the member cancelled, or its window
 *     closed and the sweep let it go — before the money came through.
 *
 * A late payment on an order that is *still held* is simply taken: the
 * stock and the coins are still set aside for it, and a member who paid in
 * good faith a minute after the window is better served by their order
 * than by a refund.
 */
async function settleCapturedPayment(
  orderId: string, userId: string, payment: { providerPaymentId: string; amount?: number }, actor: 'user' | 'system',
): Promise<Settlement> {
  const now = new Date();
  const claimed = (await OrderModel.findOneAndUpdate(
    { _id: orderId, userId, status: 'pending_payment', 'payment.status': 'pending' },
    {
      $set: { status: 'placed', 'payment.status': 'paid', 'payment.providerPaymentId': payment.providerPaymentId, 'payment.paidAt': now, news: newsDue(now) },
      $push: { events: { from: 'pending_payment', to: 'placed', actor, at: now } },
    },
    { new: true },
  ).lean()) as unknown as OrderRow | null;

  if (claimed) {
    announceOrderSoon(orderId);
    await AuditLogModel.create({
      actorType: actor, actorId: actor === 'user' ? userId : 'scheduler', action: 'order.paid', subjectType: 'order', subjectId: orderId,
      after: { providerPaymentId: payment.providerPaymentId, amount: claimed.payment.amount },
    }).catch(err => logger.error({ err, orderId }, 'commerce.audit_failed'));
    const first = claimed.items[0];
    await notifyOrder({ userId, delivery: claimed.delivery ?? null }, {
      title: 'Order placed',
      message: `${first ? (claimed.items.length > 1 ? `${first.title} + ${claimed.items.length - 1} more` : first.title) : 'Your order'} is on its way to ${claimed.addressSnapshot.name}.`,
      dedupeKey: `order-placed:${orderId}`,
    });
    return { kind: 'paid', row: claimed };
  }

  const current = (await OrderModel.findOne({ _id: orderId, userId }).lean()) as unknown as OrderRow | null;
  if (!current) throw Errors.notFound('That order');
  // This very payment, recorded on an earlier try: the same answer again.
  if (current.payment.providerPaymentId === payment.providerPaymentId) return { kind: 'paid', row: current };

  const duplicate = current.payment.providerPaymentId !== null;
  const amount = payment.amount ?? current.payment.amount;
  const refundId = await queueRefund({
    orderId, userId, provider: current.payment.provider, providerPaymentId: payment.providerPaymentId,
    amount, currency: current.payment.currency, reason: duplicate ? 'duplicate_payment' : 'late_payment',
  });
  const refund = await attemptRefund(refundId);
  await AuditLogModel.create({
    actorType: actor, actorId: actor === 'user' ? userId : 'scheduler', action: duplicate ? 'order.duplicate_payment' : 'order.late_payment',
    subjectType: 'order', subjectId: orderId, after: { providerPaymentId: payment.providerPaymentId, amount, refund, status: current.status },
  }).catch(err => logger.error({ err, orderId }, 'commerce.audit_failed'));
  logger.warn({ orderId, providerPaymentId: payment.providerPaymentId, duplicate, refund }, 'commerce.stray_payment_refunded');
  await notifyOrder({ userId, delivery: current.delivery ?? null }, {
    title: duplicate ? 'Extra payment refunded' : 'Payment refunded',
    message: duplicate
      ? `Order ${current.number} was already paid for, so the second payment of ${rupees(amount)} is being refunded to you.`
      : `Order ${current.number} had already been ${current.status === 'cancelled' ? 'cancelled' : 'closed'} when your payment of ${rupees(amount)} arrived, so it is being refunded to you.`,
    dedupeKey: `payment-refunded:${refundId}`,
  });
  return duplicate ? { kind: 'duplicate', row: current, refund } : { kind: 'returned', row: current, refund };
}

/**
 * Marks an order paid on the app's proof from the gateway (RULES R12) and
 * moves it to `placed`. Idempotent: the same proof again answers with the
 * order, so a retry after a dropped connection is not a second capture.
 *
 * The proof is checked *first*. A proof the gateway really issued means the
 * member's money has been taken, whatever state the order is in now, and
 * that money is either applied to the order or sent back — never kept for
 * nothing, which is what checking the window first used to do: an order
 * paid a minute late was released and its payment simply kept.
 */
export async function payOrder(userId: string, id: string, proof: PaymentProof): Promise<{ order: Order; balance: number }> {
  const cfg = await commerceConfig();
  const order = (await OrderModel.findOne({ _id: id, userId }).lean()) as unknown as OrderRow | null;
  if (!order) throw Errors.notFound('That order');
  const balanceNow = async () => toCoins((await CoinBalanceModel.findById(userId).lean())?.balanceMc ?? 0);
  const answer = async (row: OrderRow) => ({ order: toOrder(row, cfg), balance: await balanceNow() });

  if (order.payment.providerPaymentId === proof.providerPaymentId) return answer(order);

  if (!verifyPaymentProof(order.payment.providerOrderId ?? '', proof)) {
    // Not the gateway's: nothing was taken, so nothing is owed back.
    if (order.payment.status === 'paid') return answer(order);
    if (order.status !== 'pending_payment') {
      throw Errors.conflict('ORDER_NOT_PENDING', `This order is ${order.status.replace('_', ' ')} and has no payment to take.`, { status: order.status });
    }
    if (order.payment.expiresAt && order.payment.expiresAt.getTime() < Date.now()) {
      await releaseOrder(order._id, userId, 'system', 'payment_expired');
      throw Errors.conflict('PAYMENT_EXPIRED', 'The payment window for this order has closed. Please order again.');
    }
    throw new ApiError(422, 'PAYMENT_INVALID', 'That payment could not be verified.');
  }

  const settled = await settleCapturedPayment(id, userId, { providerPaymentId: proof.providerPaymentId }, 'user');
  if (settled.kind === 'returned') {
    throw Errors.conflict(
      'PAYMENT_REFUNDED',
      `This order was ${settled.row.status === 'cancelled' ? 'cancelled' : 'closed'} before your payment reached us, so the ${rupees(settled.row.payment.amount)} is being refunded to you.`,
      { status: settled.row.status, refund: settled.refund },
    );
  }
  // Paid — by this payment, or already by another one, in which case this
  // one is on its way back and the member is told so separately.
  return answer(settled.row);
}

/**
 * Cancels while the order is still ours to stop (RULES R5, R6): one
 * transaction puts the coins back as a `refund` row, restores the stock and
 * records the transition; the money, if any was taken, goes back through
 * the gateway after. A second cancel finds the order already cancelled and
 * returns it unchanged rather than refunding twice.
 */
export async function cancelOrder(userId: string, id: string, deviceId?: string): Promise<{ order: Order; balance: number }> {
  const result = await releaseOrder(id, userId, 'user', 'cancelled', deviceId);
  if (!result.already) {
    await notifyOrder({ userId, delivery: result.order.delivery }, {
      title: 'Order cancelled',
      message: result.order.coinsUsed > 0
        ? `${result.order.coinsUsed} coins are back in your wallet${result.order.payment.status === 'refunded' ? ', and the payment is being refunded' : ''}.`
        : result.order.payment.status === 'refunded' ? 'The payment is being refunded.' : 'Nothing was charged.',
      dedupeKey: `order-cancelled:${id}`,
    });
  }
  return { order: result.order, balance: result.balance };
}

/**
 * The one way an order is undone, whoever asks: the user cancelling, the
 * scheduler timing out an unpaid one, the checkout unwinding after a
 * gateway failure. Coins and stock go back inside a transaction, and so
 * does a note of the money owed (`payment_refunds`); the money itself goes
 * back through the gateway after the commit. A refund the gateway refuses
 * leaves the order cancelled with the payment still marked paid — what
 * support looks for — and the note keeps it being retried, with an alert,
 * until it goes through.
 *
 * The order gives up its idempotency key: it is no longer the answer to the
 * checkout that placed it, and a member who taps "Pay" again under that key
 * means a new order, not this cancelled one shown back to them as placed.
 */
async function releaseOrder(id: string, userId: string, actor: 'user' | 'system' | 'admin', reason: string, deviceId?: string): Promise<{ order: Order; balance: number; already: boolean }> {
  const result = await withTransaction(async session => {
    const order = await OrderModel.findOne({ _id: id, userId }).session(session);
    if (!order) throw Errors.notFound('That order');
    if (order.status === 'cancelled') {
      const bal = await CoinBalanceModel.findById(userId).session(session).lean();
      return { row: order.toObject() as unknown as OrderRow, balance: toCoins(bal?.balanceMc ?? 0), already: true, refundId: null as string | null };
    }
    if (!CANCELLABLE.includes(order.status as OrderStatus)) {
      throw Errors.conflict('ORDER_NOT_CANCELLABLE', `An order that is ${order.status} can no longer be cancelled.`, { status: order.status });
    }

    let balanceMc: number;
    if (order.coinsUsed > 0) {
      const coinsMc = toMilli(order.coinsUsed);
      const refundId = newId('led');
      await CoinLedgerModel.create([{
        _id: refundId, userId, amountMc: coinsMc, source: 'refund', title: `Order cancelled — ${order.items[0]?.title ?? 'item'}`,
        referenceType: 'order_cancel', referenceId: order._id, actor, deviceId,
      }], { session });
      const bal = await CoinBalanceModel.findOneAndUpdate({ _id: userId }, { $inc: { balanceMc: coinsMc } }, { session, new: true, upsert: true }).lean();
      balanceMc = bal?.balanceMc ?? 0;
      order.refundLedgerId = refundId;
    } else {
      const bal = await CoinBalanceModel.findById(userId).session(session).lean();
      balanceMc = bal?.balanceMc ?? 0;
    }
    for (const line of order.items) {
      await ShopInventoryModel.updateOne({ _id: line.itemId }, { $inc: { onHand: line.quantity } }, { session });
    }
    // The coupon goes back too: to the pool, and to the member's own count.
    const coupon = order.coupon as { code?: string } | null;
    if (coupon?.code) {
      await CouponModel.updateOne({ _id: coupon.code, redemptions: { $gt: 0 } }, { $inc: { redemptions: -1 } }, { session });
      await CouponUsageModel.updateOne({ _id: `${coupon.code}:${userId}`, count: { $gt: 0 } }, { $inc: { count: -1 } }, { session });
    }
    // The money, when some was taken: owed back from this moment, in the
    // same commit as the coins, so a crash before the gateway call below
    // still leaves it owed (and the sweep pays it).
    let refundId: string | null = null;
    if (order.payment.status === 'paid' && order.payment.providerPaymentId && order.payment.amount > 0) {
      refundId = await queueRefund({
        orderId: order._id, userId, provider: order.payment.provider ?? null, providerPaymentId: order.payment.providerPaymentId,
        amount: order.payment.amount, currency: order.payment.currency ?? 'INR', reason: 'cancelled',
      }, session);
    }
    const from = order.status;
    order.status = 'cancelled';
    order.set('idempotencyKey', null);
    order.events.push({ from, to: 'cancelled', actor, at: new Date() });
    await order.save({ session });
    await AuditLogModel.create([{
      actorType: actor,
      actorId: actor === 'user' ? userId : actor === 'admin' ? reason.split('|')[0] : 'scheduler',
      deviceId, action: 'order.cancelled', subjectType: 'order', subjectId: order._id,
      before: { status: from }, after: { status: 'cancelled', reason },
    }], { session });
    return { row: order.toObject() as unknown as OrderRow, balance: toCoins(balanceMc), already: false, refundId };
  });

  if (!result.already && result.refundId) {
    // Never throws: the cancel above is committed whatever the gateway says.
    if ((await attemptRefund(result.refundId)) === 'refunded') result.row.payment.status = 'refunded';
  }
  return { order: toOrder(result.row, await commerceConfig()), balance: result.balance, already: result.already };
}

/**
 * The same undo, asked for by an operator rather than by the member (RULES
 * R10 — support's side of it).
 *
 * Deliberately the same function: coins back, stock back, the coupon back to
 * the pool, the gateway refunded, and the member told. A second cancel path
 * written for the operator's surface is how the two drift until one of them
 * forgets the stock.
 */
export async function cancelOrderAsOperator(
  orderId: string,
  userId: string,
  actor: string,
  reason: string,
): Promise<{ order: Order; balance: number; already: boolean }> {
  const result = await releaseOrder(orderId, userId, 'admin', `${actor}|${reason}`);
  if (!result.already) {
    await notifyOrder({ userId, delivery: result.order.delivery }, {
      title: 'Order cancelled',
      message: result.order.coinsUsed > 0
        ? `${result.order.coinsUsed} coins are back in your wallet${result.order.payment.status === 'refunded' ? ', and the payment is being refunded' : ''}.`
        : result.order.payment.status === 'refunded' ? 'The payment is being refunded.' : 'Nothing was charged.',
      dedupeKey: `order-cancelled:${orderId}`,
    });
  }
  return result;
}

/**
 * How long past its window an order may be kept while the gateway cannot be
 * asked about it. Past this it is released anyway — the stock and coins
 * cannot be held forever on a gateway outage — and a payment that turns up
 * later is refunded by the late-payment path.
 */
const GATEWAY_LOOKUP_GRACE_MS = 6 * 60 * 60_000;

/**
 * Lets go of orders whose payment window closed without a payment: the
 * stock back on the shelf, the coins back in the wallet. Run by the
 * scheduler; each is released alone, so one that fails does not hold the
 * rest.
 *
 * "Without a payment" is asked of the gateway first (RULES R12). The app's
 * proof is not the only sign an order was paid: a member can pay and lose
 * the phone, the network or the app before the proof is sent. Released
 * blind, that order's money would be kept for nothing. A captured payment
 * found here pays the order instead; a second one found beside it is a
 * double charge and is refunded.
 */
export async function expireUnpaidOrders(now = new Date()): Promise<{ released: number; paid: number }> {
  const rows = await OrderModel.find(
    { status: 'pending_payment', 'payment.expiresAt': { $lt: now } },
    { _id: 1, userId: 1, 'payment.providerOrderId': 1, 'payment.expiresAt': 1 },
  ).lean();
  let released = 0;
  let paid = 0;
  for (const row of rows) {
    try {
      if (row.payment?.providerOrderId) {
        const captured = await capturedPayments(row.payment.providerOrderId);
        if (captured === null) {
          const overdue = now.getTime() - (row.payment.expiresAt?.getTime() ?? now.getTime());
          if (overdue < GATEWAY_LOOKUP_GRACE_MS) continue; // ask again next hour
          logger.warn({ orderId: row._id }, 'commerce.expire_without_gateway_answer');
        } else if (captured.length > 0) {
          for (const payment of captured) {
            const settled = await settleCapturedPayment(row._id, row.userId, payment, 'system');
            if (settled.kind === 'paid') paid += 1;
          }
          continue;
        }
      }
      const result = await releaseOrder(row._id, row.userId, 'system', 'payment_expired');
      if (!result.already) {
        released += 1;
        await notifyOrder({ userId: row.userId, delivery: result.order.delivery }, {
          title: 'Order expired',
          message: 'The payment window closed, so the order was released. Your coins are back in your wallet.',
          dedupeKey: `order-expired:${row._id}`,
        });
      }
    } catch (err) {
      logger.error({ err, orderId: row._id }, 'commerce.expire_failed');
    }
  }
  return { released, paid };
}

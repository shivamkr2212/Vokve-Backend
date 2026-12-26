import { Schema, model } from 'mongoose';
import { orderStatusSchema, reviewReportReasonSchema, shopBadgeSchema } from '../../contracts/index.js';

export const ORDER_STATUSES = orderStatusSchema.options;
export const REVIEW_REPORT_REASONS = reviewReportReasonSchema.options;

/**
 * The shelves themselves (RULES R9), and the subcategories filed under each.
 *
 * They were a zod enum until an operator needed a fifth one: four names in
 * a contract meant adding a shelf was a code change and an app release.
 * Now a shelf is a row, `_id` is the slug an item's `category` holds, and
 * the app is told the label and the icon to draw it with — so a shelf added
 * this afternoon appears on a phone installed last month.
 *
 * Subcategories live in an array on the shelf rather than a collection of
 * their own: an item files itself under one by *name*, there are a handful
 * per shelf, and every read of them is a read of the shelf anyway. Renaming
 * one is therefore two writes — this array, and the items that hold it.
 */
const shopCategoryDocument = new Schema(
  {
    /** The slug, and the value every item's `category` carries. Fixed once created. */
    _id: { type: String, required: true },
    /** What a member reads: "Clothes" over `clothing`. */
    name: { type: String, required: true },
    description: { type: String, default: '' },
    /**
     * The glyph the app draws it with. Checked where it is written
     * (`shopCategoryIconSchema`) rather than by an enum here, because the
     * app already falls back to a plain tile for a key it does not know —
     * a stricter rule at this layer would only turn that into a 500.
     */
    icon: { type: String, default: 'category' },
    /** Smallest first, in the filter row and the tile grid. */
    sort: { type: Number, default: 0 },
    /** Off the shelf: the app is not told about it, and nothing new may be filed under it. */
    active: { type: Boolean, default: true },
    /**
     * The department it hangs under — Men, Women, Kids, Sports — as the
     * slug of a `shop_departments` row; null for a shelf nobody has placed
     * yet, which the app lists under "More" rather than losing (D-127).
     */
    department: { type: String, default: null },
    /** A square photo for its tile, from the image library; null draws the icon. */
    imageUrl: { type: String, default: null },
    subcategories: {
      type: [
        {
          _id: false,
          /** The exact string the items carry. */
          name: { type: String, required: true },
          sort: { type: Number, default: 0 },
          active: { type: Boolean, default: true },
        },
      ],
      default: [],
    },
  },
  { timestamps: true, collection: 'shop_categories' },
);
shopCategoryDocument.index({ active: 1, sort: 1 });
export const ShopCategoryModel = model('ShopCategory', shopCategoryDocument);

/**
 * The top of the shop's tree (RULES R9, D-127): Men, Women, Kids, Sports —
 * what a shopper picks before they pick a shelf.
 *
 * A collection of its own rather than shelves with a parent, because the
 * two are never the same kind of thing: an item is filed on a shelf and
 * never on a department, and every query that reads shelves would
 * otherwise have to step round the rows that are not shelves. A department
 * holds shelves; a shelf holds subcategories; an item sits on one shelf
 * and may be listed on others (`alsoIn`).
 */
const shopDepartmentDocument = new Schema(
  {
    /** The slug a shelf's `department` carries. Fixed once created. */
    _id: { type: String, required: true },
    name: { type: String, required: true },
    description: { type: String, default: '' },
    /** A key from `shopCategoryIconSchema`, checked where it is written. */
    icon: { type: String, default: 'category' },
    /** A square photo for its tile, from the image library; null draws the icon. */
    imageUrl: { type: String, default: null },
    sort: { type: Number, default: 0 },
    /** Off: the app is not told about it, and its shelves read as unplaced. */
    active: { type: Boolean, default: true },
  },
  { timestamps: true, collection: 'shop_departments' },
);
shopDepartmentDocument.index({ active: 1, sort: 1 });
export const ShopDepartmentModel = model('ShopDepartment', shopDepartmentDocument);

/** The catalogue (ARCHITECTURE §6 commerce). `_id` is the slug the client already keys on. */
const shopItemSchema = new Schema(
  {
    _id: { type: String, required: true },
    title: { type: String, required: true },
    description: { type: String, default: '' },
    /** Selling price and, when discounted, the list price it is struck against — both paise (RULES R11). */
    price: { type: Number, required: true, min: 1 },
    mrp: { type: Number, default: null },
    /**
     * What it costs when coins pay all of it, where somebody set that
     * figure. Null is not missing: it means the price in coins, rounded up
     * at ⚙ `commerce.coinValuePaise` — the till's own arithmetic.
     */
    coinPrice: { type: Number, default: null, min: 0 },
    /** The shelf's slug: a row in `shop_categories`, validated on the way in rather than by an enum here. */
    category: { type: String, required: true },
    emoji: { type: String, default: '🎁' },
    imageUrl: { type: String, default: null },
    badge: { type: String, enum: [...shopBadgeSchema.options, null], default: null },
    isDeal: { type: Boolean, default: false },
    /** `coins` / `money` / `mixed` for this item alone; null follows ⚙ `commerce.paymentMode` (RULES R11). */
    paymentMode: { type: String, default: null },
    featured: { type: Boolean, default: false },
    subcategory: { type: String, default: null },
    /**
     * The other places it is listed (D-127): a men's running tee lives on
     * Men › Clothing › T-shirts and is also found under Sports › Running.
     * The item is still one row with one stock count; these are only more
     * doors to it. `category`/`subcategory` above stay the main place — the
     * one the product page's trail names and the panel files it under.
     */
    alsoIn: {
      type: [{ _id: false, category: { type: String, required: true }, subcategory: { type: String, default: null } }],
      default: [],
    },
    tags: { type: [String], default: [] },
    /** The sizes it comes in; empty for one-size. A line records the one chosen. */
    sizes: { type: [String], default: [] },
    /** Likewise the colours, by name; the hex only draws the swatch. */
    colors: { type: [{ _id: false, name: { type: String, required: true }, hex: { type: String, required: true } }], default: [] },
    /** Product photos, the cover first. `imageUrl` is the older single photo and is read as a one-photo gallery. */
    images: { type: [String], default: [] },
    ribbon: { type: String, default: null },
    /** The product page's facts: by the price, under "Key Features", and under "Product Information". */
    highlights: { type: [{ _id: false, icon: String, label: String, value: String }], default: [] },
    features: { type: [{ _id: false, icon: String, title: String, caption: String }], default: [] },
    specs: { type: [{ _id: false, icon: String, label: String, value: String }], default: [] },
    /**
     * The promises around it (D-130). `handlingDays` is added to the delivery
     * window for a product that takes longer to send; `sellerName` replaces
     * the shop's seller; `returnDays` null follows ⚙ `commerce.returnWindowDays`
     * and 0 is "No return"; `warranty` null is none.
     */
    handlingDays: { type: Number, default: 0, min: 0 },
    sellerName: { type: String, default: null },
    returnDays: { type: Number, default: null, min: 0 },
    warranty: {
      type: new Schema({ summary: { type: String, required: true }, details: { type: String, default: null } }, { _id: false }),
      default: null,
    },
    /** Maker, packer, importer, origin, generic name, net quantity — "All details" (D-130). */
    manufacturerInfo: {
      type: new Schema(
        {
          manufacturer: { type: String, default: null },
          packer: { type: String, default: null },
          importer: { type: String, default: null },
          countryOfOrigin: { type: String, default: null },
          genericName: { type: String, default: null },
          netQuantity: { type: String, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    /** What "popular" sorts by: orders placed, bumped by fulfilment; seeded with a starting figure. */
    popularity: { type: Number, default: 0 },
    /** Denormalised from `reviews` on every write, so a list never joins them (RULES R15). */
    ratingAverage: { type: Number, default: 0 },
    ratingCount: { type: Number, default: 0 },
    /** When the item first went on sale — "newest" sorts by it, separately from the row's own timestamps. */
    listedAt: { type: Date, default: Date.now },
    active: { type: Boolean, default: true },
    sort: { type: Number, default: 0 },
  },
  { timestamps: true, collection: 'shop_items' },
);
shopItemSchema.index({ active: 1, category: 1, sort: 1 });
shopItemSchema.index({ active: 1, 'alsoIn.category': 1 });
shopItemSchema.index({ active: 1, popularity: -1 });
shopItemSchema.index({ active: 1, price: 1 });
export const ShopItemModel = model('ShopItem', shopItemSchema);

/**
 * The basket, one document per user (RULES R14). Lines are references, not
 * snapshots: a price that changes while something sits in the basket is
 * the new price at checkout, which is what a shopper expects of a basket
 * and the opposite of what they expect of an order.
 */
const cartSchema = new Schema(
  {
    _id: { type: String, required: true }, // userId
    lines: [{
      _id: false,
      itemId: { type: String, required: true },
      quantity: { type: Number, required: true, min: 1 },
      size: { type: String, default: null },
      color: { type: String, default: null },
      addedAt: { type: Date, default: Date.now },
    }],
    /** The coupon the member applied (RULES R16), kept while it stops applying so it returns when the basket qualifies. */
    couponCode: { type: String, default: null },
  },
  { timestamps: true, collection: 'carts' },
);
export const CartModel = model('Cart', cartSchema);

/** One row per saved item, keyed so a second save of the same item is a no-op rather than a duplicate. */
const wishlistSchema = new Schema(
  {
    _id: { type: String, required: true }, // `${userId}:${itemId}`
    userId: { type: String, required: true },
    itemId: { type: String, required: true },
    addedAt: { type: Date, default: Date.now },
    /**
     * Whether crossing this item's coin goal should tell the member (RULES
     * M12). False once told, true again once the wallet drops back below
     * it — so a goal reached, spent and reached again is said twice, and a
     * balance hovering around it is not said every hour. Unset on rows
     * saved before the alert existed: the first check sets it without
     * telling, so nobody is told on launch day about something they could
     * already afford.
     */
    goalArmed: { type: Boolean, default: undefined },
    /** When the member was last told; the cooldown is read from this. */
    goalAlertedAt: { type: Date, default: null },
  },
  { collection: 'wishlists', versionKey: false },
);
wishlistSchema.index({ userId: 1, addedAt: -1 });
wishlistSchema.index({ goalArmed: 1, userId: 1 });
export const WishlistModel = model('Wishlist', wishlistSchema);

/**
 * Reviews (RULES R15): one per user per item — the unique index is the
 * rule — edited in place rather than added to. `verified` is set at write
 * time from the user's orders and never revisited: a review written after
 * buying stays a buyer's review even if the order is later refunded.
 */
const reviewSchema = new Schema(
  {
    _id: { type: String, required: true },
    itemId: { type: String, required: true },
    userId: { type: String, required: true },
    authorName: { type: String, required: true },
    rating: { type: Number, required: true, min: 1, max: 5 },
    title: { type: String, default: null },
    body: { type: String, required: true },
    verified: { type: Boolean, default: false },
    /**
     * Photos with it (D-130): media ids in `media` (kind `review`), each
     * approved, waiting, or not published. Only approved ones reach other
     * members; the bytes of a rejected one are deleted.
     */
    photos: {
      type: [{ _id: false, id: { type: String, required: true }, status: { type: String, enum: ['approved', 'pending', 'rejected'], default: 'pending' }, at: { type: Date, default: Date.now } }],
      default: [],
    },
    /**
     * Members who reported it (D-140), one entry each. Kept after the team
     * has looked, because a reporter never sees the review again.
     */
    reports: {
      type: [{ _id: false, userId: { type: String, required: true }, reason: { type: String, enum: REVIEW_REPORT_REASONS, required: true }, note: { type: String, default: null }, at: { type: Date, default: Date.now } }],
      default: [],
    },
    /** The newest report. Later than `reportsSeenAt` (or that unset) puts it in the panel's queue. */
    reportedAt: { type: Date, default: null },
    /** When the team last looked at its reports and kept it. */
    reportsSeenAt: { type: Date, default: null },
    /** Off the product page for everyone but its writer: enough open reports (⚙ `productPage.reviewReportsToHide`). */
    hiddenAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'reviews' },
);
reviewSchema.index({ 'photos.status': 1, updatedAt: -1 });
reviewSchema.index({ itemId: 1, userId: 1 }, { unique: true });
reviewSchema.index({ itemId: 1, createdAt: -1 });
reviewSchema.index({ itemId: 1, rating: -1, createdAt: -1 });
// The panel's report queue (D-140).
reviewSchema.index({ reportedAt: -1 }, { partialFilterExpression: { reportedAt: { $type: 'date' } } });
export const ReviewModel = model('Review', reviewSchema);

/**
 * Stock, one row per item. The `min: 0` validator is the last line: the
 * conditional `findOneAndUpdate` in `redeem()` is what actually stops two
 * buyers taking the last unit (RULES R2, R8).
 */
const inventorySchema = new Schema(
  {
    _id: { type: String, required: true },
    onHand: { type: Number, default: 0, min: 0 },
    lowStockAt: { type: Number, default: 5 },
  },
  { timestamps: true, collection: 'shop_inventory' },
);
export const ShopInventoryModel = model('ShopInventory', inventorySchema);

/** The address book (RULES R4). Soft-deleted: an order's snapshot outlives the row. */
const addressSchema = new Schema(
  {
    _id: { type: String, required: true },
    userId: { type: String, required: true },
    label: { type: String, required: true },
    name: { type: String, required: true },
    phone: { type: String, required: true },
    line1: { type: String, required: true },
    line2: { type: String, default: '' },
    city: { type: String, required: true },
    state: { type: String, required: true },
    postalCode: { type: String, required: true },
    country: { type: String, default: 'IN' },
    isDefault: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'addresses' },
);
addressSchema.index({ userId: 1, isDefault: 1 });
// The shared-doorstep check at every checkout (RULES A19, `integrity/economic`)
// asks for the live addresses on one PIN; without this it read every address
// any member ever saved, once per order (D-143).
addressSchema.index({ postalCode: 1, deletedAt: 1 });
export const AddressModel = model('Address', addressSchema);

/** The money side of an order (RULES R12): what the gateway was asked for and where it stands. */
const paymentSchema = new Schema(
  {
    provider: { type: String, default: null },
    /** How the member chose to pay (RULES R12); null on orders from before the payment page. */
    method: { type: String, default: null },
    status: { type: String, default: 'not_required' },
    amount: { type: Number, default: 0 },
    currency: { type: String, default: 'INR' },
    providerOrderId: { type: String, default: null },
    providerPaymentId: { type: String, default: null },
    paidAt: { type: Date, default: null },
    /** An unpaid order is released after this by the scheduler. */
    expiresAt: { type: Date, default: null },
    refundedAt: { type: Date, default: null },
  },
  { _id: false },
);

/** Who is still to be told an order was placed (RULES R30, `orderNews.service.ts`). */
const orderNewsSchema = new Schema(
  {
    /** Who has been sent it: ids of `order_alert_recipients`, the buyer's among them. */
    sent: { type: [String], default: [] },
    /** Whose address turned it down for good. */
    refused: { type: [String], default: [] },
    attempts: { type: Number, default: 0 },
    /** When it is due to be sent; null once there is nothing left to send. */
    nextAttemptAt: { type: Date, default: null },
  },
  { _id: false },
);

/**
 * An order and its history in one document (ARCHITECTURE §6): the items and
 * the address are snapshots, so a catalogue edit or a deleted address never
 * rewrites what was bought or where it went; `events` is every state change
 * (RULES R5), which is what support reads.
 */
const orderSchema = new Schema(
  {
    _id: { type: String, required: true },
    /** The reference a member reads out — `VKV2609191234`. Display only; `_id` is the key. */
    number: { type: String, required: true },
    userId: { type: String, required: true },
    status: { type: String, enum: ORDER_STATUSES, default: 'placed' },
    currency: { type: String, default: 'INR' },
    /** The till's figures at the time, all paise (RULES R11–R13). */
    subtotal: { type: Number, required: true, min: 0 },
    discount: { type: Number, default: 0, min: 0 },
    shipping: { type: Number, default: 0, min: 0 },
    total: { type: Number, required: true, min: 0 },
    coinsUsed: { type: Number, default: 0, min: 0 },
    coinsValue: { type: Number, default: 0, min: 0 },
    payable: { type: Number, required: true, min: 0 },
    /** `{ code, title, discount }` as it was placed with (RULES R16); null for none. */
    coupon: { type: Schema.Types.Mixed, default: null },
    /** The coin rows of an order placed in a coins-only shop; null otherwise. */
    inCoins: { type: Schema.Types.Mixed, default: null },
    /** `{ instructions, whatsappUpdates, leaveAtDoor }` as the member asked (RULES R17); null on older orders. */
    delivery: { type: Schema.Types.Mixed, default: null },
    payment: { type: paymentSchema, required: true, default: () => ({}) },
    items: [{
      _id: false,
      itemId: { type: String, required: true },
      title: { type: String, required: true },
      emoji: { type: String, default: '🎁' },
      image: { type: String, default: null },
      coinPrice: { type: Number, default: 0 },
      quantity: { type: Number, required: true, min: 1 },
      size: { type: String, default: null },
      color: { type: String, default: null },
      price: { type: Number, required: true, min: 1 },
      mrp: { type: Number, default: null },
      /** The product's own return days when it was ordered (D-130); absent where it followed the shop's. */
      returnDays: { type: Number, default: undefined },
      /** What this line was paid with (RULES R11), as the till split it. */
      coinsUsed: { type: Number, default: 0 },
      coinsValue: { type: Number, default: 0 },
      moneyPaid: { type: Number, default: 0 },
    }],
    addressSnapshot: { type: Schema.Types.Mixed, required: true },
    addressId: { type: String, default: null },
    /** `{ from, to }` as promised when it was placed; null on orders from before. */
    estimatedDelivery: { type: Schema.Types.Mixed, default: null },
    placedAt: { type: Date, default: Date.now },
    trackingRef: { type: String, default: null },
    notes: { type: String, default: null },
    events: [{
      _id: false,
      from: { type: String, default: null },
      to: { type: String, required: true },
      actor: { type: String, required: true },
      at: { type: Date, default: Date.now },
    }],
    /** The ledger row that paid the coins part, and the refund row if cancelled. */
    ledgerId: { type: String, default: null },
    refundLedgerId: { type: String, default: null },
    /**
     * The app's `Idempotency-Key` for the checkout that placed it. The
     * request-level replay forgets a key whose answer was an error, and an
     * error can come *after* the order was committed (a crash, a notifier
     * failing) — so the order itself answers for the key too, and a retry
     * finds it rather than placing a second one (RULES R2).
     */
    idempotencyKey: { type: String, default: null },
    /** Set when it becomes `placed`; absent before that, and on orders from before R30, which are never announced. */
    news: { type: orderNewsSchema, default: undefined },
  },
  { timestamps: true, collection: 'orders' },
);
// The news still to go out: a handful of rows, whatever the size of the order book.
orderSchema.index({ 'news.nextAttemptAt': 1 }, { partialFilterExpression: { 'news.nextAttemptAt': { $type: 'date' } } });
orderSchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } });
orderSchema.index({ userId: 1, placedAt: -1 });
// Support looks an order up by the number a member reads out — and two
// orders never answer to one (D-143). A database from before this holds the
// plain index of the same name; `npm run orders:unique-numbers` swaps it.
orderSchema.index({ number: 1 }, { unique: true });
orderSchema.index({ status: 1, placedAt: -1 });
orderSchema.index({ status: 1, 'payment.expiresAt': 1 });
orderSchema.index({ userId: 1, 'items.itemId': 1 });
export const OrderModel = model('Order', orderSchema);

/**
 * How many order numbers each day has handed out (D-143): `_id` is the day
 * as the number spells it (`261213`), `seq` the last one taken. One atomic
 * `$inc` per order, outside the checkout's transaction, so the counter is
 * never one of the documents two checkouts conflict on.
 */
const orderNumberDaySchema = new Schema(
  {
    _id: { type: String, required: true },
    seq: { type: Number, default: 0 },
  },
  { collection: 'order_number_days', versionKey: false },
);
export const OrderNumberDayModel = model('OrderNumberDay', orderNumberDaySchema);

/**
 * Money owed back through the gateway, one row per payment (RULES R6, R12).
 *
 * The coins side of a cancel is a ledger row written in the same
 * transaction as the cancel, so it cannot be lost. The money side is a call
 * to somebody else's server, which cannot join a transaction — so the
 * *intention* is written here inside it, and the call is made after. A
 * refund the gateway refuses, or one the process dies before making, is
 * still here, and the hourly sweep tries it again until it goes through or
 * support is told. `_id` is the order and the payment together, so the same
 * payment is never owed back twice.
 */
const paymentRefundSchema = new Schema(
  {
    _id: { type: String, required: true }, // `${orderId}:${providerPaymentId}`
    orderId: { type: String, required: true },
    userId: { type: String, required: true },
    provider: { type: String, default: null },
    providerPaymentId: { type: String, required: true },
    /** Paise. */
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'INR' },
    /** `cancelled`, `admin_refund`, `late_payment` (it came after the order was released) or `duplicate_payment`. */
    reason: { type: String, required: true },
    status: { type: String, enum: ['pending', 'refunded', 'failed'], default: 'pending' },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: null },
    /** Held by whoever is calling the gateway right now, so two never call it at once. */
    lockedUntil: { type: Date, default: null },
    /** When the sweep may try again; null once it has given up and support has been told. */
    nextAttemptAt: { type: Date, default: () => new Date() },
    refundedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'payment_refunds', versionKey: false },
);
paymentRefundSchema.index({ status: 1, nextAttemptAt: 1 });
paymentRefundSchema.index({ orderId: 1 });
export const PaymentRefundModel = model('PaymentRefund', paymentRefundSchema);

/**
 * Coupons (RULES R16). `_id` is the code, upper-case. One takes a share of
 * the goods (`percent`, capped at `maxDiscount`) or a fixed sum (`flat`)
 * off an order whose goods reach `minSubtotal`, between its dates, while
 * `redemptions` is under `maxRedemptions` and the member is under
 * `perUserLimit`. Operators write them; the seed only adds a starter pair.
 */
const couponSchema = new Schema(
  {
    _id: { type: String, required: true },
    /** What the member reads: "10% off, up to ₹150". */
    title: { type: String, required: true },
    kind: { type: String, enum: ['percent', 'flat'], required: true },
    /** 1–100 for `percent`; paise for `flat`. */
    value: { type: Number, required: true, min: 1 },
    /** Paise; the most a `percent` coupon takes off. Null for no cap. */
    maxDiscount: { type: Number, default: null },
    /** Paise of goods, at selling price before the coupon, the order must reach. */
    minSubtotal: { type: Number, default: 0 },
    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
    /** Across every member; null for no limit. Counted at checkout, given back on cancel. */
    maxRedemptions: { type: Number, default: null },
    redemptions: { type: Number, default: 0, min: 0 },
    perUserLimit: { type: Number, default: 1, min: 1 },
    active: { type: Boolean, default: true },
  },
  { timestamps: true, collection: 'coupons' },
);
export const CouponModel = model('Coupon', couponSchema);

/**
 * How many of one member's orders hold one coupon: `_id` is
 * `${code}:${userId}`. The checkout's conditional `$inc` on this row is
 * what holds the per-member limit when two orders race.
 */
const couponUsageSchema = new Schema(
  {
    _id: { type: String, required: true },
    code: { type: String, required: true },
    userId: { type: String, required: true },
    count: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true, collection: 'coupon_usage' },
);
export const CouponUsageModel = model('CouponUsage', couponUsageSchema);

/**
 * A member's delivery preferences (RULES R17), one row per member: the
 * defaults the shipping page opens with. Each order keeps its own copy, so
 * changing these never rewrites an order already placed.
 */
const deliveryPreferencesSchema = new Schema(
  {
    _id: { type: String, required: true }, // userId
    instructions: { type: String, default: '' },
    whatsappUpdates: { type: Boolean, default: false },
    leaveAtDoor: { type: Boolean, default: false },
  },
  { timestamps: true, collection: 'delivery_preferences' },
);
export const DeliveryPreferencesModel = model('DeliveryPreferences', deliveryPreferencesSchema);

/**
 * Banners on product pages (RULES R21, D-128): an offer or a promotion, a
 * picture or words on a coloured card, shown on every product or only on
 * some — a department's, a shelf's, a list of items. Ordered by `priority`,
 * higher first; scheduled by `startsAt`/`endsAt`. `shown` counts the times
 * a page was handed it, `taps` the taps reported back.
 */
const shopBannerSchema = new Schema(
  {
    _id: { type: String, required: true },
    /** Only the team sees it. */
    name: { type: String, required: true },
    /** `ad` is a sponsored product (D-130), shown where `placements` say rather than in a banner row. */
    kind: { type: String, enum: ['offer', 'promotion', 'ad'], required: true },
    enabled: { type: Boolean, default: true },
    /** The product an ad advertises; null for an ad for no one product. */
    itemId: { type: String, default: null },
    /** Where an ad shows: `shop`, `browse`, `search`, `product`. Empty on the banner rows. */
    placements: { type: [String], default: [] },
    priority: { type: Number, default: 0 },
    imageUrl: { type: String, default: null },
    title: { type: String, default: null },
    subtitle: { type: String, default: null },
    ctaLabel: { type: String, default: null },
    couponCode: { type: String, default: null },
    link: { type: String, default: null },
    tone: { type: String, enum: ['brand', 'accent', 'success', 'dark'], default: 'brand' },
    /** Where it shows. All three empty is every product; otherwise a product matching any one. */
    departments: { type: [String], default: [] },
    categories: { type: [String], default: [] },
    items: { type: [String], default: [] },
    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
    counters: {
      shown: { type: Number, default: 0 },
      taps: { type: Number, default: 0 },
    },
    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  { timestamps: true, collection: 'shop_banners', versionKey: false },
);
shopBannerSchema.index({ enabled: 1, kind: 1, priority: -1 });
export const ShopBannerModel = model('ShopBanner', shopBannerSchema);

/**
 * Questions about a product (RULES R22, D-128). A member asks; the team
 * answers from the panel, and only then is it public. `authorName` is the
 * asker's first name at the time, like a review's.
 */
const shopQuestionSchema = new Schema(
  {
    _id: { type: String, required: true },
    itemId: { type: String, required: true },
    /** Null for one the team wrote itself — a product's own FAQ. */
    userId: { type: String, default: null },
    authorName: { type: String, required: true },
    question: { type: String, required: true },
    status: { type: String, enum: ['pending', 'answered', 'rejected'], default: 'pending' },
    answer: { type: String, default: null },
    answeredBy: { type: String, default: null },
    answeredAt: { type: Date, default: null },
    /** The staff account behind the answer, for the audit trail; never sent to the app. */
    answeredByStaff: { type: String, default: null },
  },
  { timestamps: true, collection: 'shop_questions', versionKey: false },
);
shopQuestionSchema.index({ itemId: 1, status: 1, answeredAt: -1 });
shopQuestionSchema.index({ status: 1, createdAt: 1 });
shopQuestionSchema.index({ userId: 1, itemId: 1 });
export const ShopQuestionModel = model('ShopQuestion', shopQuestionSchema);

/**
 * What a member opened in the shop (RULES R21): one row per member per
 * item, `_id` `${userId}:${itemId}`, moved to the top on every open. Read
 * back as "Recently viewed", and by the panel as a product's views. Rows
 * expire after a year whatever ⚙ `productPage.recentlyViewedDays` says;
 * the setting decides how far back the shelf reads.
 */
const shopItemViewSchema = new Schema(
  {
    _id: { type: String, required: true },
    userId: { type: String, required: true },
    itemId: { type: String, required: true },
    viewedAt: { type: Date, required: true },
    views: { type: Number, default: 0 },
  },
  { collection: 'shop_item_views', versionKey: false },
);
shopItemViewSchema.index({ userId: 1, viewedAt: -1 });
shopItemViewSchema.index({ itemId: 1 });
shopItemViewSchema.index({ viewedAt: 1 }, { expireAfterSeconds: 365 * 24 * 3600 });
export const ShopItemViewModel = model('ShopItemView', shopItemViewSchema);

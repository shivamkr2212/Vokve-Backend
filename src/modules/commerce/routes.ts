import { Router } from 'express';
import { z } from 'zod';
import { orderFilterSchema, paymentMethodSchema, purchaseLineSchema, shopCategorySchema, shopSortSchema } from '../../contracts/index.js';
import { getConfig } from '../../config/remote.js';
import { Errors } from '../../lib/errors.js';
import { requireAuth } from '../../middleware/auth.js';
import { requireDevice } from '../../middleware/device.js';
import { idempotent } from '../../middleware/idempotency.js';
import { rateLimit } from '../../middleware/rateLimit.js';
import { validate } from '../../middleware/validate.js';
import { suggestShopItems } from './recommend.service.js';
import { askQuestion, deleteOwnQuestion, listQuestions, questionBody } from './questions.service.js';
import { relatedFor, tapBanner } from './related.service.js';
import { requireVerifiedContacts } from '../../middleware/verified.js';
import {
  addToWishlist, addressBody, cancelOrder, catalogueForApp, checkout, clearCart, countOrders, createAddress, deleteAddress, deleteReview, getCart, getOrder,
  applyCoupon, deliveryPreferencesBody, getDeliveryPreferences, itemForApp, listAddresses, shopTreeForApp, listOrders, listReviews, listWishlist, payOrder, quote, removeCartLine, removeCoupon,
  removeFromWishlist, reorder, reportReview, reviewBody, reviewReportBody, setCartLine, setDefaultAddress, setDeliveryPreferences, shopConfig, updateAddress, upsertReview, wishlistIds,
  changeOrderAddress, productDelivery, reviewPhotoBody, uploadReviewPhoto,
} from './service.js';
import { adsFor } from './ads.service.js';
import { placeOfPin } from './pinCodes.service.js';

export const commerceRouter = Router();
commerceRouter.use(['/shop', '/cart', '/wishlist', '/checkout', '/orders', '/me/addresses', '/me/delivery-preferences', '/postal-codes'], requireAuth, requireDevice);

// ─── Catalogue ─────────────────────────────────────────────────────────────

const flag = z.enum(['true', 'false']).optional();
const itemsQuery = z.object({
  /** Everything listed under one department — Men, Women, Kids, Sports (D-127). */
  department: z.string().trim().min(1).max(40).optional(),
  category: shopCategorySchema.optional(),
  subcategory: z.string().trim().max(40).optional(),
  deals: flag,
  featured: flag,
  inStock: flag,
  q: z.string().trim().max(60).optional(),
  sort: shopSortSchema.optional(),
  /** Paise, inclusive. */
  minPrice: z.coerce.number().int().nonnegative().optional(),
  maxPrice: z.coerce.number().int().positive().optional(),
  /** 1–5: items rated at least this. */
  minRating: z.coerce.number().min(1).max(5).optional(),
  cursor: z.string().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/**
 * One endpoint for the shelf, a category page, the deals page and search:
 * the same list, differently narrowed and ordered, so a screen that mixes
 * them — search within a category, under a price, sorted by rating — needs
 * no second call.
 */
commerceRouter.get('/shop/items', validate('query', itemsQuery), async (req, res) => {
  const q = req.query as unknown as z.infer<typeof itemsQuery>;
  res.json(await catalogueForApp({
    department: q.department, category: q.category, subcategory: q.subcategory, deals: q.deals === 'true', featured: q.featured === 'true',
    inStock: q.inStock === 'true', q: q.q, sort: q.sort, minPrice: q.minPrice, maxPrice: q.maxPrice, minRating: q.minRating,
    cursor: q.cursor, limit: q.limit,
  }));
});

/**
 * What the shop puts in front of this member, and why (RULES R19).
 *
 * Unlike the shelves beside it, this one is *about* the caller: their own
 * orders, their saved items and the coins they hold today. Everything here
 * is already behind auth, so the only thing worth saying is that this
 * route has nothing to fall back on without a member — an unsigned-in
 * shelf is still a shelf, an unsigned-in recommendation is nothing.
 */
commerceRouter.get('/shop/suggestions', async (req, res) => {
  res.json(await suggestShopItems(req.ctx.userId!));
});

/**
 * The shelves, and beside them the departments they hang under (D-127):
 * the whole tree in one read. `departments` is a sibling of `data` rather
 * than a new route so that a build from before departments — which reads
 * `data` alone — is answered exactly as it was.
 */
commerceRouter.get('/shop/categories', async (_req, res) => {
  const tree = await shopTreeForApp();
  res.json({ data: tree.categories, departments: tree.departments, nextCursor: null });
});

/** The till's rules (RULES R11–R13), so the app draws a price split the way the server will charge it. */
commerceRouter.get('/shop/config', async (_req, res) => {
  res.json(await shopConfig());
});

commerceRouter.get('/shop/items/:id', async (req, res) => {
  const [item, config] = await Promise.all([itemForApp(req.params.id as string), getConfig()]);
  // The link the app's Share button sends (RULES WB4): the website's
  // product page, which a phone with the app opens in the app instead.
  res.json({ ...item, shareUrl: `${config.web.productUrlBase.replace(/\/+$/, '')}/${encodeURIComponent(item.id)}` });
});

/**
 * Everything a product page draws under the item (RULES R21): the layout,
 * the banners for this product, and the similar / bought-with / picked /
 * recently-viewed shelves. Reading it is also the member opening the page,
 * which is what "Recently viewed" and the panel's view counts are made of.
 */
commerceRouter.get('/shop/items/:id/related', async (req, res) => {
  res.json(await relatedFor(req.params.id as string, req.ctx.userId!));
});

/**
 * A product page's "Delivery details" (D-130): where it would go, when it
 * would arrive, who sells it, returns and warranty. `addressId` asks about
 * one of the member's addresses; without it, their default.
 */
const deliveryQuery = z.object({ addressId: z.string().trim().min(1).max(64).optional() });
commerceRouter.get('/shop/items/:id/delivery', validate('query', deliveryQuery), async (req, res) => {
  const q = req.query as unknown as z.infer<typeof deliveryQuery>;
  res.json(await productDelivery(req.ctx.userId!, req.params.id as string, q.addressId));
});

/**
 * The sponsored products for one place in the shop (D-130): its front, a
 * list (narrowed like the list is), or a search. A product page's come
 * with the rest of the page, from `/related`.
 */
const adsQuery = z.object({
  placement: z.enum(['shop', 'browse', 'search']),
  department: z.string().trim().min(1).max(40).optional(),
  category: shopCategorySchema.optional(),
  q: z.string().trim().max(60).optional(),
});
commerceRouter.get('/shop/ads', validate('query', adsQuery), async (req, res) => {
  const q = req.query as unknown as z.infer<typeof adsQuery>;
  res.json(await adsFor(q.placement, { department: q.department, category: q.category, q: q.q }));
});

/** A banner on a product page was tapped — or a sponsored product anywhere (D-130). */
commerceRouter.post('/shop/banners/:id/tap', rateLimit({ name: 'banner-tap-user', max: 120, windowSeconds: 3600, by: 'user' }), async (req, res) => {
  await tapBanner(req.params.id as string);
  res.json({ ok: true });
});

// ─── Questions (RULES R22) ─────────────────────────────────────────────────

const questionsQuery = z.object({
  cursor: z.string().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});

commerceRouter.get('/shop/items/:id/questions', validate('query', questionsQuery), async (req, res) => {
  const q = req.query as unknown as z.infer<typeof questionsQuery>;
  res.json(await listQuestions(req.params.id as string, req.ctx.userId!, q.cursor, q.limit));
});

/** Rate-limited per member: a question is a question, not a chat. */
commerceRouter.post(
  '/shop/items/:id/questions',
  rateLimit({ name: 'question-ask-user', max: 10, windowSeconds: 3600, by: 'user' }),
  validate('body', questionBody),
  async (req, res) => {
    res.status(201).json(await askQuestion(req.ctx.userId!, req.params.id as string, req.body));
  },
);

commerceRouter.delete('/shop/items/:id/questions/:questionId', async (req, res) => {
  await deleteOwnQuestion(req.ctx.userId!, req.params.id as string, req.params.questionId as string);
  res.json({ ok: true });
});

// ─── Reviews ───────────────────────────────────────────────────────────────

const reviewsQuery = z.object({
  sort: z.enum(['recent', 'top']).default('recent'),
  cursor: z.string().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});

commerceRouter.get('/shop/items/:id/reviews', validate('query', reviewsQuery), async (req, res) => {
  const q = req.query as unknown as z.infer<typeof reviewsQuery>;
  res.json(await listReviews(req.params.id as string, req.ctx.userId!, q.sort, q.cursor, q.limit));
});

/**
 * One photo for the reader's review (D-130), before the review is saved
 * with it. Base64 in JSON, like an avatar (RULES P10). Rate-limited per
 * member: a review is a few photos, not an album.
 */
commerceRouter.post(
  '/shop/items/:id/reviews/photos',
  rateLimit({ name: 'review-photo-user', max: 30, windowSeconds: 3600, by: 'user' }),
  validate('body', reviewPhotoBody),
  async (req, res) => {
    res.status(201).json(await uploadReviewPhoto(req.ctx.userId!, req.params.id as string, req.body));
  },
);

/** Create or replace the reader's own review — one per item (RULES R15). Rate-limited: a review is not a chat. */
commerceRouter.put('/shop/items/:id/reviews/me', rateLimit({ name: 'review-write-user', max: 10, windowSeconds: 3600, by: 'user' }), validate('body', reviewBody), async (req, res) => {
  res.json(await upsertReview(req.ctx.userId!, req.params.id as string, req.body));
});

commerceRouter.delete('/shop/items/:id/reviews/me', async (req, res) => {
  await deleteReview(req.ctx.userId!, req.params.id as string);
  res.json({ ok: true });
});

/**
 * Reports somebody else's review (D-140): the reporter stops seeing it, the
 * panel's queue gets it, and enough reports hide it until the team looks.
 */
commerceRouter.post(
  '/shop/items/:id/reviews/:reviewId/report',
  rateLimit({ name: 'review-report-user', max: 30, windowSeconds: 3600, by: 'user' }),
  validate('body', reviewReportBody),
  async (req, res) => {
    res.json(await reportReview(req.ctx.userId!, req.params.id as string, req.params.reviewId as string, req.body));
  },
);

// ─── Wishlist ──────────────────────────────────────────────────────────────

commerceRouter.get('/wishlist', async (req, res) => {
  res.json({ data: await listWishlist(req.ctx.userId!), nextCursor: null });
});

/** Just the ids, for marking hearts on any list without fetching the items again. */
commerceRouter.get('/wishlist/ids', async (req, res) => {
  res.json({ data: await wishlistIds(req.ctx.userId!), nextCursor: null });
});

commerceRouter.put('/wishlist/:itemId', async (req, res) => {
  await addToWishlist(req.ctx.userId!, req.params.itemId as string);
  res.json({ ok: true });
});

commerceRouter.delete('/wishlist/:itemId', async (req, res) => {
  await removeFromWishlist(req.ctx.userId!, req.params.itemId as string);
  res.json({ ok: true });
});

// ─── Cart ──────────────────────────────────────────────────────────────────

const cartLineBody = z.object({
  itemId: z.string().min(1),
  /** Zero removes the line. */
  quantity: z.number().int().min(0).max(10),
  size: z.string().max(12).nullable().optional(),
  color: z.string().max(24).nullable().optional(),
}).strict();

const cartLineQuery = z.object({ size: z.string().max(12).optional(), color: z.string().max(24).optional() });

commerceRouter.get('/cart', async (req, res) => {
  res.json(await getCart(req.ctx.userId!));
});

/** Sets a line's quantity — add, change, or remove at zero — and answers with the whole basket. */
commerceRouter.put('/cart/lines', validate('body', cartLineBody), async (req, res) => {
  const body = req.body as z.infer<typeof cartLineBody>;
  res.json(await setCartLine(req.ctx.userId!, { itemId: body.itemId, quantity: body.quantity, size: body.size ?? null, color: body.color ?? null }));
});

commerceRouter.delete('/cart/lines/:itemId', validate('query', cartLineQuery), async (req, res) => {
  const q = req.query as unknown as z.infer<typeof cartLineQuery>;
  res.json(await removeCartLine(req.ctx.userId!, req.params.itemId as string, q.size ?? null, q.color ?? null));
});

commerceRouter.delete('/cart', async (req, res) => {
  res.json(await clearCart(req.ctx.userId!));
});

const couponBody = z.object({ code: z.string().trim().min(1).max(24) }).strict();

/**
 * Puts a coupon on the basket (RULES R16); a code that does not apply is
 * refused with why. Rate-limited per member, so codes cannot be guessed by
 * trying them all.
 */
commerceRouter.put('/cart/coupon', rateLimit({ name: 'coupon-apply-user', max: 20, windowSeconds: 3600, by: 'user' }), validate('body', couponBody), async (req, res) => {
  res.json(await applyCoupon(req.ctx.userId!, (req.body as z.infer<typeof couponBody>).code));
});

commerceRouter.delete('/cart/coupon', async (req, res) => {
  res.json(await removeCoupon(req.ctx.userId!));
});

// ─── Checkout ──────────────────────────────────────────────────────────────

const coinsField = z.union([z.number().int().nonnegative(), z.literal('max')]);

const couponField = z.string().trim().min(1).max(24);

const quoteBody = z.object({
  lines: z.array(purchaseLineSchema).min(1).max(20),
  coins: coinsField.default('max'),
  /** Quoted with its `problem` when it does not apply, rather than refused. */
  couponCode: couponField.nullable().optional(),
}).strict();

/**
 * The till's arithmetic for some lines, with nothing placed — what "Buy now" shows first.
 * A product page asks once as it opens, so the ceiling is a browsing pace,
 * not a buying one (RULES Z3, D-143).
 */
commerceRouter.post('/checkout/quote', rateLimit({ name: 'quote-user', max: 120, windowSeconds: 60, by: 'user' }), validate('body', quoteBody), async (req, res) => {
  const body = req.body as z.infer<typeof quoteBody>;
  res.json(await quote(req.ctx.userId!, body.lines, body.coins, body.couponCode ?? null));
});

const checkoutBody = z.object({
  lines: z.array(purchaseLineSchema).min(1).max(20).optional(),
  fromCart: z.boolean().optional(),
  addressId: z.string().min(1),
  coins: z.number().int().nonnegative().default(0),
  /** The coupon the quote showed applying (RULES R16); refused if it no longer does. */
  couponCode: couponField.optional(),
  /** How it should be handed over (RULES R17); the saved preferences fill what is left out. */
  delivery: deliveryPreferencesBody.optional(),
  /** How the member chose to pay on the payment page (RULES R12). */
  paymentMethod: paymentMethodSchema.optional(),
  /** The step-up proof, when the coins ask for one (RULES O8). */
  stepUpToken: z.string().optional(),
}).strict().refine(b => Boolean(b.fromCart) !== Boolean(b.lines?.length), { message: 'Send either lines or fromCart.' });

/**
 * Both contacts proven first (RULES O5), then the idempotency replay, then
 * the transaction. The middleware order is the gate order: a user who has
 * not verified is told so before anything is held or stored.
 *
 * Before all of them, a ceiling per member (RULES Z3, D-143): a person
 * places a few orders a minute at most, a script on a sale's first minute
 * hundreds. Retries of one attempt count too, and stay far below it.
 */
commerceRouter.post('/checkout', rateLimit({ name: 'checkout-user', max: 10, windowSeconds: 60, by: 'user' }), requireVerifiedContacts, validate('body', checkoutBody), idempotent, async (req, res) => {
  const body = req.body as z.infer<typeof checkoutBody>;
  res.json(await checkout({
    userId: req.ctx.userId!, lines: body.lines, fromCart: body.fromCart, addressId: body.addressId, coins: body.coins, couponCode: body.couponCode,
    delivery: body.delivery, paymentMethod: body.paymentMethod, stepUpToken: body.stepUpToken,
    idempotencyKey: req.ctx.idempotencyKey, trustTier: req.ctx.trustTier, deviceId: req.ctx.deviceId, appVersion: req.ctx.appVersion,
    timezone: req.ctx.timezone,
  }));
});

// ─── Orders ────────────────────────────────────────────────────────────────

const ordersQuery = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  /** Which tab of the list is being read; the grouping is the server's. */
  status: orderFilterSchema.default('all'),
});

commerceRouter.get('/orders', validate('query', ordersQuery), async (req, res) => {
  const q = req.query as unknown as z.infer<typeof ordersQuery>;
  res.json(await listOrders(req.ctx.userId!, q.cursor, q.limit, q.status));
});

/** The shop's header figure (RULES R7): orders, not purchase rows. */
commerceRouter.get('/orders/count', async (req, res) => {
  res.json({ count: await countOrders(req.ctx.userId!) });
});

commerceRouter.get('/orders/:id', async (req, res) => {
  res.json(await getOrder(req.ctx.userId!, req.params.id as string));
});

const payBody = z.object({
  providerPaymentId: z.string().min(1).max(120),
  signature: z.string().max(200).optional(),
}).strict();

/** The app's proof from the gateway (RULES R12). Idempotent on the order: paid once, paid. */
commerceRouter.post('/orders/:id/pay', validate('body', payBody), idempotent, async (req, res) => {
  res.json(await payOrder(req.ctx.userId!, req.params.id as string, req.body));
});

commerceRouter.post('/orders/:id/cancel', idempotent, async (req, res) => {
  res.json(await cancelOrder(req.ctx.userId!, req.params.id as string, req.ctx.deviceId));
});

const orderAddressBody = z.object({ addressId: z.string().min(1).max(64) }).strict();

/** Sends an order to another saved address, while it is still ours to redirect (RULES R5). */
commerceRouter.post('/orders/:id/address', validate('body', orderAddressBody), async (req, res) => {
  res.json(await changeOrderAddress(req.ctx.userId!, req.params.id as string, (req.body as z.infer<typeof orderAddressBody>).addressId));
});

/** "Buy Again": the order's lines back in the basket, priced as the catalogue stands now. */
commerceRouter.post('/orders/:id/reorder', idempotent, async (req, res) => {
  res.json(await reorder(req.ctx.userId!, req.params.id as string));
});

// ─── Addresses ─────────────────────────────────────────────────────────────

commerceRouter.get('/me/addresses', async (req, res) => {
  res.json({ data: await listAddresses(req.ctx.userId!), nextCursor: null });
});

commerceRouter.post('/me/addresses', validate('body', addressBody), async (req, res) => {
  res.status(201).json(await createAddress(req.ctx.userId!, req.body));
});

commerceRouter.put('/me/addresses/:id', validate('body', addressBody.partial()), async (req, res) => {
  res.json(await updateAddress(req.ctx.userId!, req.params.id as string, req.body));
});

commerceRouter.post('/me/addresses/:id/default', async (req, res) => {
  res.json(await setDefaultAddress(req.ctx.userId!, req.params.id as string));
});

commerceRouter.delete('/me/addresses/:id', async (req, res) => {
  await deleteAddress(req.ctx.userId!, req.params.id as string);
  res.json({ ok: true });
});

/**
 * The city and state of a PIN code, for the address form to fill in (RULES
 * R4). The same for everybody, so a phone may keep it for a day; limited
 * because a PIN not asked before goes out to India Post.
 */
commerceRouter.get('/postal-codes/:pin', rateLimit({ name: 'pin-lookup-user', max: 60, windowSeconds: 3600, by: 'user' }), async (req, res) => {
  const place = await placeOfPin(req.params.pin as string);
  if (!place) throw Errors.notFound('That PIN code');
  res.set('Cache-Control', 'private, max-age=86400').json(place);
});

// ─── Delivery preferences ──────────────────────────────────────────────────

/** What the shipping page opens with (RULES R17). */
commerceRouter.get('/me/delivery-preferences', async (req, res) => {
  res.json(await getDeliveryPreferences(req.ctx.userId!));
});

commerceRouter.put('/me/delivery-preferences', validate('body', deliveryPreferencesBody), async (req, res) => {
  res.json(await setDeliveryPreferences(req.ctx.userId!, req.body));
});

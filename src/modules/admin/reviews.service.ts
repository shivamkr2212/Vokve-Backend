import { z } from 'zod';
import { ApiError, Errors } from '../../lib/errors.js';
import { MediaModel } from '../account/models.js';
import { recomputeItemRating, reviewPhotoUrl } from '../commerce/service.js';
import { OrderModel, ReviewModel, ShopItemModel } from '../commerce/models.js';
import { UserModel } from '../identity/models.js';
import { AuditLogModel } from '../platform/models.js';

/**
 * Reviews, from the other side (RULES R15).
 *
 * A review is a member's words on a product page, which makes it the one
 * piece of member-written text in the shop — and the one thing an operator
 * occasionally has to take down. There was no way to: the member's own
 * route deletes their own review and nothing else.
 *
 * Two things worth knowing:
 *
 *   - **Deleting recounts the item.** `ratingAverage` and `ratingCount` are
 *     denormalised onto the item so no list ever joins `reviews`, so a
 *     delete that skipped the recount would leave a rating with nothing
 *     behind it. It goes through commerce's own `recomputeItemRating`.
 *   - **`verified` is not re-decided here.** It was set at write time from
 *     the member's orders and is deliberately never revisited: a review
 *     written after buying stays a buyer's review even if the order was
 *     later refunded. This read says whether they *still* hold an order
 *     for it, separately, because that is what somebody judging a review
 *     wants to know.
 */

const iso = (at: Date | null | undefined): string | null => at?.toISOString() ?? null;

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const BOUGHT_STATUSES = ['placed', 'confirmed', 'shipped', 'delivered'];

/** Reported since the team last looked (D-140): the report queue. */
const REPORTS_OPEN = {
  reportedAt: { $type: 'date' },
  $expr: { $gt: ['$reportedAt', { $ifNull: ['$reportsSeenAt', new Date(0)] }] },
};

type ReportRow = { userId: string; reason: string; note?: string | null; at: Date };

/** A review's reports as the panel reads them. Reporters are not named: the reasons are what matter. */
function reportsOf(row: { reports?: ReportRow[]; reportsSeenAt?: Date | null; hiddenAt?: Date | null }) {
  const seen = row.reportsSeenAt?.getTime() ?? 0;
  const all = [...(row.reports ?? [])].sort((a, b) => b.at.getTime() - a.at.getTime());
  return {
    total: all.length,
    open: all.filter(entry => entry.at.getTime() > seen).length,
    hidden: Boolean(row.hiddenAt),
    hiddenAt: iso(row.hiddenAt),
    seenAt: iso(row.reportsSeenAt),
    latest: all.slice(0, 10).map(entry => ({ reason: entry.reason, note: entry.note ?? null, at: iso(entry.at) })),
  };
}

export const reviewQuery = z.object({
  /** Words in the review, its title, the author's name, or an item slug. */
  q: z.string().max(160).default(''),
  itemId: z.string().max(80).optional(),
  userId: z.string().max(80).optional(),
  rating: z.coerce.number().int().min(1).max(5).optional(),
  /** `verified` is a review whose author had bought the thing at the time. */
  verified: z.enum(['any', 'yes', 'no']).default('any'),
  /** `waiting` is the photo queue (D-130): reviews with a photo the team has not looked at. */
  photos: z.enum(['any', 'with', 'waiting']).default('any'),
  /** `open` is the report queue (D-140): reported since the team last looked. `ever` is any report at all. */
  reported: z.enum(['any', 'open', 'ever']).default('any'),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  sort: z.enum(['newest', 'oldest', 'lowest', 'highest']).default('newest'),
});
export type ReviewQuery = z.infer<typeof reviewQuery>;

/**
 * Every review, worst first if asked.
 *
 * `lowest` is the sort this exists for: a one-star review is either a
 * product problem to fix or a review to take down, and both need somebody
 * to read it.
 */
export async function listReviews(query: ReviewQuery) {
  const filter: Record<string, unknown> = {};
  const trimmed = query.q.trim();
  if (trimmed) {
    const like = new RegExp(escape(trimmed), 'i');
    filter.$or = [{ body: like }, { title: like }, { authorName: like }, { itemId: like }, { _id: trimmed }];
  }
  if (query.itemId) filter.itemId = query.itemId;
  if (query.userId) filter.userId = query.userId;
  if (query.rating) filter.rating = query.rating;
  if (query.verified === 'yes') filter.verified = true;
  if (query.verified === 'no') filter.verified = { $ne: true };
  if (query.photos === 'with') filter['photos.0'] = { $exists: true };
  if (query.photos === 'waiting') filter['photos.status'] = 'pending';
  if (query.reported === 'open') Object.assign(filter, REPORTS_OPEN);
  if (query.reported === 'ever') filter.reportedAt = { $type: 'date' };

  const order: Record<string, 1 | -1> =
    query.sort === 'oldest'
      ? { createdAt: 1 }
      : query.sort === 'lowest'
        ? { rating: 1, createdAt: -1 }
        : query.sort === 'highest'
          ? { rating: -1, createdAt: -1 }
          : { createdAt: -1 };

  const [rows, total, spread, waiting, reportsWaiting] = await Promise.all([
    ReviewModel.find(filter).sort(order).skip(query.offset).limit(query.limit).lean(),
    ReviewModel.countDocuments(filter),
    ReviewModel.aggregate<{ _id: number; reviews: number }>([
      { $match: filter },
      { $group: { _id: '$rating', reviews: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]),
    // Across every review, not this filter: the queue's length is the figure the page leads with.
    ReviewModel.aggregate<{ n: number }>([
      { $match: { 'photos.status': 'pending' } },
      { $unwind: '$photos' },
      { $match: { 'photos.status': 'pending' } },
      { $count: 'n' },
    ]),
    // The report queue's length, shop-wide too (D-140).
    ReviewModel.countDocuments(REPORTS_OPEN),
  ]);

  const itemIds = [...new Set(rows.map(row => row.itemId))];
  const userIds = [...new Set(rows.map(row => row.userId))];
  const [items, members, orders] = await Promise.all([
    ShopItemModel.find({ _id: { $in: itemIds } }, { title: 1, emoji: 1, active: 1, ratingAverage: 1, ratingCount: 1 }).lean(),
    UserModel.find({ _id: { $in: userIds } }, { name: 1, email: 1 }).lean(),
    OrderModel.find(
      { userId: { $in: userIds }, 'items.itemId': { $in: itemIds }, status: { $in: BOUGHT_STATUSES } },
      { userId: 1, 'items.itemId': 1 },
    ).lean(),
  ]);
  const itemOf = new Map(items.map(item => [item._id, item]));
  const memberOf = new Map(members.map(member => [member._id, member]));
  // The pairs that still hold an order, which is not the same question as
  // `verified` — see the note at the top.
  const holds = new Set(orders.flatMap(order => order.items.map(line => `${order.userId}:${line.itemId}`)));

  const histogram = [1, 2, 3, 4, 5].map(rating => ({
    rating,
    reviews: spread.find(row => row._id === rating)?.reviews ?? 0,
  }));
  const counted = histogram.reduce((sum, row) => sum + row.reviews, 0);
  const average =
    counted === 0 ? 0 : Math.round((histogram.reduce((sum, row) => sum + row.rating * row.reviews, 0) / counted) * 10) / 10;

  return {
    total,
    offset: query.offset,
    limit: query.limit,
    /** Across the filter, not the page. */
    summary: { reviews: total, average, histogram },
    /** Review photos waiting for a look, shop-wide (D-130). */
    photosWaiting: waiting[0]?.n ?? 0,
    /** Reviews reported since the team last looked, shop-wide (D-140). */
    reportsWaiting,
    data: rows.map(row => {
      const item = itemOf.get(row.itemId);
      const member = memberOf.get(row.userId);
      return {
        id: row._id,
        item: {
          id: row.itemId,
          title: item?.title ?? row.itemId,
          emoji: item?.emoji ?? null,
          active: item?.active ?? false,
          rating: { average: item?.ratingAverage ?? 0, count: item?.ratingCount ?? 0 },
        },
        member: { id: row.userId, name: member?.name ?? '', email: member?.email ?? null },
        /** The first name the review is signed with — never the account. */
        authorName: row.authorName,
        rating: row.rating,
        title: row.title ?? null,
        body: row.body,
        /** They had bought it when they wrote this. Set once, never revisited. */
        verified: row.verified ?? false,
        /** They hold an order for it now — which a refund can change. */
        stillHoldsAnOrder: holds.has(`${row.userId}:${row.itemId}`),
        /** Every photo, whatever its verdict (D-130). A rejected one's bytes are gone, so it has no address. */
        photos: (row.photos ?? []).map(photo => ({
          id: photo.id,
          status: photo.status,
          url: photo.status === 'rejected' ? null : reviewPhotoUrl(photo.id),
          at: iso(photo.at),
        })),
        /** Who reported it and why (D-140), newest first; `open` is since the team last looked. */
        reports: reportsOf(row),
        createdAt: iso((row as { createdAt?: Date }).createdAt),
        updatedAt: iso((row as { updatedAt?: Date }).updatedAt),
      };
    }),
    nextCursor: null,
  };
}

export const reviewPhotoVerdict = z
  .object({ status: z.enum(['approved', 'rejected']), note: z.string().trim().max(300).optional() })
  .strict();

/**
 * Publishes a review photo, or keeps it off the product page (D-130).
 *
 * A rejected photo's bytes are deleted there and then — it might be of a
 * face, a document, anything nobody should be keeping — and the review
 * keeps a `rejected` entry so its writer is told it was not published
 * rather than seeing it quietly vanish. Approving one already rejected is
 * refused: there is nothing left to show.
 */
export async function judgeReviewPhoto(actor: string, reviewId: string, photoId: string, body: z.infer<typeof reviewPhotoVerdict>) {
  const review = await ReviewModel.findById(reviewId).lean();
  if (!review) throw Errors.notFound('That review');
  const photo = (review.photos ?? []).find(entry => entry.id === photoId);
  if (!photo) throw Errors.notFound('That photo');
  if (photo.status === body.status) {
    return { id: reviewId, itemId: review.itemId, photoId, status: photo.status, changed: false, ...(await queueLength()) };
  }
  if (photo.status === 'rejected') {
    throw new ApiError(409, 'PHOTO_GONE', 'That photo was rejected and deleted, so it cannot be published now.');
  }
  await ReviewModel.updateOne({ _id: reviewId, 'photos.id': photoId }, { $set: { 'photos.$.status': body.status } });
  if (body.status === 'rejected') await MediaModel.deleteOne({ _id: photoId, kind: 'review' });
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: body.status === 'approved' ? 'shop.review_photo_approved' : 'shop.review_photo_rejected',
    subjectType: 'review',
    subjectId: reviewId,
    before: { photoId, status: photo.status },
    after: { photoId, status: body.status, note: body.note ?? null },
  });
  return { id: reviewId, itemId: review.itemId, photoId, status: body.status, changed: true, ...(await queueLength()) };
}

async function queueLength(): Promise<{ photosWaiting: number }> {
  const [row] = await ReviewModel.aggregate<{ n: number }>([
    { $match: { 'photos.status': 'pending' } },
    { $unwind: '$photos' },
    { $match: { 'photos.status': 'pending' } },
    { $count: 'n' },
  ]);
  return { photosWaiting: row?.n ?? 0 };
}

export const keepReviewBody = z.object({ note: z.string().trim().max(300).optional() }).strict();

/**
 * The team has read a reported review and keeps it (D-140): it leaves the
 * queue and, if the reports had hidden it, it is back on the product page.
 * Its reporters still do not see it, and a new report puts it back in the
 * queue. To take it down instead, delete it.
 */
export async function keepReportedReview(actor: string, reviewId: string, body: z.infer<typeof keepReviewBody>, now = new Date()) {
  const review = await ReviewModel.findById(reviewId, { itemId: 1, reports: 1, reportsSeenAt: 1, hiddenAt: 1 }).lean();
  if (!review) throw Errors.notFound('That review');
  const before = reportsOf(review);
  await ReviewModel.updateOne({ _id: reviewId }, { $set: { reportsSeenAt: now, hiddenAt: null } });
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'shop.review_reports_kept',
    subjectType: 'review',
    subjectId: reviewId,
    before: { open: before.open, total: before.total, hidden: before.hidden },
    after: { open: 0, hidden: false, note: body.note ?? null },
  });
  return {
    id: reviewId,
    itemId: review.itemId,
    unhidden: before.hidden,
    reportsWaiting: await ReviewModel.countDocuments(REPORTS_OPEN),
  };
}

export const deleteReviewBody = z.object({ reason: z.string().trim().min(3).max(300) }).strict();

/**
 * Takes a review down, and recounts the item it was on.
 *
 * The member can write another one — the unique index is on the pair, not on
 * the history — so this is a removal rather than a ban. The reason is
 * required: taking down somebody's words is the kind of thing that gets
 * asked about later.
 */
export async function deleteReview(actor: string, reviewId: string, reason: string) {
  const before = await ReviewModel.findById(reviewId).lean();
  if (!before) throw Errors.notFound('That review');

  await ReviewModel.deleteOne({ _id: reviewId });
  // Its photos go with it (D-130).
  const photoIds = (before.photos ?? []).map(photo => photo.id);
  if (photoIds.length > 0) await MediaModel.deleteMany({ _id: { $in: photoIds }, kind: 'review' });
  await recomputeItemRating(before.itemId);

  const item = await ShopItemModel.findById(before.itemId, { ratingAverage: 1, ratingCount: 1 }).lean();
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'shop.review_deleted',
    subjectType: 'review',
    subjectId: reviewId,
    before: { itemId: before.itemId, userId: before.userId, rating: before.rating, title: before.title ?? null, body: before.body },
    after: { deleted: true, reason, rating: { average: item?.ratingAverage ?? 0, count: item?.ratingCount ?? 0 } },
  });

  return {
    deleted: true,
    id: reviewId,
    itemId: before.itemId,
    /** The item's figures after the recount, so the panel can show the effect. */
    rating: { average: item?.ratingAverage ?? 0, count: item?.ratingCount ?? 0 },
  };
}

/**
 * Corrects a review in place — an address left in the text, a slur, the
 * wrong star pressed — where deleting it would take the member's whole
 * review down for one line.
 *
 * The same bounds the member's own write has (`reviewBody`), the item's
 * rating recounted when the stars move, and the words as they were kept in
 * the audit row, because this is changing what somebody else said.
 */
export const reviewPatch = z
  .object({
    rating: z.number().int().min(1).max(5).optional(),
    title: z.string().trim().max(80).nullable().optional(),
    body: z.string().trim().min(1).max(1000).optional(),
    verified: z.boolean().optional(),
    reason: z.string().trim().min(3).max(300),
  })
  .strict();
export type ReviewPatch = z.infer<typeof reviewPatch>;

export async function updateReview(actor: string, reviewId: string, patch: ReviewPatch) {
  const before = await ReviewModel.findById(reviewId).lean();
  if (!before) throw Errors.notFound('That review');

  const { reason, ...fields } = patch;
  const set: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const next = key === 'title' && value === '' ? null : value;
    if (next !== ((before as Record<string, unknown>)[key] ?? null)) set[key] = next;
  }
  if (Object.keys(set).length === 0) throw Errors.validation({ body: 'Nothing to change.' });

  await ReviewModel.updateOne({ _id: reviewId }, { $set: set });
  if (set.rating !== undefined) await recomputeItemRating(before.itemId);

  const item = await ShopItemModel.findById(before.itemId, { ratingAverage: 1, ratingCount: 1 }).lean();
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'shop.review_edited',
    subjectType: 'review',
    subjectId: reviewId,
    before: Object.fromEntries(Object.keys(set).map(key => [key, (before as Record<string, unknown>)[key] ?? null])),
    after: { ...set, reason },
  });

  const after = await ReviewModel.findById(reviewId).lean();
  return {
    id: reviewId,
    itemId: before.itemId,
    changed: Object.keys(set),
    review: { rating: after!.rating, title: after!.title ?? null, body: after!.body, verified: after!.verified === true },
    rating: { average: item?.ratingAverage ?? 0, count: item?.ratingCount ?? 0 },
  };
}

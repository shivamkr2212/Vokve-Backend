import { z } from 'zod';
import { shopQuestionPageSchema, shopQuestionSchema, type ShopQuestion, type ShopQuestionPage } from '../../contracts/index.js';
import { Errors } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { assertNoRudeWords } from '../../lib/wordFilter.js';
import { ShopItemModel, ShopQuestionModel } from './models.js';
import { authorNameFor } from './service.js';
import { blockedIdsOf } from '../account/blocks.service.js';

/**
 * Questions about a product (RULES R22, D-128).
 *
 * A member asks; the team answers from the panel; only then is it on the
 * product page for everybody. Nobody else's question is shown before an
 * answer — an unanswered question in public is a shop that looks like it
 * is not listening — but the asker sees their own, waiting, so they know
 * it arrived.
 */

export type QuestionRow = {
  _id: string;
  itemId: string;
  userId?: string | null;
  authorName: string;
  question: string;
  status: 'pending' | 'answered' | 'rejected';
  answer?: string | null;
  answeredBy?: string | null;
  answeredAt?: Date | null;
  createdAt?: Date;
};

export function toQuestion(row: QuestionRow, readerId: string | null): ShopQuestion {
  return shopQuestionSchema.parse({
    id: row._id,
    itemId: row.itemId,
    question: row.question,
    authorName: row.authorName,
    askedAt: (row.createdAt ?? new Date()).toISOString(),
    answer: row.status === 'answered' ? row.answer ?? null : null,
    answeredBy: row.status === 'answered' ? row.answeredBy ?? null : null,
    answeredAt: row.status === 'answered' && row.answeredAt ? row.answeredAt.toISOString() : null,
    status: row.status,
    mine: Boolean(readerId && row.userId === readerId),
    byMember: Boolean(row.userId),
  });
}

const offsetOf = (cursor: string | undefined): number => {
  if (!cursor) return 0;
  const n = Number(Buffer.from(cursor, 'base64url').toString('utf8').replace(/^offset:/, ''));
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
};
const cursorFor = (offset: number): string => Buffer.from(`offset:${offset}`, 'utf8').toString('base64url');

async function assertOnSale(itemId: string): Promise<void> {
  if (!(await ShopItemModel.exists({ _id: itemId, active: true }))) throw Errors.notFound('That item');
}

/**
 * The answered questions, newest answer first — and, on the first page, the
 * reader's own that are not public. A member the reader blocked asks
 * nothing here (D-144).
 */
export async function listQuestions(itemId: string, readerId: string | null, cursor?: string, limit = 10): Promise<ShopQuestionPage> {
  const [, blocked] = await Promise.all([assertOnSale(itemId), blockedIdsOf(readerId)]);
  const offset = offsetOf(cursor);
  // `$nin` keeps the team's own Q&As, whose asker is null.
  const shown = { itemId, status: 'answered', ...(blocked.length > 0 ? { userId: { $nin: blocked } } : {}) };
  const [answered, total, mine] = await Promise.all([
    ShopQuestionModel.find(shown)
      .sort({ answeredAt: -1, _id: 1 })
      .skip(offset)
      .limit(limit + 1)
      .lean<QuestionRow[]>(),
    ShopQuestionModel.countDocuments(shown),
    offset === 0 && readerId
      ? ShopQuestionModel.find({ itemId, userId: readerId, status: { $ne: 'answered' } })
          .sort({ createdAt: -1 })
          .lean<QuestionRow[]>()
      : Promise.resolve([] as QuestionRow[]),
  ]);
  return shopQuestionPageSchema.parse({
    data: [...mine, ...answered.slice(0, limit)].map(row => toQuestion(row, readerId)),
    nextCursor: answered.length > limit ? cursorFor(offset + limit) : null,
    total,
  });
}

export const questionBody = z
  .object({
    question: z
      .string()
      .trim()
      .min(10, 'Ask in a sentence — at least 10 characters.')
      .max(300, 'Keep it under 300 characters.'),
  })
  .strict();
export type QuestionBody = z.infer<typeof questionBody>;

/** How many of one member's questions may wait on one product at once. */
const MAX_WAITING = 3;

/** Asks one. The same words asked again while the first waits are the first, not a second. */
export async function askQuestion(userId: string, itemId: string, body: QuestionBody): Promise<ShopQuestion> {
  await assertOnSale(itemId);
  assertNoRudeWords({ question: body.question });
  const waiting = await ShopQuestionModel.find({ userId, itemId, status: 'pending' }).lean<QuestionRow[]>();
  const same = waiting.find(row => row.question.trim().toLowerCase() === body.question.toLowerCase());
  if (same) return toQuestion(same, userId);
  if (waiting.length >= MAX_WAITING) {
    throw Errors.validation({ question: `You have ${MAX_WAITING} questions waiting on this product — the team answers those first.` });
  }
  const row = await ShopQuestionModel.create({
    _id: newId('qst'),
    itemId,
    userId,
    authorName: await authorNameFor(userId),
    question: body.question,
    status: 'pending',
  });
  return toQuestion(row.toObject() as unknown as QuestionRow, userId);
}

/** Takes the reader's own question down, answered or not. */
export async function deleteOwnQuestion(userId: string, itemId: string, questionId: string): Promise<void> {
  const gone = await ShopQuestionModel.deleteOne({ _id: questionId, itemId, userId });
  if (gone.deletedCount === 0) throw Errors.notFound('Your question');
}

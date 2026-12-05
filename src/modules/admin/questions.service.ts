import { z } from 'zod';
import { Errors } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { ShopItemModel, ShopQuestionModel } from '../commerce/models.js';
import { UserModel } from '../identity/models.js';
import { notify } from '../notifications/service.js';
import { AuditLogModel } from '../platform/models.js';

/**
 * Product questions, from the panel (RULES R22, D-128): the queue of what
 * members asked, the answer that makes one public, and the product's own
 * FAQ the team writes itself.
 *
 * The first answer tells the asker — in the feed, and by push if their
 * order updates are on — and their tap opens the product. Editing an
 * answer later does not tell them again.
 */

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Who an answer is signed by when the panel says nothing. */
export const TEAM_NAME = 'VOKVE team';

export const questionQuery = z.object({
  state: z.enum(['pending', 'answered', 'rejected', 'all']).default('pending'),
  itemId: z.string().max(80).optional(),
  /** Words in the question or the answer, the asker's name, or a product slug. */
  q: z.string().max(160).default(''),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type QuestionQuery = z.infer<typeof questionQuery>;

type Row = {
  _id: string;
  itemId: string;
  userId: string | null;
  authorName: string;
  question: string;
  status: 'pending' | 'answered' | 'rejected';
  answer: string | null;
  answeredBy: string | null;
  answeredAt: Date | null;
  answeredByStaff?: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/** The queue: oldest waiting first, so nobody's question sits at the bottom forever. */
export async function listQuestions(query: QuestionQuery) {
  const filter: Record<string, unknown> = {};
  if (query.state !== 'all') filter.status = query.state;
  if (query.itemId) filter.itemId = query.itemId;
  const trimmed = query.q.trim();
  if (trimmed) {
    const like = new RegExp(escape(trimmed), 'i');
    filter.$or = [{ question: like }, { answer: like }, { authorName: like }, { itemId: like }];
  }
  const order: Record<string, 1 | -1> = query.state === 'pending' ? { createdAt: 1 } : { updatedAt: -1 };
  const scope = query.itemId ? { itemId: query.itemId } : {};

  const [rows, total, pending, answered, rejected] = await Promise.all([
    ShopQuestionModel.find(filter).sort(order).skip(query.offset).limit(query.limit).lean<Row[]>(),
    ShopQuestionModel.countDocuments(filter),
    ShopQuestionModel.countDocuments({ ...scope, status: 'pending' }),
    ShopQuestionModel.countDocuments({ ...scope, status: 'answered' }),
    ShopQuestionModel.countDocuments({ ...scope, status: 'rejected' }),
  ]);
  const itemIds = [...new Set(rows.map(row => row.itemId))];
  const userIds = [...new Set(rows.map(row => row.userId).filter((id): id is string => Boolean(id)))];
  const [items, members] = await Promise.all([
    ShopItemModel.find({ _id: { $in: itemIds } }, { title: 1, emoji: 1, active: 1, imageUrl: 1 }).lean(),
    UserModel.find({ _id: { $in: userIds } }, { name: 1, email: 1 }).lean(),
  ]);
  const itemOf = new Map(items.map(item => [item._id, item]));
  const memberOf = new Map(members.map(member => [member._id, member]));

  return {
    total,
    offset: query.offset,
    limit: query.limit,
    counts: { pending, answered, rejected },
    data: rows.map(row => {
      const item = itemOf.get(row.itemId);
      const member = row.userId ? memberOf.get(row.userId) : undefined;
      return {
        id: row._id,
        item: { id: row.itemId, title: item?.title ?? row.itemId, emoji: item?.emoji ?? null, active: item?.active ?? false },
        /** Null for a question the team wrote itself. */
        member: row.userId ? { id: row.userId, name: member?.name ?? '', email: member?.email ?? null } : null,
        authorName: row.authorName,
        question: row.question,
        status: row.status,
        answer: row.answer,
        answeredBy: row.answeredBy,
        answeredAt: row.answeredAt?.toISOString() ?? null,
        answeredByStaff: row.answeredByStaff ?? null,
        askedAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    }),
  };
}

export const answerBody = z
  .object({
    answer: z.string().trim().min(2).max(1000),
    /** The name the answer is signed with in the app. */
    answeredBy: z.string().trim().max(40).optional(),
    /** The question as it is published — to fix a typo or a name in it. */
    question: z.string().trim().min(5).max(300).optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export type AnswerBody = z.infer<typeof answerBody>;

async function questionOr404(id: string): Promise<Row> {
  const row = await ShopQuestionModel.findById(id).lean<Row | null>();
  if (!row) throw Errors.notFound('That question');
  return row;
}

/** Answers a question — which publishes it — or rewrites an answer already given. */
export async function answerQuestion(actor: string, id: string, body: AnswerBody, now = new Date()) {
  const before = await questionOr404(id);
  const first = before.status !== 'answered';
  const set = {
    answer: body.answer,
    answeredBy: body.answeredBy?.trim() || before.answeredBy || TEAM_NAME,
    answeredByStaff: actor,
    status: 'answered' as const,
    ...(first ? { answeredAt: now } : {}),
    ...(body.question ? { question: body.question } : {}),
  };
  await ShopQuestionModel.updateOne({ _id: id }, { $set: set });
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: first ? 'shop.question_answered' : 'shop.answer_edited',
    subjectType: 'shop_question', subjectId: id,
    before: { status: before.status, question: before.question, answer: before.answer },
    after: { ...set, note: body.note ?? null },
  });

  let told = false;
  if (first && before.userId) {
    const item = await ShopItemModel.findById(before.itemId, { title: 1 }).lean();
    const result = await notify({
      userId: before.userId,
      topic: 'reward',
      preference: 'orders',
      title: 'Your question was answered',
      message: `${item?.title ?? 'The product'}: ${body.answer.length > 110 ? `${body.answer.slice(0, 107)}…` : body.answer}`,
      link: `product:${before.itemId}`,
      dedupeKey: `question-answered:${id}`,
      now,
    });
    told = result.status === 'created';
  }
  return { id, answered: true, first, told };
}

export const rejectBody = z.object({ note: z.string().trim().max(300).optional() }).strict();

/** Keeps a question off the product page — spam, abuse, an order problem that belongs with support. The asker still sees it, marked. */
export async function rejectQuestion(actor: string, id: string, note?: string) {
  const before = await questionOr404(id);
  await ShopQuestionModel.updateOne({ _id: id }, { $set: { status: 'rejected' } });
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.question_rejected', subjectType: 'shop_question', subjectId: id,
    before: { status: before.status, question: before.question }, after: { status: 'rejected', note: note ?? null },
  });
  return { id, rejected: true };
}

export async function deleteQuestion(actor: string, id: string, note?: string) {
  const before = await questionOr404(id);
  await ShopQuestionModel.deleteOne({ _id: id });
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.question_deleted', subjectType: 'shop_question', subjectId: id,
    before: { itemId: before.itemId, status: before.status, question: before.question, answer: before.answer },
    after: { deleted: true, note: note ?? null },
  });
  return { id, deleted: true };
}

export const faqBody = z
  .object({
    question: z.string().trim().min(5).max(300),
    answer: z.string().trim().min(2).max(1000),
    answeredBy: z.string().trim().max(40).optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export type FaqBody = z.infer<typeof faqBody>;

/** A question and answer the team writes itself — "Is it machine washable?" — published at once. */
export async function addFaq(actor: string, itemId: string, body: FaqBody, now = new Date()) {
  if (!(await ShopItemModel.exists({ _id: itemId }))) throw Errors.notFound('That product');
  const row = {
    _id: newId('qst'),
    itemId,
    userId: null,
    authorName: TEAM_NAME,
    question: body.question,
    status: 'answered' as const,
    answer: body.answer,
    answeredBy: body.answeredBy?.trim() || TEAM_NAME,
    answeredAt: now,
    answeredByStaff: actor,
  };
  await ShopQuestionModel.create(row);
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.question_added', subjectType: 'shop_question', subjectId: row._id,
    before: null, after: { ...row, note: body.note ?? null },
  });
  return { id: row._id, created: true };
}

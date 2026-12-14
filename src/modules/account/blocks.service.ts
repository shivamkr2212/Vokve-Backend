import { z } from 'zod';
import { blockTargetKindSchema, blockedMemberSchema, type BlockedMember, type BlockTargetKind } from '../../contracts/index.js';
import { Errors } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { DELETED_MEMBER, publicName } from '../../lib/names.js';
import { ReviewModel, ShopQuestionModel } from '../commerce/models.js';
import { UserModel } from '../identity/models.js';
import { AuditLogModel } from '../platform/models.js';
import { MemberBlockModel } from './models.js';

/**
 * Blocking another member (D-144, RULES R29) — what App Review asks of an
 * app where members can see each other's words and photos (guideline 1.2),
 * next to the report and the rude-word check (R26).
 *
 * The blocker stops seeing the other member's reviews and review photos, the
 * questions they asked, and their name and photo on the leaderboard and in
 * a challenge's standings (their place is kept, named "Blocked member").
 * Nobody is told, and nothing changes for the blocked member.
 *
 * This file reads models only: the shop, the leaderboard and the challenges
 * all import it, and a service import here would close a loop.
 */

/** More than anybody needs; it keeps every filtered read's `$nin` small. */
export const MAX_BLOCKS = 500;

/** What a public list calls somebody the reader has blocked. */
export const BLOCKED_MEMBER = 'Blocked member';

export const blockBody = z.object({
  /** What the app was showing: a review, an answered question, or a place on a board. */
  kind: blockTargetKindSchema,
  /** That review's, question's or place's id. */
  id: z.string().trim().min(1).max(80),
}).strict();
export type BlockBody = z.infer<typeof blockBody>;

/** The members this reader has blocked; nobody for a signed-out read. */
export async function blockedIdsOf(userId: string | null | undefined): Promise<string[]> {
  if (!userId) return [];
  const rows = await MemberBlockModel.find({ userId }, { blockedUserId: 1 }).limit(MAX_BLOCKS).lean<{ blockedUserId: string }[]>();
  return rows.map(row => row.blockedUserId);
}

/**
 * The member behind what the app was shown. A question the team wrote has
 * nobody behind it; a review or question that is gone, or a member who
 * closed their account, cannot be blocked.
 */
export async function memberBehind(kind: BlockTargetKind, id: string): Promise<string> {
  if (kind === 'review') {
    const review = await ReviewModel.findById(id, { userId: 1 }).lean<{ userId?: string | null } | null>();
    if (!review?.userId) throw Errors.notFound('That review');
    return review.userId;
  }
  if (kind === 'question') {
    const question = await ShopQuestionModel.findOne({ _id: id, status: 'answered' }, { userId: 1 }).lean<{ userId?: string | null } | null>();
    if (!question) throw Errors.notFound('That question');
    if (!question.userId) throw Errors.validation({ id: 'The VOKVE team wrote this one, so there is nobody to block.' });
    return question.userId;
  }
  const member = await UserModel.exists({ _id: id, deletedAt: null });
  if (!member) throw Errors.notFound('That member');
  return id;
}

type BlockRow = { _id: string; blockedUserId: string; createdAt?: Date };
type PersonRow = { _id: string; name?: string | null; avatarUrl?: string | null; deletedAt?: Date | null };

function toBlocked(row: BlockRow, person: PersonRow | undefined): BlockedMember {
  const here = person && !person.deletedAt;
  return blockedMemberSchema.parse({
    id: row._id,
    name: here ? publicName(person.name) : DELETED_MEMBER,
    avatarUrl: here ? person.avatarUrl ?? null : null,
    blockedAt: (row.createdAt ?? new Date()).toISOString(),
  });
}

async function peopleOf(ids: string[]): Promise<Map<string, PersonRow>> {
  const rows = await UserModel.find({ _id: { $in: ids } }, { name: 1, avatarUrl: 1, deletedAt: 1 }).lean<PersonRow[]>();
  return new Map(rows.map(row => [row._id, row]));
}

/** The reader's blocked members, the latest first. */
export async function listBlocks(userId: string): Promise<BlockedMember[]> {
  const rows = await MemberBlockModel.find({ userId }).sort({ createdAt: -1, _id: -1 }).limit(MAX_BLOCKS).lean<BlockRow[]>();
  const people = await peopleOf(rows.map(row => row.blockedUserId));
  return rows.map(row => toBlocked(row, people.get(row.blockedUserId)));
}

/** Blocks whoever is behind what the app was shown. Blocking somebody twice is once. */
export async function blockMember(userId: string, body: BlockBody): Promise<BlockedMember> {
  const blockedUserId = await memberBehind(body.kind, body.id);
  if (blockedUserId === userId) throw Errors.validation({ id: 'You cannot block yourself.' });

  let row = await MemberBlockModel.findOne({ userId, blockedUserId }).lean<BlockRow | null>();
  if (!row) {
    if ((await MemberBlockModel.countDocuments({ userId })) >= MAX_BLOCKS) {
      throw Errors.validation({ id: `You can block up to ${MAX_BLOCKS} members. Unblock somebody first.` });
    }
    try {
      const [created] = await MemberBlockModel.create([{ _id: newId('blk'), userId, blockedUserId }]);
      row = created!.toObject() as unknown as BlockRow;
    } catch (err) {
      // Two taps at once: the other one made it.
      if ((err as { code?: number }).code !== 11000) throw err;
      row = await MemberBlockModel.findOne({ userId, blockedUserId }).lean<BlockRow | null>();
      if (!row) throw err;
    }
    await AuditLogModel.create({ actorType: 'user', actorId: userId, action: 'member.blocked', subjectType: 'user', subjectId: blockedUserId, after: { via: body.kind } });
  }
  const people = await peopleOf([blockedUserId]);
  return toBlocked(row, people.get(blockedUserId));
}

/** Unblocks by the block's own id — the one the list hands out. */
export async function unblockMember(userId: string, blockId: string): Promise<void> {
  const row = await MemberBlockModel.findOneAndDelete({ _id: blockId, userId }).lean<BlockRow | null>();
  if (!row) throw Errors.notFound('That block');
  await AuditLogModel.create({ actorType: 'user', actorId: userId, action: 'member.unblocked', subjectType: 'user', subjectId: row.blockedUserId });
}

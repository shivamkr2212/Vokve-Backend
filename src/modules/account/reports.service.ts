import { z } from 'zod';
import { memberReportReasonSchema, type MemberReportReason } from '../../contracts/index.js';
import { Errors } from '../../lib/errors.js';
import { publicName } from '../../lib/names.js';
import { ShopItemModel, ShopQuestionModel } from '../commerce/models.js';
import { UserModel } from '../identity/models.js';
import { SupportTicketModel } from './models.js';
import { createTicket } from './service.js';

/**
 * Reporting a member's name or photo (seen on the leaderboard or in a
 * challenge's standings), or a product question (D-144, RULES R29).
 *
 * A review has its own report and queue (R26). These become a support
 * ticket instead: the team already works that inbox every day, the member
 * can follow it under their tickets and get an answer, and the fix — a new
 * name, a photo taken off, a question unpublished — is done from the member
 * or the question in the panel.
 */

export const memberReportBody = z.object({
  kind: z.enum(['question', 'member']),
  /** The question's id, or the member's as the board gave it. */
  id: z.string().trim().min(1).max(80),
  reason: memberReportReasonSchema,
  /** Where a member was seen, for the team. */
  where: z.enum(['leaderboard', 'challenge']).optional(),
  note: z.string().trim().max(300).optional().nullable(),
}).strict();
export type MemberReportBody = z.infer<typeof memberReportBody>;

const REASON_TEXT: Record<MemberReportReason, string> = {
  offensive: 'Rude or offensive',
  spam: 'Spam or fake',
  personal_info: 'Shares personal details',
  other: 'Something else',
};

type Meta = { appVersion?: string; platform?: string; osVersion?: string; deviceId?: string };

/**
 * Files the report. The same reader reporting the same thing again while
 * their first ticket about it is still open adds nothing.
 */
export async function reportMember(userId: string, body: MemberReportBody, meta: Meta): Promise<{ ok: true }> {
  const note = body.note?.trim() || null;
  let subject: string;
  let lines: string[];
  let memberId: string | null;

  if (body.kind === 'member') {
    if (body.id === userId) throw Errors.validation({ id: 'You cannot report yourself.' });
    const member = await UserModel.findOne({ _id: body.id, deletedAt: null }, { name: 1 }).lean<{ name?: string | null } | null>();
    if (!member) throw Errors.notFound('That member');
    const name = publicName(member.name);
    memberId = body.id;
    subject = `Report: ${name}'s name or photo`;
    lines = [
      `Reported from the ${body.where === 'challenge' ? 'challenge standings' : 'leaderboard'}.`,
      `Member: ${name} (ID ${body.id})`,
      `What is wrong: ${REASON_TEXT[body.reason]}`,
    ];
  } else {
    const question = await ShopQuestionModel.findOne({ _id: body.id, status: 'answered' }, { itemId: 1, userId: 1, question: 1, authorName: 1 })
      .lean<{ itemId: string; userId?: string | null; question: string; authorName: string } | null>();
    if (!question) throw Errors.notFound('That question');
    if (question.userId === userId) throw Errors.validation({ id: 'You cannot report your own question.' });
    const item = await ShopItemModel.findById(question.itemId, { title: 1 }).lean<{ title?: string } | null>();
    memberId = question.userId ?? null;
    subject = 'Report: a product question';
    lines = [
      'Reported from a product page.',
      `Product: ${item?.title ?? question.itemId}`,
      `Question (ID ${body.id}): "${question.question}"`,
      `Asked by: ${question.authorName}`,
      `What is wrong: ${REASON_TEXT[body.reason]}`,
    ];
  }
  if (note) lines.push(`Note: ${note}`);

  const open = await SupportTicketModel.exists({
    userId,
    'report.kind': body.kind,
    'report.ref': body.id,
    status: { $nin: ['resolved', 'closed'] },
  });
  if (!open) {
    await createTicket(userId, { subject, category: 'other', message: lines.join('\n') }, meta, { kind: body.kind, ref: body.id, memberId });
  }
  return { ok: true };
}

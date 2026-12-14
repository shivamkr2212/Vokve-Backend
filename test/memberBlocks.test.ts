import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { localDayOf } from '../src/lib/dates.js';
import { MemberBlockModel, SupportTicketModel } from '../src/modules/account/models.js';
import { purgeAccount } from '../src/modules/account/service.js';
import { ActivityDailyModel } from '../src/modules/activity/models.js';
import { ReviewModel, ShopQuestionModel } from '../src/modules/commerce/models.js';
import { UserModel } from '../src/modules/identity/models.js';
import { LeaderboardScoreModel } from '../src/modules/leaderboard/models.js';
import { weekOf } from '../src/modules/leaderboard/service.js';
import { app, authed, signUpAndRegister, type Session } from './helpers.js';

/**
 * D-144 (RULES R29): App Review asks an app where members see each other's
 * words and photos for a way to block an abusive member, and to report
 * what can be seen. A review already had its report (R26); now any member
 * can be blocked from a review, a question or a place on a board, and a
 * name, photo or question can be reported to the team.
 */

const ZONE = 'Asia/Kolkata';
const today = () => localDayOf(new Date(), ZONE);

async function member(name: string): Promise<Session> {
  const session = await signUpAndRegister();
  await UserModel.updateOne({ _id: session.userId }, { $set: { name } });
  return session;
}

const write = (session: Session, itemId: string, body: string) =>
  request(app).put(`/v1/shop/items/${itemId}/reviews/me`).set(authed(session)).send({ rating: 4, title: null, body });

const reviewIds = async (session: Session, itemId: string) =>
  ((await request(app).get(`/v1/shop/items/${itemId}/reviews`).set(authed(session))).body.data as { id: string }[]).map(row => row.id);

const block = (session: Session, kind: string, id: string) =>
  request(app).post('/v1/me/blocks').set(authed(session)).send({ kind, id });

async function answeredQuestion(session: Session, itemId: string, question: string): Promise<string> {
  const asked = await request(app).post(`/v1/shop/items/${itemId}/questions`).set(authed(session)).send({ question });
  expect(asked.status).toBe(201);
  await ShopQuestionModel.updateOne({ _id: asked.body.id }, { $set: { status: 'answered', answer: 'Yes, it is.', answeredBy: 'VOKVE team', answeredAt: new Date() } });
  return asked.body.id;
}

describe('D-144: blocking a member', () => {
  it('hides the blocked writer’s reviews from the blocker only, and unblocking brings them back', async () => {
    const [reader, rude, other, bystander] = await Promise.all([member('Reader One'), member('Rude Person'), member('Kind Soul'), member('By Stander')]);
    const rudeReview = (await write(rude, 'tee', 'The worst tee I have ever owned, honestly.')).body.id;
    const otherReview = (await write(other, 'tee', 'Soft and the colour stays after washing.')).body.id;
    await write(rude, 'shorts', 'These shorts are just as bad as the tee.');
    expect(await reviewIds(reader, 'tee')).toEqual(expect.arrayContaining([rudeReview, otherReview]));

    // Not one's own, not something that is not there, not an unknown kind.
    expect((await block(rude, 'review', rudeReview)).status).toBe(422);
    expect((await block(reader, 'review', 'rev_nope')).status).toBe(404);
    expect((await block(reader, 'person', rude.userId)).status).toBe(422);

    const blocked = await block(reader, 'review', rudeReview);
    expect(blocked.status).toBe(200);
    expect(blocked.body).toMatchObject({ name: 'Rude P.', avatarUrl: null });
    // The block's own id, never the writer's account.
    expect(blocked.body.id).toMatch(/^blk_/);
    expect(JSON.stringify(blocked.body)).not.toContain(rude.userId);

    // Every review they wrote, on every product, for the blocker alone.
    expect(await reviewIds(reader, 'tee')).toEqual([otherReview]);
    expect(await reviewIds(reader, 'shorts')).toEqual([]);
    expect(await reviewIds(bystander, 'tee')).toEqual(expect.arrayContaining([rudeReview, otherReview]));
    // The blocked member is not told and still sees their own.
    expect(await reviewIds(rude, 'tee')).toContain(rudeReview);

    // Twice is once.
    expect((await block(reader, 'review', rudeReview)).body.id).toBe(blocked.body.id);
    expect(await MemberBlockModel.countDocuments({ userId: reader.userId })).toBe(1);

    const list = await request(app).get('/v1/me/blocks').set(authed(reader));
    expect(list.status).toBe(200);
    expect(list.body.data).toEqual([expect.objectContaining({ id: blocked.body.id, name: 'Rude P.' })]);

    expect((await request(app).delete(`/v1/me/blocks/${blocked.body.id}`).set(authed(bystander))).status).toBe(404);
    expect((await request(app).delete(`/v1/me/blocks/${blocked.body.id}`).set(authed(reader))).body).toEqual({ ok: true });
    expect(await reviewIds(reader, 'tee')).toEqual(expect.arrayContaining([rudeReview, otherReview]));
    expect((await request(app).get('/v1/me/blocks').set(authed(reader))).body.data).toEqual([]);
  });

  it('takes the blocked writer’s photos out of Customer photos', async () => {
    const [reader, writer] = await Promise.all([member('Reader Two'), member('Photo Taker')]);
    const saved = await write(writer, 'tee', 'Here is how it looks after a month of runs.');
    await ReviewModel.updateOne({ _id: saved.body.id }, { $set: { photos: [{ id: 'med_photo1', status: 'approved', at: new Date() }] } });
    const strip = async () => (await request(app).get('/v1/shop/items/tee/reviews').set(authed(reader))).body.photoCount;
    expect(await strip()).toBe(1);
    await block(reader, 'review', saved.body.id);
    expect(await strip()).toBe(0);
  });

  it('hides an answered question by the blocked member, and refuses a block on the team’s own Q&A', async () => {
    const [reader, asker] = await Promise.all([member('Reader Three'), member('Curious Asker')]);
    const questionId = await answeredQuestion(asker, 'tee', 'Is this tee pure cotton or a blend?');
    const listed = async () => (await request(app).get('/v1/shop/items/tee/questions').set(authed(reader))).body;
    expect((await listed()).data.map((row: { id: string }) => row.id)).toContain(questionId);
    expect((await listed()).data.find((row: { id: string }) => row.id === questionId).byMember).toBe(true);

    await ShopQuestionModel.create({ _id: 'qst_team', itemId: 'tee', userId: null, authorName: 'VOKVE team', question: 'Does it shrink?', status: 'answered', answer: 'No.', answeredAt: new Date() });
    expect((await block(reader, 'question', 'qst_team')).status).toBe(422);
    expect((await listed()).data.find((row: { id: string }) => row.id === 'qst_team').byMember).toBe(false);

    expect((await block(reader, 'question', questionId)).status).toBe(200);
    const after = await listed();
    expect(after.data.map((row: { id: string }) => row.id)).toEqual(['qst_team']);
    expect(after.total).toBe(1);
  });

  it('keeps a blocked member’s place on the leaderboard without their name or photo', async () => {
    const week = weekOf(today());
    const [reader, rival] = await Promise.all([member('Reader Four'), member('Fast Walker')]);
    await UserModel.updateOne({ _id: rival.userId }, { $set: { avatarUrl: 'https://example.com/a.jpg' } });
    for (const [session, score] of [[reader, 500], [rival, 900]] as const) {
      await LeaderboardScoreModel.create({ _id: `${week.id}:IN:${session.userId}`, periodId: week.id, country: 'IN', userId: session.userId, score, scoreReachedAt: new Date() });
    }
    const top = async () => (await request(app).get('/v1/leaderboard').set(authed(reader))).body.entries[0];
    expect(await top()).toMatchObject({ name: 'Fast W.', avatarUrl: 'https://example.com/a.jpg', blocked: false });

    expect((await block(reader, 'member', rival.userId)).status).toBe(200);
    expect(await top()).toMatchObject({ rank: 1, name: 'Blocked member', avatarUrl: null, blocked: true, score: 900 });
    // Everyone else still sees them.
    expect((await request(app).get('/v1/leaderboard').set(authed(rival))).body.entries[0]).toMatchObject({ name: 'Fast W.', isCurrentUser: true, blocked: false });
  });

  it('does the same in a challenge’s standings', async () => {
    const [reader, rival] = await Promise.all([member('Reader Five'), member('Step Master')]);
    for (const [session, steps] of [[reader, 3_000], [rival, 12_000]] as const) {
      await ActivityDailyModel.updateOne(
        { _id: `${session.userId}:${today()}` },
        { $set: { userId: session.userId, localDay: today(), verifiedSteps: steps, steps, verified: true } },
        { upsert: true },
      );
    }
    const first = async () => (await request(app).get('/v1/challenges/ch-10k-steps').set(authed(reader))).body.standings[0];
    expect(await first()).toMatchObject({ name: 'Step M.', blocked: false });
    await block(reader, 'member', rival.userId);
    expect(await first()).toMatchObject({ rank: 1, name: 'Blocked member', avatarUrl: null, blocked: true });
  });

  it('goes when either account is erased', async () => {
    const [reader, rude] = await Promise.all([member('Reader Six'), member('Gone Soon')]);
    await block(reader, 'member', rude.userId);
    await block(rude, 'member', reader.userId);
    await purgeAccount(rude.userId);
    expect(await MemberBlockModel.countDocuments({ $or: [{ userId: rude.userId }, { blockedUserId: rude.userId }] })).toBe(0);
  });
});

describe('D-144: reporting a member or a question', () => {
  const report = (session: Session, body: Record<string, unknown>) =>
    request(app).post('/v1/me/reports').set(authed(session)).send(body);

  it('opens one support ticket per thing reported, and says nothing of who', async () => {
    const [reader, rival, asker] = await Promise.all([member('Reader Seven'), member('Rude Name'), member('Odd Asker')]);

    expect((await report(reader, { kind: 'member', id: reader.userId, reason: 'offensive' })).status).toBe(422);
    expect((await report(reader, { kind: 'member', id: 'usr_nobody', reason: 'offensive' })).status).toBe(404);
    expect((await report(reader, { kind: 'member', id: rival.userId, reason: 'rude' })).status).toBe(422);

    const sent = await report(reader, { kind: 'member', id: rival.userId, reason: 'offensive', where: 'leaderboard', note: 'The photo is not okay' });
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ ok: true });
    // A second report of the same member while the first is open adds nothing.
    await report(reader, { kind: 'member', id: rival.userId, reason: 'spam' });

    const tickets = await request(app).get('/v1/support/tickets').set(authed(reader));
    expect(tickets.body.data).toHaveLength(1);
    expect(tickets.body.data[0]).toMatchObject({ subject: "Report: Rude N.'s name or photo", category: 'other', status: 'open' });
    const stored = await SupportTicketModel.findOne({ userId: reader.userId }).lean();
    expect(stored?.report).toMatchObject({ kind: 'member', ref: rival.userId, memberId: rival.userId });
    expect(stored?.messages[0]?.body).toContain('Reported from the leaderboard.');
    expect(stored?.messages[0]?.body).toContain('Note: The photo is not okay');

    const questionId = await answeredQuestion(asker, 'tee', 'Will this fit someone who is six feet tall?');
    expect((await report(asker, { kind: 'question', id: questionId, reason: 'spam' })).status).toBe(422);
    expect((await report(reader, { kind: 'question', id: questionId, reason: 'spam' })).status).toBe(200);
    const question = await SupportTicketModel.findOne({ userId: reader.userId, 'report.kind': 'question' }).lean();
    expect(question?.report).toMatchObject({ ref: questionId, memberId: asker.userId });
    expect(question?.messages[0]?.body).toContain('"Will this fit someone who is six feet tall?"');
    // The asker is never told who reported them.
    expect((await request(app).get('/v1/support/tickets').set(authed(asker))).body.data).toEqual([]);
  });
});

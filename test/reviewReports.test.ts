import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { invalidateConfig } from '../src/config/remote.js';
import { hasRudeWords } from '../src/lib/wordFilter.js';
import { AppConfigModel, AuditLogModel } from '../src/modules/platform/models.js';
import { app, authed, signUpAndRegister, type Session } from './helpers.js';

const ADMIN = { 'x-admin-key': 'test-admin-key-test-admin-key' };

/**
 * D-140: what App Review asks of an app where members write for each other
 * (guideline 1.2): rude words are refused before they are posted, any
 * member can report a review, and the team has a queue to act on.
 */

async function setProductPage(value: Record<string, unknown>) {
  await AppConfigModel.updateOne({ _id: 'productPage' }, { $set: { value } }, { upsert: true });
  invalidateConfig();
}

const write = (session: Session, itemId: string, body: string, title: string | null = null) =>
  request(app).put(`/v1/shop/items/${itemId}/reviews/me`).set(authed(session)).send({ rating: 2, title, body });

const reviews = (session: Session, itemId: string) =>
  request(app).get(`/v1/shop/items/${itemId}/reviews`).set(authed(session));

const report = (session: Session, itemId: string, reviewId: string, reason = 'offensive', note?: string) =>
  request(app)
    .post(`/v1/shop/items/${itemId}/reviews/${reviewId}/report`)
    .set(authed(session))
    .send({ reason, ...(note ? { note } : {}) });

describe('D-140: the rude-word check', () => {
  it('catches the words and their usual dodges, and leaves ordinary words alone', () => {
    for (const text of ['This is SHIT', 'f*ck this', 'f*cking awful', 'sh*tty stitching', 'F.U.C.K', 'f u c k off', 'fuuuuck', 'sh1t product', 'yeh chutiya hai', 'bhenchodd', 'गांडू है', 'भोसड़ीके']) {
      expect(hasRudeWords(text), text).toBe(true);
    }
    // Rude in one sense and ordinary in another: a review must be able to say these.
    for (const text of ['Great class quality', 'gandi smell aa rahi hai', 'achhi choot mili 20%', 'jhat se deliver hua', 'MC ke time useful', 'finger prick test', 'rapeseed oil', 'Scunthorpe', '5 star product 100% good']) {
      expect(hasRudeWords(text), text).toBe(false);
    }
  });

  it('refuses a review or a question with a rude word, on the field that has it', async () => {
    const writer = await signUpAndRegister();
    const body = await write(writer, 'tee', 'This tee is total bullshit, faded in a week.');
    expect(body.status).toBe(422);
    expect(body.body.error.details.body).toMatch(/rude words/);

    const title = await write(writer, 'tee', 'Faded in a week, colour ran in the wash.', 'Chutiya product');
    expect(title.status).toBe(422);
    expect(title.body.error.details).toEqual({ title: expect.stringMatching(/rude words/) });

    expect((await write(writer, 'tee', 'Faded in a week, colour ran in the wash.')).status).toBe(200);

    const question = await request(app)
      .post('/v1/shop/items/tee/questions')
      .set(authed(writer))
      .send({ question: 'Is this f*cking thing cotton or not?' });
    expect(question.status).toBe(422);
    expect(question.body.error.details.question).toMatch(/rude words/);
  });
});

describe('D-140: reporting a review', () => {
  it('takes it away from the reporter at once, and from everyone once enough members report it', async () => {
    await setProductPage({ reviewReportsToHide: 2 });
    const writer = await signUpAndRegister();
    const [first, second, bystander] = await Promise.all([signUpAndRegister(), signUpAndRegister(), signUpAndRegister()]);
    const saved = await write(writer, 'shorts', 'The waistband rolls over every time I run.');
    expect(saved.status).toBe(200);
    const reviewId = saved.body.id;

    // Not their own, and not one that is not on this item.
    expect((await report(writer, 'shorts', reviewId)).status).toBe(422);
    expect((await report(first, 'tee', reviewId)).status).toBe(404);
    expect((await report(first, 'shorts', reviewId, 'rude')).status).toBe(422);

    expect((await report(first, 'shorts', reviewId, 'spam', 'Same words on five products')).body).toEqual({ ok: true });
    expect((await reviews(first, 'shorts')).body.data.map((row: { id: string }) => row.id)).not.toContain(reviewId);
    expect((await reviews(bystander, 'shorts')).body.data.map((row: { id: string }) => row.id)).toContain(reviewId);
    // A second report from the same member is the same report.
    expect((await report(first, 'shorts', reviewId)).status).toBe(200);
    expect((await reviews(bystander, 'shorts')).body.data.map((row: { id: string }) => row.id)).toContain(reviewId);

    expect((await report(second, 'shorts', reviewId)).status).toBe(200);
    expect((await reviews(bystander, 'shorts')).body.data.map((row: { id: string }) => row.id)).not.toContain(reviewId);
    // Its writer still sees it, and its stars still count.
    const own = await reviews(writer, 'shorts');
    expect(own.body.data.map((row: { id: string }) => row.id)).toContain(reviewId);
    expect(own.body.mine.id).toBe(reviewId);
    expect((await reviews(bystander, 'shorts')).body.summary.count).toBeGreaterThanOrEqual(1);

    // The panel's queue, and the team keeping it.
    const queue = await request(app).get('/v1/admin/shop/reviews').query({ reported: 'open' }).set(ADMIN);
    expect(queue.status).toBe(200);
    expect(queue.body.reportsWaiting).toBe(1);
    expect(queue.body.data).toHaveLength(1);
    expect(queue.body.data[0]).toMatchObject({ id: reviewId, reports: { total: 2, open: 2, hidden: true } });
    expect(queue.body.data[0].reports.latest.map((row: { reason: string }) => row.reason).sort()).toEqual(['offensive', 'spam']);

    const kept = await request(app).post(`/v1/admin/shop/reviews/${reviewId}/keep`).set(ADMIN).send({ note: 'fair complaint' });
    expect(kept.status).toBe(200);
    expect(kept.body).toMatchObject({ id: reviewId, unhidden: true, reportsWaiting: 0 });
    expect(await AuditLogModel.exists({ action: 'shop.review_reports_kept', subjectId: reviewId })).toBeTruthy();

    expect((await reviews(bystander, 'shorts')).body.data.map((row: { id: string }) => row.id)).toContain(reviewId);
    // Its reporters still do not see it.
    expect((await reviews(first, 'shorts')).body.data.map((row: { id: string }) => row.id)).not.toContain(reviewId);
    const after = await request(app).get('/v1/admin/shop/reviews').query({ reported: 'open' }).set(ADMIN);
    expect(after.body.data).toHaveLength(0);
    const ever = await request(app).get('/v1/admin/shop/reviews').query({ reported: 'ever' }).set(ADMIN);
    expect(ever.body.data[0]).toMatchObject({ id: reviewId, reports: { total: 2, open: 0, hidden: false } });

    // A new report puts it back in the queue; the old ones do not count again.
    expect((await report(bystander, 'shorts', reviewId)).status).toBe(200);
    const again = await request(app).get('/v1/admin/shop/reviews').query({ reported: 'open' }).set(ADMIN);
    expect(again.body.data[0]).toMatchObject({ id: reviewId, reports: { total: 3, open: 1, hidden: false } });

    await setProductPage({});
  });

  it('never hides a review on its own when the threshold is 0', async () => {
    await setProductPage({ reviewReportsToHide: 0 });
    const writer = await signUpAndRegister();
    const reporters = await Promise.all([signUpAndRegister(), signUpAndRegister(), signUpAndRegister()]);
    const reader = await signUpAndRegister();
    const saved = await write(writer, 'hoodie', 'Leaks from the lid when it is upside down.');
    for (const reporter of reporters) expect((await report(reporter, 'hoodie', saved.body.id)).status).toBe(200);
    expect((await reviews(reader, 'hoodie')).body.data.map((row: { id: string }) => row.id)).toContain(saved.body.id);
    await setProductPage({});
  });

  it('keeps the threshold inside its bounds', async () => {
    const tooMany = await request(app)
      .put('/v1/admin/config')
      .set(ADMIN)
      .send({ set: { 'productPage.reviewReportsToHide': 51 }, note: 'test' });
    expect(tooMany.status).toBe(422);
  });
});

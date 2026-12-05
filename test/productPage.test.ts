import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { CONFIG_DEFAULTS } from '../src/config/defaults.js';
import { resetMediaNamesForTests } from '../src/modules/admin/media.service.js';
import { OrderModel, ShopBannerModel, ShopItemModel, ShopItemViewModel, ShopQuestionModel } from '../src/modules/commerce/models.js';
import { NotificationModel } from '../src/modules/notifications/models.js';
import { AuditLogModel, MediaAssetModel } from '../src/modules/platform/models.js';
import { app, authed, signUpAndRegister, type Session } from './helpers.js';

const ADMIN = { 'x-admin-key': 'test-admin-key-test-admin-key' };

/**
 * A product page below the item (RULES R21, R22, D-128): the parts the
 * operator laid out, the banners aimed at this product, the four product
 * shelves, and questions members ask that the team answers.
 */

type Item = { id: string };
type Related = {
  sections: { id: string; title: string | null }[];
  bannerSeconds: number;
  offers: { id: string; title: string | null; couponCode: string | null }[];
  promotions: { id: string }[];
  similar: Item[];
  moreForYou: Item[];
  recommended: Item[];
  recentlyViewed: Item[];
  questionsShown: number;
  reviewsShown: number;
};

const related = async (session: Session, itemId: string) => {
  const res = await request(app).get(`/v1/shop/items/${itemId}/related`).set(authed(session));
  expect(res.status).toBe(200);
  return res.body as Related;
};
const ids = (rows: Item[]) => rows.map(row => row.id);

async function orderOf(userId: string, id: string, itemIds: string[], status = 'delivered') {
  return OrderModel.create({
    _id: id,
    number: `VKV${id}`,
    userId,
    status,
    subtotal: 10_000,
    total: 10_000,
    payable: 0,
    items: itemIds.map(itemId => ({ itemId, title: itemId, quantity: 1, price: 5_000, coinsUsed: 50, moneyPaid: 0 })),
    addressSnapshot: {
      id: 'adr_1', label: 'Home', name: 'Asha', phone: '+919876543210', line1: '12 MG Road', line2: '',
      city: 'Bengaluru', state: 'Karnataka', postalCode: '560001', country: 'IN', isDefault: true,
    },
    payment: { provider: 'coins', method: 'coins', status: 'paid', amount: 0, paidAt: new Date() },
    events: [{ from: null, to: 'placed', actor: 'user', at: new Date() }],
  });
}

const banner = (body: Record<string, unknown>) => request(app).post('/v1/admin/shop/banners').set(ADMIN).send(body);
/** The new banner's id, from the panel's answer (the banner, then the whole list). */
const idOf = (res: request.Response): string => res.body.banner.id;

describe('product page: the shelves (RULES R21)', () => {
  it('lays out the shipped parts and fills each shelf, no product twice across the three', async () => {
    const session = await signUpAndRegister();
    const page = await related(session, 'tee');

    expect(page.sections.map(row => row.id)).toEqual(CONFIG_DEFAULTS.productPage.sections.map(row => row.id));
    expect(page.sections.find(row => row.id === 'similar')!.title).toBe('Similar products');
    expect(page.sections.find(row => row.id === 'offers')!.title).toBeNull();
    expect(page).toMatchObject({ bannerSeconds: 4, questionsShown: 3, reviewsShown: 2 });

    // The same subcategory comes first: the tank top is the other T-shirt.
    expect(page.similar[0].id).toBe('tank-top');
    expect(ids(page.similar)).not.toContain('tee');
    expect(page.similar.length).toBeLessThanOrEqual(CONFIG_DEFAULTS.productPage.shelfLimit);

    const shelves = [...ids(page.similar), ...ids(page.moreForYou), ...ids(page.recommended)];
    expect(new Set(shelves).size).toBe(shelves.length);
    expect(page.moreForYou.length).toBeGreaterThan(0);
  });

  it('puts what was bought with it first on "More products for you"', async () => {
    const session = await signUpAndRegister();
    const other = await signUpAndRegister();
    await orderOf(other.userId, 'ord_1', ['football', 'gym-bag']);
    await orderOf(other.userId, 'ord_2', ['football', 'gym-bag', 'steel-bottle']);
    // A cancelled basket says nothing about what goes together.
    await orderOf(other.userId, 'ord_3', ['football', 'yoga-mat'], 'cancelled');

    const page = await related(session, 'football');
    expect(ids(page.moreForYou).slice(0, 2)).toEqual(['gym-bag', 'steel-bottle']);
    expect(ids(page.moreForYou)).not.toContain('yoga-mat');
  });

  it('remembers what a member opened, newest first, and leaves the open product off its own list', async () => {
    const session = await signUpAndRegister();
    const someoneElse = await signUpAndRegister();
    await related(session, 'hoodie');
    await related(session, 'yoga-mat');
    await related(someoneElse, 'football');

    const page = await related(session, 'tee');
    expect(ids(page.recentlyViewed)).toEqual(['yoga-mat', 'hoodie']);

    const again = await related(session, 'hoodie');
    expect(ids(again.recentlyViewed)).toEqual(['tee', 'yoga-mat']);
    // Counted per member per product, with how many times.
    expect(await ShopItemViewModel.findById(`${session.userId}:hoodie`).lean()).toMatchObject({ views: 2 });
  });

  it('forgets views older than the window the panel sets', async () => {
    const session = await signUpAndRegister();
    await ShopItemViewModel.create({
      _id: `${session.userId}:hoodie`, userId: session.userId, itemId: 'hoodie',
      viewedAt: new Date(Date.now() - 100 * 24 * 3600 * 1000), views: 1,
    });
    expect(ids((await related(session, 'tee')).recentlyViewed)).toEqual([]);
  });

  it('follows the panel: parts switched off are neither drawn nor filled, and the figures are its', async () => {
    const session = await signUpAndRegister();
    const sections = CONFIG_DEFAULTS.productPage.sections.map(row =>
      row.id === 'recentlyViewed' || row.id === 'recommended' ? { ...row, enabled: false } : row.id === 'similar' ? { ...row, title: 'You may also like' } : row,
    );
    const saved = await request(app)
      .put('/v1/admin/config')
      .set(ADMIN)
      .send({ set: { 'productPage.sections': sections, 'productPage.shelfLimit': 3, 'productPage.bannerSeconds': 6 } });
    expect(saved.status).toBe(200);

    await related(session, 'hoodie');
    const page = await related(session, 'tee');
    expect(page.sections.map(row => row.id)).not.toContain('recentlyViewed');
    expect(page.sections.find(row => row.id === 'similar')!.title).toBe('You may also like');
    expect(page.recentlyViewed).toEqual([]);
    expect(page.recommended).toEqual([]);
    expect(page.similar).toHaveLength(3);
    expect(page.bannerSeconds).toBe(6);
  });

  it('refuses a layout or a figure the app cannot draw', async () => {
    const unknown = await request(app)
      .put('/v1/admin/config')
      .set(ADMIN)
      .send({ set: { 'productPage.sections': [{ id: 'videos', enabled: true, title: null }] } });
    expect(unknown.status).toBe(422);

    const tooMany = await request(app).put('/v1/admin/config').set(ADMIN).send({ set: { 'productPage.shelfLimit': 50 } });
    expect(tooMany.status).toBe(422);
  });

  it('is a member read, and a retired product has no page', async () => {
    expect((await request(app).get('/v1/shop/items/tee/related')).status).toBe(401);
    const session = await signUpAndRegister();
    await ShopItemModel.updateOne({ _id: 'tee' }, { $set: { active: false } });
    expect((await request(app).get('/v1/shop/items/tee/related').set(authed(session))).status).toBe(404);
  });
});

describe('product page: banners (RULES R21)', () => {
  it('shows a live banner aimed at this product, its shelf or its department, and counts it', async () => {
    const session = await signUpAndRegister();
    const everywhere = await banner({ name: 'Sale', kind: 'offer', title: 'Monsoon sale', couponCode: 'RAIN20', link: 'shop' });
    expect(everywhere.status).toBe(201);
    const forSports = await banner({ name: 'Sports', kind: 'offer', title: 'Kit up', departments: ['sports'], priority: 5 });
    const forBottles = await banner({ name: 'Bottles', kind: 'promotion', title: 'Stay cold', categories: ['accessories'] });
    const forTee = await banner({ name: 'Tee', kind: 'promotion', title: 'New colours', items: ['tee'], link: 'product:tee' });
    await banner({ name: 'Off', kind: 'offer', title: 'Hidden', enabled: false });
    await banner({ name: 'Later', kind: 'offer', title: 'Soon', startsAt: new Date(Date.now() + 86_400_000).toISOString() });
    await banner({ name: 'Over', kind: 'offer', title: 'Gone', endsAt: new Date(Date.now() - 1000).toISOString() });

    const tee = await related(session, 'tee');
    // Higher priority first; the tee is filed on Sports › Sportswear.
    expect(tee.offers.map(row => row.id)).toEqual([idOf(forSports), idOf(everywhere)]);
    expect(tee.offers[1].couponCode).toBe('RAIN20');
    expect(tee.promotions.map(row => row.id)).toEqual([idOf(forTee)]);

    const bottle = await related(session, 'steel-bottle');
    expect(bottle.promotions.map(row => row.id)).toEqual([idOf(forBottles)]);

    const tap = await request(app).post(`/v1/shop/banners/${idOf(forTee)}/tap`).set(authed(session));
    expect(tap.status).toBe(200);

    const list = await request(app).get('/v1/admin/shop/banners').set(ADMIN);
    const row = list.body.data.find((entry: { id: string }) => entry.id === idOf(forTee));
    expect(row).toMatchObject({ state: 'live', shown: 1, taps: 1, tapRate: 1 });
    const states = Object.fromEntries(list.body.data.map((entry: { name: string; state: string }) => [entry.name, entry.state]));
    expect(states).toMatchObject({ Off: 'off', Later: 'scheduled', Over: 'ended' });
  });

  it('takes an image by its library name and refuses a banner with nothing to show or a bad aim', async () => {
    await signUpAndRegister();
    await MediaAssetModel.collection.insertOne({
      _id: 'med_1', key: 'shop/diwali.jpg', url: 'https://cdn.vokve.test/shop/diwali.jpg', filename: 'Diwali banner.jpg',
      nameKey: 'diwali banner', folder: '', kind: 'shop', contentType: 'image/jpeg', bytes: 10, uploadedBy: 't',
      createdAt: new Date(), updatedAt: new Date(),
    } as never);
    resetMediaNamesForTests();
    const made = await banner({ name: 'Diwali', kind: 'promotion', imageUrl: 'Diwali banner' });
    expect(made.status).toBe(201);
    expect(made.body.banner.imageUrl).toBe('https://cdn.vokve.test/shop/diwali.jpg');

    // The library keeps an image a banner is showing.
    expect((await request(app).delete('/v1/admin/media/med_1').set(ADMIN).send({})).status).toBe(409);

    expect((await banner({ name: 'Empty', kind: 'offer' })).status).toBe(422);
    expect((await banner({ name: 'Bad aim', kind: 'offer', title: 'x', departments: ['pets'] })).status).toBe(422);
    expect((await banner({ name: 'Bad link', kind: 'offer', title: 'x', link: 'javascript:alert(1)' })).status).toBe(422);
    expect(
      (await banner({ name: 'Backwards', kind: 'offer', title: 'x', startsAt: '2026-12-10T00:00:00Z', endsAt: '2026-12-01T00:00:00Z' })).status,
    ).toBe(422);
  });

  it('edits and deletes one, on the record', async () => {
    await signUpAndRegister();
    const made = await banner({ name: 'Sale', kind: 'offer', title: 'Monsoon sale', departments: ['sports'], priority: 5, tone: 'dark' });
    const edited = await request(app).put(`/v1/admin/shop/banners/${idOf(made)}`).set(ADMIN).send({ title: 'Winter sale', enabled: false });
    expect(edited.status).toBe(200);
    // A change to two fields leaves the rest as they were — aim, priority, tone.
    expect(edited.body.banner).toMatchObject({ title: 'Winter sale', state: 'off', departments: ['sports'], priority: 5, tone: 'dark' });

    const gone = await request(app).delete(`/v1/admin/shop/banners/${idOf(made)}`).set(ADMIN).send({ note: 'season over' });
    expect(gone.status).toBe(200);
    expect(await ShopBannerModel.countDocuments()).toBe(0);
    const actions = (await AuditLogModel.find({ subjectType: 'shop_banner' }).lean()).map(row => row.action).sort();
    expect(actions).toEqual(['shop.banner_created', 'shop.banner_deleted', 'shop.banner_updated']);
  });

  it('a deleted product leaves no banner pointing at it', async () => {
    await signUpAndRegister();
    const made = await banner({ name: 'Two', kind: 'offer', title: 'x', items: ['tee', 'cap'] });
    expect((await request(app).delete('/v1/admin/shop/items/cap/permanent').set(ADMIN).send({})).status).toBe(200);
    expect((await ShopBannerModel.findById(idOf(made)).lean())!.items).toEqual(['tee']);
  });
});

describe('product questions (RULES R22)', () => {
  const ask = (session: Session, itemId: string, question: string) =>
    request(app).post(`/v1/shop/items/${itemId}/questions`).set(authed(session)).send({ question });
  const list = (session: Session, itemId: string) => request(app).get(`/v1/shop/items/${itemId}/questions`).set(authed(session));

  it('shows a question only to its asker until the team answers it, then to everybody, and tells the asker', async () => {
    const asker = await signUpAndRegister();
    const reader = await signUpAndRegister();

    const asked = await ask(asker, 'tee', 'Is this tee machine washable?');
    expect(asked.status).toBe(201);
    expect(asked.body).toMatchObject({ status: 'pending', mine: true, answer: null });

    expect((await list(asker, 'tee')).body.data.map((row: { id: string }) => row.id)).toEqual([asked.body.id]);
    expect((await list(reader, 'tee')).body).toMatchObject({ data: [], total: 0 });

    const queue = await request(app).get('/v1/admin/shop/questions').set(ADMIN);
    expect(queue.body.counts).toEqual({ pending: 1, answered: 0, rejected: 0 });
    expect(queue.body.data[0]).toMatchObject({ id: asked.body.id, item: { id: 'tee' }, member: { id: asker.userId } });

    const answered = await request(app)
      .put(`/v1/admin/shop/questions/${asked.body.id}`)
      .set(ADMIN)
      .send({ answer: 'Yes — 30°C, inside out.' });
    expect(answered.body).toMatchObject({ first: true, told: true });

    const seen = await list(reader, 'tee');
    expect(seen.body.total).toBe(1);
    expect(seen.body.data[0]).toMatchObject({ answer: 'Yes — 30°C, inside out.', answeredBy: 'VOKVE team', mine: false });

    const told = await NotificationModel.findOne({ userId: asker.userId }).lean();
    expect(told).toMatchObject({ title: 'Your question was answered', link: 'product:tee' });

    // Rewriting an answer does not tell them twice.
    const again = await request(app).put(`/v1/admin/shop/questions/${asked.body.id}`).set(ADMIN).send({ answer: 'Yes, at 30°C.' });
    expect(again.body).toMatchObject({ first: false, told: false });
    expect(await NotificationModel.countDocuments({ userId: asker.userId })).toBe(1);
  });

  it('keeps a rejected question off the page, and the asker still sees it marked', async () => {
    const asker = await signUpAndRegister();
    const reader = await signUpAndRegister();
    const asked = await ask(asker, 'tee', 'Where is my order number 1234?');
    await request(app).post(`/v1/admin/shop/questions/${asked.body.id}/reject`).set(ADMIN).send({ note: 'support' });

    expect((await list(reader, 'tee')).body.data).toEqual([]);
    expect((await list(asker, 'tee')).body.data[0]).toMatchObject({ status: 'rejected', mine: true });
  });

  it('does not take the same question twice, nor more than three waiting', async () => {
    const asker = await signUpAndRegister();
    const first = await ask(asker, 'cap', 'Does this cap fit a large head?');
    const same = await ask(asker, 'cap', 'Does this cap fit a large head?');
    expect(same.body.id).toBe(first.body.id);
    await ask(asker, 'cap', 'Is the strap adjustable at all?');
    await ask(asker, 'cap', 'Can it be washed in a machine?');
    const fourth = await ask(asker, 'cap', 'What colours does it come in?');
    expect(fourth.status).toBe(422);
    expect((await ask(asker, 'cap', 'Why?')).status).toBe(422);
  });

  it('lets an asker take their own down and nobody else\'s', async () => {
    const asker = await signUpAndRegister();
    const other = await signUpAndRegister();
    const asked = await ask(asker, 'tee', 'Is this tee machine washable?');
    expect((await request(app).delete(`/v1/shop/items/tee/questions/${asked.body.id}`).set(authed(other))).status).toBe(404);
    expect((await request(app).delete(`/v1/shop/items/tee/questions/${asked.body.id}`).set(authed(asker))).status).toBe(200);
    expect(await ShopQuestionModel.countDocuments()).toBe(0);
  });

  it('publishes a question the team writes itself, and counts views and questions on the product insight', async () => {
    const session = await signUpAndRegister();
    const faq = await request(app)
      .post('/v1/admin/shop/items/tee/questions')
      .set(ADMIN)
      .send({ question: 'What is it made of?', answer: 'Recycled polyester.' });
    expect(faq.status).toBe(201);
    expect((await list(session, 'tee')).body.data[0]).toMatchObject({ question: 'What is it made of?', authorName: 'VOKVE team' });

    await related(session, 'tee');
    await related(session, 'tee');
    await ask(session, 'tee', 'Does it shrink after a wash?');
    const insight = await request(app).get('/v1/admin/shop/items/tee/insight').set(ADMIN);
    expect(insight.status).toBe(200);
    expect(insight.body.views).toEqual({ members: 1, views: 2 });
    expect(insight.body.questions).toEqual({ pending: 1, answered: 1, rejected: 0 });
  });

  it('a deleted account takes its waiting questions and views with it, and leaves its answered ones nameless', async () => {
    const asker = await signUpAndRegister();
    const waiting = await ask(asker, 'tee', 'Is this tee machine washable?');
    const answered = await ask(asker, 'tee', 'Does it come in a slim fit?');
    await request(app).put(`/v1/admin/shop/questions/${answered.body.id}`).set(ADMIN).send({ answer: 'Regular fit only.' });
    await related(asker, 'tee');

    const { purgeAccount } = await import('../src/modules/account/service.js');
    await purgeAccount(asker.userId);

    expect(await ShopQuestionModel.findById(waiting.body.id).lean()).toBeNull();
    expect(await ShopQuestionModel.findById(answered.body.id).lean()).toMatchObject({ userId: null, authorName: 'A VOKVE member' });
    expect(await ShopItemViewModel.countDocuments({ userId: asker.userId })).toBe(0);
  });
});

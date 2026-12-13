import request from 'supertest';
import { flushCounters } from '../src/lib/counters.js';
import { describe, expect, it } from 'vitest';
import { invalidateConfig } from '../src/config/remote.js';
import { MediaModel } from '../src/modules/account/models.js';
import { ReviewModel, ShopBannerModel, ShopItemModel } from '../src/modules/commerce/models.js';
import { deliveryDaysFor } from '../src/modules/commerce/service.js';
import { credit } from '../src/modules/economy/service.js';
import { UserModel } from '../src/modules/identity/models.js';
import { AppConfigModel } from '../src/modules/platform/models.js';
import { app, authed, signUpAndRegister, type Session } from './helpers.js';

const ADMIN = { 'x-admin-key': 'test-admin-key-test-admin-key' };
const DAY_MS = 86_400_000;

/**
 * D-130: what a product promises (delivery to the member's address, who
 * sells it, returns, warranty, the maker's details), the photos members add
 * to their reviews, and sponsored products between the shop's rows.
 */

const ADDRESS = {
  label: 'Home', name: 'Asha Verma', phone: '+919876543210', line1: '12 MG Road', line2: '',
  city: 'Bengaluru', state: 'Karnataka', postalCode: '560001', country: 'IN', isDefault: false,
};

async function setSection(section: string, value: Record<string, unknown>) {
  await AppConfigModel.updateOne({ _id: section }, { $set: { value } }, { upsert: true });
  invalidateConfig();
}

async function withAddress(session: Session, postalCode = '560001', label = 'Home'): Promise<string> {
  const created = await request(app).post('/v1/me/addresses').set(authed(session)).send({ ...ADDRESS, postalCode, label });
  expect(created.status).toBe(201);
  return created.body.id;
}

const daysFromNow = (iso: string, now: number) => Math.round((Date.parse(iso) - now) / DAY_MS);

const patchItem = (id: string, body: Record<string, unknown>) =>
  request(app).put(`/v1/admin/shop/items/${id}`).set(ADMIN).send(body);

describe('D-130: a product\'s promises', () => {
  it('reads the shop\'s defaults on an item, and a product\'s own figures once set', async () => {
    const session = await signUpAndRegister();
    const plain = await request(app).get('/v1/shop/items/tee').set(authed(session));
    expect(plain.status).toBe(200);
    expect(plain.body).toMatchObject({ returnDays: 7, seller: 'VOKVE Fitness', warranty: null, manufacturerInfo: null });
    // The list price in coins, at the coin price's own rate: ₹1,199 struck against ₹799 at 25 paise a coin.
    expect(plain.body.coinPrice).toBe(3196);
    expect(plain.body.mrpCoins).toBe(Math.round((3196 * 119_900) / 79_900));

    const saved = await patchItem('tee', {
      returnDays: 0,
      sellerName: 'Sportsline Traders',
      warranty: { summary: '6 months warranty', details: 'Stitching and print.' },
      manufacturerInfo: { manufacturer: 'Acme Mills, Tiruppur', countryOfOrigin: 'India', genericName: 'T-shirt', netQuantity: '1 piece' },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.item).toMatchObject({ returnDays: 0, sellerName: 'Sportsline Traders', warranty: { summary: '6 months warranty' } });

    const after = await request(app).get('/v1/shop/items/tee').set(authed(session));
    expect(after.body).toMatchObject({
      returnDays: 0,
      seller: 'Sportsline Traders',
      warranty: { summary: '6 months warranty', details: 'Stitching and print.' },
      manufacturerInfo: { manufacturer: 'Acme Mills, Tiruppur', packer: null, importer: null, countryOfOrigin: 'India', genericName: 'T-shirt', netQuantity: '1 piece' },
    });

    // Out of range is refused, like any other field.
    expect((await patchItem('tee', { returnDays: -1 })).status).toBe(422);
    expect((await patchItem('tee', { handlingDays: 99 })).status).toBe(422);
  });

  it('dates delivery for the member\'s address — its zone, the product\'s extra days — and names seller, returns and warranty', async () => {
    const session = await signUpAndRegister();
    const now = Date.now();

    // No address yet: still a window (the shop's), and nothing to deliver to.
    const none = await request(app).get('/v1/shop/items/hoodie/delivery').set(authed(session));
    expect(none.status).toBe(200);
    expect(none.body.address).toBeNull();
    expect(daysFromNow(none.body.window.from, now)).toBe(4);
    expect(daysFromNow(none.body.window.to, now)).toBe(7);
    expect(none.body).toMatchObject({
      zone: null,
      seller: { name: 'VOKVE Fitness', note: 'Packed and shipped by VOKVE' },
      returns: { days: 7, note: 'Easy returns within 7 days (as per policy).' },
      warranty: null,
    });

    await setSection('commerce', {
      deliveryZones: [{ name: 'Bengaluru', pinPrefixes: ['560'], daysMin: 1, daysMax: 2 }],
    });
    const home = await withAddress(session, '560001', 'Home');
    const far = await withAddress(session, '799001', 'Parents');

    // The default (the first address) is in the zone.
    const near = await request(app).get('/v1/shop/items/hoodie/delivery').set(authed(session));
    expect(near.body.address.id).toBe(home);
    expect(near.body.zone).toBe('Bengaluru');
    expect(daysFromNow(near.body.window.from, now)).toBe(1);
    expect(daysFromNow(near.body.window.to, now)).toBe(2);

    // Another address of theirs, asked for by id, is outside it.
    const other = await request(app).get('/v1/shop/items/hoodie/delivery').query({ addressId: far }).set(authed(session));
    expect(other.body.address.id).toBe(far);
    expect(other.body.zone).toBeNull();
    expect(daysFromNow(other.body.window.to, now)).toBe(7);

    // A product that takes two more days to send, sold by someone else, that cannot go back.
    await patchItem('hoodie', { handlingDays: 2, sellerName: 'Sportsline Traders', returnDays: 0, warranty: { summary: '1 year warranty' } });
    const slow = await request(app).get('/v1/shop/items/hoodie/delivery').set(authed(session));
    expect(daysFromNow(slow.body.window.from, now)).toBe(3);
    expect(daysFromNow(slow.body.window.to, now)).toBe(4);
    expect(slow.body).toMatchObject({
      seller: { name: 'Sportsline Traders', note: null },
      returns: { days: 0, note: 'This item cannot be returned once delivered.' },
      warranty: { summary: '1 year warranty', details: null },
    });

    // Somebody else's address id is not theirs to ask about: the default answers.
    const stranger = await signUpAndRegister();
    const theirs = await withAddress(stranger, '110001');
    const asked = await request(app).get('/v1/shop/items/hoodie/delivery').query({ addressId: theirs }).set(authed(session));
    expect(asked.body.address.id).toBe(home);

    expect((await request(app).get('/v1/shop/items/nope/delivery').set(authed(session))).status).toBe(404);
  });

  it('places an order with the same window, and keeps each line\'s return days', async () => {
    const session = await signUpAndRegister();
    await UserModel.updateOne({ _id: session.userId }, { $set: { phoneVerifiedAt: new Date(), emailVerifiedAt: new Date(), name: 'Asha' } });
    await credit({ userId: session.userId, source: 'refund', referenceType: 'test', referenceId: 'fund', amount: 50_000, title: 'Test funds', localDay: '2026-12-05', exemptFromCap: true });
    await setSection('commerce', { deliveryZones: [{ name: 'Bengaluru', pinPrefixes: ['560'], daysMin: 1, daysMax: 2 }] });
    const addressId = await withAddress(session, '560034');
    await patchItem('cap', { returnDays: 0, handlingDays: 1 });

    const now = Date.now();
    const placed = await request(app).post('/v1/checkout').set(authed(session)).send({ lines: [{ itemId: 'cap', quantity: 1 }], addressId, coins: 0 });
    expect(placed.status).toBe(200);
    let order = placed.body.order;
    if (placed.body.payment) {
      const paid = await request(app).post(`/v1/orders/${order.id}/pay`).set(authed(session)).send({ providerPaymentId: `pay_${order.id}` });
      order = paid.body.order;
    }
    expect(daysFromNow(order.estimatedDelivery.from, now)).toBe(2);
    expect(daysFromNow(order.estimatedDelivery.to, now)).toBe(3);
    // A "No return" product makes an order with no returns row.
    expect(order.returns).toBeNull();

    const stored = await (await import('../src/modules/commerce/models.js')).OrderModel.findById(order.id).lean();
    expect(stored!.items[0]).toMatchObject({ itemId: 'cap', returnDays: 0 });
  });

  it('quotes a coins-only order\'s list price in coins, for the MRP row', async () => {
    const session = await signUpAndRegister();
    await setSection('commerce', { paymentMode: 'coins' });
    const quoted = await request(app).post('/v1/checkout/quote').set(authed(session)).send({ lines: [{ itemId: 'tee', quantity: 2, size: 'M', color: 'Black' }] });
    expect(quoted.status).toBe(200);
    expect(quoted.body.inCoins).toMatchObject({ goods: 3196 * 2, mrp: Math.round((3196 * 119_900) / 79_900) * 2 });
  });

  it('matches a PIN code to its most exact zone, whatever order the zones are in', () => {
    const cfg = {
      deliveryDaysMin: 4,
      deliveryDaysMax: 7,
      deliveryZones: [
        { name: 'Delhi NCR', pinPrefixes: ['11', '12'], daysMin: 2, daysMax: 3 },
        { name: 'Connaught Place', pinPrefixes: ['110001'], daysMin: 0, daysMax: 1 },
      ],
    };
    expect(deliveryDaysFor('110001', cfg)).toEqual({ min: 0, max: 1, zone: 'Connaught Place' });
    expect(deliveryDaysFor('110 045', cfg)).toEqual({ min: 2, max: 3, zone: 'Delhi NCR' });
    expect(deliveryDaysFor('560001', cfg)).toEqual({ min: 4, max: 7, zone: null });
    expect(deliveryDaysFor(null, cfg)).toEqual({ min: 4, max: 7, zone: null });
  });

  it('refuses a delivery zone that promises nothing sensible', async () => {
    const backwards = await request(app).put('/v1/admin/config').set(ADMIN)
      .send({ set: { 'commerce.deliveryZones': [{ name: 'North', pinPrefixes: ['11'], daysMin: 5, daysMax: 2 }] } });
    expect(backwards.status).toBe(422);
    const letters = await request(app).put('/v1/admin/config').set(ADMIN)
      .send({ set: { 'commerce.deliveryZones': [{ name: 'North', pinPrefixes: ['DL'], daysMin: 1, daysMax: 2 }] } });
    expect(letters.status).toBe(422);
    const fine = await request(app).put('/v1/admin/config').set(ADMIN)
      .send({ set: { 'commerce.deliveryZones': [{ name: 'North', pinPrefixes: ['11', '12'], daysMin: 1, daysMax: 3 }] } });
    expect(fine.status).toBe(200);
    // The seller is words or nothing — the panel's Delivery details form sends all three at once.
    const numbered = await request(app).put('/v1/admin/config').set(ADMIN).send({ set: { 'commerce.sellerName': 42 } });
    expect(numbered.status).toBe(422);
    const words = await request(app).put('/v1/admin/config').set(ADMIN)
      .send({ set: { 'commerce.sellerName': 'Sportz Hub', 'commerce.sellerNote': null, 'commerce.noReturnNote': 'Hygiene item.' } });
    expect(words.status).toBe(200);
  });
});

// ─── Review photos ─────────────────────────────────────────────────────────

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)]);
const upload = (session: Session, itemId: string, data = PNG) =>
  request(app).post(`/v1/shop/items/${itemId}/reviews/photos`).set(authed(session)).send({ contentType: 'image/png', data: data.toString('base64') });
const write = (session: Session, itemId: string, photos?: string[]) =>
  request(app).put(`/v1/shop/items/${itemId}/reviews/me`).set(authed(session))
    .send({ rating: 5, body: 'Fits well and survives the wash.', ...(photos ? { photos } : {}) });
const reviews = (session: Session, itemId: string) => request(app).get(`/v1/shop/items/${itemId}/reviews`).set(authed(session));

describe('D-130: photos with a review', () => {
  it('keeps a new photo to its writer until the team approves it, then shows it to everybody', async () => {
    const writer = await signUpAndRegister();
    const reader = await signUpAndRegister();

    const sent = await upload(writer, 'shorts');
    expect(sent.status).toBe(201);
    expect(sent.body.url).toMatch(/\/v1\/media\/reviews\/rvp_/);
    // Served without a session, as the bytes that were sent.
    const served = await request(app).get(`/v1/media/reviews/${sent.body.id}`);
    expect(served.status).toBe(200);
    expect(served.headers['content-type']).toBe('image/png');
    // Not under the avatar route's kind check by mistake: a review photo is a review photo.
    expect((await request(app).get(`/v1/media/reviews/does-not-exist`)).status).toBe(404);

    const saved = await write(writer, 'shorts', [sent.body.id]);
    expect(saved.status).toBe(200);
    expect(saved.body.photos).toEqual([{ id: sent.body.id, url: sent.body.url, status: 'pending' }]);

    let page = await reviews(reader, 'shorts');
    expect(page.body.data[0].photos).toEqual([]);
    expect(page.body).toMatchObject({ photos: [], photoCount: 0, photoRules: { max: 5, maxKb: 1024, needsApproval: true } });
    expect((await reviews(writer, 'shorts')).body.mine.photos[0].status).toBe('pending');

    // The queue on the panel, then the verdict.
    const queue = await request(app).get('/v1/admin/shop/reviews').query({ photos: 'waiting' }).set(ADMIN);
    expect(queue.status).toBe(200);
    expect(queue.body.photosWaiting).toBe(1);
    expect(queue.body.data[0].photos[0]).toMatchObject({ id: sent.body.id, status: 'pending' });
    const reviewId = queue.body.data[0].id;
    const approved = await request(app).post(`/v1/admin/shop/reviews/${reviewId}/photos/${sent.body.id}`).set(ADMIN).send({ status: 'approved' });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: 'approved', changed: true, photosWaiting: 0 });

    page = await reviews(reader, 'shorts');
    expect(page.body.data[0].photos).toEqual([{ id: sent.body.id, url: sent.body.url, status: 'approved' }]);
    expect(page.body.photos).toEqual([{ url: sent.body.url, reviewId }]);
    expect(page.body.photoCount).toBe(1);

    // Editing the words keeps an approved photo approved.
    const edited = await write(writer, 'shorts', [sent.body.id]);
    expect(edited.body.photos[0].status).toBe('approved');
  });

  it('deletes a rejected photo\'s bytes and tells the writer it was not published', async () => {
    const writer = await signUpAndRegister();
    const sent = await upload(writer, 'socks');
    await write(writer, 'socks', [sent.body.id]);
    const review = await ReviewModel.findOne({ itemId: 'socks', userId: writer.userId }).lean();

    const rejected = await request(app).post(`/v1/admin/shop/reviews/${review!._id}/photos/${sent.body.id}`).set(ADMIN).send({ status: 'rejected', note: 'A face' });
    expect(rejected.status).toBe(200);
    expect(await MediaModel.findById(sent.body.id)).toBeNull();
    expect((await request(app).get(`/v1/media/reviews/${sent.body.id}`)).status).toBe(404);
    expect((await reviews(writer, 'socks')).body.mine.photos[0].status).toBe('rejected');

    // Gone is gone: it cannot be published afterwards.
    const late = await request(app).post(`/v1/admin/shop/reviews/${review!._id}/photos/${sent.body.id}`).set(ADMIN).send({ status: 'approved' });
    expect(late.status).toBe(409);
  });

  it('takes only the writer\'s own uploads for that item, up to the limit, and sweeps what is dropped', async () => {
    const writer = await signUpAndRegister();
    const other = await signUpAndRegister();

    const foreign = await upload(other, 'tee');
    expect((await write(writer, 'tee', [foreign.body.id])).status).toBe(422);
    const elsewhere = await upload(writer, 'hoodie');
    expect((await write(writer, 'tee', [elsewhere.body.id])).status).toBe(422);

    // Not an image at all.
    const fake = await request(app).post('/v1/shop/items/tee/reviews/photos').set(authed(writer))
      .send({ contentType: 'image/png', data: Buffer.from('<html>not a picture</html>').toString('base64') });
    expect(fake.status).toBe(422);

    // A photo past the API's usual 1 MB body still arrives: the route has its own ceiling.
    const sharp = await upload(writer, 'tee', Buffer.concat([PNG, Buffer.alloc(900 * 1024)]));
    expect(sharp.status).toBe(201);

    await setSection('productPage', { reviewPhotosMax: 2, reviewPhotoMaxKb: 100 });
    const ids: string[] = [];
    for (let n = 0; n < 3; n += 1) ids.push((await upload(writer, 'tee')).body.id);
    expect((await write(writer, 'tee', ids)).status).toBe(422);
    const big = await upload(writer, 'tee', Buffer.concat([PNG, Buffer.alloc(101 * 1024)]));
    expect(big.status).toBe(413);

    const kept = await write(writer, 'tee', ids.slice(0, 2));
    expect(kept.status).toBe(200);
    // The third upload was never saved on the review, so it is gone now; and the hoodie's stays theirs to use there.
    expect(await MediaModel.countDocuments({ userId: writer.userId, kind: 'review', ref: 'tee' })).toBe(2);
    expect(await MediaModel.countDocuments({ userId: writer.userId, kind: 'review', ref: 'hoodie' })).toBe(1);

    // Leaving `photos` out — an older build editing its words — keeps them.
    const wordsOnly = await write(writer, 'tee');
    expect(wordsOnly.body.photos).toHaveLength(2);
    // Taking one off deletes it.
    await write(writer, 'tee', [ids[1]]);
    expect(await MediaModel.exists({ _id: ids[0] })).toBeNull();

    // Deleting the review deletes the rest.
    await request(app).delete('/v1/shop/items/tee/reviews/me').set(authed(writer));
    expect(await MediaModel.countDocuments({ userId: writer.userId, kind: 'review', ref: 'tee' })).toBe(0);

    // Off on the panel, no uploads at all.
    await setSection('productPage', { reviewPhotosMax: 0 });
    expect((await upload(writer, 'tee')).status).toBe(403);
  });
});

// ─── Sponsored products ────────────────────────────────────────────────────

const ad = (body: Record<string, unknown>) => request(app).post('/v1/admin/shop/banners').set(ADMIN).send({ kind: 'ad', ...body });
const ads = (session: Session, query: Record<string, string>) => request(app).get('/v1/shop/ads').query(query).set(authed(session));
const adIds = (res: request.Response) => (res.body.ads as { id: string }[]).map(row => row.id);

describe('D-130: sponsored products', () => {
  it('needs a product, a picture or a title, and somewhere to show', async () => {
    await signUpAndRegister(); // the seeded shop
    expect((await ad({ name: 'Nothing', placements: ['shop'] })).status).toBe(422);
    expect((await ad({ name: 'Nowhere', itemId: 'tee', placements: [] })).status).toBe(422);
    expect((await ad({ name: 'Typo', itemId: 'no-such-thing', placements: ['shop'] })).status).toBe(422);
    const made = await ad({ name: 'Tee', itemId: 'tee', placements: ['shop', 'browse'] });
    expect(made.status).toBe(201);
    expect(made.body.banner).toMatchObject({ kind: 'ad', itemId: 'tee', placements: ['shop', 'browse'], state: 'live' });
    expect(made.body.data.find((row: { id: string }) => row.id === made.body.banner.id).item).toMatchObject({ id: 'tee', inStock: true });
    expect(made.body.totals.ads).toBe(1);
  });

  it('shows each ad where it is placed and aimed, with its product live, never a sold-out one', async () => {
    const session = await signUpAndRegister();
    const everywhere = (await ad({ name: 'Tee', itemId: 'tee', placements: ['shop', 'browse', 'search', 'product'], priority: 5 })).body.banner.id;
    const gymOnly = (await ad({ name: 'Mat', itemId: 'yoga-mat', placements: ['browse'], categories: ['gym'] })).body.banner.id;
    const soldOut = (await ad({ name: 'Towel', itemId: 'gym-towel', placements: ['shop'] })).body.banner.id;
    const picture = (await ad({ name: 'Sale', imageUrl: 'https://cdn.vokve.test/sale.jpg', placements: ['shop'], link: 'shop' })).body.banner.id;

    const front = await ads(session, { placement: 'shop' });
    expect(front.status).toBe(200);
    expect(adIds(front)).toEqual([everywhere, picture]);
    expect(front.body).toMatchObject({ label: 'Sponsored', every: 6, seconds: 5 });
    const tee = front.body.ads[0];
    expect(tee).toMatchObject({ link: 'product:tee', imageUrl: null, item: { id: 'tee', inStock: true } });
    expect(adIds(front)).not.toContain(soldOut);

    // A gym list takes the gym ad; a clothing list does not.
    expect(adIds(await ads(session, { placement: 'browse', category: 'gym' }))).toEqual([everywhere, gymOnly]);
    expect(adIds(await ads(session, { placement: 'browse', category: 'clothing' }))).toEqual([everywhere]);

    // A product page never advertises the product it is on.
    const page = (await request(app).get('/v1/shop/items/tee/related').set(authed(session))).body;
    expect(page.ads).toEqual([]);
    const other = (await request(app).get('/v1/shop/items/hoodie/related').set(authed(session))).body;
    expect(other.ads.map((row: { id: string }) => row.id)).toEqual([everywhere]);
    expect(other.adLabel).toBe('Sponsored');
    expect(other.sections.map((row: { id: string }) => row.id)).toContain('ads');

    // Counted as shown each time a screen was handed it — written in a batch (D-143).
    await flushCounters();
    const row = await ShopBannerModel.findById(everywhere).lean();
    expect(row!.counters!.shown).toBe(4);

    // Taken off sale: no more ad.
    await ShopItemModel.updateOne({ _id: 'tee' }, { $set: { active: false } });
    expect(adIds(await ads(session, { placement: 'shop' }))).toEqual([picture]);
  });

  it('puts the ads a search finds first, and stops them all from the panel', async () => {
    const session = await signUpAndRegister();
    const mat = (await ad({ name: 'Mat', itemId: 'yoga-mat', placements: ['search'], categories: ['gym'] })).body.banner.id;
    const tee = (await ad({ name: 'Tee', itemId: 'tee', placements: ['search'], priority: 9 })).body.banner.id;
    expect(adIds(await ads(session, { placement: 'search', q: 'yoga' }))).toEqual([mat, tee]);
    // Aimed at gym, so a search that does not find it does not get it.
    expect(adIds(await ads(session, { placement: 'search', q: 'shorts' }))).toEqual([tee]);

    await setSection('shopAds', { enabled: false });
    expect(adIds(await ads(session, { placement: 'search', q: 'yoga' }))).toEqual([]);

    // The figures the app lays ads out by are checked.
    const odd = await request(app).put('/v1/admin/config').set(ADMIN).send({ set: { 'shopAds.gridEvery': 5 } });
    expect(odd.status).toBe(422);
  });

  it('leaves the banner rows to offers and promotions', async () => {
    const session = await signUpAndRegister();
    await ad({ name: 'Tee', itemId: 'tee', placements: ['product'] });
    const page = (await request(app).get('/v1/shop/items/hoodie/related').set(authed(session))).body;
    expect(page.offers).toEqual([]);
    expect(page.promotions).toEqual([]);
    expect(page.ads).toHaveLength(1);
  });
});

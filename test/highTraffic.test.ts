import request from 'supertest';
import mongoose, { Schema, type Model } from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getConfig, invalidateConfig } from '../src/config/remote.js';
import { countLater, flushCounters, pendingCounters } from '../src/lib/counters.js';
import { localDayOf } from '../src/lib/dates.js';
import { Memo, setMemoEnabled } from '../src/lib/memo.js';
import { MEMBER_REQUESTS_PER_MINUTE } from '../src/middleware/memberLimit.js';
import { AddressModel, OrderNumberDayModel, ShopInventoryModel, ShopItemModel } from '../src/modules/commerce/models.js';
import { orderNumberDigits } from '../src/modules/commerce/service.js';
import { credit } from '../src/modules/economy/service.js';
import { UserModel } from '../src/modules/identity/models.js';
import { AppConfigModel } from '../src/modules/platform/models.js';
import { app, authed, signUpAndRegister, type Session } from './helpers.js';

/**
 * D-143 — the shop under a sale's traffic: reads every member shares kept a
 * few seconds, the catalogue paged by the database, counters out of the
 * checkout's transaction, order numbers from a per-day counter, and the
 * request ceilings.
 */

const ADMIN = { 'x-admin-key': 'test-admin-key-test-admin-key' };

const ADDRESS = {
  label: 'Home', name: 'Asha Verma', phone: '+919876543210', line1: '12 MG Road', line2: 'Flat 4B',
  city: 'Bengaluru', state: 'Karnataka', postalCode: '560001', country: 'IN', isDefault: false,
};

async function shopper(coins = 2_000): Promise<{ session: Session; addressId: string }> {
  const session = await signUpAndRegister();
  await UserModel.updateOne({ _id: session.userId }, { $set: { phoneVerifiedAt: new Date(), emailVerifiedAt: new Date(), name: 'Asha Verma' } });
  await credit({ userId: session.userId, source: 'refund', referenceType: 'test', referenceId: 'fund', amount: coins, title: 'Test funds', localDay: '2026-09-14', exemptFromCap: true });
  const created = await request(app).post('/v1/me/addresses').set(authed(session)).send(ADDRESS);
  expect(created.status).toBe(201);
  return { session, addressId: created.body.id };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

afterEach(() => {
  setMemoEnabled(false);
});

describe('memo: reads every member shares', () => {
  it('shares one read between callers, keeps it for its window, and never keeps a failure', async () => {
    setMemoEnabled(true);
    const memo = new Memo<number>('probe', 60, 10);
    let reads = 0;
    const load = async () => {
      reads += 1;
      await sleep(5);
      return reads;
    };

    // Twenty callers while the first read is still out: one read.
    const answers = await Promise.all(Array.from({ length: 20 }, () => memo.get('k', load)));
    expect(new Set(answers)).toEqual(new Set([1]));
    expect(reads).toBe(1);
    expect(await memo.get('k', load)).toBe(1);

    await sleep(70);
    expect(await memo.get('k', load)).toBe(2);

    await expect(memo.get('down', async () => { throw new Error('database down'); })).rejects.toThrow('database down');
    expect(await memo.get('down', async () => 7)).toBe(7);
  });

  it('forgets the least recently used key past its size, and reads straight through when off', async () => {
    setMemoEnabled(true);
    const memo = new Memo<string>('probe-lru', 60_000, 2);
    const loads: string[] = [];
    const load = (key: string) => async () => {
      loads.push(key);
      return key;
    };
    await memo.get('a', load('a'));
    await memo.get('b', load('b'));
    await memo.get('a', load('a')); // a hit: a is now the most recent
    await memo.get('c', load('c')); // b goes
    await memo.get('a', load('a'));
    await memo.get('b', load('b'));
    expect(loads).toEqual(['a', 'b', 'c', 'b']);
    expect(memo.size).toBe(2);

    setMemoEnabled(false);
    await memo.get('a', load('a'));
    await memo.get('a', load('a'));
    expect(loads.slice(4)).toEqual(['a', 'a']);
  });

  it('runs a loader that hands back a query once, however many callers share it', async () => {
    setMemoEnabled(true);
    const memo = new Memo<number>('probe-thenable', 60_000);
    let runs = 0;
    // What a Mongoose query is: a thenable that runs again on every `then`.
    const query = { then: (ok: (value: number) => void) => ok(++runs) } as unknown as Promise<number>;
    const answers = await Promise.all([memo.get('q', () => query), memo.get('q', () => query), memo.get('q', () => query)]);
    expect(answers).toEqual([1, 1, 1]);
    expect(await memo.get('q', () => query)).toBe(1);
    expect(runs).toBe(1);
  });

  it('reads the remote config once for a burst of callers, and never puts back what an admin write replaced', async () => {
    invalidateConfig();
    const find = vi.spyOn(AppConfigModel, 'find');
    await Promise.all(Array.from({ length: 25 }, () => getConfig()));
    expect(find).toHaveBeenCalledTimes(1);
    find.mockRestore();

    // A read that started before the write must not be what the next caller gets.
    invalidateConfig();
    const before = getConfig();
    await AppConfigModel.updateOne({ _id: 'commerce' }, { $set: { value: { shippingFeePaise: 1_234 } } }, { upsert: true });
    invalidateConfig();
    expect((await getConfig()).commerce.shippingFeePaise).toBe(1_234);
    await before;
    expect((await getConfig()).commerce.shippingFeePaise).toBe(1_234);
  });
});

describe('counters written in batches', () => {
  const ProbeModel = (mongoose.models.CounterProbe as Model<{ _id: string; n: number; m: number }> | undefined)
    ?? mongoose.model('CounterProbe', new Schema({ _id: String, n: { type: Number, default: 0 }, m: { type: Number, default: 0 } }, { collection: 'counter_probes' }));

  it('adds up in memory and writes one $inc per document', async () => {
    await ProbeModel.create([{ _id: 'a' }, { _id: 'b' }]);
    for (let i = 0; i < 50; i += 1) countLater(ProbeModel, 'a', 'n');
    countLater(ProbeModel, 'a', 'm', 3);
    countLater(ProbeModel, 'b', 'n', 2);
    countLater(ProbeModel, 'gone', 'n'); // deleted since: matches nothing, no error
    expect((await ProbeModel.findById('a').lean())!.n).toBe(0);
    expect(pendingCounters()).toBe(3);

    const bulkWrite = vi.spyOn(ProbeModel, 'bulkWrite');
    expect(await flushCounters()).toBe(3);
    expect(bulkWrite).toHaveBeenCalledTimes(1);
    bulkWrite.mockRestore();
    expect(await ProbeModel.findById('a').lean()).toMatchObject({ n: 50, m: 3 });
    expect((await ProbeModel.findById('b').lean())!.n).toBe(2);
    expect(pendingCounters()).toBe(0);
    expect(await flushCounters()).toBe(0);
  });

  it('keeps the writes that failed for the next flush, and only those', async () => {
    const fake = {
      collection: { name: 'fake' },
      bulkWrite: vi.fn()
        .mockRejectedValueOnce(Object.assign(new Error('one write failed'), { writeErrors: [{ index: 1 }] }))
        .mockResolvedValue({}),
    } as unknown as Model<unknown>;
    countLater(fake, 'a', 'n', 2);
    countLater(fake, 'b', 'n', 3);
    expect(await flushCounters()).toBe(1);
    expect(pendingCounters()).toBe(1);
    expect(await flushCounters()).toBe(1);
    expect((fake as unknown as { bulkWrite: ReturnType<typeof vi.fn> }).bulkWrite).toHaveBeenLastCalledWith(
      [{ updateOne: { filter: { _id: 'b' }, update: { $inc: { n: 3 } } } }],
      { ordered: false },
    );
  });

  it("counts a product's popularity after the order commits, not inside its transaction", async () => {
    const { session, addressId } = await shopper();
    const before = (await ShopItemModel.findById('cap').lean())!.popularity;
    const placed = await request(app).post('/v1/checkout').set(authed(session)).send({ lines: [{ itemId: 'cap', quantity: 2 }], addressId });
    expect(placed.status).toBe(200);
    expect((await ShopItemModel.findById('cap').lean())!.popularity).toBe(before);
    await flushCounters();
    expect((await ShopItemModel.findById('cap').lean())!.popularity).toBe(before + 2);
  });
});

describe('the catalogue, paged by the database', () => {
  it('pages to exactly the list it reads whole, in stock or not, and counts the same total', async () => {
    const session = await signUpAndRegister();
    await ShopInventoryModel.updateOne({ _id: 'tee' }, { $set: { onHand: 0 } });
    await ShopInventoryModel.deleteOne({ _id: 'cap' }); // no stock row at all: not in stock

    const whole = (await request(app).get('/v1/shop/items').query({ limit: 100, sort: 'price_asc' }).set(authed(session))).body;
    expect(whole.total).toBe(whole.data.length);
    expect(whole.nextCursor).toBeNull();
    const stocked = whole.data.filter((item: { inStock: boolean }) => item.inStock).map((item: { id: string }) => item.id);
    expect(stocked).not.toContain('tee');
    expect(stocked).not.toContain('cap');

    for (const inStock of [false, true]) {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await request(app).get('/v1/shop/items')
          .query({ limit: 7, sort: 'price_asc', ...(inStock ? { inStock: 'true' } : {}), ...(cursor ? { cursor } : {}) })
          .set(authed(session));
        expect(page.status).toBe(200);
        expect(page.body.total).toBe(inStock ? stocked.length : whole.total);
        seen.push(...page.body.data.map((item: { id: string }) => item.id));
        cursor = page.body.nextCursor ?? undefined;
      } while (cursor);
      expect(seen).toEqual(inStock ? stocked : whole.data.map((item: { id: string }) => item.id));
    }
  });
});

describe("what the app reads, kept a few seconds", () => {
  it('answers a product and a page from memory until the panel changes something', async () => {
    setMemoEnabled(true);
    const session = await signUpAndRegister();
    const item = async () => (await request(app).get('/v1/shop/items/tee').set(authed(session))).body;
    const listed = async () =>
      (await request(app).get('/v1/shop/items').query({ limit: 100 }).set(authed(session))).body.data.find((row: { id: string }) => row.id === 'tee');

    const price = (await item()).price;
    expect((await listed()).price).toBe(price);

    // Written behind the app's back — a script, another process: not seen yet.
    await ShopItemModel.updateOne({ _id: 'tee' }, { $set: { price: price + 100 } });
    expect((await item()).price).toBe(price);
    expect((await listed()).price).toBe(price);

    // Any write on the panel drops this process's copies.
    const edit = await request(app).put('/v1/admin/shop/items/tee').set(ADMIN).send({ price: price + 5_000, note: 'Sale price' });
    expect(edit.status).toBe(200);
    expect((await item()).price).toBe(price + 5_000);
    expect((await listed()).price).toBe(price + 5_000);

    // A product that is not there is not kept as missing.
    expect((await request(app).get('/v1/shop/items/not-yet').set(authed(session))).status).toBe(404);
  });
});

describe("a product's page, shared between members", () => {
  type Shelf = { id: string; price: number }[];
  type Page = { offers: { id: string }[]; similar: Shelf; recentlyViewed: Shelf };

  it('keeps what every member sees, never what one member sees, and starts and ends banners on time', async () => {
    setMemoEnabled(true);
    const asha = await signUpAndRegister();
    const ravi = await signUpAndRegister();
    const page = async (session: Session, itemId: string): Promise<Page> => {
      const res = await request(app).get(`/v1/shop/items/${itemId}/related`).set(authed(session));
      expect(res.status).toBe(200);
      return res.body as Page;
    };

    const soon = new Date(Date.now() + 2_000);
    const made = await request(app).post('/v1/admin/shop/banners').set(ADMIN).send({ name: 'Flash', kind: 'offer', title: 'Midnight sale', endsAt: soon.toISOString() });
    expect(made.status).toBe(201);
    const flash = made.body.banner.id as string;

    await page(asha, 'hoodie');
    const first = await page(asha, 'tee');
    expect(first.offers.map(row => row.id)).toContain(flash);
    expect(first.recentlyViewed.map(row => row.id)).toEqual(['hoodie']);
    expect(first.similar.length).toBeGreaterThan(0);
    const neighbour = first.similar[0];

    // Written behind the app's back: the shared shelf is still the kept one.
    await ShopItemModel.updateOne({ _id: neighbour.id }, { $set: { price: neighbour.price + 100 } });
    const second = await page(ravi, 'tee');
    expect(second.similar).toEqual(first.similar);
    // But what one member looked at is theirs alone, and read every time.
    expect(second.recentlyViewed).toEqual([]);

    // The banner ends on its time, not when the kept copy runs out.
    const { relatedFor } = await import('../src/modules/commerce/related.service.js');
    const after = await relatedFor('tee', ravi.userId, new Date(soon.getTime() + 1_000));
    expect(after.offers.map(row => row.id)).not.toContain(flash);

    // Any write on the panel drops the kept shelves.
    const edit = await request(app).put(`/v1/admin/shop/items/${neighbour.id}`).set(ADMIN).send({ price: neighbour.price + 5_000, note: 'Sale price' });
    expect(edit.status).toBe(200);
    const fresh = await page(ravi, 'tee');
    expect(fresh.similar.find(row => row.id === neighbour.id)?.price).toBe(neighbour.price + 5_000);

    // A product that is not there is not kept as missing.
    expect((await request(app).get('/v1/shop/items/not-yet/related').set(authed(asha))).status).toBe(404);
  });
});

describe('order numbers', () => {
  it('numbers the first ten thousand of a day in four digits, then six, never the same twice', () => {
    const four = new Set<string>();
    for (let seq = 1; seq <= 10_000; seq += 1) four.add(orderNumberDigits(seq));
    expect(four.size).toBe(10_000);
    expect([...four].every(digits => /^\d{4}$/.test(digits))).toBe(true);
    // Not in order: the number does not say how many orders came before it.
    expect([1, 2, 3].map(orderNumberDigits)).not.toEqual(['0000', '0001', '0002']);

    const six = new Set<string>();
    for (let seq = 10_001; seq <= 60_000; seq += 1) six.add(orderNumberDigits(seq));
    expect(six.size).toBe(50_000);
    expect([...six].every(digits => /^\d{6}$/.test(digits))).toBe(true);
    expect(orderNumberDigits(1_010_001)).toMatch(/^\d{8}$/);
  });

  it('gives orders placed at the same moment different numbers, with no lookup first', async () => {
    const buyers = await Promise.all([shopper(), shopper(), shopper(), shopper(), shopper()]);
    await ShopInventoryModel.updateOne({ _id: 'cap' }, { $set: { onHand: 50 } });
    const exists = vi.spyOn(mongoose.models.Order, 'exists');
    const placed = await Promise.all(buyers.map(({ session, addressId }) =>
      request(app).post('/v1/checkout').set(authed(session)).send({ lines: [{ itemId: 'cap', quantity: 1 }], addressId })));
    expect(exists).not.toHaveBeenCalled();
    exists.mockRestore();
    expect(placed.map(res => res.status)).toEqual([200, 200, 200, 200, 200]);
    const numbers = placed.map(res => res.body.order.number as string);
    expect(new Set(numbers).size).toBe(5);
    const day = localDayOf(new Date(), 'Asia/Kolkata').slice(2).replace(/-/g, '');
    for (const number of numbers) expect(number).toMatch(new RegExp(`^VKV${day}\\d{4}$`));
  });

  it('takes the next number when one is already held — the unique index is the backstop', async () => {
    const { session, addressId } = await shopper();
    const first = await request(app).post('/v1/checkout').set(authed(session)).send({ lines: [{ itemId: 'cap', quantity: 1 }], addressId });
    expect(first.status).toBe(200);
    // As if the day's count were lost: the next number is the one just given.
    await OrderNumberDayModel.updateMany({}, { $set: { seq: 0 } });
    const second = await request(app).post('/v1/checkout').set(authed(session)).send({ lines: [{ itemId: 'cap', quantity: 1 }], addressId });
    expect(second.status).toBe(200);
    expect(second.body.order.number).not.toBe(first.body.order.number);
    expect(await mongoose.models.Order.countDocuments({ userId: session.userId })).toBe(2);
  });
});

describe('request ceilings', () => {
  it('turns away an eleventh checkout in a minute, saying when to try again', async () => {
    const session = await signUpAndRegister();
    for (let i = 0; i < 10; i += 1) {
      const attempt = await request(app).post('/v1/checkout').set(authed(session)).send({});
      expect(attempt.status).not.toBe(429);
    }
    const eleventh = await request(app).post('/v1/checkout').set(authed(session)).send({});
    expect(eleventh.status).toBe(429);
    expect(eleventh.body.error.code).toBe('RATE_LIMITED');
    expect(Number(eleventh.headers['retry-after'])).toBeGreaterThan(0);
  });

  it("stops one member past the whole API's ceiling, and nobody else", async () => {
    const [busy, other] = await Promise.all([signUpAndRegister(), signUpAndRegister()]);
    // Sign-up and registration already counted a few of busy's requests.
    let answered = 0;
    while (answered < MEMBER_REQUESTS_PER_MINUTE + 5) {
      const res = await request(app).get('/v1/shop/config').set(authed(busy));
      answered += 1;
      if (res.status === 429) break;
      expect(res.status).toBe(200);
    }
    expect(answered).toBeLessThanOrEqual(MEMBER_REQUESTS_PER_MINUTE + 1);
    const refused = await request(app).get('/v1/shop/config').set(authed(busy));
    expect(refused.status).toBe(429);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect((await request(app).get('/v1/shop/config').set(authed(other))).status).toBe(200);
  });
});

describe('the shared-doorstep check', () => {
  it('finds the addresses on one PIN through an index, not by reading them all', async () => {
    await AddressModel.syncIndexes();
    const plan = await AddressModel.find({ userId: { $ne: 'usr_x' }, postalCode: '560001', line1: /^12 mg road$/i, deletedAt: null }).explain();
    expect(JSON.stringify(plan)).toContain('postalCode_1_deletedAt_1');
  });
});

import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateConfig } from '../src/config/remote.js';
import { env } from '../src/config/env.js';
import { backgroundSettled } from '../src/lib/background.js';
import { resetBreakers } from '../src/lib/breaker.js';
import { setMailTransport } from '../src/lib/mail.js';
import { CouponModel, OrderModel } from '../src/modules/commerce/models.js';
import { announceDueOrders, announceOrder, MAX_NEWS_ATTEMPTS } from '../src/modules/commerce/orderNews.service.js';
import { summariseOrder, teamOrderText, type SummarisedOrder } from '../src/modules/commerce/orderSummary.js';
import { credit } from '../src/modules/economy/service.js';
import { UserModel } from '../src/modules/identity/models.js';
import { AppConfigModel } from '../src/modules/platform/models.js';
import { app, authed, signUpAndRegister, type Session } from './helpers.js';

/**
 * An order placed is said at once, in full, to the team (Telegram and
 * email) and to its buyer (email) — and said later when it could not be
 * said then (RULES R30).
 */

const ADDRESS = {
  label: 'Home', name: 'Asha Verma', phone: '+919876543210', line1: '12 MG Road', line2: 'Flat 4B',
  city: 'Bengaluru', state: 'Karnataka', postalCode: '560001', country: 'IN', isDefault: false,
};
const TEAM = 'orders@vokve.test';

interface Letter { to: string; subject: string; text: string; html: string; replyTo?: string }
let letters: Letter[];
let telegrams: string[];
let telegramStatus: number;
let mailError: ((to: string) => Error | null);

beforeEach(() => {
  letters = [];
  telegrams = [];
  telegramStatus = 200;
  mailError = () => null;
  resetBreakers();
  Object.assign(env, {
    SMTP_HOST: 'smtp.test', SMTP_USER: 'u', SMTP_PASS: 'p', MAIL_FROM: 'VOKVE <no-reply@test>',
    OPS_TELEGRAM_BOT_TOKEN: '123456:telegram-test-token-xyz', OPS_TELEGRAM_CHAT_ID: '-100777', OPS_EMAIL: TEAM,
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).startsWith('https://api.telegram.org/') && telegramStatus === 200) {
      telegrams.push((JSON.parse(String(init?.body)) as { text: string }).text);
    }
    return new Response('{}', { status: telegramStatus });
  });
  setMailTransport({
    sendMail: async (letter: Letter) => {
      const error = mailError(letter.to);
      if (error) throw error;
      letters.push(letter);
      return {};
    },
  } as never);
});

afterEach(async () => {
  await backgroundSettled();
  vi.restoreAllMocks();
  setMailTransport(null);
  resetBreakers();
  Object.assign(env, {
    SMTP_HOST: undefined, SMTP_USER: undefined, SMTP_PASS: undefined, MAIL_FROM: undefined,
    OPS_TELEGRAM_BOT_TOKEN: undefined, OPS_TELEGRAM_CHAT_ID: undefined, OPS_EMAIL: undefined,
  });
});

async function shopper(): Promise<{ session: Session; addressId: string; email: string }> {
  const session = await signUpAndRegister();
  await UserModel.updateOne({ _id: session.userId }, { $set: { phoneVerifiedAt: new Date(), emailVerifiedAt: new Date(), name: 'Asha Verma' } });
  await credit({ userId: session.userId, source: 'refund', referenceType: 'test', referenceId: 'fund', amount: 5_000, title: 'Test funds', localDay: '2026-09-14', exemptFromCap: true });
  const created = await request(app).post('/v1/me/addresses').set(authed(session)).send(ADDRESS);
  const email = (await UserModel.findById(session.userId).lean())!.email;
  // The sign-up's own codes are not this file's business.
  letters = [];
  return { session, addressId: created.body.id, email };
}

async function setCommerce(patch: Record<string, unknown>) {
  await AppConfigModel.updateOne({ _id: 'commerce' }, { $set: { value: patch } }, { upsert: true });
  invalidateConfig();
}

const coinsOnly = () => setCommerce({ paymentMode: 'coins' });

async function checkout(session: Session, body: object) {
  const res = await request(app).post('/v1/checkout').set(authed(session)).send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await backgroundSettled();
  return res.body;
}

/** One shaker in a coins-only shop: 996 coins and 196 for delivery. */
const buyShaker = (session: Session, addressId: string) =>
  checkout(session, { lines: [{ itemId: 'shaker', quantity: 1 }], addressId, coins: 1_192 });

const newsOf = async (id: string) => (await OrderModel.findById(id).lean())!.news;
const letterTo = (to: string) => letters.filter(l => l.to === to);
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);

describe('an order placed with coins', () => {
  it('reaches the team on Telegram and by email, and the member by email, each with all of it', async () => {
    const { session, addressId, email } = await shopper();
    await coinsOnly();
    const { order } = await checkout(session, {
      lines: [{ itemId: 'shaker', quantity: 1 }], addressId, coins: 1_192,
      delivery: { instructions: 'Ring\ntwice', leaveAtDoor: true },
    });

    expect(telegrams).toHaveLength(1);
    expect(letters.map(l => l.to).sort()).toEqual([email, TEAM].sort());
    const phone = (await UserModel.findById(session.userId).lean())!.phone;
    for (const text of [telegrams[0], letterTo(TEAM)[0].text]) {
      expect(text).toContain(`New order ${order.number} [test]`);
      expect(text).toContain(order.items[0].title);
      expect(text).toContain('Items: 996 coins');
      expect(text).toContain('Delivery: 196 coins');
      expect(text).toContain('Total: 1,192 coins');
      expect(text).toContain('Paid with coins: 1,192 coins');
      // A coins-only shop never shows its paise (RULES R11).
      expect(text).not.toContain('₹');
      expect(text).toContain(['CUSTOMER', 'Asha Verma', phone, email].join('\n'));
      expect(text).toContain(['DELIVER TO', 'Asha Verma', '+919876543210', '12 MG Road, Flat 4B', 'Bengaluru, Karnataka 560001'].join('\n'));
      expect(text).toContain('Instructions: Ring twice');
      expect(text).toContain('Leave at door: Yes');
      expect(text).toContain(`/dashboard/orders/${order.id}`);
    }

    const [receipt] = letterTo(email);
    expect(receipt.subject).toBe(`Your VOKVE order ${order.number} is confirmed`);
    expect(receipt.replyTo).toBe('support@vokve.com');
    for (const body of [receipt.text, receipt.html]) {
      for (const said of ['Thank you, Asha.', order.number, order.items[0].title, '1,192 coins', '12 MG Road, Flat 4B', `https://vokve.com/account/orders/${order.id}`]) {
        expect(body).toContain(said);
      }
      expect(body).not.toContain('/dashboard/');
    }
    expect(await newsOf(order.id)).toMatchObject({ attempts: 1, nextAttemptAt: null });
  });

  it('is said once: neither a replayed checkout nor the sweep says it again', async () => {
    const { session, addressId } = await shopper();
    await coinsOnly();
    const body = { lines: [{ itemId: 'shaker', quantity: 1 }], addressId, coins: 1_192 };
    const key = { ...authed(session), 'idempotency-key': 'one-press' };
    const first = await request(app).post('/v1/checkout').set(key).send(body);
    const second = await request(app).post('/v1/checkout').set(key).send(body);
    expect(second.body.order.id).toBe(first.body.order.id);
    await backgroundSettled();
    expect(await announceDueOrders(later(600))).toEqual({ told: 0, waiting: 0, gaveUp: 0 });
    expect(telegrams).toHaveLength(1);
    expect(letters).toHaveLength(2);
  });

  it('does not write to an address nobody has proven, or a relay switched off, and still tells the team', async () => {
    const { session, addressId, email } = await shopper();
    await coinsOnly();
    const { order } = await buyShaker(session, addressId);
    for (const change of [{ emailVerifiedAt: null }, { emailVerifiedAt: new Date(), emailForwardingOffAt: new Date() }]) {
      letters = [];
      await UserModel.updateOne({ _id: session.userId }, { $set: change });
      await OrderModel.updateOne({ _id: order.id }, { $set: { news: { sent: [], refused: [], attempts: 0, nextAttemptAt: new Date() } } });
      expect(await announceOrder(order.id)).toBe('done');
      expect(letterTo(email)).toEqual([]);
      expect(letterTo(TEAM)).toHaveLength(1);
    }
  });

  it('marks a test account’s order as one', async () => {
    const { session, addressId } = await shopper();
    await coinsOnly();
    await UserModel.updateOne({ _id: session.userId }, { $set: { 'flags.tester': true } });
    await buyShaker(session, addressId);
    expect(telegrams[0]).toContain('This is a test account');
  });
});

describe('an order owing money', () => {
  it('is announced when it is paid, not when it is held, with the coupon, the coins and the payment', async () => {
    const { session, addressId, email } = await shopper();
    await CouponModel.create({ _id: 'SAVE100', title: '₹100 off', kind: 'flat', value: 10_000 });
    const held = await checkout(session, {
      lines: [{ itemId: 'tee', quantity: 2, size: 'M', color: 'Black' }], addressId, coins: 200, couponCode: 'SAVE100', paymentMethod: 'coins_upi',
    });
    expect(held.order.status).toBe('pending_payment');
    expect(telegrams).toEqual([]);
    expect(letters).toEqual([]);
    expect(await newsOf(held.order.id)).toBeUndefined();

    const paid = await request(app).post(`/v1/orders/${held.order.id}/pay`).set(authed(session)).send({ providerPaymentId: 'pay_abc' });
    expect(paid.status).toBe(200);
    await backgroundSettled();

    expect(telegrams).toHaveLength(1);
    for (const text of [telegrams[0], letterTo(TEAM)[0].text]) {
      expect(text).toContain('(Size M, Black, Qty 2 × ₹799): ₹1,598');
      expect(text).toContain(['Items: ₹1,598', 'Coupon SAVE100: −₹100', 'Delivery: Free', 'Total: ₹1,498', 'Paid with coins: 200 coins (₹50)', 'Paid by UPI: ₹1,448', 'Payment id: pay_abc'].join('\n'));
    }
    expect(letterTo(email)[0].text).toContain('Paid by UPI: ₹1,448');
    // The gateway's reference is the team's to reconcile with, not the member's to read.
    expect(letterTo(email)[0].text).not.toContain('pay_abc');
  });
});

describe('news that could not be sent', () => {
  it('never fails or repeats the order, and goes out on the next try — only what is missing', async () => {
    const { session, addressId } = await shopper();
    await coinsOnly();
    telegramStatus = 502;
    const { order } = await buyShaker(session, addressId);
    expect(order.status).toBe('placed');
    expect(letters).toHaveLength(2);
    expect((await newsOf(order.id))!.sent.sort()).toEqual(['buyer_email', 'server_email']);

    // Not due yet; then due, and Telegram is back.
    expect(await announceDueOrders(later(1))).toMatchObject({ told: 0 });
    telegramStatus = 200;
    expect(await announceDueOrders(later(6))).toEqual({ told: 1, waiting: 0, gaveUp: 0 });
    expect(telegrams).toHaveLength(1);
    expect(letters).toHaveLength(2);
    expect((await newsOf(order.id))!.nextAttemptAt).toBeNull();
  });

  it('survives a process that stopped before saying anything', async () => {
    const { session, addressId } = await shopper();
    await coinsOnly();
    const { order } = await buyShaker(session, addressId);
    // As the commit leaves it, with nobody having got further.
    telegrams = [];
    await OrderModel.updateOne({ _id: order.id }, { $set: { news: { sent: [], refused: [], attempts: 0, nextAttemptAt: new Date() } } });
    expect(await announceDueOrders()).toMatchObject({ told: 1 });
    expect(telegrams).toHaveLength(1);
  });

  it('keeps trying through a mail outage and its open breaker, and alarms by Telegram', async () => {
    const { session, addressId, email } = await shopper();
    await coinsOnly();
    mailError = () => Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' });
    const { order } = await buyShaker(session, addressId);
    expect(telegrams.some(t => t.includes('The mail server cannot be reached') && t.includes('An order email could not be sent'))).toBe(true);
    // Enough failures in a row to open the breaker, which then answers for the server.
    for (const minutes of [6, 20, 60]) expect(await announceDueOrders(later(minutes))).toMatchObject({ waiting: 1 });
    expect((await newsOf(order.id))!.refused).toEqual([]);

    mailError = () => null;
    resetBreakers();
    expect(await announceDueOrders(later(300))).toMatchObject({ told: 1 });
    expect(letterTo(email)).toHaveLength(1);
    expect(letterTo(TEAM)).toHaveLength(1);
    // The order itself, not the warning that the mailbox is not getting it.
    expect(telegrams.filter(t => /New order\b/.test(t))).toHaveLength(1);
  });

  it('gives up at once on an address the mail server turns down, without an alarm', async () => {
    const { session, addressId, email } = await shopper();
    await coinsOnly();
    mailError = to => (to === email
      ? Object.assign(new Error('all recipients were rejected'), { code: 'EENVELOPE', responseCode: 550, command: 'RCPT TO', response: '550 5.1.1 No such user' })
      : null);
    const { order } = await buyShaker(session, addressId);
    expect(await newsOf(order.id)).toMatchObject({ refused: ['buyer_email'], nextAttemptAt: null });
    expect(telegrams).toHaveLength(1);
  });

  it('gives up after the last try, and says so on a channel that works', async () => {
    const { session, addressId } = await shopper();
    await coinsOnly();
    telegramStatus = 502;
    const { order } = await buyShaker(session, addressId);
    await OrderModel.updateOne({ _id: order.id }, { $set: { 'news.attempts': MAX_NEWS_ATTEMPTS - 1 } });
    expect(await announceDueOrders(later(6))).toEqual({ told: 0, waiting: 0, gaveUp: 1 });
    expect(letterTo(TEAM).some(l => l.subject.includes('could not be delivered') && l.text.includes(order.number))).toBe(true);
    expect((await newsOf(order.id))!.nextAttemptAt).toBeNull();
  });

  it('says nothing late about an order cancelled since', async () => {
    const { session, addressId } = await shopper();
    await coinsOnly();
    telegramStatus = 502;
    const { order } = await buyShaker(session, addressId);
    expect((await request(app).post(`/v1/orders/${order.id}/cancel`).set(authed(session))).status).toBe(200);
    telegramStatus = 200;
    await announceDueOrders(later(6));
    expect(telegrams).toEqual([]);
    expect((await newsOf(order.id))!.nextAttemptAt).toBeNull();
  });
});

describe('what is not announced', () => {
  it('orders from before this existed', async () => {
    const { session, addressId } = await shopper();
    await coinsOnly();
    const { order } = await buyShaker(session, addressId);
    await OrderModel.updateOne({ _id: order.id }, { $unset: { news: 1 } });
    telegrams = [];
    expect(await announceDueOrders(later(10_000))).toEqual({ told: 0, waiting: 0, gaveUp: 0 });
    expect(telegrams).toEqual([]);
  });

  it('anything, where no channel is set up — and the order is not left waiting for one', async () => {
    const { session, addressId } = await shopper();
    await coinsOnly();
    Object.assign(env, { SMTP_HOST: undefined, OPS_TELEGRAM_BOT_TOKEN: undefined });
    const { order } = await buyShaker(session, addressId);
    expect(await newsOf(order.id)).toMatchObject({ sent: [], nextAttemptAt: null });
  });
});

describe('the words', () => {
  const order = (items: number): SummarisedOrder => ({
    _id: 'ord_1', number: 'VKV2612260001', placedAt: new Date('2026-12-26T10:35:00Z'),
    subtotal: 37_350, shipping: 0, total: 37_350, coinsUsed: 0, coinsValue: 0, payable: 37_350,
    payment: { method: 'card' },
    items: Array.from({ length: items }, (_, n) => ({ title: `<b>Item</b> number ${n + 1} with quite a long name to fill the line`, quantity: 1, price: 37_350 })),
    addressSnapshot: ADDRESS,
    estimatedDelivery: { from: new Date('2026-12-30T10:35:00Z'), to: new Date('2027-01-02T10:35:00Z') },
  });
  const team = { member: { name: 'Asha', phone: null, email: null, tester: false }, where: '' };

  it('keep the shop’s own time and the paise', () => {
    const text = teamOrderText(summariseOrder(order(1), 'Asia/Kolkata'), team);
    expect(text).toMatch(/26 Dec 2026, 4:05\s?pm IST/i);
    expect(text).toContain('Paid by card: ₹373.50');
    expect(text).toContain('Expected: 30 Dec 2026 – 2 Jan 2027');
  });

  it('fit Telegram’s limit by leaving items off, never the address', () => {
    const text = teamOrderText(summariseOrder(order(120), 'Asia/Kolkata'), team);
    expect(text.length).toBeLessThanOrEqual(4000);
    expect(text).toMatch(/… and \d+ more, in the panel/);
    expect(text).toContain('12 MG Road, Flat 4B');
  });

  it('cannot carry markup into an email', async () => {
    const { memberOrderEmail, teamOrderEmail } = await import('../src/modules/commerce/orderSummary.js');
    const summary = summariseOrder(order(1), 'Asia/Kolkata');
    for (const { html } of [teamOrderEmail(summary, team), memberOrderEmail(summary, { name: '<i>A</i>', supportEmail: 's@v.co', orderUrl: null })]) {
      expect(html).not.toMatch(/<b>|<i>/);
      expect(html).toContain('&lt;b&gt;Item');
    }
  });
});

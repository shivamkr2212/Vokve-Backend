import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import { invalidateConfig } from '../src/config/remote.js';
import { backgroundSettled } from '../src/lib/background.js';
import { resetBreakers } from '../src/lib/breaker.js';
import { setMailboxConnection, setMailTransport, type Mailbox } from '../src/lib/mail.js';
import { OrderModel } from '../src/modules/commerce/models.js';
import { OrderAlertRecipientModel, OrderSenderModel } from '../src/modules/commerce/orderAlerts.models.js';
import { announceDueOrders } from '../src/modules/commerce/orderNews.service.js';
import { sampleOrder, summariseOrder, teamOrderBlanks, WHATSAPP_ORDER_TEMPLATE } from '../src/modules/commerce/orderSummary.js';
import { credit } from '../src/modules/economy/service.js';
import { UserModel } from '../src/modules/identity/models.js';
import { AppConfigModel, AuditLogModel } from '../src/modules/platform/models.js';
import { StaffActivityModel } from '../src/modules/staff/models.js';
import { app, authed, signUpAndRegister, type Session } from './helpers.js';

/**
 * The panel's Order alerts page (RULES R30): who is told of a new order, on
 * which channel, and what a new order then does.
 */

const ADMIN = { 'x-admin-key': 'test-admin-key-test-admin-key' };
const TEAM = 'orders@vokve.test';
const TOKEN = '123456:telegram-test-token-xyz';

interface Telegram { chat_id: string; text: string }
interface WhatsApp { to: string; template: { name: string; language: { code: string }; components: { parameters: { text: string }[] }[] } }
let letters: { to: string; subject: string; text: string }[];
let telegrams: Telegram[];
let whatsapps: WhatsApp[];
let updates: unknown[];
/** What each service answers to one address; everything else is taken. */
let telegramSays: (chat: string) => { status: number; body: object } | null;
let whatsappSays: (to: string) => { status: number; body: object } | null;

const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  letters = [];
  telegrams = [];
  whatsapps = [];
  updates = [];
  telegramSays = () => null;
  whatsappSays = () => null;
  resetBreakers();
  Object.assign(env, {
    SMTP_HOST: 'smtp.test', SMTP_USER: 'u', SMTP_PASS: 'p', MAIL_FROM: 'VOKVE <no-reply@test>',
    OPS_TELEGRAM_BOT_TOKEN: TOKEN, OPS_TELEGRAM_CHAT_ID: '-100777', OPS_EMAIL: TEAM,
    WHATSAPP_ACCESS_TOKEN: 'whatsapp-test-token-xyz', WHATSAPP_PHONE_NUMBER_ID: '555000111',
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (url === `https://api.telegram.org/bot${TOKEN}/getMe`) return json({ ok: true, result: { username: 'vokve_orders_bot' } });
    if (url === `https://api.telegram.org/bot${TOKEN}/getUpdates`) {
      const refusal = telegramSays('getUpdates');
      return refusal ? json(refusal.body, refusal.status) : json({ ok: true, result: updates });
    }
    if (url === `https://api.telegram.org/bot${TOKEN}/sendMessage`) {
      const refusal = telegramSays(body.chat_id);
      if (refusal) return json(refusal.body, refusal.status);
      telegrams.push(body);
      return json({ ok: true, result: {} });
    }
    if (url === 'https://graph.facebook.com/v27.0/555000111/messages') {
      expect((init?.headers as Record<string, string>).authorization).toBe('Bearer whatsapp-test-token-xyz');
      const refusal = whatsappSays(body.to);
      if (refusal) return json(refusal.body, refusal.status);
      whatsapps.push(body);
      return json({ messages: [{ id: 'wamid.1', message_status: 'accepted' }] });
    }
    throw new Error(`Nothing should ask ${url}`);
  });
  setMailTransport({ sendMail: async (letter: (typeof letters)[number]) => { letters.push(letter); return {}; } } as never);
});

afterEach(async () => {
  await backgroundSettled();
  vi.restoreAllMocks();
  setMailTransport(null);
  setMailboxConnection(null);
  resetBreakers();
  Object.assign(env, {
    SMTP_HOST: undefined, SMTP_USER: undefined, SMTP_PASS: undefined, MAIL_FROM: undefined,
    OPS_TELEGRAM_BOT_TOKEN: undefined, OPS_TELEGRAM_CHAT_ID: undefined, OPS_EMAIL: undefined,
    WHATSAPP_ACCESS_TOKEN: undefined, WHATSAPP_PHONE_NUMBER_ID: undefined,
  });
});

const page = async () => (await request(app).get('/v1/admin/order-alerts').set(ADMIN)).body;
const add = (channel: string, address: string, name = 'Ravi') => request(app).post('/v1/admin/order-alerts').set(ADMIN).send({ channel, address, name });
const change = (id: string, body: object) => request(app).put(`/v1/admin/order-alerts/${id}`).set(ADMIN).send(body);
const test = (id: string) => request(app).post(`/v1/admin/order-alerts/${id}/test`).set(ADMIN).send({});
const remove = (id: string) => request(app).delete(`/v1/admin/order-alerts/${id}`).set(ADMIN).send();
type Row = { id: string; kind: string; channel: string; address: string | null; enabled: boolean; lastSentAt: string | null; lastError: { message: string } | null };
const at = (body: { recipients: Row[] }, address: string) => body.recipients.find(r => r.address === address)!;

async function shopper(): Promise<{ session: Session; addressId: string; email: string }> {
  const session = await signUpAndRegister();
  await UserModel.updateOne({ _id: session.userId }, { $set: { phoneVerifiedAt: new Date(), emailVerifiedAt: new Date(), name: 'Asha Verma' } });
  await credit({ userId: session.userId, source: 'refund', referenceType: 'test', referenceId: 'fund', amount: 5_000, title: 'Test funds', localDay: '2026-09-14', exemptFromCap: true });
  const created = await request(app).post('/v1/me/addresses').set(authed(session)).send({
    label: 'Home', name: 'Asha Verma', phone: '+919876543210', line1: '12 MG Road', line2: 'Flat 4B',
    city: 'Bengaluru', state: 'Karnataka', postalCode: '560001', country: 'IN', isDefault: false,
  });
  await AppConfigModel.updateOne({ _id: 'commerce' }, { $set: { value: { paymentMode: 'coins' } } }, { upsert: true });
  invalidateConfig();
  const email = (await UserModel.findById(session.userId).lean())!.email;
  letters = [];
  return { session, addressId: created.body.id, email };
}

async function order(buyer: { session: Session; addressId: string }) {
  const res = await request(app).post('/v1/checkout').set(authed(buyer.session)).send({ lines: [{ itemId: 'shaker', quantity: 1 }], addressId: buyer.addressId, coins: 1_192 });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await backgroundSettled();
  return res.body.order as { id: string; number: string };
}

const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);

describe('the list', () => {
  it('starts with the server’s own chat and mailbox and the buyer’s receipt, all on', async () => {
    const body = await page();
    expect(body.recipients).toMatchObject([
      { id: 'server_telegram', kind: 'server', channel: 'telegram', address: '-100777', enabled: true },
      { id: 'server_email', kind: 'server', channel: 'email', address: TEAM, enabled: true },
      { id: 'buyer_email', kind: 'buyer', channel: 'email', address: null, enabled: true },
    ]);
    expect(body).toMatchObject({ reached: 2, channels: { telegram: { ready: true, bot: 'vokve_orders_bot' }, email: { ready: true }, whatsapp: { ready: true } } });
    expect(JSON.stringify(body)).not.toMatch(/telegram-test-token|whatsapp-test-token/);
  });

  it('takes a person on each channel, once, and refuses an address the channel could not use', async () => {
    expect((await add('email', ' Ravi@Example.com ')).status).toBe(201);
    expect((await add('telegram', '5550001')).status).toBe(201);
    const third = await add('whatsapp', '+919800000001');
    expect(third.body.reached).toBe(5);
    expect(at(third.body, 'ravi@example.com')).toMatchObject({ kind: 'added', enabled: true });

    for (const [channel, address] of [['email', 'RAVI@example.com'], ['telegram', '5550001'], ['whatsapp', '+919800000001'], ['email', TEAM], ['telegram', '-100777']]) {
      expect((await add(channel, address)).body.error.code, address).toBe('ALREADY_ON_THE_LIST');
    }
    for (const [channel, address] of [['email', 'ravi'], ['telegram', '@ravi'], ['whatsapp', '9800000001'], ['sms', '+919800000001']]) {
      expect((await add(channel, address)).status, address).toBe(422);
    }
    expect((await add('email', 'x@example.com', ' ')).status).toBe(422);
    expect(await AuditLogModel.countDocuments({ action: 'orders.alert_added' })).toBe(3);
  });

  it('holds ten on a channel', async () => {
    for (let n = 0; n < 10; n += 1) expect((await add('email', `p${n}@example.com`)).status).toBe(201);
    expect((await add('email', 'p10@example.com')).body.error.code).toBe('LIST_FULL');
    expect((await add('telegram', '5550001')).status).toBe(201);
  });

  it('switches anybody off, removes only those who were added, and keeps a switch the server did not start with', async () => {
    const { id } = at((await add('email', 'ravi@example.com')).body, 'ravi@example.com');
    expect((await change('server_telegram', { enabled: false })).body.reached).toBe(2);
    expect((await change(id, { enabled: false })).body.reached).toBe(1);
    expect((await page()).recipients.filter((r: Row) => !r.enabled).map((r: Row) => r.id)).toEqual(['server_telegram', id]);

    expect((await remove('server_telegram')).body.error.code).toBe('STANDING_RECIPIENT');
    expect((await change('server_email', { name: 'Me' })).status).toBe(422);
    expect((await remove(id)).status).toBe(200);
    expect((await remove(id)).status).toBe(404);
    expect((await change('nobody', { enabled: true })).status).toBe(404);
  });
});

describe('a new order', () => {
  it('goes to everybody switched on, on every channel, and says so on the list', async () => {
    await add('email', 'ravi@example.com');
    await add('telegram', '5550001');
    await add('whatsapp', '+919800000001');
    const buyer = await shopper();
    const placed = await order(buyer);

    expect(letters.map(l => l.to).sort()).toEqual([buyer.email, TEAM, 'ravi@example.com'].sort());
    expect(telegrams.map(t => t.chat_id).sort()).toEqual(['-100777', '5550001']);
    expect(whatsapps).toHaveLength(1);
    expect(whatsapps[0]).toMatchObject({ messaging_product: 'whatsapp', to: '919800000001', type: 'template', template: { name: 'new_order_alert', language: { code: 'en' } } });
    const blanks = whatsapps[0].template.components[0].parameters.map(p => p.text);
    const phone = (await UserModel.findById(buyer.session.userId).lean())!.phone;
    expect(blanks).toHaveLength(8);
    expect(blanks[0]).toBe(`${placed.number} [test]`);
    expect(blanks[3]).toBe('Items 996 coins, Delivery 196 coins, Total 1,192 coins');
    expect(blanks[4]).toBe('Paid with coins 1,192 coins');
    expect(blanks[5]).toBe(`Asha Verma, ${phone}, ${buyer.email}`);
    expect(blanks[6]).toBe('Asha Verma, +919876543210, 12 MG Road, Flat 4B, Bengaluru, Karnataka 560001');

    const { recipients } = await page();
    for (const row of recipients as Row[]) expect(row.lastSentAt, row.id).not.toBeNull();
  });

  it('goes to nobody switched off, the buyer’s receipt included', async () => {
    await add('email', 'ravi@example.com');
    for (const id of ['server_telegram', 'server_email', 'buyer_email']) await change(id, { enabled: false });
    await order(await shopper());
    expect(letters.map(l => l.to)).toEqual(['ravi@example.com']);
    expect(telegrams).toEqual([]);
  });

  it('tells the others when one is refused for good, and warns that they are not getting it', async () => {
    const { id } = at((await add('telegram', '5550001', 'Ravi')).body, '5550001');
    await add('whatsapp', '+919800000001', 'Meera');
    telegramSays = chat => (chat === '5550001' ? { status: 403, body: { ok: false, description: 'Forbidden: bot was blocked by the user' } } : null);
    whatsappSays = () => ({ status: 400, body: { error: { code: 131026, message: '(#131026) Message undeliverable' } } });
    const placed = await order(await shopper());

    const row = (await OrderModel.findById(placed.id).lean())!;
    expect(row.news).toMatchObject({ nextAttemptAt: null });
    expect(row.news!.refused).toHaveLength(2);
    expect(row.news!.sent.sort()).toEqual(['buyer_email', 'server_email', 'server_telegram']);
    const body = await page();
    expect(body.recipients.find((r: Row) => r.id === id).lastError.message).toBe('Forbidden: bot was blocked by the user');
    expect(at(body, '+919800000001').lastError!.message).toContain('undeliverable');
    const alarms = telegrams.filter(t => t.text.includes('New orders are not reaching')).map(t => t.text);
    expect(alarms.some(t => t.includes('Ravi on telegram'))).toBe(true);
    expect(alarms.some(t => t.includes('Meera on whatsapp'))).toBe(true);
  });

  it('keeps trying one that failed in passing, without repeating the rest, and warns on the third try', async () => {
    await add('whatsapp', '+919800000001', 'Meera');
    // A template still in review: about our account, not her number.
    whatsappSays = () => ({ status: 404, body: { error: { code: 132001, message: '(#132001) Template name does not exist in the translation' } } });
    await order(await shopper());
    const warned = () => telegrams.filter(t => t.text.includes('Meera on whatsapp')).length;
    expect(await announceDueOrders(later(6))).toMatchObject({ waiting: 1 });
    expect(warned()).toBe(0);
    expect(await announceDueOrders(later(20))).toMatchObject({ waiting: 1 });
    expect(warned()).toBe(1);

    whatsappSays = () => null;
    expect(await announceDueOrders(later(60))).toMatchObject({ told: 1 });
    expect(whatsapps).toHaveLength(1);
    expect(letters.filter(l => l.subject.startsWith('New order'))).toHaveLength(1);
    expect(at(await page(), '+919800000001').lastError).toBeNull();
  });

  it('follows a group to its new id', async () => {
    await add('telegram', '-4001', 'Packing group');
    telegramSays = chat => (chat === '-4001'
      ? { status: 400, body: { ok: false, description: 'Bad Request: group chat was upgraded to a supergroup chat', parameters: { migrate_to_chat_id: -1009001 } } }
      : null);
    await order(await shopper());
    expect(telegrams.map(t => t.chat_id)).toContain('-1009001');
    expect(at(await page(), '-1009001')).toMatchObject({ kind: 'added', lastError: null });
  });

  it('does not bring back somebody removed while it was being sent', async () => {
    await add('telegram', '5550001');
    telegramSays = chat => {
      if (chat === '5550001') void OrderAlertRecipientModel.deleteMany({ address: '5550001' }).exec();
      return null;
    };
    await order(await shopper());
    expect(at(await page(), '5550001')).toBeUndefined();
  });
});

describe('a test message', () => {
  it('goes to that one alone, marked as a test', async () => {
    const { id } = at((await add('whatsapp', '+919800000001')).body, '+919800000001');
    expect((await test(id)).body).toEqual({ sent: true, reason: null });
    expect((await test('server_telegram')).body.sent).toBe(true);
    expect((await test('server_email')).body.sent).toBe(true);
    expect(whatsapps[0].template.components[0].parameters[0].text).toBe('TEST-0001 [TEST, not a real order]');
    expect(telegrams).toHaveLength(1);
    expect(telegrams[0].text).toContain('TEST, not a real order');
    expect(letters).toMatchObject([{ to: TEAM, subject: expect.stringContaining('TEST, not a real order') }]);
    expect((await test('buyer_email')).body.error.code).toBe('NOTHING_TO_TEST');
  });

  it('gives the channel’s reason when it does not go', async () => {
    telegramSays = () => ({ status: 400, body: { ok: false, description: 'Bad Request: chat not found' } });
    expect((await test('server_telegram')).body).toEqual({ sent: false, reason: 'Bad Request: chat not found' });
    const { id } = at((await add('whatsapp', '+919800000001')).body, '+919800000001');
    env.WHATSAPP_ACCESS_TOKEN = undefined;
    expect((await test(id)).body).toEqual({ sent: false, reason: 'This channel is not set up on the server yet.' });
    // Kept on the list, and not counted among those the next order reaches.
    expect((await page())).toMatchObject({ reached: 2, channels: { whatsapp: { ready: false } } });
  });
});

describe('finding a Telegram chat', () => {
  it('lists who wrote to the bot or added it, newest first, without those who have left', async () => {
    const person = (id: number, first_name: string) => ({ id, type: 'private', first_name, username: first_name.toLowerCase() });
    updates = [
      { message: { chat: person(5550001, 'Ravi') } },
      { message: { chat: person(5550002, 'Gone') } },
      { my_chat_member: { chat: person(5550002, 'Gone'), new_chat_member: { status: 'kicked' } } },
      { my_chat_member: { chat: { id: -100900, type: 'supergroup', title: 'Packing' }, new_chat_member: { status: 'member' } } },
      { message: { chat: person(5550001, 'Ravi') } },
    ];
    await add('telegram', '-100900');
    const res = await request(app).get('/v1/admin/order-alerts/telegram-chats').set(ADMIN);
    expect(res.body.chats).toEqual([
      { id: '5550001', name: 'Ravi', kind: 'person', username: '@ravi', listed: false },
      { id: '-100900', name: 'Packing', kind: 'group', username: null, listed: true },
    ]);
  });

  it('says why it cannot, without the bot’s token', async () => {
    telegramSays = () => ({ status: 409, body: { ok: false, description: 'Conflict: can’t use getUpdates method while webhook is active' } });
    const busy = await request(app).get('/v1/admin/order-alerts/telegram-chats').set(ADMIN);
    expect(busy.status).toBe(502);
    expect(busy.body.error.message).toContain('Another program');
    env.OPS_TELEGRAM_BOT_TOKEN = undefined;
    expect((await request(app).get('/v1/admin/order-alerts/telegram-chats').set(ADMIN)).status).toBe(503);
  });
});

describe('the WhatsApp template', () => {
  it('has a blank for each thing that is sent, each on one line, and fits Meta’s limit', () => {
    const team = { member: { name: 'Asha\nVerma', phone: null, email: null, tester: false }, where: '' };
    const blanks = (items: number) => teamOrderBlanks(summariseOrder({
      ...sampleOrder(), items: Array.from({ length: items }, (_, n) => ({ title: `Item\tnumber ${n + 1}      with a long name`, quantity: 1, price: 100 })), delivery: null,
    }, 'Asia/Kolkata'), team);
    expect(blanks(1)).toHaveLength(WHATSAPP_ORDER_TEMPLATE.match(/\{\{\d\}\}/g)!.length);
    for (const count of [1, 60]) {
      const filled = blanks(count).reduce((text, blank, n) => text.replace(`{{${n + 1}}}`, blank), WHATSAPP_ORDER_TEMPLATE);
      expect(filled.length).toBeLessThanOrEqual(1024);
      for (const blank of blanks(count)) {
        expect(blank).not.toBe('');
        expect(blank).not.toMatch(/[\n\t]| {2}/);
      }
    }
    expect(blanks(60)[2]).toMatch(/\d+ more in the panel$/);
  });
});

describe('the mailbox orders are sent from', () => {
  const SECRET = 'abcdefghijklmnop';
  const GMAIL = { name: 'VOKVE Orders', address: 'orders@vokve.example', password: 'abcd efgh ijkl mnop', host: 'smtp.gmail.com', port: 465 };
  const save = (body: object) => request(app).put('/v1/admin/order-alerts/sender').set(ADMIN).send(body);
  let own: { mailbox: Mailbox; to: string; from: unknown }[];
  let refuse: Error | null;
  let asked: Mailbox[];

  beforeEach(() => {
    own = [];
    asked = [];
    refuse = null;
    setMailboxConnection(mailbox => ({
      verify: async () => { asked.push(mailbox); if (refuse) throw refuse; return true; },
      sendMail: async (letter: { to: string; from: unknown }) => { if (refuse) throw refuse; own.push({ mailbox, to: letter.to, from: letter.from }); return {}; },
    }) as never);
  });
  const badLogin = () => Object.assign(new Error('Invalid login'), { code: 'EAUTH', responseCode: 535, response: '535-5.7.8 Username and Password not accepted' });

  it('is the server’s own until one is chosen, then sends the team’s copies and the receipt', async () => {
    expect((await page()).sender).toEqual({ own: null, server: 'VOKVE <no-reply@test>', sharesSignInLimit: true });
    const saved = await save(GMAIL);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.sender).toMatchObject({ own: { name: 'VOKVE Orders', address: 'orders@vokve.example', username: 'orders@vokve.example', host: 'smtp.gmail.com', port: 465, passwordReadable: true }, sharesSignInLimit: false });
    expect(asked).toMatchObject([{ user: 'orders@vokve.example', pass: SECRET }]);

    const buyer = await shopper();
    await order(buyer);
    expect(own.map(l => l.to).sort()).toEqual([buyer.email, TEAM].sort());
    expect(own[0].from).toEqual({ name: 'VOKVE Orders', address: 'orders@vokve.example' });
    expect(letters).toEqual([]);

    const back = await request(app).delete('/v1/admin/order-alerts/sender').set(ADMIN).send();
    expect(back.body.sender.own).toBeNull();
    expect((await test('server_email')).body.sent).toBe(true);
    expect(letters.map(l => l.to)).toEqual([TEAM]);
  });

  it('works where the server has no mail account at all', async () => {
    env.SMTP_HOST = undefined;
    expect((await page()).channels.email.ready).toBe(false);
    expect((await save(GMAIL)).body).toMatchObject({ channels: { email: { ready: true } }, sender: { server: null } });
    expect((await test('server_email')).body.sent).toBe(true);
    expect(own.map(l => l.to)).toEqual([TEAM]);
  });

  it('keeps its password out of the answer, the database, the audit log and the activity log', async () => {
    const saved = await save(GMAIL);
    refuse = badLogin();
    const refused = await save({ ...GMAIL, name: 'Again' });
    const kept = [
      saved.body, refused.body, await page(), await OrderSenderModel.find().lean(),
      await AuditLogModel.find().lean(), await StaffActivityModel.find().lean(),
    ].map(value => JSON.stringify(value));
    for (const text of kept) expect(text).not.toMatch(/abcd ?efgh ?ijkl ?mnop/);
    expect(kept[5]).toContain('[redacted]');
    expect(await AuditLogModel.countDocuments({ action: 'orders.sender_saved' })).toBe(1);
  });

  it('is not saved when it does not sign in, and says why', async () => {
    refuse = badLogin();
    const login = await save(GMAIL);
    expect(login.status).toBe(422);
    expect(login.body.error).toMatchObject({ code: 'SENDER_NOT_WORKING', message: expect.stringContaining('app password') });
    refuse = Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' });
    expect((await save({ ...GMAIL, host: 'mail.example.com' })).body.error.message).toBe('mail.example.com did not answer on port 465. Check the server name and the port.');
    expect((await page()).sender.own).toBeNull();
  });

  it('keeps the password for a new name, and never sends it to another server or login', async () => {
    await save(GMAIL);
    const { password: _password, ...rest } = GMAIL;
    expect((await save({ ...rest, name: 'VOKVE' })).body.sender.own.name).toBe('VOKVE');
    expect(asked.at(-1)!.pass).toBe(SECRET);
    for (const change of [{ host: 'smtp.evil.example' }, { username: 'somebody@else.example' }, { address: 'other@vokve.example' }]) {
      expect((await save({ ...rest, ...change })).body.error.details, JSON.stringify(change)).toHaveProperty('password');
    }
    expect(asked).toHaveLength(2);
  });

  it('takes only a named server on a mail port, and a name that cannot break the header', async () => {
    for (const change of [{ host: '169.254.169.254' }, { host: 'localhost' }, { host: 'db.internal' }, { port: 25 }, { port: 6379 }, { name: 'A\r\nBcc: x@y.z' }, { address: 'orders' }]) {
      expect((await save({ ...GMAIL, ...change })).status, JSON.stringify(change)).toBe(422);
    }
    expect(asked).toEqual([]);
  });

  it('that stops working holds the order email back and says so, and sign-in codes carry on', async () => {
    await save(GMAIL);
    refuse = badLogin();
    const buyer = await shopper();
    const placed = await order(buyer);
    const alarm = telegrams.find(t => t.text.includes('Order emails are not going out'));
    expect(alarm!.text).toContain('Sign-in codes are not affected');
    expect(telegrams.some(t => t.text.includes('OTP email'))).toBe(false);
    for (const minutes of [6, 20, 60]) await announceDueOrders(later(minutes));
    // Its own breaker is open by now; the server's account is not touched by it.
    await signUpAndRegister();
    expect(letters.some(l => /code/i.test(l.subject))).toBe(true);

    refuse = null;
    expect((await save(GMAIL)).status).toBe(200);
    expect(await announceDueOrders(later(300))).toMatchObject({ told: 1 });
    expect(own.map(l => l.to).sort()).toEqual([buyer.email, TEAM].sort());
    expect((await OrderModel.findById(placed.id).lean())!.news!.nextAttemptAt).toBeNull();
  });

  it('asks for the password again once the server’s secret has changed', async () => {
    await save(GMAIL);
    const secret = env.JWT_SECRET;
    try {
      env.JWT_SECRET = 'another-secret-another-secret-another';
      expect((await page()).sender.own.passwordReadable).toBe(false);
      expect((await test('server_email')).body.reason).toContain('Type it in again');
      // While the old secret is still named, it opens and is written back under the new one.
      env.JWT_SECRET_PREVIOUS = secret;
      expect((await test('server_email')).body.sent).toBe(true);
      env.JWT_SECRET_PREVIOUS = undefined;
      expect((await test('server_email')).body.sent).toBe(true);
    } finally {
      env.JWT_SECRET = secret;
      env.JWT_SECRET_PREVIOUS = undefined;
    }
  });
});

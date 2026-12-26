import { z } from 'zod';
import { env } from '../../config/env.js';
import { getConfig } from '../../config/remote.js';
import { CircuitOpenError } from '../../lib/breaker.js';
import { ApiError, Errors } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { logger } from '../../lib/logger.js';
import { isEmailConfigured, sendOrderEmail, type Mailbox } from '../../lib/mail.js';
import { classifyMailFailure, warnIfNearMailLimit } from '../../lib/mailHealth.js';
import { isTelegramBotConfigured, recentTelegramChats, sendTelegramMessage, telegramBotUsername, TelegramError } from '../../lib/telegram.js';
import { isWhatsAppCloudConfigured, sendWhatsAppTemplate, WhatsAppError } from '../../lib/whatsappCloud.js';
import { AuditLogModel } from '../platform/models.js';
import {
  BUYER, OrderAlertRecipientModel, SERVER_EMAIL, SERVER_TELEGRAM, type OrderAlertChannel,
} from './orderAlerts.models.js';
import { orderMailbox, senderPage } from './orderSender.service.js';
import {
  sampleOrder, summariseOrder, teamOrderBlanks, teamOrderEmail, teamOrderText, WHATSAPP_ORDER_TEMPLATE, type OrderSummary, type TeamContext,
} from './orderSummary.js';

/**
 * Who is told of a new order, chosen in the panel (RULES R30), and the way a
 * message reaches each of them. `orderNews.service` decides when.
 */

/** Each email is one more towards the sign-in codes' daily limit, on every order. */
const MAX_PER_CHANNEL = 10;

export interface Recipient {
  id: string;
  /** `server` is the alarms' chat or mailbox; `buyer` whoever placed the order. */
  kind: 'added' | 'server' | 'buyer';
  channel: OrderAlertChannel;
  name: string;
  /** Null for the buyer: theirs is on the order. */
  address: string | null;
  enabled: boolean;
  lastSentAt: string | null;
  lastError: { at: string; message: string } | null;
  addedBy: string | null;
  addedAt: string | null;
}

/** The rows that are always there, while the server has the address behind them. */
function standing(): Pick<Recipient, 'id' | 'kind' | 'channel' | 'name' | 'address'>[] {
  return [
    ...(env.OPS_TELEGRAM_BOT_TOKEN && env.OPS_TELEGRAM_CHAT_ID
      ? [{ id: SERVER_TELEGRAM, kind: 'server' as const, channel: 'telegram' as const, name: 'Server alarms chat', address: env.OPS_TELEGRAM_CHAT_ID }]
      : []),
    ...(env.OPS_EMAIL ? [{ id: SERVER_EMAIL, kind: 'server' as const, channel: 'email' as const, name: 'Server alarms mailbox', address: env.OPS_EMAIL }] : []),
    { id: BUYER, kind: 'buyer', channel: 'email', name: 'The buyer', address: null },
  ];
}

const STANDING_IDS: readonly string[] = [SERVER_TELEGRAM, SERVER_EMAIL, BUYER];

/** Everybody on the list, switched on or not. */
export async function listRecipients(): Promise<Recipient[]> {
  const rows = await OrderAlertRecipientModel.find().sort({ createdAt: 1 }).lean();
  const byId = new Map(rows.map(row => [row._id, row]));
  const state = (row: (typeof rows)[number] | undefined) => ({
    enabled: row?.enabled ?? true,
    lastSentAt: row?.lastSentAt?.toISOString() ?? null,
    lastError: row?.lastError ? { at: (row.lastErrorAt ?? row.updatedAt).toISOString(), message: row.lastError } : null,
  });
  return [
    ...standing().map(entry => ({ ...entry, ...state(byId.get(entry.id)), addedBy: null, addedAt: null })),
    ...rows.filter(row => !STANDING_IDS.includes(row._id)).map(row => ({
      id: row._id, kind: 'added' as const, channel: row.channel as OrderAlertChannel, name: row.name, address: row.address ?? null,
      ...state(row), addedBy: row.addedBy ?? null, addedAt: row.createdAt.toISOString(),
    })),
  ];
}

/** Whether the server can send on a channel; for email, from the panel's mailbox or its own account. */
export function channelReady(channel: OrderAlertChannel, mailbox: Mailbox | null): boolean {
  if (channel === 'telegram') return isTelegramBotConfigured();
  if (channel === 'email') return mailbox !== null || isEmailConfigured();
  return isWhatsAppCloudConfigured();
}

/** The team members an order goes to now: switched on, on a channel that works, nobody twice. */
export function teamNow(recipients: Recipient[], mailbox: Mailbox | null): Recipient[] {
  const seen = new Set<string>();
  return recipients.filter(r => {
    const key = `${r.channel}:${r.address}`;
    if (r.kind === 'buyer' || !r.enabled || !channelReady(r.channel, mailbox) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ─── Sending ───────────────────────────────────────────────────────────────

/** Writes one order to one member of the team. Throws what the channel said. */
export async function tellTeam(
  to: Pick<Recipient, 'id' | 'channel' | 'address'>, summary: OrderSummary, context: TeamContext, mailbox: Mailbox | null,
): Promise<void> {
  const address = to.address!;
  if (to.channel === 'telegram') {
    const text = teamOrderText(summary, context);
    try {
      await sendTelegramMessage(address, text);
    } catch (err) {
      // A group that became a supergroup has a new id, and only says so here.
      if (!(err instanceof TelegramError) || !err.movedTo) throw err;
      await sendTelegramMessage(err.movedTo, text);
      await OrderAlertRecipientModel.updateOne({ _id: to.id, address }, { $set: { address: err.movedTo } })
        .catch(error => logger.warn({ err: error, recipient: to.id }, 'orders.alert_chat_moved_not_saved'));
    }
    return;
  }
  if (to.channel === 'email') {
    await warnIfNearMailLimit(await sendOrderEmail({ to: address, ...teamOrderEmail(summary, context) }, mailbox));
    return;
  }
  await sendWhatsAppTemplate(address, { name: env.WHATSAPP_ORDER_TEMPLATE, language: env.WHATSAPP_TEMPLATE_LANGUAGE }, teamOrderBlanks(summary, context));
}

/** Whether this address was turned down for good, so that asking again would get the same answer. */
export function isRefusedForGood(error: unknown): boolean {
  if (error instanceof TelegramError) return error.chatRefused;
  if (error instanceof WhatsAppError) return error.numberRefused;
  // A login, a spent quota or a server that is down is not about the recipient, and passes.
  const { command, responseCode } = (error ?? {}) as { command?: string; responseCode?: number };
  return command === 'RCPT TO' && (responseCode ?? 0) >= 500 && classifyMailFailure(error) === 'refused';
}

/** The channel's own words, for the person reading the panel. */
export function reasonOf(error: unknown): string {
  if (error instanceof CircuitOpenError) return 'The service has not been answering; it will be tried again.';
  const smtp = (error as { response?: string } | null)?.response;
  return (smtp ?? (error instanceof Error ? error.message : String(error))).slice(0, 300);
}

/** Notes on the list how the last message went. Never throws: the message has gone, or not, already. */
export async function noteOutcome(to: Pick<Recipient, 'id' | 'channel' | 'kind'>, error?: unknown): Promise<void> {
  const now = new Date();
  await OrderAlertRecipientModel.updateOne(
    { _id: to.id },
    {
      $set: error === undefined ? { lastSentAt: now, lastError: null, lastErrorAt: null } : { lastError: reasonOf(error), lastErrorAt: now },
      ...(to.kind === 'added' ? {} : { $setOnInsert: { channel: to.channel } }),
    },
    // Only a standing row may be made here: one the panel has just taken off must stay off.
    { upsert: to.kind !== 'added' },
  ).catch(err => logger.warn({ err, recipient: to.id }, 'orders.alert_outcome_not_saved'));
}

// ─── The panel's page ──────────────────────────────────────────────────────

const name = z.string().trim().min(1, 'Say whose it is.').max(80);

export const addRecipientBody = z.discriminatedUnion('channel', [
  z.object({ channel: z.literal('telegram'), name, address: z.string().trim().regex(/^-?\d{4,20}$/, 'A Telegram chat id is a number. Use “Look for chats” to find it.') }).strict(),
  z.object({ channel: z.literal('email'), name, address: z.string().trim().toLowerCase().pipe(z.email('An email address, like asha@example.com.').max(200)) }).strict(),
  z.object({
    channel: z.literal('whatsapp'), name,
    address: z.string().trim().regex(/^\+[1-9]\d{7,14}$/, 'A number in international form: + then the country code and the number, digits only, like +919876543210.'),
  }).strict(),
]);

export const changeRecipientBody = z
  .object({ enabled: z.boolean().optional(), name: name.optional() })
  .strict()
  .refine(body => Object.keys(body).length > 0, 'Change something');

export async function orderAlertsPage() {
  const [recipients, bot, mailbox, sender] = await Promise.all([listRecipients(), telegramBotUsername(), orderMailbox(), senderPage()]);
  return {
    channels: {
      telegram: { ready: channelReady('telegram', mailbox), bot },
      email: { ready: channelReady('email', mailbox) },
      whatsapp: {
        ready: channelReady('whatsapp', mailbox),
        template: { name: env.WHATSAPP_ORDER_TEMPLATE, language: env.WHATSAPP_TEMPLATE_LANGUAGE, body: WHATSAPP_ORDER_TEMPLATE, samples: sampleBlanks() },
      },
    },
    /** Which address order emails come from. */
    sender,
    /** How many of the team the next order reaches. */
    reached: teamNow(recipients, mailbox).length,
    limit: MAX_PER_CHANNEL,
    recipients,
  };
}

const testContext = (): TeamContext => ({
  member: { name: 'Sample Customer', phone: '+910000000000', email: 'sample@example.com', tester: false },
  where: ' [TEST, not a real order]',
});

async function sampleSummary(): Promise<OrderSummary> {
  return summariseOrder(sampleOrder(), (await getConfig()).locale.timezone);
}

/** What Meta asks for beside a template: an example of each blank. */
const sampleBlanks = (): string[] =>
  teamOrderBlanks(summariseOrder(sampleOrder(new Date('2026-12-26T10:35:00Z')), 'Asia/Kolkata'), { ...testContext(), where: '' });

const audit = (actor: string, action: string, id: string, before: unknown, after: unknown) =>
  AuditLogModel.create({ actorType: 'admin', actorId: actor, action, subjectType: 'order_alert_recipient', subjectId: id, before, after });

export async function addRecipient(actor: string, body: z.infer<typeof addRecipientBody>) {
  const taken = () => Errors.conflict('ALREADY_ON_THE_LIST', 'That address is already on the list.');
  const recipients = (await listRecipients()).filter(r => r.channel === body.channel);
  if (recipients.some(r => r.address?.toLowerCase() === body.address)) throw taken();
  if (recipients.filter(r => r.kind === 'added').length >= MAX_PER_CHANNEL) {
    throw new ApiError(422, 'LIST_FULL', `Up to ${MAX_PER_CHANNEL} on each channel. For more people on Telegram, add the bot to a group.`);
  }
  const id = newId('oar');
  try {
    await OrderAlertRecipientModel.create({ _id: id, ...body, addedBy: actor });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw taken();
    throw err;
  }
  await audit(actor, 'orders.alert_added', id, null, body);
  return orderAlertsPage();
}

async function found(id: string): Promise<Recipient> {
  const recipient = (await listRecipients()).find(r => r.id === id);
  if (!recipient) throw Errors.notFound('That recipient');
  return recipient;
}

export async function changeRecipient(actor: string, id: string, body: z.infer<typeof changeRecipientBody>) {
  const before = await found(id);
  if (body.name !== undefined && before.kind !== 'added') throw Errors.validation({ name: 'This one keeps its name.' });
  await OrderAlertRecipientModel.updateOne(
    { _id: id },
    { $set: body, ...(before.kind === 'added' ? {} : { $setOnInsert: { channel: before.channel } }) },
    { upsert: before.kind !== 'added' },
  );
  await audit(actor, 'orders.alert_changed', id, { enabled: before.enabled, name: before.name }, body);
  return orderAlertsPage();
}

export async function removeRecipient(actor: string, id: string) {
  const before = await found(id);
  if (before.kind !== 'added') throw Errors.conflict('STANDING_RECIPIENT', 'This one cannot be removed. Switch it off instead.');
  await OrderAlertRecipientModel.deleteOne({ _id: id });
  await audit(actor, 'orders.alert_removed', id, { channel: before.channel, address: before.address, name: before.name }, null);
  return orderAlertsPage();
}

/** Sends a made-up order to one of the team, and says what became of it. */
export async function testRecipient(id: string): Promise<{ sent: boolean; reason: string | null }> {
  const recipient = await found(id);
  if (recipient.kind === 'buyer') throw Errors.conflict('NOTHING_TO_TEST', 'The receipt goes to whoever placed the order, so there is nobody to test it on.');
  const mailbox = await orderMailbox();
  if (!channelReady(recipient.channel, mailbox)) return { sent: false, reason: 'This channel is not set up on the server yet.' };
  try {
    await tellTeam(recipient, await sampleSummary(), testContext(), mailbox);
  } catch (err) {
    logger.warn({ err, recipient: id }, 'orders.alert_test_failed');
    await noteOutcome(recipient, err);
    return { sent: false, reason: reasonOf(err) };
  }
  await noteOutcome(recipient);
  return { sent: true, reason: null };
}

/** The chats that could be added: who has pressed Start in the bot, or added it to a group, in the last day. */
export async function telegramChats() {
  if (!isTelegramBotConfigured()) throw new ApiError(503, 'TELEGRAM_NOT_SET_UP', 'No Telegram bot is set up on the server yet.');
  const listed = new Set((await listRecipients()).filter(r => r.channel === 'telegram').map(r => r.address));
  try {
    const chats = await recentTelegramChats();
    return { chats: chats.map(chat => ({ ...chat, listed: listed.has(chat.id) })) };
  } catch (err) {
    if (!(err instanceof TelegramError)) throw err;
    throw new ApiError(502, 'TELEGRAM_FAILED', err.status === 409
      ? 'Another program is reading this bot’s messages, so the panel cannot. Type the chat id in instead.'
      : `Telegram said: ${err.message}`);
  }
}

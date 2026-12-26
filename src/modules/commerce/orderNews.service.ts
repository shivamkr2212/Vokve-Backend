import { env } from '../../config/env.js';
import { getConfig } from '../../config/remote.js';
import { raiseAlert } from '../../lib/alerts.js';
import { runInBackground } from '../../lib/background.js';
import { CircuitOpenError } from '../../lib/breaker.js';
import { logger } from '../../lib/logger.js';
import { sendOrderEmail, type Mailbox } from '../../lib/mail.js';
import { alertMailFailure, alertOrderMailboxFailure, warnIfNearMailLimit } from '../../lib/mailHealth.js';
import { UserModel } from '../identity/models.js';
import { OrderModel } from './models.js';
import { ORDER_ALERT_CHANNELS } from './orderAlerts.models.js';
import { channelReady, isRefusedForGood, listRecipients, noteOutcome, reasonOf, teamNow, tellTeam, type Recipient } from './orderAlerts.service.js';
import { orderMailbox } from './orderSender.service.js';
import { memberOrderEmail, summariseOrder, type SummarisedOrder, type TeamContext } from './orderSummary.js';

/**
 * Telling people an order was placed (RULES R30): the team, on the channels
 * and at the addresses the panel chose, because nobody sits watching it; and
 * the member, by email, as their receipt.
 *
 * What is owed is written on the order in the same write that places it
 * (`news`), and sent after — so a Telegram that is down, a mail server that
 * refuses or a process that stops in between delays the news rather than
 * losing it. The sweep sends what is left. Each recipient is ticked off on
 * their own, so one that failed never repeats the ones that did not.
 */

/** How long one attempt has the order to itself: longer than a whole list of emails to a server that hangs. */
const LEASE_MS = 10 * 60_000;
/** Five minutes, doubling up to six hours: 28 hours in all, which outlasts the day Gmail refuses for past its limit. */
export const MAX_NEWS_ATTEMPTS = 11;
const FIRST_BACKOFF_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 6 * 60 * 60_000;
/** Tries before somebody is told that one of the team is not getting them: a quarter of an hour, past a passing fault. */
const ATTEMPTS_BEFORE_ALARM = 3;
/** Orders handled per sweep; the next tick takes the rest. */
const BATCH = 50;

/** What an order placed at `now` starts with: everything still to be said, due at once. */
export const newsDue = (now: Date) => ({ sent: [], refused: [], attempts: 0, nextAttemptAt: now });

interface NewsRow extends SummarisedOrder {
  userId: string;
  status: string;
  /** `sent` and `refused` hold recipient ids. */
  news: { sent: string[]; refused: string[]; attempts: number };
}

interface Member {
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  emailVerifiedAt?: Date | null;
  emailForwardingOffAt?: Date | null;
  flags?: { tester?: boolean } | null;
}

export type NewsOutcome = 'done' | 'retry' | 'gave_up' | 'not_due';

/** Tells everybody about an order just placed, without making its buyer wait for it. */
export function announceOrderSoon(orderId: string): void {
  runInBackground('orders.news', () => announceOrder(orderId));
}

/** One try at everything still unsaid about an order. */
export async function announceOrder(orderId: string, now = new Date()): Promise<NewsOutcome> {
  // Taking it moves the due time past this attempt, so the sweep and the
  // checkout never send the same one, and a process that dies here leaves
  // it due again. Counted from the real time: a sweep's `now` is the tick's,
  // minutes old by its last order.
  const from = Math.max(now.getTime(), Date.now());
  const row = (await OrderModel.findOneAndUpdate(
    { _id: orderId, 'news.nextAttemptAt': { $ne: null, $lte: now } },
    { $set: { 'news.nextAttemptAt': new Date(from + LEASE_MS) }, $inc: { 'news.attempts': 1 } },
    { new: true, timestamps: false },
  ).lean()) as unknown as NewsRow | null;
  if (!row) return 'not_due';

  const finish = (next: Date | null) =>
    OrderModel.updateOne({ _id: orderId }, { $set: { 'news.nextAttemptAt': next } }, { timestamps: false });

  // Undone before the news got out: "confirmed" would no longer be true, and
  // there is nothing for the team to pack.
  if (row.status === 'cancelled' || row.status === 'refunded') {
    await finish(null);
    return 'done';
  }

  const settled = [...row.news.sent, ...row.news.refused];
  const mailbox = await orderMailbox();
  const owed = (await sendersFor(row, mailbox)).filter(({ to }) => !settled.includes(to.id));
  const failed: Recipient[] = [];
  const tell = async ({ to, send }: Sender) => {
    try {
      await send();
      await OrderModel.updateOne({ _id: orderId }, { $addToSet: { 'news.sent': to.id } }, { timestamps: false });
      await noteOutcome(to);
    } catch (err) {
      const refused = isRefusedForGood(err);
      logger.warn({ err, orderId, recipient: to.id, channel: to.channel, attempt: row.news.attempts }, refused ? 'orders.news_refused' : 'orders.news_not_sent');
      // Not the buyer's: one mistyped address is not a fault in the channel.
      if (to.kind !== 'buyer') await noteOutcome(to, err);
      if (refused) {
        await OrderModel.updateOne({ _id: orderId }, { $addToSet: { 'news.refused': to.id } }, { timestamps: false });
      } else {
        failed.push(to);
        // An open breaker raised its own alarm when it opened (RULES D13).
        if (to.channel === 'email' && !(err instanceof CircuitOpenError)) {
          await (mailbox ? alertOrderMailboxFailure(err, mailbox.from.address) : alertMailFailure(err, 'An order email'));
        }
      }
      if (to.kind !== 'buyer' && (refused || row.news.attempts === ATTEMPTS_BEFORE_ALARM)) await alarmMissing(to, err, refused);
    }
  };
  // The channels side by side; within one, in turn — a mail server is not
  // asked for ten connections at once.
  await Promise.all(
    ORDER_ALERT_CHANNELS.map(async channel => {
      for (const sender of owed.filter(({ to }) => to.channel === channel)) await tell(sender);
    }),
  );

  if (failed.length === 0) {
    await finish(null);
    return 'done';
  }
  if (row.news.attempts >= MAX_NEWS_ATTEMPTS) {
    await finish(null);
    await raiseAlert({
      key: 'orders.news_stuck',
      severity: 'critical',
      title: 'News of an order could not be delivered',
      lines: [
        `Order ${row.number}: not told after ${row.news.attempts} tries in a little over a day: ${failed.map(to => `${to.name} (${to.channel})`).join(', ')}. It will not be tried again.`,
        'Search the log for "orders.news_not_sent" for the reason.',
      ],
      path: `/dashboard/orders/${orderId}`,
    });
    return 'gave_up';
  }
  await finish(new Date(from + Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** (row.news.attempts - 1))));
  return 'retry';
}

/** Somebody who should be packing orders is not hearing of them. Said once an hour each, by the alarms' own channels. */
async function alarmMissing(to: Recipient, error: unknown, refused: boolean): Promise<void> {
  await raiseAlert({
    key: `orders.alert_failing:${to.id}`,
    severity: 'warning',
    title: `New orders are not reaching ${to.name} on ${to.channel}`,
    lines: [
      `Reason given: ${reasonOf(error)}`,
      refused ? 'The address itself is refused, so this order is not tried there again.' : 'It is still being tried.',
    ],
    path: '/dashboard/order-alerts',
  }).catch(err => logger.error({ err }, 'orders.alert_alarm_failed'));
}

interface Sender { to: Recipient; send: () => Promise<void> }

/** Everybody this order is owed to now, each with what they are sent. A channel that is not set up is not owed. */
async function sendersFor(row: NewsRow, mailbox: Mailbox | null): Promise<Sender[]> {
  const [config, recipients, member] = await Promise.all([
    getConfig(),
    listRecipients(),
    UserModel.findById(row.userId, { name: 1, email: 1, phone: 1, emailVerifiedAt: 1, emailForwardingOffAt: 1, 'flags.tester': 1 })
      .lean() as unknown as Promise<Member | null>,
  ]);
  const summary = summariseOrder(row, config.locale.timezone);
  const team: TeamContext = {
    member: { name: member?.name ?? null, phone: member?.phone ?? null, email: member?.email ?? null, tester: Boolean(member?.flags?.tester) },
    where: env.NODE_ENV === 'production' ? '' : ` [${env.NODE_ENV}]`,
  };
  const senders: Sender[] = teamNow(recipients, mailbox).map(to => ({ to, send: () => tellTeam(to, summary, team, mailbox) }));

  // Only to an address the member has proven is theirs: the letter carries
  // their name, phone and home address. And not to an Apple relay they have
  // switched off, which delivers nothing.
  const buyer = recipients.find(r => r.kind === 'buyer');
  const address = member?.emailVerifiedAt && !member.emailForwardingOffAt ? member.email : null;
  if (buyer?.enabled && address && channelReady('email', mailbox)) {
    const letter = memberOrderEmail(summary, {
      name: member?.name ?? null,
      supportEmail: config.support.email,
      orderUrl: config.web.enabled ? `${config.support.links.website.replace(/\/+$/, '')}/account/orders/${row._id}` : null,
    });
    senders.unshift({
      to: buyer,
      send: async () => warnIfNearMailLimit(await sendOrderEmail({ to: address, ...letter, replyTo: config.support.email }, mailbox)),
    });
  }
  return senders;
}

/** The sweep: every order whose news is still owed and due another try. */
export async function announceDueOrders(now = new Date()): Promise<{ told: number; waiting: number; gaveUp: number }> {
  const due = await OrderModel.find({ 'news.nextAttemptAt': { $type: 'date', $lte: now } }, { _id: 1 })
    .sort({ 'news.nextAttemptAt': 1 }).limit(BATCH).lean();
  const result = { told: 0, waiting: 0, gaveUp: 0 };
  for (const row of due) {
    try {
      const outcome = await announceOrder(row._id, now);
      if (outcome === 'done') result.told += 1;
      if (outcome === 'retry') result.waiting += 1;
      if (outcome === 'gave_up') result.gaveUp += 1;
    } catch (err) {
      logger.error({ err, orderId: row._id }, 'orders.news_sweep_failed');
    }
  }
  return result;
}

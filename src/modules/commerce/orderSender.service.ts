import { z } from 'zod';
import { env } from '../../config/env.js';
import { ApiError, Errors } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { checkMailbox, isEmailConfigured, type Mailbox } from '../../lib/mail.js';
import { classifyMailFailure } from '../../lib/mailHealth.js';
import { AuditLogModel } from '../platform/models.js';
import { open, seal } from '../staff/crypto.js';
import { ORDER_SENDER, OrderSenderModel } from './orderAlerts.models.js';

/**
 * The mailbox order emails are sent from (RULES R30), when the panel has
 * chosen one: the buyer's receipt and the team's copies alike. Without one
 * they go from the server's own account, as the sign-in codes always do.
 */

/** The mailbox to send from, or null for the server's own account. */
export async function orderMailbox(): Promise<Mailbox | null> {
  const row = await OrderSenderModel.findById(ORDER_SENDER).lean();
  if (!row) return null;
  const opened = open(row.password);
  if (opened?.needsReseal) {
    await OrderSenderModel.updateOne({ _id: ORDER_SENDER, password: row.password }, { $set: { password: seal(opened.plain) } }, { timestamps: false })
      .catch(err => logger.warn({ err }, 'orders.sender_not_resealed'));
  }
  return { host: row.host, port: row.port, user: row.username, pass: opened?.plain ?? null, from: { name: row.name, address: row.address } };
}

export const senderBody = z
  .object({
    // eslint-disable-next-line no-control-regex
    name: z.string().trim().min(1, 'The name people see beside the address.').max(80).regex(/^[^\u0000-\u001f<>"]+$/, 'Plain words, without < > or quotes.'),
    address: z.string().trim().toLowerCase().pipe(z.email('An email address, like orders@example.com.').max(200)),
    /** The login, where it is not the address itself. */
    username: z.string().trim().min(1).max(200).optional(),
    /** Left out to keep the saved one. */
    password: z.string().min(1).max(500).optional(),
    // A name on the internet: never an address or a name inside our own network.
    host: z.string().trim().toLowerCase().max(253)
      .regex(/^([a-z0-9-]+\.)+[a-z]{2,}$/, 'The mail server’s name, like smtp.gmail.com.')
      .refine(host => !/\.(local|localhost|internal|lan)$/.test(host), 'The mail server’s name, like smtp.gmail.com.'),
    port: z.union([z.literal(465), z.literal(587)], { error: '465 or 587.' }),
  })
  .strict();

export async function senderPage() {
  const row = await OrderSenderModel.findById(ORDER_SENDER).lean();
  return {
    /** What was chosen in the panel; never its password. */
    own: row
      ? {
          name: row.name, address: row.address, username: row.username, host: row.host, port: row.port,
          savedBy: row.savedBy, savedAt: row.updatedAt.toISOString(),
          /** False once the server's secret has changed and the password has to be typed again. */
          passwordReadable: open(row.password) !== null,
        }
      : null,
    /** What the server sends as when nothing was chosen; null when it has no mail account. */
    server: isEmailConfigured() ? env.MAIL_FROM! : null,
    /** Whether order emails use up the sign-in codes' daily limit. */
    sharesSignInLimit: row ? row.username.toLowerCase() === env.SMTP_USER?.toLowerCase() : true,
  };
}

/** Signs in to the mailbox first: one that does not work is not saved. */
export async function saveSender(actor: string, body: z.infer<typeof senderBody>): Promise<void> {
  const before = await OrderSenderModel.findById(ORDER_SENDER).lean();
  const username = body.username ?? body.address;
  let pass: string;
  if (body.password !== undefined) {
    // Google shows an app password in four groups, and it is pasted that way.
    pass = body.host === 'smtp.gmail.com' ? body.password.replace(/\s+/g, '') : body.password;
  } else {
    // The saved password goes only where it was given for: not to another
    // server, which whoever may edit this page could then read it from.
    const saved = before && before.host === body.host && before.username === username ? open(before.password) : null;
    if (!saved) throw Errors.validation({ password: 'Type the password for this mailbox.' });
    pass = saved.plain;
  }

  try {
    await checkMailbox({ host: body.host, port: body.port, user: username, pass, from: { name: body.name, address: body.address } });
  } catch (err) {
    logger.warn({ err, host: body.host }, 'orders.sender_refused');
    throw new ApiError(422, 'SENDER_NOT_WORKING', whyNot(err, body.host, body.port));
  }

  const next = { name: body.name, address: body.address, username, host: body.host, port: body.port };
  await OrderSenderModel.updateOne({ _id: ORDER_SENDER }, { $set: { ...next, password: seal(pass), savedBy: actor } }, { upsert: true });
  await audit(actor, 'orders.sender_saved', before, { ...next, passwordChanged: body.password !== undefined });
}

/** Back to the server's own account. The password is deleted with it. */
export async function removeSender(actor: string): Promise<void> {
  const before = await OrderSenderModel.findOneAndDelete({ _id: ORDER_SENDER }).lean();
  if (before) await audit(actor, 'orders.sender_removed', before, null);
}

function whyNot(error: unknown, host: string, port: number): string {
  const kind = classifyMailFailure(error);
  const said = ((error as { response?: string } | null)?.response ?? (error instanceof Error ? error.message : String(error))).slice(0, 200);
  if (kind === 'login') {
    return host === 'smtp.gmail.com'
      ? 'Google refused the login. Use an app password made for this account, not its normal password.'
      : `The mail server refused the login. Check the address and password. It said: ${said}`;
  }
  if (kind === 'unreachable') return `${host} did not answer on port ${port}. Check the server name and the port.`;
  return `The mail server refused it. It said: ${said}`;
}

type Shown = { name: string; address: string; username: string; host: string; port: number };
const audit = (actor: string, action: string, before: Shown | null, after: unknown) =>
  AuditLogModel.create({
    actorType: 'admin', actorId: actor, action, subjectType: 'order_mail_sender', subjectId: ORDER_SENDER,
    before: before && { name: before.name, address: before.address, username: before.username, host: before.host, port: before.port },
    after,
  });

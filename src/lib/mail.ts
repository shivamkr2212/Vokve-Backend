import nodemailer, { type SendMailOptions, type Transporter } from 'nodemailer';
import { env } from '../config/env.js';
import { getKV } from '../db/redis.js';
import { Breaker } from './breaker.js';
import { logger } from './logger.js';

/**
 * Transactional email over SMTP. Any SMTP works — Gmail with an app password
 * for development, SES / Resend / MSG91 mail later — because the only thing
 * the code needs is a host and a login. Absent configuration means "no email
 * channel", which the OTP service treats as: log the code, echo it in dev,
 * refuse in production.
 */
let transporter: Transporter | null = null;

/** Tests swap the real SMTP transport for a capturing stub. */
export function setMailTransport(next: Transporter | null): void {
  transporter = next;
}

export function isEmailConfigured(): boolean {
  return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS && env.MAIL_FROM);
}

/**
 * Bounded on purpose. This runs inside a request — a serverless one in
 * production — and nodemailer's defaults (2 minutes to connect, 10 on the
 * socket) outlive the function itself: a silent SMTP host would take the
 * whole request down with a platform timeout instead of the 503 the app
 * knows how to show.
 */
const PATIENCE = { connectionTimeout: 8_000, greetingTimeout: 8_000, socketTimeout: 12_000 };

function getTransporter(): Transporter {
  if (transporter) return transporter;
  transporter = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_PORT === 465,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    ...PATIENCE,
  });
  return transporter;
}

/**
 * A refused address or message is that message's problem; a server that
 * cannot be reached, will not sign us in or says it is over its limit is
 * the mail server's (RULES D13).
 */
const isServerFailing = (error: unknown): boolean => {
  const { code, responseCode } = (error ?? {}) as { code?: string; responseCode?: number };
  if (code && ['ECONNECTION', 'ECONNREFUSED', 'ETIMEDOUT', 'ESOCKET', 'EDNS', 'EAUTH'].includes(code)) return true;
  return responseCode === undefined || (responseCode >= 400 && responseCode < 500) || responseCode === 535;
};
const smtp = new Breaker('smtp', { isFailure: isServerFailing });

function deliver(message: SendMailOptions) {
  return smtp.run(() => getTransporter().sendMail(message));
}

/**
 * How many emails this server has sent today (UTC), counted after each
 * successful send — OTPs and ops alerts alike, because the provider's daily
 * limit counts both (RULES P20). Shared across instances through the KV;
 * `null` when the KV cannot be reached, which must never fail the send.
 */
async function countSent(): Promise<number | null> {
  try {
    return await getKV().incrWithTtl(`mail:sent:${new Date().toISOString().slice(0, 10)}`, 26 * 60 * 60);
  } catch {
    return null;
  }
}

/** A mailbox to send from other than the server's own: the one the panel chose for orders (RULES R30). */
export interface Mailbox {
  host: string;
  port: number;
  user: string;
  /** Null when what is stored can no longer be decrypted. */
  pass: string | null;
  from: { name: string; address: string };
}

/** Apart from the server's, so a revoked password here cannot hold back a sign-in code. */
const orderSmtp = new Breaker('order_smtp', { isFailure: isServerFailing });

type Connect = (mailbox: Mailbox) => Pick<Transporter, 'sendMail' | 'verify'>;
const connectForReal: Connect = ({ host, port, user, pass }) =>
  // Encrypted from the start on 465, and on 587 before the password is said or not at all.
  nodemailer.createTransport({ host, port, secure: port === 465, requireTLS: port !== 465, auth: { user, pass: pass ?? '' }, ...PATIENCE });
let connect = connectForReal;

/** Tests swap the connection to a mailbox for a capturing stub. */
export function setMailboxConnection(next: Connect | null): void {
  connect = next ?? connectForReal;
}

/** Signs in to a mailbox and sends nothing. Throws what the server said. */
export async function checkMailbox(mailbox: Mailbox): Promise<void> {
  await connect(mailbox).verify();
  // It works now, whatever the last one saved here did.
  orderSmtp.reset();
}

export type OtpEmailPurpose =
  | 'signup'
  | 'verify_email'
  | 'login'
  | 'reset_password'
  | 'change_email'
  | 'step_up';

const SUBJECTS: Record<OtpEmailPurpose, string> = {
  signup: 'Your VOKVE sign-up code',
  verify_email: 'Verify your email for VOKVE',
  login: 'Your VOKVE sign-in code',
  reset_password: 'Reset your VOKVE password',
  change_email: 'Confirm your new VOKVE email',
  step_up: 'Confirm it is you — VOKVE',
};

const INTROS: Record<OtpEmailPurpose, string> = {
  signup: 'Welcome to VOKVE. Enter this code in the app to finish creating your account.',
  verify_email: 'Enter this code in the app to verify your email address.',
  login: 'Enter this code in the app to sign in.',
  reset_password: 'Enter this code in the app to set a new password. If you did not ask for this, you can ignore this email — your password will not change.',
  change_email: 'Enter this code in the app to confirm this address as your new VOKVE email.',
  step_up: 'Enter this code in the app to confirm this action.',
};

/** Sends the code, and answers how many emails have gone out today (`null` if that is unknown). */
export async function sendOtpEmail(to: string, code: string, purpose: OtpEmailPurpose, ttlMinutes: number): Promise<number | null> {
  const subject = SUBJECTS[purpose];
  const intro = INTROS[purpose];
  const text = `${intro}\n\nYour code: ${code}\n\nIt expires in ${ttlMinutes} minutes. Never share it with anyone — VOKVE will never ask you for it.\n\nMove • Earn • Achieve`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px;border:1px solid #e6e8eb">
    <div style="font-weight:800;font-size:22px;letter-spacing:2px;margin-bottom:4px">VOKVE</div>
    <div style="font-size:12px;letter-spacing:2.4px;color:#6b7280;margin-bottom:24px">MOVE • EARN • ACHIEVE</div>
    <p style="font-size:15px;line-height:1.5;margin:0 0 20px">${intro}</p>
    <div style="font-size:36px;font-weight:800;letter-spacing:10px;text-align:center;padding:18px;border-radius:12px;background:#f0f4ff;color:#1d4ed8;margin:0 0 20px">${code}</div>
    <p style="font-size:13px;color:#6b7280;line-height:1.5;margin:0">Expires in ${ttlMinutes} minutes. Never share this code — VOKVE will never ask you for it.</p>
  </div></body></html>`;

  await deliver({ from: env.MAIL_FROM, to, subject, text, html });
  const sentToday = await countSent();
  logger.info({ to: to.replace(/^(.).*(@.*)$/, '$1•••$2'), purpose, sentToday }, 'mail.sent');
  return sentToday;
}

/**
 * An operational message to whoever runs this, not to a member.
 *
 * Plain text and nothing else: it is read on a phone at an awkward hour by
 * somebody deciding whether to get up, and the VOKVE letterhead above a
 * crash rate would only be in the way.
 */
export async function sendOperationalEmail(to: string, subject: string, text: string): Promise<void> {
  await deliver({ from: env.MAIL_FROM, to, subject, text });
  await countSent();
  logger.info({ to, subject }, 'mail.ops_sent');
}

/**
 * The team's answer to a message sent from the website's contact form
 * (RULES P22), in plain text, with replies going to the support address
 * rather than to whatever mailbox `MAIL_FROM` is — so the conversation
 * carries on where the team reads it.
 */
export async function sendEnquiryReply(to: string, subject: string, text: string, replyTo: string): Promise<number | null> {
  await deliver({ from: env.MAIL_FROM, to, replyTo, subject, text });
  const sentToday = await countSent();
  logger.info({ to: to.replace(/^(.).*(@.*)$/, '$1•••$2'), sentToday }, 'mail.enquiry_reply_sent');
  return sentToday;
}

/**
 * An order in full (RULES R30), to the member who placed it or to the team.
 * From `mailbox` when the panel has chosen one, else the server's account.
 * Answers how many emails that account has sent today, as `sendOtpEmail`
 * does; null for a mailbox of its own, which the sign-in codes do not share.
 */
export async function sendOrderEmail(
  message: { to: string; subject: string; text: string; html: string; replyTo?: string },
  mailbox: Mailbox | null = null,
): Promise<number | null> {
  if (mailbox) {
    // Before the breaker: nothing was asked of the mail server.
    if (mailbox.pass === null) throw new Error('The saved password of the sending mailbox can no longer be read. Type it in again on the Order alerts page.');
    await orderSmtp.run(() => connect(mailbox).sendMail({ from: mailbox.from, ...message }));
  } else {
    await deliver({ from: env.MAIL_FROM, ...message });
  }
  const sentToday = !mailbox || mailbox.user.toLowerCase() === env.SMTP_USER?.toLowerCase() ? await countSent() : null;
  logger.info({ to: message.to.replace(/^(.).*(@.*)$/, '$1•••$2'), sentToday }, 'mail.order_sent');
  return sentToday;
}

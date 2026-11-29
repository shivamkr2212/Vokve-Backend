import { createHmac, timingSafeEqual } from 'node:crypto';
import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../config/env.js';
import { getKV } from '../db/redis.js';
import { logger } from './logger.js';

/**
 * Campaign email (RULES M13): its own SMTP, its own daily ceiling, and an
 * unsubscribe that works without signing in.
 *
 * Kept apart from `mail.ts` on purpose. That sender carries every sign-up
 * and sign-in code, and a provider that throttles or suspends an account
 * for bulk mail would take sign-in down with the campaign. Nothing here
 * falls back to it: no marketing SMTP configured means campaigns send no
 * email, and the panel says so.
 */
let transporter: Transporter | null = null;

/** Tests swap the real transport for a capturing stub. */
export function setMarketingTransport(next: Transporter | null): void {
  transporter = next;
}

export function isMarketingEmailConfigured(): boolean {
  if (transporter) return true;
  return Boolean(env.MARKETING_SMTP_HOST && env.MARKETING_SMTP_USER && env.MARKETING_SMTP_PASS && env.MARKETING_MAIL_FROM);
}

function getTransporter(): Transporter {
  if (transporter) return transporter;
  transporter = nodemailer.createTransport({
    host: env.MARKETING_SMTP_HOST,
    port: env.MARKETING_SMTP_PORT,
    secure: env.MARKETING_SMTP_PORT === 465,
    auth: { user: env.MARKETING_SMTP_USER, pass: env.MARKETING_SMTP_PASS },
    connectionTimeout: 8_000,
    greetingTimeout: 8_000,
    socketTimeout: 12_000,
  });
  return transporter;
}

/**
 * Takes one email off today's allowance, or answers false when it is spent.
 * Counted before the send, so two instances cannot both take the last one.
 * A KV that cannot be reached refuses rather than sends: the ceiling is the
 * one promise to the provider this code makes.
 */
async function takeFromAllowance(): Promise<boolean> {
  try {
    const used = await getKV().incrWithTtl(`mail:marketing:${new Date().toISOString().slice(0, 10)}`, 26 * 60 * 60);
    return used <= env.MARKETING_MAIL_DAILY_LIMIT;
  } catch {
    return false;
  }
}

// ─── Unsubscribe ───────────────────────────────────────────────────────────

const signature = (userId: string): string =>
  createHmac('sha256', env.JWT_SECRET).update(`unsubscribe:${userId}`).digest('base64url').slice(0, 32);

/** The link in every campaign email: names the member, signed so nobody else's can be forged. */
export function unsubscribeUrl(userId: string): string {
  const base = env.PUBLIC_BASE_URL.replace(/\/+$/, '');
  return `${base}/v1/email/unsubscribe?u=${encodeURIComponent(userId)}&t=${signature(userId)}`;
}

export function unsubscribeSignatureValid(userId: string, token: string): boolean {
  const expected = Buffer.from(signature(userId));
  const given = Buffer.from(token);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// ─── The letter ────────────────────────────────────────────────────────────

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

export interface CampaignEmail {
  to: string;
  userId: string;
  subject: string;
  title: string;
  message: string;
  coupon: { code: string; title: string } | null;
  cta: { label: string; url: string } | null;
}

/** The email as HTML and as text. Every word is escaped: they come from the panel and from a member's name. */
export function renderCampaignEmail(email: CampaignEmail): { html: string; text: string } {
  const unsubscribe = unsubscribeUrl(email.userId);
  const paragraphs = email.message
    .split(/\n{2,}/)
    .map(part => `<p style="font-size:15px;line-height:1.6;margin:0 0 16px">${escapeHtml(part).replace(/\n/g, '<br>')}</p>`)
    .join('');
  const coupon = email.coupon
    ? `<div style="border:2px dashed #ea580c;border-radius:12px;padding:16px;text-align:center;margin:0 0 20px">
        <div style="font-size:12px;letter-spacing:2px;color:#6b7280;margin-bottom:6px">YOUR CODE</div>
        <div style="font-size:26px;font-weight:800;letter-spacing:4px;color:#ea580c">${escapeHtml(email.coupon.code)}</div>
        <div style="font-size:13px;color:#374151;margin-top:6px">${escapeHtml(email.coupon.title)}</div>
      </div>`
    : '';
  const cta = email.cta
    ? `<div style="text-align:center;margin:8px 0 24px"><a href="${escapeHtml(email.cta.url)}" style="display:inline-block;background:#ea580c;color:#fff;text-decoration:none;font-weight:700;padding:12px 28px;border-radius:999px">${escapeHtml(email.cta.label)}</a></div>`
    : '';

  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111">
  <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:16px;padding:32px;border:1px solid #e6e8eb">
    <div style="font-weight:800;font-size:22px;letter-spacing:2px;margin-bottom:4px">VOKVE</div>
    <div style="font-size:12px;letter-spacing:2.4px;color:#6b7280;margin-bottom:24px">MOVE • EARN • ACHIEVE</div>
    <h1 style="font-size:22px;line-height:1.3;margin:0 0 16px">${escapeHtml(email.title)}</h1>
    ${paragraphs}
    ${coupon}
    ${cta}
  </div>
  <p style="max-width:520px;margin:16px auto 0;font-size:12px;line-height:1.5;color:#9ca3af;text-align:center">
    You are getting this because email updates are on for your VOKVE account.
    <a href="${escapeHtml(unsubscribe)}" style="color:#6b7280">Unsubscribe</a> — or switch off Email Notifications in the app.
  </p></body></html>`;

  const text = [
    email.title,
    '',
    email.message,
    ...(email.coupon ? ['', `Your code: ${email.coupon.code} — ${email.coupon.title}`] : []),
    ...(email.cta ? ['', `${email.cta.label}: ${email.cta.url}`] : []),
    '',
    `Unsubscribe: ${unsubscribe}`,
  ].join('\n');
  return { html, text };
}

export type CampaignEmailOutcome = 'sent' | 'not_configured' | 'capped' | 'failed';

/**
 * Sends one campaign email. Never throws: a failed send is an outcome the
 * campaign's results count, and one bad address must not stop the run.
 */
export async function sendCampaignEmail(email: CampaignEmail): Promise<CampaignEmailOutcome> {
  if (!isMarketingEmailConfigured()) return 'not_configured';
  if (!(await takeFromAllowance())) return 'capped';
  const { html, text } = renderCampaignEmail(email);
  const unsubscribe = unsubscribeUrl(email.userId);
  try {
    await getTransporter().sendMail({
      from: env.MARKETING_MAIL_FROM,
      to: email.to,
      subject: email.subject,
      html,
      text,
      // One-click unsubscribe (RFC 8058), which Gmail and Yahoo require of
      // bulk senders and show as an "Unsubscribe" button beside the sender.
      list: { unsubscribe: { url: unsubscribe, comment: 'Unsubscribe' } },
      headers: { 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    });
    return 'sent';
  } catch (error) {
    logger.warn({ err: error, to: email.to.replace(/^(.).*(@.*)$/, '$1•••$2') }, 'mail.campaign_failed');
    return 'failed';
  }
}

import { timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import { env } from '../config/env.js';
import { Errors } from './errors.js';

/**
 * Requests the public website's own server makes on a visitor's behalf
 * (RULES P22, WB1).
 *
 * The website is a server, so every call it makes arrives from its own
 * address: left alone, every visitor would share one rate limit and every
 * sign-in would be recorded against the website's IP. The site says who
 * the visitor is in `x-vokve-visitor-ip` (and their browser in
 * `x-vokve-visitor-ua`), and is believed only when it also proves it is the
 * site with the secret the two already share for refreshing
 * (`SITE_REVALIDATE_SECRET`). Anyone else is limited by their own address,
 * and can no more mint a web session than they can sign the secret.
 */
export const SITE_KEY_HEADER = 'x-vokve-site-key';
export const VISITOR_IP_HEADER = 'x-vokve-visitor-ip';
export const VISITOR_UA_HEADER = 'x-vokve-visitor-ua';

const IP_SHAPE = /^[0-9a-fA-F:.]{3,45}$/;

/** Whether this request carries the website's secret. Constant-time. */
export function isSiteRequest(req: Request): boolean {
  const secret = env.SITE_REVALIDATE_SECRET;
  const given = req.get(SITE_KEY_HEADER);
  if (!secret || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The visitor's address as the website saw it, believed only from the website. */
export function claimedVisitorIp(req: Request): string | null {
  const claimed = req.get(VISITOR_IP_HEADER)?.trim();
  return claimed && IP_SHAPE.test(claimed) ? claimed : null;
}

/** The visitor's browser, as the website saw it: kept short, never parsed for trust. */
export function visitorUserAgent(req: Request): string | null {
  const ua = req.get(VISITOR_UA_HEADER)?.trim();
  return ua ? ua.slice(0, 300) : null;
}

/**
 * Early in the chain, before any rate limit: a website request is counted
 * against the visitor it is for. `req.ip` is a getter on Express's request
 * prototype, so the visitor's address is put on this one request as its
 * own property rather than assigned.
 */
export const siteVisitor: RequestHandler = (req, _res, next) => {
  if (req.get(VISITOR_IP_HEADER) && isSiteRequest(req)) {
    const ip = claimedVisitorIp(req);
    if (ip) Object.defineProperty(req, 'ip', { value: ip, configurable: true, enumerable: true });
    req.ctx.fromSite = true;
  }
  next();
};

/** For the routes only the website may call: the web sign-in and its sessions (RULES WB1). */
export const requireSiteKey: RequestHandler = (req, _res, next) => {
  if (req.ctx.fromSite || isSiteRequest(req)) {
    req.ctx.fromSite = true;
    return next();
  }
  next(Errors.forbidden('SITE_ONLY', 'This can only be used from the VOKVE website.'));
};

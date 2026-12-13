import type { RequestHandler } from 'express';
import { Errors } from '../lib/errors.js';
import { verifyAccessToken } from '../lib/tokens.js';

/**
 * A ceiling on how fast one signed-in member can call the API at all
 * (RULES Z3, D-143) — far above what the app does, so only a loop or a
 * script reaches it: an app stuck retrying, a scraper on a sale's opening
 * minute. Below the per-route limits, which stay where they are.
 *
 * Counted in this process's memory, not in Redis: it is on every request,
 * and a shared counter would add a round trip to each and make Redis one
 * more thing whose failure stops the shop. The price is that with several
 * processes the ceiling is per process — still far below what one of them
 * can serve.
 *
 * Keyed by the member in a *valid* access token: a forged or expired one is
 * not counted here, and is refused a moment later by `requireAuth` anyway.
 * By member and not by address, because thousands of members share one
 * address behind a mobile carrier's NAT.
 */
export const MEMBER_REQUESTS_PER_MINUTE = 600;
const WINDOW_MS = 60_000;

/** Paths it does not count: the operator's panel, and what no member calls. */
const EXEMPT = /^\/v1\/(admin|media|site|health)(\/|$)/;

const windows = new Map<string, { count: number; resetAt: number }>();
let nextSweep = 0;

function sweep(now: number): void {
  if (now < nextSweep) return;
  nextSweep = now + WINDOW_MS;
  for (const [key, entry] of windows) {
    if (entry.resetAt <= now) windows.delete(key);
  }
}

export const memberLimit: RequestHandler = (req, _res, next) => {
  if (EXEMPT.test(req.path)) return next();
  const header = req.header('authorization') ?? '';
  if (!header.startsWith('Bearer ')) return next();
  const claims = verifyAccessToken(header.slice(7));
  if (!claims) return next();

  const now = Date.now();
  sweep(now);
  let entry = windows.get(claims.sub);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + WINDOW_MS };
    windows.set(claims.sub, entry);
  }
  entry.count += 1;
  if (entry.count > MEMBER_REQUESTS_PER_MINUTE) {
    return next(Errors.rateLimited(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))));
  }
  next();
};

/** For tests: start every member's count again. */
export function resetMemberLimit(): void {
  windows.clear();
  nextSweep = 0;
}

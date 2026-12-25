import type { RequestHandler } from 'express';
import { Errors } from '../lib/errors.js';
import { isSiteRequest } from '../lib/siteKey.js';
import { verifyAccessToken } from '../lib/tokens.js';
import { pathOf, syncPartsFor, webAllows } from '../modules/web/access.js';
import { webSessionLive } from '../modules/web/sessions.service.js';
import { queueAccountSync } from '../modules/web/sync.service.js';

/** Requests whose sync hint is already set, so a route that checks the session twice sends one. */
const hooked = new WeakSet<object>();

export const requireAuth: RequestHandler = async (req, res, next) => {
  const header = req.header('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const claims = token ? verifyAccessToken(token) : null;
  if (!claims) return next(Errors.unauthorized());

  if (claims.channel === 'web') {
    // A website session is only ever presented by the website's own server
    // (RULES WB1): the browser never holds the token, so one that turns up
    // anywhere else — copied out of a log, say — is answered as no session.
    if (!req.ctx.fromSite && !isSiteRequest(req)) return next(Errors.unauthorized());
    const path = pathOf(req.originalUrl);
    // And only for what the website is for (RULES WB2).
    if (!webAllows(req.method, path)) {
      return next(Errors.forbidden('WEB_NOT_ALLOWED', 'This can only be done in the VOKVE app.'));
    }
    // Signed out from the app or the website a moment ago: refused now,
    // not when this access token runs out.
    if (!(await webSessionLive(claims.sid!, claims.sub))) return next(Errors.unauthorized());
    req.ctx.fromSite = true;
    req.ctx.channel = 'web';
    req.ctx.webSessionId = claims.sid!;
    // The session stands where a phone's device id would (RULES WB1): the
    // gate checks it, audits name it, and an order placed here says so.
    req.ctx.deviceId = claims.sid!;
    const parts = syncPartsFor(req.method, path);
    if (parts.length > 0 && !hooked.has(req)) {
      hooked.add(req);
      res.once('finish', () => {
        if (res.statusCode < 400) queueAccountSync(claims.sub, parts);
      });
    }
  } else {
    req.ctx.channel = 'app';
  }

  req.ctx.userId = claims.sub;
  req.ctx.trustTier = claims.tier;
  req.ctx.sessionIssuedAt = claims.iat !== null ? new Date(claims.iat * 1000) : undefined;
  req.ctx.authenticatedAt = claims.auth !== null ? new Date(claims.auth * 1000) : undefined;
  next();
};

/** The most that is thrown away for a caller who is being refused: what the largest parser here takes. */
const MOST_DISCARDED_BYTES = 12 * 1024 * 1024;

/**
 * `requireAuth` for a route with a large body, asked before the body is read.
 *
 * The phone is still sending when it is refused. Answering then closes the
 * connection under it, and it sees a dropped network rather than the 401
 * that tells it to renew its session — so it sends the same megabytes again.
 * What is left is let run past, unparsed and unkept, and then it is answered.
 */
export const requireAuthBeforeBody: RequestHandler = (req, res, next) =>
  requireAuth(req, res, refused => {
    const size = Number(req.headers['content-length'] ?? Number.NaN);
    if (!refused || req.complete || !(size <= MOST_DISCARDED_BYTES)) return next(refused);
    let answered = false;
    const answer = () => {
      if (answered) return;
      answered = true;
      next(refused);
    };
    req.once('end', answer).once('error', answer).once('close', answer);
    req.resume();
  });

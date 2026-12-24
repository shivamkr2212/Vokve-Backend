import type { Request } from 'express';

/** What every handler can rely on once the auth + device plugins have run. */
export interface RequestContext {
  requestId: string;
  userId?: string;
  trustTier?: string;
  /** When the access token behind this request was signed. */
  sessionIssuedAt?: Date;
  /** When its session was last proved — signed in, or a code passed (RULES O22). */
  authenticatedAt?: Date;
  deviceId?: string;
  /**
   * `web` for a session the website holds (RULES WB1): its `deviceId` is
   * then the web session's id, and only the routes in `modules/web/access.ts`
   * answer it. Unset — the app — everywhere else.
   */
  channel?: 'app' | 'web';
  /** The web session this request belongs to, for a `web` channel. */
  webSessionId?: string;
  /** The request came from the website's own server, proved by its key (RULES WB1). */
  fromSite?: boolean;
  platform?: 'ios' | 'android';
  appVersion?: string;
  build?: string;
  /**
   * The over-the-air update the app is running (D-111): its id, or `builtin`
   * for the bundle inside the build. Absent from builds without OTA.
   */
  otaUpdate?: string;
  osVersion?: string;
  timezone: string;
  locale?: string;
  idempotencyKey?: string;
  /** Who the admin key authenticated as, on `/v1/admin/*` only. */
  adminActor?: string;
  /** The person behind an admin request: a member of staff, or the break-glass key (RULES Z9). */
  staff?: StaffPrincipal;
  /** The permission the matched admin route asked for, for the activity log. */
  permission?: string;
}

/**
 * Whoever is on the admin surface. `root` is the `ADMIN_API_KEY` — the
 * break-glass door, everything allowed and every use logged.
 */
export interface StaffPrincipal {
  kind: 'staff' | 'root';
  id: string;
  role: 'root' | 'admin' | 'manager' | 'agent';
  name: string;
  email: string | null;
  managerId: string | null;
  permissions: ReadonlySet<string>;
  sessionId: string | null;
  /** Has to set a password or enrol an authenticator before anything else. */
  restricted: boolean;
}

declare module 'express-serve-static-core' {
  interface Request {
    ctx: RequestContext;
  }
}

export function ctxOf(req: Request): RequestContext {
  return req.ctx;
}

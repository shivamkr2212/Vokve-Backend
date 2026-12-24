import { Schema, model } from 'mongoose';

/**
 * A member signed in on the website (RULES WB1, D-151).
 *
 * Not a device. A device row is a phone: it counts steps, holds a push
 * token, signs snapshots, and is one of the five installs an account may
 * have — a browser is none of those, and a row here never reaches the step
 * pipeline or the device limit. The website's refresh tokens are bound to
 * this row's id in the device slot (`refresh_tokens.deviceId`), so the
 * rotation, reuse and binding rules the app's sessions live under (RULES
 * Z1, DV7) hold for the browser unchanged.
 *
 * What the member sees on Account → Signed in on the web: the browser and
 * system read from its user agent, the address it signed in from, when.
 */
const webSessionSchema = new Schema(
  {
    _id: { type: String, required: true },
    userId: { type: String, required: true, index: true },
    /** How it began: password, otp, google, apple or facebook. */
    method: { type: String, default: null },
    browser: { type: String, default: null },
    os: { type: String, default: null },
    /** Kept short: what the member reads, never what anything is decided on. */
    userAgent: { type: String, default: null },
    ip: { type: String, default: null },
    lastSeenAt: { type: Date, default: Date.now },
    /** The hard end: no refresh past it, however active the session (⚙ `web.sessionDays`). */
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    /** signed_out, removed, signed_out_elsewhere, password_reset, expired, idle, … */
    revokedReason: { type: String, default: null },
  },
  { collection: 'web_sessions', timestamps: true },
);
webSessionSchema.index({ userId: 1, revokedAt: 1, lastSeenAt: -1 });
// Gone a month after they end; nothing reads an old one.
webSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 30 * 86_400 });

export const WebSessionModel = model('WebSession', webSessionSchema);

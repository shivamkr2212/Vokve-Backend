import { Schema, model } from 'mongoose';

const userSchema = new Schema(
  {
    _id: { type: String, required: true },
    email: { type: String, required: true },
    /**
     * Optional since Google sign-in (RULES O12): Google proves an email and
     * knows nothing about a phone. An account can exist without one and
     * sign in — it is two *verified* contacts that spending needs (O5),
     * which `phoneVerifiedAt` already answers for.
     */
    phone: { type: String, default: undefined },
    passwordHash: { type: String, required: true },
    name: { type: String, default: '' },
    avatarUrl: { type: String, default: null },
    heightCm: { type: Number, default: null },
    weightKg: { type: Number, default: null },
    dateOfBirth: { type: String, default: null },
    gender: { type: String, enum: ['male', 'female', 'other', null], default: null },
    goal: { type: String, default: 'stay_active' },
    activityLevel: { type: String, default: 'moderate' },
    units: { type: String, enum: ['metric', 'imperial'], default: 'metric' },
    weeklyGoalWorkouts: { type: Number, default: 4 },
    streakDays: { type: Number, default: 0 },
    country: { type: String, default: 'IN' },
    timezone: { type: String, default: 'Asia/Kolkata' },
    phoneVerifiedAt: { type: Date, default: null },
    emailVerifiedAt: { type: Date, default: null },
    /**
     * Google's stable id for this account (the token's `sub`), where the
     * member has signed in with Google. Matched on in preference to the
     * email: an address can be changed, given up and reissued, and `sub`
     * cannot.
     */
    googleId: { type: String, default: undefined },
    /**
     * Apple's stable id for this account (the identity token's `sub`),
     * where the member has signed in with Apple (RULES O13). Matched on
     * before the email for the same reason as `googleId`, and more so:
     * an Apple member may have given us a private relay address that
     * matches nothing else.
     */
    appleId: { type: String, default: undefined },
    /**
     * Facebook's app-scoped id for this account (`/me`'s `id`), where the
     * member has signed in with Facebook (RULES O18). The *only* thing a
     * Facebook sign-in is matched on: Facebook does not say whether it has
     * proved the address it shares, so that address never finds an account.
     * Cleared when the account is purged — Meta wants what came from it
     * gone when the member asks.
     */
    facebookId: { type: String, default: undefined },
    /**
     * When Apple said it stopped forwarding mail to this account's private
     * relay address (RULES O17, `email-disabled`); cleared by
     * `email-enabled`. Only ever set while `email` is that relay address.
     */
    emailForwardingOffAt: { type: Date, default: null },
    profileCompletedAt: { type: Date, default: null },
    trust: { score: { type: Number, default: 60 }, tier: { type: String, default: 'normal' }, updatedAt: Date },
    flags: {
      frozen: { type: Boolean, default: false },
      legalHold: { type: Boolean, default: false },
      /** May use the app while maintenance is on (RULES DV14), with a strip that says so. Set from the panel's Maintenance page. */
      tester: { type: Boolean, default: false },
    },
    /**
     * A deletion the member asked for and can still call off (RULES P5).
     * `purgeAt` is when the daily job actually anonymises the row; both are
     * cleared when the deletion is cancelled.
     */
    deletion: {
      scheduledAt: { type: Date, default: null },
      purgeAt: { type: Date, default: null },
      reason: { type: String, default: null },
    },
    /** When the last data export was produced, for the cooldown between them. */
    lastExportAt: { type: Date, default: null },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'users' },
);
userSchema.index({ email: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });
// Sparse, because an account that arrived through Google has no phone at
// all: a plain unique index treats every one of them as the same missing
// value and refuses the second. A phone that *is* there is still unique.
userSchema.index({ phone: 1 }, { unique: true, sparse: true });
// `default: undefined` above and sparse here are one decision: a sparse
// index skips a *missing* field and happily indexes `null`, so a default
// of null would put every password account in this unique index under the
// same value and the second sign-up would collide.
userSchema.index({ googleId: 1 }, { unique: true, sparse: true });
userSchema.index({ appleId: 1 }, { unique: true, sparse: true });
userSchema.index({ facebookId: 1 }, { unique: true, sparse: true });
userSchema.index({ country: 1 });
userSchema.index({ 'trust.tier': 1 });
userSchema.index({ 'flags.tester': 1 }, { partialFilterExpression: { 'flags.tester': true } });
userSchema.index({ 'deletion.purgeAt': 1 }, { sparse: true });
export const UserModel = model('User', userSchema);
export type UserDoc = InstanceType<typeof UserModel>;

/** Why a refresh token was revoked (see `revokedReason`). */
export const REVOKED_REASONS = [
  'replaced',
  'reuse',
  'signed_out',
  'password_changed',
  'password_reset',
  'signed_out_elsewhere',
  'device_removed',
  'account_claimed',
  'account_deleted',
  'apple_revoked',
  'device_mismatch',
] as const;
export type RevokedReason = (typeof REVOKED_REASONS)[number];

const refreshTokenSchema = new Schema(
  {
    userId: { type: String, required: true },
    deviceId: { type: String, default: null },
    tokenHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    supersededBy: { type: String, default: null },
    /**
     * When `supersededBy` was last pointed somewhere — where the 30 s grace
     * is counted from (RULES Z1). Its own field rather than `updatedAt`,
     * which any later write to the row (a device binding) would move. Null
     * on rows from before it was recorded, which fall back to `updatedAt`.
     */
    supersededAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    /**
     * Why a row was taken out of use. Two of these change what presenting it
     * again means (RULES Z1). `replaced`: it was issued, never used, and
     * replaced because its predecessor came back — the answer carrying it
     * was lost — so whoever presents it later is a second holder of the
     * session. `reuse`: its session was ended because a token was presented
     * twice.
     *
     * Every other one simply refuses, and is kept so the phone that is
     * turned away later can be told apart in the sign-out log (D-146): a
     * password changed on another phone, the device removed from Account →
     * Devices, and so on. Null on rows revoked before reasons were kept.
     */
    revokedReason: { type: String, enum: [...REVOKED_REASONS, null], default: null },
    /**
     * How the session began — `password`, `otp`, `google`, `apple`, `facebook` — carried
     * across every rotation, so Apple withdrawing consent can end exactly
     * the sessions Apple was the way into (RULES O17). Null on rows from
     * before it was recorded.
     */
    method: { type: String, default: null },
    /**
     * When somebody last *proved* this session — a sign-in, or a code passed
     * inside it — carried across every rotation, so a refresh never makes a
     * session look freshly signed in (RULES O22). Null on rows from before
     * it was recorded.
     */
    authAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'refresh_tokens' },
);
refreshTokenSchema.index({ tokenHash: 1 }, { unique: true });
refreshTokenSchema.index({ userId: 1, deviceId: 1 });
refreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const RefreshTokenModel = model('RefreshToken', refreshTokenSchema);

/**
 * Why a phone stopped being signed in (D-146).
 *
 * The server's own reasons are recorded at the moment the phone is turned
 * away — the refresh it is refused, the sign-out it asked for — because that
 * is when the member actually sees the sign-in screen. The app's reasons are
 * the ones only the phone can see (its secure storage lost or could not read
 * the saved sign-in); it keeps them on disk and sends them once it is signed
 * in again. `app_data_cleared` is inferred by the server: a fresh install on
 * the same phone signing in while the old install's session was never ended.
 */
export const SERVER_SESSION_END_REASONS = [
  'signed_out',
  'apple_disconnected',
  'apple_revoked',
  'password_changed',
  'password_reset',
  'signed_out_elsewhere',
  'device_removed',
  'account_claimed',
  'account_deleted',
  'token_reuse',
  'device_mismatch',
  'expired',
  'session_not_found',
  'revoked',
  'too_many_devices',
  'app_data_cleared',
] as const;
export const APP_SESSION_END_REASONS = [
  'keychain_error',
  'tokens_missing',
  'tokens_unreadable',
  'signed_out_offline',
] as const;
export const SESSION_END_REASONS = [...SERVER_SESSION_END_REASONS, ...APP_SESSION_END_REASONS] as const;
export type SessionEndReason = (typeof SESSION_END_REASONS)[number];
export type AppSessionEndReason = (typeof APP_SESSION_END_REASONS)[number];

/** Six months: long enough to see a pattern across releases, short enough to stay small. */
const SESSION_END_TTL_SECONDS = 180 * 24 * 60 * 60;

const sessionEndSchema = new Schema(
  {
    _id: { type: String, required: true },
    /** Null only when nothing could say whose it was. */
    userId: { type: String, default: null },
    deviceId: { type: String, default: null },
    reason: { type: String, enum: SESSION_END_REASONS, required: true },
    /** Who saw it: the server, or the phone reporting it afterwards. */
    source: { type: String, enum: ['server', 'app'], required: true },
    /** A line of context: where the button was, the storage error, the limit. */
    detail: { type: String, default: null },
    /** How the session began (`password`, `google`, …), where the server knew. */
    method: { type: String, default: null },
    /** When somebody last proved the session (its sign-in), where known. */
    sessionSince: { type: Date, default: null },
    /**
     * When the server ended it, where that was earlier than the phone
     * finding out — a password changed on Monday, the phone turned away on
     * Wednesday.
     */
    endedAt: { type: Date, default: null },
    platform: { type: String, default: null },
    appVersion: { type: String, default: null },
    otaUpdate: { type: String, default: null },
    /** When the phone was signed out. */
    at: { type: Date, required: true },
    /** One row per event however often it is reported (a token, a report id). */
    key: { type: String },
  },
  { collection: 'session_ends', timestamps: false },
);
sessionEndSchema.index({ at: 1 }, { expireAfterSeconds: SESSION_END_TTL_SECONDS });
sessionEndSchema.index({ userId: 1, at: -1 });
sessionEndSchema.index({ reason: 1, at: -1 });
sessionEndSchema.index({ key: 1 }, { unique: true, partialFilterExpression: { key: { $type: 'string' } } });
export const SessionEndModel = model('SessionEnd', sessionEndSchema);

/**
 * One collection for every code the product sends (RULES O2): channel says
 * where it went, purpose says what passing it unlocks, and a code can only
 * ever complete its own challenge.
 */
export const OTP_PURPOSES = ['signup', 'verify_email', 'verify_phone', 'login', 'reset_password', 'change_phone', 'change_email', 'step_up'] as const;
export type OtpPurpose = (typeof OTP_PURPOSES)[number];

const otpChallengeSchema = new Schema(
  {
    _id: { type: String, required: true },
    userId: { type: String, default: null },
    channel: { type: String, enum: ['sms', 'email'], required: true },
    purpose: { type: String, enum: OTP_PURPOSES, required: true },
    target: { type: String, required: true },
    codeHash: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    resends: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
    resendAfter: { type: Date, required: true },
    consumedAt: { type: Date, default: null },
    payload: { type: Schema.Types.Mixed, default: null },
    /** Never delivered; exists so unknown identifiers get the same shape (RULES O9). */
    decoy: { type: Boolean, default: false },
    deviceId: String,
    ip: String,
  },
  { timestamps: true, collection: 'otp_challenges' },
);
otpChallengeSchema.index({ target: 1, purpose: 1, createdAt: -1 });
otpChallengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 3600 });
export const OtpChallengeModel = model('OtpChallenge', otpChallengeSchema);

const userSettingsSchema = new Schema(
  {
    _id: { type: String, required: true },
    units: { type: String, default: 'metric' },
    dailyStepGoal: { type: Number, default: 10000 },
    /** When the member last chose their step goal; null while it is the one every account starts on (D-55). */
    stepGoalSetAt: { type: Date, default: null },
    dailyWaterGoalMl: { type: Number, default: 2500 },
    restTimerSeconds: { type: Number, default: 90 },
    hapticsEnabled: { type: Boolean, default: true },
    workoutRemindersEnabled: { type: Boolean, default: true },
    keepAwakeDuringWorkout: { type: Boolean, default: true },
  },
  { timestamps: true, collection: 'user_settings' },
);
export const UserSettingsModel = model('UserSettings', userSettingsSchema);

const notificationPreferencesSchema = new Schema(
  {
    _id: { type: String, required: true },
    categories: {
      activity: { type: Boolean, default: true }, coins: { type: Boolean, default: true },
      challenges: { type: Boolean, default: true }, orders: { type: Boolean, default: true },
      offers: { type: Boolean, default: true }, announcements: { type: Boolean, default: true },
      referrals: { type: Boolean, default: true }, health: { type: Boolean, default: false },
      /** Automated check-ins, summaries and tips (RULES M9). */
      motivation: { type: Boolean, default: true },
    },
    quietHours: { enabled: { type: Boolean, default: true }, start: { type: String, default: '22:00' }, end: { type: String, default: '07:00' } },
    sms: { type: Boolean, default: true },
    email: { type: Boolean, default: false },
  },
  { timestamps: true, collection: 'notification_preferences' },
);
export const NotificationPreferencesModel = model('NotificationPreferences', notificationPreferencesSchema);

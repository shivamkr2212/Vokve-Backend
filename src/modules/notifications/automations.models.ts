import { Schema, model } from 'mongoose';

/**
 * An automation's settings as the operator left them (RULES M11): on or
 * off, the member's local hour and weekdays it runs on, its own knobs, and
 * the words it rotates through. One row per built-in key; a key with no
 * row runs on the code's defaults (`automations.catalog.ts`), so a fresh
 * database sends exactly what the catalogue says.
 */
const templateSchema = new Schema(
  {
    id: { type: String, required: true },
    slot: { type: String, default: 'default' },
    title: { type: String, required: true },
    message: { type: String, required: true },
    active: { type: Boolean, default: true },
  },
  { _id: false },
);

const automationSchema = new Schema(
  {
    _id: { type: String, required: true }, // the automation's key
    enabled: { type: Boolean, required: true },
    hour: { type: Number, default: null },
    weekdays: { type: [Number], default: undefined },
    params: { type: Schema.Types.Mixed, default: undefined },
    templates: { type: [templateSchema], default: undefined },
    updatedBy: { type: String, default: null },
  },
  { timestamps: true, collection: 'notification_automations', versionKey: false },
);
export const NotificationAutomationModel = model('NotificationAutomation', automationSchema);

/**
 * A message the operator scheduled (RULES M11): who it is for (the
 * broadcast's segment), what it says, and when — once on a day, every day,
 * or on chosen weekdays — always at the member's own local hour.
 */
const campaignSchema = new Schema(
  {
    _id: { type: String, required: true },
    name: { type: String, required: true },
    category: { type: String, enum: ['motivation', 'information', 'update', 'offer'], required: true },
    title: { type: String, required: true },
    message: { type: String, required: true },
    link: { type: String, default: null },
    segment: { type: Schema.Types.Mixed, default: {} },
    schedule: {
      kind: { type: String, enum: ['once', 'daily', 'weekly'], required: true },
      /** `YYYY-MM-DD`, for `once`: the member's own date. */
      date: { type: String, default: null },
      /** 0 = Monday … 6 = Sunday, for `weekly`. */
      weekdays: { type: [Number], default: undefined },
      hour: { type: Number, required: true },
    },
    /** The member's local dates it runs between, both ends included; null for open. */
    startsOn: { type: String, default: null },
    endsOn: { type: String, default: null },
    enabled: { type: Boolean, default: true },
    /**
     * How it reaches them (RULES M13). A row written before channels existed
     * has none stored and is push-only, which is what it always was.
     */
    channels: {
      push: { type: Boolean, default: true },
      email: { type: Boolean, default: false },
      banner: { type: Boolean, default: false },
    },
    /** The email's own subject and button; its words are `title` and `message`. */
    email: {
      subject: { type: String, default: null },
      ctaLabel: { type: String, default: null },
      ctaUrl: { type: String, default: null },
    },
    /** The in-app banner: which screen, its button, its look, and how long it stays. */
    banner: {
      placement: { type: String, enum: ['home', 'shop', 'nutrition'], default: 'home' },
      ctaLabel: { type: String, default: 'Open' },
      accent: { type: String, enum: ['brand', 'primary', 'success', 'gold'], default: 'brand' },
      emoji: { type: String, default: '\u{1F381}' },
      days: { type: Number, default: 7 },
    },
    /** A coupon the words can name as `{coupon}` (RULES R16); the coupon's own limits still decide. */
    couponCode: { type: String, default: null },
    /**
     * How often one member may get it. `every_run` is every date it is due
     * (a row from before this existed); `once` is once ever; `cooldown`
     * is again only after `days`.
     */
    frequency: {
      kind: { type: String, enum: ['every_run', 'once', 'cooldown'], default: 'every_run' },
      days: { type: Number, default: null },
    },
    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
    lastRunAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'notification_campaigns', versionKey: false },
);
campaignSchema.index({ enabled: 1 });
export const NotificationCampaignModel = model('NotificationCampaign', campaignSchema);

/**
 * One campaign reaching one member on one occasion (RULES M13): what each
 * channel did, and — for a banner — when it was seen, tapped and closed.
 *
 * Written only when at least one channel reached them, so a member the cap
 * held back is tried again on the next run rather than counted as done.
 * `key` is the occasion (`<campaign>:<member>:<date | once>`), unique, so a
 * tick that runs twice writes one row. The results page and a `once`
 * campaign's "already had it" both read here.
 */
const campaignDeliverySchema = new Schema(
  {
    _id: { type: String, required: true },
    key: { type: String, required: true },
    campaignId: { type: String, required: true },
    userId: { type: String, required: true },
    /** The member's own date it went out on. */
    day: { type: String, required: true },
    at: { type: Date, required: true },
    /** A test from the panel: kept out of every figure. */
    test: { type: Boolean, default: false },
    /** `notify()`'s outcome, or why there was none (`switched_off`, `capped`). Null when push is not a channel. */
    push: { type: String, default: null },
    pushed: { type: Boolean, default: false },
    /** `sent`, or why not: `not_configured`, `no_email`, `no_consent`, `capped`, `failed`. */
    email: { type: String, default: null },
    banner: {
      until: { type: Date, default: null },
      shownAt: { type: Date, default: null },
      tappedAt: { type: Date, default: null },
      dismissedAt: { type: Date, default: null },
    },
    coupon: { type: String, default: null },
  },
  { collection: 'campaign_deliveries', versionKey: false },
);
campaignDeliverySchema.index({ key: 1 }, { unique: true });
campaignDeliverySchema.index({ campaignId: 1, userId: 1, at: -1 });
campaignDeliverySchema.index({ campaignId: 1, at: -1 });
// The app's read: this member's live banners.
campaignDeliverySchema.index({ userId: 1, 'banner.until': -1 });
export const CampaignDeliveryModel = model('CampaignDelivery', campaignDeliverySchema);

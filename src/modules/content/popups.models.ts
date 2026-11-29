import { Schema, model } from 'mongoose';

/**
 * The app-open pop-ups (RULES M14): the banner a member sees in a window over
 * Home the moment the app opens — an offer, a new product, a sponsor's ad —
 * chosen and scheduled from the panel.
 *
 * Four collections, each answering one question:
 *
 *   - `app_popups` — what a pop-up is: its picture or words, where its tap
 *     goes, when it runs, who it is for, and how often one member may see it.
 *     Its running totals are kept on the row so the list and an ad's
 *     impression budget are one read, not an aggregate.
 *   - `popup_views` — one row per member per pop-up: how many times they saw
 *     it, when last, whether they tapped it or asked never to see it again.
 *     It is what the frequency rules are checked against.
 *   - `popup_days` — per pop-up per day counters, for the panel's chart.
 *   - `popup_members` — one row per member: when they last saw any pop-up
 *     (the gap between two) and which one they saw last (the rotation).
 *
 * `popup_tests` is the panel's "show it on this phone": a pop-up handed to
 * one member on their next app open past every rule, left out of the figures.
 */

const popupSchema = new Schema(
  {
    _id: { type: String, required: true },
    /** Only the team sees it. */
    name: { type: String, required: true },
    enabled: { type: Boolean, default: false },
    /** Higher shows first. Ties go to the newer pop-up. */
    priority: { type: Number, default: 0 },

    /** `image` — the picture is the ad; `card` — words, maybe a picture on top; `fullscreen` — the picture covers the screen. */
    layout: { type: String, default: 'image' },
    imageUrl: { type: String, default: null },
    /** The picture's shape, so the app can make room for it before it loads. */
    aspect: { type: String, default: '4:5' },
    title: { type: String, default: null },
    message: { type: String, default: null },
    ctaLabel: { type: String, default: null },
    dismissLabel: { type: String, default: null },
    accent: { type: String, default: 'brand' },
    emoji: { type: String, default: null },
    /** Set for a paid ad: the app marks it "Sponsored", with this name when there is one. */
    sponsor: {
      on: { type: Boolean, default: false },
      name: { type: String, default: null },
    },

    /** A tap link (RULES M10), `product:<id>`, or an https address opened in the browser. */
    link: { type: String, default: null },
    couponCode: { type: String, default: null },

    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
    /** 0 = Monday … 6 = Sunday, on the member's clock. Empty is every day. */
    weekdays: { type: [Number], default: [] },
    /** Local hours it may show, `from` inclusive, `to` exclusive; may wrap past midnight. */
    hours: {
      from: { type: Number, default: null },
      to: { type: Number, default: null },
    },

    audience: { type: Schema.Types.Mixed, default: {} },
    frequency: { type: Schema.Types.Mixed, default: {} },
    display: { type: Schema.Types.Mixed, default: {} },
    /** Stops by itself once this many impressions are counted — a sold ad's budget. */
    maxImpressions: { type: Number, default: null },

    counters: {
      views: { type: Number, default: 0 },
      members: { type: Number, default: 0 },
      taps: { type: Number, default: 0 },
      closes: { type: Number, default: 0 },
      never: { type: Number, default: 0 },
    },
    createdBy: { type: String, default: null },
    updatedBy: { type: String, default: null },
  },
  { timestamps: true, collection: 'app_popups', versionKey: false },
);
popupSchema.index({ enabled: 1, priority: -1, createdAt: -1 });
popupSchema.index({ imageUrl: 1 }, { sparse: true });
export const PopupModel = model('Popup', popupSchema);

const popupViewSchema = new Schema(
  {
    /** `<popupId>:<userId>`. */
    _id: { type: String, required: true },
    popupId: { type: String, required: true },
    userId: { type: String, required: true },
    views: { type: Number, default: 0 },
    firstShownAt: { type: Date, default: null },
    lastShownAt: { type: Date, default: null },
    /** The member's own date of the last view — what "once a day" is counted on. */
    lastShownDay: { type: String, default: null },
    taps: { type: Number, default: 0 },
    firstTappedAt: { type: Date, default: null },
    closes: { type: Number, default: 0 },
    neverAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'popup_views', versionKey: false },
);
popupViewSchema.index({ userId: 1 });
popupViewSchema.index({ popupId: 1, lastShownAt: -1 });
export const PopupViewModel = model('PopupView', popupViewSchema);

const popupDaySchema = new Schema(
  {
    /** `<popupId>:<YYYY-MM-DD>` on the app's own zone (⚙ `locale.timezone`). */
    _id: { type: String, required: true },
    popupId: { type: String, required: true },
    day: { type: String, required: true },
    views: { type: Number, default: 0 },
    /** Members who saw it for the first time that day. */
    members: { type: Number, default: 0 },
    taps: { type: Number, default: 0 },
    closes: { type: Number, default: 0 },
    never: { type: Number, default: 0 },
  },
  { collection: 'popup_days', versionKey: false },
);
popupDaySchema.index({ popupId: 1, day: 1 });
export const PopupDayModel = model('PopupDay', popupDaySchema);

const popupMemberSchema = new Schema(
  {
    /** The member's id. */
    _id: { type: String, required: true },
    lastShownAt: { type: Date, default: null },
    /** The pop-up they saw last — `rotate` shows the next one after it. */
    lastPopupId: { type: String, default: null },
  },
  { collection: 'popup_members', versionKey: false },
);
export const PopupMemberModel = model('PopupMember', popupMemberSchema);

const popupTestSchema = new Schema(
  {
    /** `<popupId>:<userId>`. */
    _id: { type: String, required: true },
    popupId: { type: String, required: true },
    userId: { type: String, required: true },
    until: { type: Date, required: true },
    shownAt: { type: Date, default: null },
    by: { type: String, default: null },
  },
  { collection: 'popup_tests', versionKey: false },
);
popupTestSchema.index({ userId: 1, until: 1 });
popupTestSchema.index({ until: 1 }, { expireAfterSeconds: 0 });
export const PopupTestModel = model('PopupTest', popupTestSchema);

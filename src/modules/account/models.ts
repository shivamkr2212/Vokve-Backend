import { Schema, model } from 'mongoose';
import { supportCategorySchema, supportTicketStatusSchema } from '../../contracts/index.js';

/**
 * A member's choices about their own data (RULES P7). One document per user,
 * created on first read: a missing row means "nothing changed from the
 * defaults", which is what a new account wants anyway.
 */
const privacySchema = new Schema(
  {
    _id: { type: String, required: true }, // userId
    analytics: { type: Boolean, default: true },
    personalisedOffers: { type: Boolean, default: true },
    shareNameWithReferrer: { type: Boolean, default: true },
  },
  { timestamps: true, collection: 'account_privacy' },
);
export const AccountPrivacyModel = model('AccountPrivacy', privacySchema);

/**
 * Uploaded images, bytes and all (RULES P10).
 *
 * In the database rather than an object store: an avatar is tens of
 * kilobytes, there are at most one per member, and a deployment that needs
 * a second piece of infrastructure before a profile photo works is a
 * deployment that ships without profile photos. The id is a uuid, so the
 * URL is unguessable and can be served without a session — which is what
 * lets an avatar appear beside a review the reader did not write.
 */
const mediaSchema = new Schema(
  {
    _id: { type: String, required: true },
    userId: { type: String, required: true },
    /** `review` is a photo with a product review (D-130). */
    kind: { type: String, enum: ['avatar', 'review'], required: true },
    /** What it belongs to: the item a review photo is of. */
    ref: { type: String, default: null },
    contentType: { type: String, required: true },
    bytes: { type: Number, required: true },
    data: { type: Buffer, required: true },
  },
  { timestamps: true, collection: 'media' },
);
mediaSchema.index({ userId: 1, kind: 1, ref: 1 });
export const MediaModel = model('Media', mediaSchema);

/**
 * The help centre's articles. A collection rather than a constant so support
 * can answer a wave of the same question by writing one row, without waiting
 * for an app release — which is the whole point of a help centre.
 */
const faqSchema = new Schema(
  {
    _id: { type: String, required: true },
    category: { type: String, enum: supportCategorySchema.options, required: true },
    question: { type: String, required: true },
    answer: { type: String, required: true },
    /** Extra words the search should match — what users call it, not what we do. */
    tags: { type: [String], default: [] },
    sort: { type: Number, default: 0 },
    active: { type: Boolean, default: true },
    /**
     * Whether the public website shows it too (RULES P22) — its FAQ page and
     * the home page's questions. Off keeps an answer in the app only (one
     * that talks about a screen, or about a member's own account). The app's
     * help centre ignores it; `active` is the switch for both.
     */
    website: { type: Boolean, default: true },
  },
  { timestamps: true, collection: 'support_faqs' },
);
faqSchema.index({ active: 1, category: 1, sort: 1 });
export const SupportFaqModel = model('SupportFaq', faqSchema);

/**
 * The app guide, one chapter per row, each carrying its own steps. A
 * collection for the same reason the FAQs are one: the guide goes stale the
 * day a screen changes, and support should be able to correct it then
 * rather than at the next release.
 */
const guideSectionSchema = new Schema(
  {
    _id: { type: String, required: true },
    title: { type: String, required: true },
    summary: { type: String, default: '' },
    /** Names the app can draw — validated against the contract on read. */
    icon: { type: String, default: 'guide' },
    tint: { type: String, default: 'primary' },
    steps: [{ _id: false, title: { type: String, required: true }, body: { type: String, required: true } }],
    sort: { type: Number, default: 0 },
    active: { type: Boolean, default: true },
  },
  { timestamps: true, collection: 'support_guide_sections' },
);
guideSectionSchema.index({ active: 1, sort: 1 });
export const SupportGuideSectionModel = model('SupportGuideSection', guideSectionSchema);

/**
 * One conversation with support. The thread lives on the ticket rather than
 * in its own collection: a ticket is read whole, has a handful of messages,
 * and never needs to be queried across users by message.
 */
const ticketSchema = new Schema(
  {
    _id: { type: String, required: true },
    userId: { type: String, required: true },
    /** Short and quotable — what a member reads out on a call. */
    reference: { type: String, required: true },
    subject: { type: String, required: true },
    category: { type: String, enum: supportCategorySchema.options, required: true },
    status: { type: String, enum: supportTicketStatusSchema.options, default: 'open' },
    messages: [{
      _id: false,
      id: { type: String, required: true },
      from: { type: String, enum: ['user', 'support'], required: true },
      body: { type: String, required: true },
      createdAt: { type: Date, default: Date.now },
    }],
    /** What the phone was running when it was opened — the first thing support asks. */
    context: {
      appVersion: String,
      platform: String,
      osVersion: String,
      deviceId: String,
    },
    /**
     * A member's name, photo or question reported from the app (D-144):
     * what it is about, so a second report of the same thing while this one
     * is open adds nothing. Never shown back to the reporter.
     */
    report: {
      type: new Schema({
        kind: { type: String, enum: ['question', 'member'], required: true },
        ref: { type: String, required: true },
        memberId: { type: String, default: null },
      }, { _id: false }),
      default: undefined,
    },
  },
  { timestamps: true, collection: 'support_tickets' },
);
ticketSchema.index({ userId: 1, createdAt: -1 });
ticketSchema.index({ reference: 1 }, { unique: true });
ticketSchema.index({ status: 1, createdAt: -1 });
ticketSchema.index({ userId: 1, 'report.kind': 1, 'report.ref': 1 }, { partialFilterExpression: { report: { $exists: true } } });
export const SupportTicketModel = model('SupportTicket', ticketSchema);

/**
 * One member blocking another (D-144, RULES R29). The blocker stops seeing
 * the other's reviews, review photos and questions, and the other's name and
 * photo on leaderboards and challenges. Nobody is told; nothing the blocked
 * member does changes.
 */
const memberBlockSchema = new Schema(
  {
    _id: { type: String, required: true },
    userId: { type: String, required: true },
    blockedUserId: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'member_blocks' },
);
memberBlockSchema.index({ userId: 1, blockedUserId: 1 }, { unique: true });
memberBlockSchema.index({ blockedUserId: 1 });
export const MemberBlockModel = model('MemberBlock', memberBlockSchema);

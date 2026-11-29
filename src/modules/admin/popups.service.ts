import { z } from 'zod';
import { assertConfigValid, deepMerge, getConfig, invalidateConfig } from '../../config/remote.js';
import { addDays, localDayOf, localHourOf, localWeekdayOf } from '../../lib/dates.js';
import { Errors } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { isStorageConfigured } from '../../lib/storage.js';
import { CouponModel, OrderModel } from '../commerce/models.js';
import {
  PopupDayModel,
  PopupMemberModel,
  PopupModel,
  PopupTestModel,
  PopupViewModel,
} from '../content/popups.models.js';
import { forgetPopupBehaviour, memberFacts, popupChecks } from '../content/popups.service.js';
import {
  POPUP_ACCENTS,
  POPUP_ASPECTS,
  POPUP_FREQUENCIES,
  POPUP_LAYOUTS,
  POPUP_MODES,
  POPUP_VARIABLES,
  hourInWindow,
  isWebLink,
  popupAudienceSchema,
  popupDisplaySchema,
  popupFrequencySchema,
  popupLinkSchema,
  popupState,
  resolvePopup,
  type PopupRow,
  type ResolvedPopup,
} from '../content/popups.shared.js';
import { DeviceModel } from '../devices/models.js';
import { UserModel } from '../identity/models.js';
import { AREAS, AREA_KEYS } from '../notifications/audience.js';
import { LINKS, variablesIn } from '../notifications/automations.catalog.js';
import { AppConfigModel, AuditLogModel, MediaAssetModel } from '../platform/models.js';
import { phoneCandidates } from './maintenance.service.js';

/**
 * The panel's App-open pop-ups page (RULES M14): the switch over all of
 * them, each pop-up's picture, words, schedule, audience and frequency, the
 * order they show in, what each did, a test on one phone, and "would this
 * member see it now — and if not, why not?".
 *
 * Every write lands on the audit log with the operator's name. A pop-up
 * that cannot be drawn — a picture layout with no picture, a card with no
 * words, a coupon that does not exist — is refused rather than saved.
 */

const DAY_MS = 86_400_000;
const TEST_MINUTES = 60;

const iso = (at: Date | null | undefined): string | null => (at ? at.toISOString() : null);

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform(value => (value ? value : null));

export const popupBody = z
  .object({
    name: z.string().trim().min(2).max(80),
    enabled: z.boolean().default(false),
    priority: z.coerce.number().int().min(-1000).max(1000).default(0),
    layout: z.enum(POPUP_LAYOUTS),
    /** From the media library — any https picture works, the library is where they are kept. */
    imageUrl: z
      .string()
      .trim()
      .max(600)
      .nullable()
      .optional()
      .transform(value => (value ? value : null))
      .refine(value => value === null || isWebLink(value), 'A picture is an https:// address — pick one from the library.'),
    aspect: z.enum(POPUP_ASPECTS).default('4:5'),
    title: optionalText(80),
    message: optionalText(300),
    ctaLabel: optionalText(28),
    dismissLabel: optionalText(28),
    accent: z.enum(POPUP_ACCENTS).default('brand'),
    emoji: optionalText(8),
    sponsor: z
      .object({ on: z.boolean().default(false), name: optionalText(40) })
      .strict()
      .prefault({}),
    link: popupLinkSchema.nullable().optional().transform(value => value || null),
    couponCode: z
      .string()
      .trim()
      .max(40)
      .nullable()
      .optional()
      .transform(value => (value ? value.toUpperCase() : null)),
    startsAt: z.coerce.date().nullable().optional().transform(value => value ?? null),
    endsAt: z.coerce.date().nullable().optional().transform(value => value ?? null),
    weekdays: z.array(z.coerce.number().int().min(0).max(6)).max(7).default([]),
    hours: z
      .object({ from: z.coerce.number().int().min(0).max(23), to: z.coerce.number().int().min(0).max(24) })
      .strict()
      .nullable()
      .optional()
      .transform(value => (value && value.from !== value.to % 24 ? value : null)),
    audience: popupAudienceSchema.prefault({}),
    frequency: popupFrequencySchema.prefault({}),
    display: popupDisplaySchema.prefault({}),
    maxImpressions: z.coerce.number().int().min(1).max(100_000_000).nullable().optional().transform(value => value ?? null),
    note: z.string().trim().max(300).optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (body.layout !== 'card' && !body.imageUrl) {
      ctx.addIssue({ code: 'custom', path: ['imageUrl'], message: 'A picture pop-up needs its picture.' });
    }
    if (body.layout === 'card' && !body.title) {
      ctx.addIssue({ code: 'custom', path: ['title'], message: 'A card needs a title.' });
    }
    if (body.startsAt && body.endsAt && body.endsAt <= body.startsAt) {
      ctx.addIssue({ code: 'custom', path: ['endsAt'], message: 'It has to end after it starts.' });
    }
    if (body.frequency.kind === 'cooldown' && !body.frequency.hours) {
      ctx.addIssue({ code: 'custom', path: ['frequency', 'hours'], message: 'Say how many hours between two showings.' });
    }
    if (body.audience.minVersion && body.audience.maxVersion) {
      const [a, b] = [body.audience.minVersion, body.audience.maxVersion].map(v => v.split('.').map(Number));
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const d = (a[i] ?? 0) - (b[i] ?? 0);
        if (d > 0) ctx.addIssue({ code: 'custom', path: ['audience', 'maxVersion'], message: 'The highest build is below the lowest.' });
        if (d !== 0) break;
      }
    }
    for (const [field, text] of [['title', body.title], ['message', body.message]] as const) {
      const unknown = variablesIn(text ?? '').filter(name => !(POPUP_VARIABLES as readonly string[]).includes(name));
      if (unknown.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `{${unknown[0]}} is not something a pop-up can fill. It can use ${POPUP_VARIABLES.map(n => `{${n}}`).join(', ')}.`,
        });
      }
    }
  });
export type PopupBody = z.infer<typeof popupBody>;

export const popupSettingsBody = z
  .object({
    enabled: z.boolean().optional(),
    mode: z.enum(POPUP_MODES).optional(),
    maxPerOpen: z.coerce.number().int().min(1).max(5).optional(),
    autoAdvanceSeconds: z.coerce.number().int().min(0).max(30).optional(),
    minMinutesBetween: z.coerce.number().int().min(0).max(7 * 24 * 60).optional(),
    resumeAfterMinutes: z.coerce.number().int().min(0).max(24 * 60).optional(),
    newMemberQuietHours: z.coerce.number().int().min(0).max(24 * 30).optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

export const popupSwitchBody = z.object({ enabled: z.boolean(), note: z.string().trim().max(300).optional() }).strict();
export const popupOrderBody = z.object({ ids: z.array(z.string().trim().min(1).max(80)).min(1).max(200) }).strict();
export const popupTestBody = z.object({ identifier: z.string().trim().min(3).max(120) }).strict();
export const popupExplainQuery = z.object({ identifier: z.string().trim().min(3).max(120) });
export const popupResultsQuery = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) });

/** What the panel shows for one pop-up. */
function popupView(row: PopupRow, now = new Date()) {
  const popup = resolvePopup(row);
  return {
    ...popup,
    startsAt: iso(popup.startsAt),
    endsAt: iso(popup.endsAt),
    state: popupState(popup, now),
    ctr: popup.counters.views > 0 ? popup.counters.taps / popup.counters.views : null,
    createdBy: row.createdBy ?? null,
    updatedBy: row.updatedBy ?? null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}
export type PopupView = ReturnType<typeof popupView>;

async function builderOptions() {
  const now = new Date();
  const coupons = await CouponModel.find({ active: true }, { title: 1, endsAt: 1 }).sort({ createdAt: -1 }).limit(100).lean();
  return {
    layouts: [...POPUP_LAYOUTS],
    aspects: [...POPUP_ASPECTS],
    accents: [...POPUP_ACCENTS],
    frequencies: [...POPUP_FREQUENCIES],
    modes: [...POPUP_MODES],
    links: [...LINKS],
    variables: [...POPUP_VARIABLES],
    areas: AREA_KEYS.map(key => ({ key, label: AREAS[key].label })),
    coupons: coupons
      .filter(coupon => !coupon.endsAt || coupon.endsAt > now)
      .map(coupon => ({ code: String(coupon._id), title: coupon.title })),
    storageConfigured: isStorageConfigured(),
  };
}

/**
 * What a member with no history and the widest audience would be shown on
 * the app's own clock right now: the live pop-ups in their order, and how
 * many of them one open holds. The first question anybody asks of this page.
 */
function lineUp(popups: ResolvedPopup[], settings: Awaited<ReturnType<typeof getConfig>>['popups'], zone: string, now: Date) {
  const hour = localHourOf(now, zone);
  const weekday = localWeekdayOf(now, zone);
  const live = popups.filter(
    popup =>
      popupState(popup, now) === 'live' &&
      (popup.weekdays.length === 0 || popup.weekdays.includes(weekday)) &&
      hourInWindow(hour, popup.hours),
  );
  const first = live[0];
  const opens =
    !settings.enabled || !first
      ? []
      : first.layout === 'fullscreen' || settings.mode !== 'carousel'
        ? [first]
        : live.filter(popup => popup.layout !== 'fullscreen').slice(0, settings.maxPerOpen);
  return { live: live.map(popup => popup.id), firstOpen: opens.map(popup => popup.id) };
}

/** Every pop-up, in the order they show, with the switch over them and what the builder offers. */
export async function listPopups(now = new Date()) {
  const [config, rows, options] = await Promise.all([
    getConfig(),
    PopupModel.find().sort({ priority: -1, createdAt: -1 }).limit(500).lean(),
    builderOptions(),
  ]);
  const popups = (rows as unknown as PopupRow[]).map(row => popupView(row, now));
  const since = localDayOf(new Date(now.getTime() - 6 * DAY_MS), config.locale.timezone);
  const week = await PopupDayModel.aggregate<{ _id: string; views: number; taps: number }>([
    { $match: { day: { $gte: since } } },
    { $group: { _id: '$popupId', views: { $sum: '$views' }, taps: { $sum: '$taps' } } },
  ]);
  const weekOf = new Map(week.map(row => [row._id, row]));
  const totals = week.reduce((sum, row) => ({ views: sum.views + row.views, taps: sum.taps + row.taps }), { views: 0, taps: 0 });

  return {
    settings: config.popups,
    timezone: config.locale.timezone,
    lineUp: lineUp((rows as unknown as PopupRow[]).map(resolvePopup), config.popups, config.locale.timezone, now),
    last7Days: totals,
    popups: popups.map(popup => ({
      ...popup,
      last7Days: { views: weekOf.get(popup.id)?.views ?? 0, taps: weekOf.get(popup.id)?.taps ?? 0 },
    })),
    options,
  };
}

/** One pop-up and what it did over the last `days`. */
export async function getPopup(id: string, days: number, now = new Date()) {
  const [config, row, options] = await Promise.all([getConfig(), PopupModel.findById(id).lean(), builderOptions()]);
  if (!row) throw Errors.notFound('That pop-up');
  const popup = popupView(row as unknown as PopupRow, now);
  const zone = config.locale.timezone;
  const today = localDayOf(now, zone);
  const from = addDays(today, -(days - 1));

  const [dayRows, recent, tappers] = await Promise.all([
    PopupDayModel.find({ popupId: id, day: { $gte: from, $lte: today } }).sort({ day: 1 }).lean(),
    PopupViewModel.find({ popupId: id }).sort({ lastShownAt: -1 }).limit(25).lean(),
    PopupViewModel.find(
      { popupId: id, firstTappedAt: { $gte: new Date(now.getTime() - days * DAY_MS) } },
      { userId: 1, firstTappedAt: 1 },
    )
      .limit(5000)
      .lean(),
  ]);

  const byDayMap = new Map(dayRows.map(row => [row.day, row]));
  const byDay: { date: string; views: number; taps: number }[] = [];
  for (let day = from; day <= today; day = addDays(day, 1)) {
    const found = byDayMap.get(day);
    byDay.push({ date: day, views: found?.views ?? 0, taps: found?.taps ?? 0 });
  }
  const window = dayRows.reduce(
    (sum, row) => ({
      views: sum.views + (row.views ?? 0),
      members: sum.members + (row.members ?? 0),
      taps: sum.taps + (row.taps ?? 0),
      closes: sum.closes + (row.closes ?? 0),
      never: sum.never + (row.never ?? 0),
    }),
    { views: 0, members: 0, taps: 0, closes: 0, never: 0 },
  );

  // What a tap led to: an order inside a week of the member's first tap, and
  // the pop-up's coupon on any order a member who saw it placed since.
  const tappedAt = new Map(tappers.map(row => [row.userId, row.firstTappedAt!]));
  let orderedWithin7Days = 0;
  if (tappedAt.size > 0) {
    const orders = await OrderModel.find(
      { userId: { $in: [...tappedAt.keys()] }, placedAt: { $gte: new Date(now.getTime() - (days + 7) * DAY_MS) } },
      { userId: 1, placedAt: 1 },
    ).lean();
    const ordered = new Set<string>();
    for (const order of orders) {
      const at = tappedAt.get(order.userId as string);
      if (at && order.placedAt && order.placedAt >= at && order.placedAt.getTime() - at.getTime() <= 7 * DAY_MS) {
        ordered.add(order.userId as string);
      }
    }
    orderedWithin7Days = ordered.size;
  }
  let usedCoupon = 0;
  if (popup.couponCode) {
    const viewers = await PopupViewModel.distinct('userId', { popupId: id });
    if (viewers.length > 0) {
      usedCoupon = (
        await OrderModel.distinct('userId', {
          userId: { $in: viewers },
          'coupon.code': popup.couponCode,
          placedAt: { $gte: popup.createdAt ? new Date(popup.createdAt) : new Date(0) },
        })
      ).length;
    }
  }

  const people = await UserModel.find({ _id: { $in: recent.map(row => row.userId) } }, { name: 1, email: 1 }).lean();
  const names = new Map(people.map(user => [String(user._id), user]));

  return {
    popup,
    settings: config.popups,
    timezone: zone,
    options,
    results: {
      days,
      window,
      ctr: window.views > 0 ? window.taps / window.views : null,
      byDay,
      after: { tapped: tappedAt.size, orderedWithin7Days, usedCoupon },
      recent: recent.map(row => ({
        member: {
          id: row.userId,
          name: names.get(row.userId)?.name ?? '',
          email: names.get(row.userId)?.email ?? null,
        },
        views: row.views ?? 0,
        lastShownAt: iso(row.lastShownAt),
        taps: row.taps ?? 0,
        neverAt: iso(row.neverAt),
      })),
    },
  };
}

async function assertCoupon(code: string | null) {
  if (code && !(await CouponModel.exists({ _id: code }))) {
    throw Errors.validation({ couponCode: `There is no coupon ${code}.` });
  }
}

/** A picture from the library is moved onto its `promo` shelf, so the library says what it is for. */
async function fileThePicture(url: string | null) {
  if (url) await MediaAssetModel.updateOne({ url, kind: { $ne: 'promo' } }, { $set: { kind: 'promo' } }).catch(() => undefined);
}

function fieldsOf(body: PopupBody) {
  const { note: _note, ...fields } = body;
  return fields;
}

export async function createPopup(actor: string, body: PopupBody) {
  await assertCoupon(body.couponCode);
  const id = newId('pop');
  const fields = fieldsOf(body);
  await PopupModel.create({ _id: id, ...fields, createdBy: actor, updatedBy: actor });
  await fileThePicture(body.imageUrl);
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'popups.created',
    subjectType: 'popup',
    subjectId: id,
    before: null,
    after: { ...fields, note: body.note ?? null },
  });
  forgetPopupBehaviour();
  return popupView((await PopupModel.findById(id).lean()) as unknown as PopupRow);
}

export async function updatePopup(actor: string, id: string, body: PopupBody) {
  const before = await PopupModel.findById(id).lean();
  if (!before) throw Errors.notFound('That pop-up');
  await assertCoupon(body.couponCode);
  const fields = fieldsOf(body);
  await PopupModel.updateOne({ _id: id }, { $set: { ...fields, updatedBy: actor } });
  await fileThePicture(body.imageUrl);
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'popups.updated',
    subjectType: 'popup',
    subjectId: id,
    before: { ...before, counters: undefined },
    after: { ...fields, note: body.note ?? null },
  });
  forgetPopupBehaviour();
  return popupView((await PopupModel.findById(id).lean()) as unknown as PopupRow);
}

/** On or off without retyping it. Off takes it out of the very next app open. */
export async function switchPopup(actor: string, id: string, enabled: boolean, note?: string) {
  const before = await PopupModel.findById(id).select('enabled').lean();
  if (!before) throw Errors.notFound('That pop-up');
  await PopupModel.updateOne({ _id: id }, { $set: { enabled, updatedBy: actor } });
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: enabled ? 'popups.switched_on' : 'popups.switched_off',
    subjectType: 'popup',
    subjectId: id,
    before: { enabled: before.enabled ?? false },
    after: { enabled, note: note ?? null },
  });
  return popupView((await PopupModel.findById(id).lean()) as unknown as PopupRow);
}

/**
 * The order they show in, top first, written as priorities 10 apart — so a
 * later "put this one first" from the editor still has room between two.
 * Pop-ups the list leaves out keep their priority.
 */
export async function orderPopups(actor: string, ids: string[]) {
  const unique = [...new Set(ids)];
  const found = await PopupModel.find({ _id: { $in: unique } }).select('priority').lean();
  if (found.length !== unique.length) throw Errors.validation({ ids: 'One of those pop-ups no longer exists — reload the page.' });
  const top = unique.length * 10;
  await PopupModel.bulkWrite(
    unique.map((id, index) => ({ updateOne: { filter: { _id: id }, update: { $set: { priority: top - index * 10, updatedBy: actor } } } })),
  );
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'popups.reordered',
    subjectType: 'popup',
    subjectId: 'order',
    before: Object.fromEntries(found.map(row => [String(row._id), row.priority ?? 0])),
    after: Object.fromEntries(unique.map((id, index) => [id, top - index * 10])),
  });
  return listPopups();
}

/** A copy, switched off, with no figures — the usual start of next month's version. */
export async function duplicatePopup(actor: string, id: string) {
  const row = await PopupModel.findById(id).lean();
  if (!row) throw Errors.notFound('That pop-up');
  const copyId = newId('pop');
  const { _id, counters: _counters, createdAt: _c, updatedAt: _u, ...fields } = row as unknown as PopupRow & Record<string, unknown>;
  await PopupModel.create({
    ...fields,
    _id: copyId,
    name: `${String(row.name).slice(0, 72)} (copy)`,
    enabled: false,
    createdBy: actor,
    updatedBy: actor,
  });
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'popups.duplicated',
    subjectType: 'popup',
    subjectId: copyId,
    before: { from: _id },
    after: { name: `${row.name} (copy)` },
  });
  return popupView((await PopupModel.findById(copyId).lean()) as unknown as PopupRow);
}

/** Deletes it and its figures. Switching it off is the way to stop one and keep what it did. */
export async function deletePopup(actor: string, id: string, note?: string) {
  const before = await PopupModel.findById(id).lean();
  if (!before) throw Errors.notFound('That pop-up');
  await Promise.all([
    PopupModel.deleteOne({ _id: id }),
    PopupViewModel.deleteMany({ popupId: id }),
    PopupDayModel.deleteMany({ popupId: id }),
    PopupTestModel.deleteMany({ popupId: id }),
    PopupMemberModel.updateMany({ lastPopupId: id }, { $set: { lastPopupId: null } }),
  ]);
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'popups.deleted',
    subjectType: 'popup',
    subjectId: id,
    before: { name: before.name, layout: before.layout, imageUrl: before.imageUrl, counters: before.counters },
    after: { deleted: true, note: note ?? null },
  });
  return { deleted: true as const, id };
}

/** The rules over every pop-up: the switch, the mode, the gap between two. */
export async function updatePopupSettings(actor: string, body: z.infer<typeof popupSettingsBody>) {
  const { note, ...patch } = body;
  if (Object.keys(patch).length === 0) throw Errors.validation({ settings: 'Nothing to change.' });
  const current = await getConfig();
  const merged = deepMerge(current, { popups: patch });
  try {
    assertConfigValid(merged);
  } catch (error) {
    throw Errors.validation({ config: error instanceof Error ? error.message : 'That would not be accepted.' });
  }
  await AppConfigModel.updateOne(
    { _id: 'popups' },
    { $set: { ...Object.fromEntries(Object.entries(patch).map(([key, value]) => [`value.${key}`, value])), updatedBy: actor } },
    { upsert: true },
  );
  invalidateConfig();
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'popups.settings',
    subjectType: 'app_config',
    subjectId: 'popups',
    before: current.popups,
    after: { ...merged.popups, note: note ?? null },
  });
  return (await getConfig()).popups;
}

/** A member by email, phone or id, as the maintenance testers are found. */
async function findMember(identifier: string) {
  const value = identifier.trim();
  const user = value.includes('@')
    ? await UserModel.findOne({ email: value, deletedAt: null }, { name: 1, email: 1 }).collation({ locale: 'en', strength: 2 }).lean()
    : await UserModel.findOne({ $or: [{ _id: value }, { phone: { $in: phoneCandidates(value) } }], deletedAt: null }, { name: 1, email: 1 }).lean();
  if (!user) throw Errors.notFound('A member with that email, phone or id');
  return { id: String(user._id), name: user.name ?? '', email: user.email ?? null };
}

/**
 * Hands the pop-up to one member's next app open for the next hour, past
 * every rule — switched off, scheduled for next week, aimed at somebody
 * else — and keeps what they do with it out of the figures.
 */
export async function testPopup(actor: string, id: string, identifier: string, now = new Date()) {
  const popup = await PopupModel.exists({ _id: id });
  if (!popup) throw Errors.notFound('That pop-up');
  const member = await findMember(identifier);
  const until = new Date(now.getTime() + TEST_MINUTES * 60_000);
  await PopupTestModel.updateOne(
    { _id: `${id}:${member.id}` },
    { $set: { popupId: id, userId: member.id, until, shownAt: null, by: actor } },
    { upsert: true },
  );
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'popups.test',
    subjectType: 'popup',
    subjectId: id,
    before: null,
    after: { userId: member.id, until },
  });
  return { member, until: until.toISOString() };
}

/**
 * Would this member see the pop-up if they opened the app now — and if not,
 * which rule stops it? Every rule is asked, on their own clock and their
 * latest phone, along with the rules over all pop-ups.
 */
export async function explainPopup(id: string, identifier: string, now = new Date()) {
  const row = await PopupModel.findById(id).lean();
  if (!row) throw Errors.notFound('That pop-up');
  const config = await getConfig();
  const member = await findMember(identifier);
  const device = await DeviceModel.findOne({ userId: member.id, revokedAt: null }, { platform: 1, app: 1 }).sort({ lastSeenAt: -1 }).lean();
  const facts = await memberFacts(
    member.id,
    config,
    { platform: (device?.platform as 'ios' | 'android' | undefined) ?? null, appVersion: (device?.app as { version?: string } | undefined)?.version ?? null },
    now,
  );
  if (!facts) throw Errors.notFound('A member with that email, phone or id');
  const [view, state, test] = await Promise.all([
    PopupViewModel.findById(`${id}:${member.id}`).lean(),
    PopupMemberModel.findById(member.id).lean(),
    PopupTestModel.findOne({ _id: `${id}:${member.id}`, until: { $gt: now }, shownAt: null }).lean(),
  ]);
  const popup = resolvePopup(row as unknown as PopupRow);
  const checks = await popupChecks(
    popup,
    facts,
    view
      ? { views: view.views ?? 0, lastShownAt: view.lastShownAt ?? null, lastShownDay: view.lastShownDay ?? null, taps: view.taps ?? 0, neverAt: view.neverAt ?? null }
      : null,
    { now },
  );
  const settings = config.popups;
  const gapLeft =
    settings.minMinutesBetween > 0 && state?.lastShownAt
      ? settings.minMinutesBetween - (now.getTime() - state.lastShownAt.getTime()) / 60_000
      : 0;
  const joinedHours = facts.joinedAt ? (now.getTime() - facts.joinedAt.getTime()) / 3_600_000 : Number.POSITIVE_INFINITY;
  const overall = [
    { key: 'switch', label: 'Pop-ups switched on', ok: settings.enabled, detail: settings.enabled ? 'On' : 'Off for everyone on this page' },
    {
      key: 'quiet',
      label: 'Past a new member’s quiet hours',
      ok: settings.newMemberQuietHours === 0 || joinedHours >= settings.newMemberQuietHours,
      detail: settings.newMemberQuietHours === 0 ? 'None set' : `${settings.newMemberQuietHours} hours; they joined ${Math.floor(joinedHours)} hours ago`,
    },
    {
      key: 'gap',
      label: 'Long enough since their last pop-up',
      ok: gapLeft <= 0,
      detail: gapLeft > 0 ? `${Math.ceil(gapLeft)} more minutes` : state?.lastShownAt ? `Last one ${state.lastShownAt.toISOString()}` : 'Never seen one',
    },
  ];
  return {
    member: { ...member, platform: facts.platform, appVersion: facts.appVersion, zone: facts.clock.zone, localTime: `${facts.clock.day} ${String(facts.clock.hour).padStart(2, '0')}:00` },
    test: test ? { until: test.until.toISOString() } : null,
    seen: view
      ? { views: view.views ?? 0, lastShownAt: iso(view.lastShownAt), taps: view.taps ?? 0, neverAt: iso(view.neverAt) }
      : null,
    overall,
    checks,
    wouldShow: Boolean(test) || (overall.every(check => check.ok) && checks.every(check => check.ok)),
    note: 'Passing every rule makes it eligible; the mode and the order then decide whether this open shows it or another one.',
  };
}

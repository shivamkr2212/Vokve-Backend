import type { AppConfig } from '../../config/defaults.js';
import { getConfig } from '../../config/remote.js';
import { isValidTimeZone, localDayOf, localHourOf, localWeekdayOf } from '../../lib/dates.js';
import { Errors } from '../../lib/errors.js';
import { compareVersions } from '../../middleware/version.js';
import { UserModel } from '../identity/models.js';
import { memberMatchesBehaviour } from '../notifications/audience.js';
import { renderTemplate } from '../notifications/automations.catalog.js';
import { basicsOf, person, type ZoneClock } from '../notifications/automations.service.js';
import { liveCoupon } from '../notifications/campaigns.shared.js';
import { canBypassMaintenance } from '../platform/maintenance.js';
import {
  PopupDayModel,
  PopupMemberModel,
  PopupModel,
  PopupTestModel,
  PopupViewModel,
} from './popups.models.js';
import {
  hourInWindow,
  isWebLink,
  resolvePopup,
  type PopupMode,
  type PopupRow,
  type PopupTrigger,
  type ResolvedPopup,
} from './popups.shared.js';

/**
 * The app-open pop-ups as the member meets them (RULES M14).
 *
 * The app asks when it opens — a cold start, or a return after
 * ⚙ `popups.resumeAfterMinutes` away — and the server answers with what to
 * show, already decided: every rule is checked here, against this member,
 * now, so the app only draws. An answer is usually empty.
 *
 * Asking is not seeing. A pop-up counts as seen when the app says it put it
 * on screen (`view`), because between the answer and the window a picture
 * may fail to load, the member may already have gone somewhere else, or an
 * update prompt may be in the way. Frequency, the gap between two windows
 * and a sponsor's impression budget are all counted on those views.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A second `view` of one pop-up inside this is the same view, sent twice. */
const VIEW_DEDUPE_MS = 30_000;
/** How long one member's behaviour answer is kept — the trail moves slowly. */
const BEHAVIOUR_TTL_MS = 15 * 60_000;
/** Pop-ups looked at per open. More than this live at once is a panel mistake, not a campaign. */
const CANDIDATES = 50;

export interface PopupCaller {
  userId: string;
  platform?: 'ios' | 'android';
  appVersion?: string;
}

/** What a member is, for the rules: read once per open, shared by every pop-up. */
export interface MemberFacts {
  userId: string;
  name: string;
  joinedAt: Date | null;
  tier: string;
  clock: ZoneClock;
  platform: 'ios' | 'android' | null;
  appVersion: string | null;
  tester: () => Promise<boolean>;
}

export interface ViewFacts {
  views: number;
  lastShownAt: Date | null;
  lastShownDay: string | null;
  taps: number;
  neverAt: Date | null;
}

export interface PopupCheck {
  key: string;
  label: string;
  ok: boolean;
  detail: string;
}

const WEEKDAY = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const hh = (hour: number) => `${String(hour).padStart(2, '0')}:00`;

export async function memberFacts(
  userId: string,
  config: AppConfig,
  device: { platform?: 'ios' | 'android' | null; appVersion?: string | null },
  now = new Date(),
): Promise<MemberFacts | null> {
  const user = await UserModel.findById(userId, { name: 1, timezone: 1, createdAt: 1, trust: 1, deletedAt: 1 }).lean();
  if (!user || user.deletedAt) return null;
  const zone = user.timezone && isValidTimeZone(user.timezone) ? user.timezone : config.locale.timezone;
  let tester: boolean | null = null;
  return {
    userId,
    name: user.name ?? '',
    joinedAt: (user as { createdAt?: Date }).createdAt ?? null,
    tier: user.trust?.tier ?? 'normal',
    clock: { zone, hour: localHourOf(now, zone), day: localDayOf(now, zone), weekday: localWeekdayOf(now, zone) },
    platform: device.platform ?? null,
    appVersion: device.appVersion ?? null,
    tester: async () => (tester ??= await canBypassMaintenance(userId)),
  };
}

/**
 * Every rule one pop-up has for one member, in the order they are cheapest
 * to ask — the member's read stops at the first that fails; the panel's
 * "would they see it?" asks them all. Behaviour, the one that reads the
 * trail, is asked last, and only when `behaviour` is true.
 */
export async function popupChecks(
  popup: ResolvedPopup,
  member: MemberFacts,
  view: ViewFacts | null,
  options: { now?: Date; stopAtFirst?: boolean; behaviour?: boolean } = {},
): Promise<PopupCheck[]> {
  const now = options.now ?? new Date();
  const checks: PopupCheck[] = [];
  const add = (key: string, label: string, ok: boolean, detail: string): boolean => {
    checks.push({ key, label, ok, detail });
    return !ok && Boolean(options.stopAtFirst);
  };

  if (add('enabled', 'Switched on', popup.enabled, popup.enabled ? 'On' : 'Off on the panel')) return checks;
  if (
    add(
      'dates',
      'Inside its dates',
      (!popup.startsAt || popup.startsAt <= now) && (!popup.endsAt || popup.endsAt > now),
      popup.startsAt && popup.startsAt > now
        ? `Starts ${popup.startsAt.toISOString()}`
        : popup.endsAt && popup.endsAt <= now
          ? `Ended ${popup.endsAt.toISOString()}`
          : 'Running',
    )
  )
    return checks;
  if (
    add(
      'budget',
      'Impressions left',
      popup.maxImpressions === null || popup.counters.views < popup.maxImpressions,
      popup.maxImpressions === null ? 'No limit' : `${popup.counters.views} of ${popup.maxImpressions} used`,
    )
  )
    return checks;
  if (
    add(
      'weekday',
      'On one of its days',
      popup.weekdays.length === 0 || popup.weekdays.includes(member.clock.weekday),
      popup.weekdays.length === 0 ? 'Every day' : `It is ${WEEKDAY[member.clock.weekday]} for them`,
    )
  )
    return checks;
  if (
    add(
      'hours',
      'Inside its hours',
      hourInWindow(member.clock.hour, popup.hours),
      popup.hours ? `${hh(popup.hours.from)}–${hh(popup.hours.to)}; it is ${hh(member.clock.hour)} for them` : 'All day',
    )
  )
    return checks;

  const audience = popup.audience;
  if (
    add(
      'platform',
      'On its platform',
      !audience.platform || audience.platform === member.platform,
      audience.platform ? `For ${audience.platform}; they are on ${member.platform ?? 'an unknown phone'}` : 'Any phone',
    )
  )
    return checks;
  const versionOk =
    (!audience.minVersion || (member.appVersion !== null && compareVersions(member.appVersion, audience.minVersion) >= 0)) &&
    (!audience.maxVersion || (member.appVersion !== null && compareVersions(member.appVersion, audience.maxVersion) <= 0));
  if (
    add(
      'version',
      'On a build it is for',
      versionOk,
      audience.minVersion || audience.maxVersion
        ? `For ${audience.minVersion ?? 'any'} to ${audience.maxVersion ?? 'any'}; they run ${member.appVersion ?? 'an unknown build'}`
        : 'Any build',
    )
  )
    return checks;
  if (
    add(
      'tier',
      'In its trust tier',
      !audience.tier || audience.tier === member.tier,
      audience.tier ? `For ${audience.tier}; they are ${member.tier}` : 'Any tier',
    )
  )
    return checks;

  const ageDays = member.joinedAt ? (now.getTime() - member.joinedAt.getTime()) / DAY_MS : Number.POSITIVE_INFINITY;
  const days = audience.joinedDays ?? 7;
  const whoOk = audience.who === 'everyone' || (audience.who === 'new' ? ageDays <= days : ageDays >= days);
  if (
    add(
      'who',
      'One of the members it is for',
      whoOk,
      audience.who === 'everyone'
        ? 'Everyone'
        : `${audience.who === 'new' ? `Joined within ${days} days` : `Joined ${days}+ days ago`}; they joined ${Number.isFinite(ageDays) ? `${Math.floor(ageDays)} days ago` : 'at an unknown time'}`,
    )
  )
    return checks;
  if (audience.testersOnly) {
    const tester = await member.tester();
    if (add('testers', 'A tester or staff', tester, tester ? 'Yes' : 'Only testers and staff see it')) return checks;
  }

  // How often: the member's own history with this one.
  const frequency = popup.frequency;
  const never = Boolean(view?.neverAt);
  if (add('never', 'Not turned down for good', !never, never ? 'They chose "Don\'t show again"' : 'No')) return checks;
  const tapped = (view?.taps ?? 0) > 0;
  if (
    add(
      'tapped',
      'Not already tapped',
      !(frequency.stopAfterTap && tapped),
      frequency.stopAfterTap ? (tapped ? 'They tapped it — it does not come back' : 'Not yet') : 'Shows again after a tap',
    )
  )
    return checks;
  if (
    add(
      'maxViews',
      'Under its limit for one member',
      frequency.maxViews === null || (view?.views ?? 0) < frequency.maxViews,
      frequency.maxViews === null ? 'No limit' : `Seen ${view?.views ?? 0} of ${frequency.maxViews} times`,
    )
  )
    return checks;
  let due = true;
  let dueDetail = 'Every open';
  if (frequency.kind === 'once') {
    due = (view?.views ?? 0) === 0;
    dueDetail = due ? 'Not seen yet' : 'Seen once already — it shows once';
  } else if (frequency.kind === 'daily') {
    due = view?.lastShownDay !== member.clock.day;
    dueDetail = due ? 'Not seen today' : 'Seen today already';
  } else if (frequency.kind === 'cooldown') {
    const hours = frequency.hours ?? 24;
    const next = view?.lastShownAt ? new Date(view.lastShownAt.getTime() + hours * HOUR_MS) : null;
    due = !next || next <= now;
    dueDetail = due ? `Not seen in the last ${hours} hours` : `Next at ${next!.toISOString()}`;
  }
  if (add('frequency', 'Due again', due, dueDetail)) return checks;

  if (options.behaviour !== false && audience.behaviour) {
    const ok = await behaviourOf(member.userId, audience.behaviour, now);
    add('behaviour', 'Does what it is aimed at', ok, ok ? 'Matches' : 'Their activity does not match the behaviour rules');
  }
  return checks;
}

const behaviourCache = new Map<string, { at: number; ok: boolean }>();

async function behaviourOf(userId: string, behaviour: NonNullable<ResolvedPopup['audience']['behaviour']>, now: Date): Promise<boolean> {
  const key = `${userId}|${JSON.stringify(behaviour)}`;
  const hit = behaviourCache.get(key);
  if (hit && Date.now() - hit.at < BEHAVIOUR_TTL_MS) return hit.ok;
  const ok = await memberMatchesBehaviour(userId, behaviour, now);
  if (behaviourCache.size > 10_000) behaviourCache.clear();
  behaviourCache.set(key, { at: Date.now(), ok });
  return ok;
}

/** Forgets every remembered behaviour answer — for tests, and after an audience is edited. */
export function forgetPopupBehaviour(): void {
  behaviourCache.clear();
}

export interface MemberPopup {
  id: string;
  layout: ResolvedPopup['layout'];
  imageUrl: string | null;
  aspect: ResolvedPopup['aspect'];
  title: string | null;
  message: string | null;
  ctaLabel: string | null;
  dismissLabel: string | null;
  accent: ResolvedPopup['accent'];
  emoji: string | null;
  /** "Sponsored", with a name when the ad has one; null for the app's own. */
  sponsor: string | null;
  /** A tap link, `product:<id>`, or an https address for the browser. Null: the tap only closes it. */
  link: string | null;
  coupon: { code: string; title: string } | null;
  delaySeconds: number;
  closeAfterSeconds: number;
  backdropCloses: boolean;
  allowNeverAgain: boolean;
  /** Sent from the panel's "show it on this phone"; left out of the figures. */
  test: boolean;
}

export interface MemberPopups {
  mode: PopupMode;
  autoAdvanceSeconds: number;
  /** How long away makes a return to the app count as an open; 0 is cold starts only. */
  resumeAfterMinutes: number;
  popups: MemberPopup[];
}

/** Which of the eligible pop-ups this open shows, by ⚙ `popups.mode`. */
export function choose(eligible: ResolvedPopup[], mode: PopupMode, maxPerOpen: number, lastPopupId: string | null): ResolvedPopup[] {
  if (eligible.length === 0) return [];
  // A full-screen ad is the whole open: it is never one page of a carousel.
  if (eligible[0].layout === 'fullscreen') return [eligible[0]];
  if (mode === 'single') return [eligible[0]];
  if (mode === 'rotate') {
    const last = lastPopupId ? eligible.findIndex(popup => popup.id === lastPopupId) : -1;
    return [eligible[(last + 1) % eligible.length]];
  }
  return eligible.filter(popup => popup.layout !== 'fullscreen').slice(0, maxPerOpen);
}

/** The words with the member's own figures in, the coupon if it is still live, and the link only if it is one the app can open. */
async function render(popups: ResolvedPopup[], member: MemberFacts, test: boolean, now: Date): Promise<MemberPopup[]> {
  if (popups.length === 0) return [];
  const basics = (await basicsOf([member.userId])).get(member.userId);
  const vars = person({ userId: member.userId, name: member.name, clock: member.clock }, basics);
  const out: MemberPopup[] = [];
  for (const popup of popups) {
    const coupon = await liveCoupon(popup.couponCode, now);
    const filled = { ...vars, coupon: coupon?.code ?? '' };
    out.push({
      id: popup.id,
      layout: popup.layout,
      imageUrl: popup.imageUrl,
      aspect: popup.aspect,
      title: popup.title ? renderTemplate(popup.title, filled) || null : null,
      message: popup.message ? renderTemplate(popup.message, filled) || null : null,
      ctaLabel: popup.ctaLabel,
      dismissLabel: popup.dismissLabel,
      accent: popup.accent,
      emoji: popup.emoji,
      sponsor: popup.sponsor.on ? (popup.sponsor.name ? `Sponsored · ${popup.sponsor.name}` : 'Sponsored') : null,
      link: popup.link && (!popup.link.startsWith('https:') || isWebLink(popup.link)) ? popup.link : null,
      coupon,
      delaySeconds: popup.display.delaySeconds,
      closeAfterSeconds: popup.display.closeAfterSeconds,
      backdropCloses: popup.display.backdropCloses,
      allowNeverAgain: popup.display.allowNeverAgain,
      test,
    });
  }
  return out;
}

const viewFacts = (row: {
  views?: number;
  lastShownAt?: Date | null;
  lastShownDay?: string | null;
  taps?: number;
  neverAt?: Date | null;
} | null | undefined): ViewFacts | null =>
  row
    ? {
        views: row.views ?? 0,
        lastShownAt: row.lastShownAt ?? null,
        lastShownDay: row.lastShownDay ?? null,
        taps: row.taps ?? 0,
        neverAt: row.neverAt ?? null,
      }
    : null;

/**
 * What this member's app should show as it opens (`GET /content/popups`).
 *
 * In order: a test from the panel goes first and alone, past every rule;
 * then the switch, a new member's quiet hours, a return that is not an open,
 * and the gap since the last window; then each live pop-up's own rules, by
 * priority; then the mode decides how many of those this open shows.
 */
export async function memberPopups(caller: PopupCaller, trigger: PopupTrigger, now = new Date()): Promise<MemberPopups> {
  const config = await getConfig();
  const settings = config.popups;
  const answer = (popups: MemberPopup[]): MemberPopups => ({
    mode: settings.mode,
    autoAdvanceSeconds: settings.autoAdvanceSeconds,
    resumeAfterMinutes: settings.resumeAfterMinutes,
    popups,
  });

  const member = await memberFacts(caller.userId, config, caller, now);
  if (!member) return answer([]);

  const tests = await PopupTestModel.find({ userId: caller.userId, until: { $gt: now }, shownAt: null }).lean();
  if (tests.length > 0) {
    const rows = (await PopupModel.find({ _id: { $in: tests.map(test => test.popupId) } }).lean()) as unknown as PopupRow[];
    const resolved = rows.map(resolvePopup).sort((a, b) => b.priority - a.priority);
    if (resolved.length > 0) {
      const shown = resolved[0].layout === 'fullscreen' ? [resolved[0]] : resolved.slice(0, 5);
      return answer(await render(shown, member, true, now));
    }
  }

  if (!settings.enabled) return answer([]);
  if (trigger === 'resume' && settings.resumeAfterMinutes === 0) return answer([]);
  if (
    settings.newMemberQuietHours > 0 &&
    member.joinedAt &&
    now.getTime() - member.joinedAt.getTime() < settings.newMemberQuietHours * HOUR_MS
  ) {
    return answer([]);
  }
  const state = await PopupMemberModel.findById(caller.userId).lean();
  if (
    settings.minMinutesBetween > 0 &&
    state?.lastShownAt &&
    now.getTime() - state.lastShownAt.getTime() < settings.minMinutesBetween * 60_000
  ) {
    return answer([]);
  }

  const rows = (await PopupModel.find({
    enabled: true,
    $and: [
      { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
      { $or: [{ endsAt: null }, { endsAt: { $gt: now } }] },
    ],
  })
    .sort({ priority: -1, createdAt: -1 })
    .limit(CANDIDATES)
    .lean()) as unknown as PopupRow[];
  if (rows.length === 0) return answer([]);

  const views = await PopupViewModel.find({ _id: { $in: rows.map(row => `${row._id}:${caller.userId}`) } }).lean();
  const viewOf = new Map(views.map(row => [row.popupId, viewFacts(row)]));

  // Enough to fill the open, and in rotate mode every one: the rotation has
  // to know the whole list to say which comes after the last one seen.
  const wanted = settings.mode === 'rotate' ? Number.POSITIVE_INFINITY : settings.mode === 'single' ? 1 : settings.maxPerOpen;
  const eligible: ResolvedPopup[] = [];
  for (const row of rows) {
    const popup = resolvePopup(row);
    const checks = await popupChecks(popup, member, viewOf.get(popup.id) ?? null, { now, stopAtFirst: true });
    if (!checks.every(check => check.ok)) continue;
    // A full-screen ad at the top is the whole open; below the top it is
    // never a carousel page, so it does not fill one of the places.
    if (eligible.length === 0 && popup.layout === 'fullscreen') {
      eligible.push(popup);
      break;
    }
    if (popup.layout === 'fullscreen' && settings.mode !== 'rotate') continue;
    eligible.push(popup);
    if (eligible.length >= wanted) break;
  }

  const shown = choose(eligible, settings.mode, settings.maxPerOpen, state?.lastPopupId ?? null);
  return answer(await render(shown, member, false, now));
}

export type PopupAction = 'view' | 'tap' | 'close' | 'never';

/**
 * The app saying what happened to a pop-up it was given: put on screen,
 * tapped, closed, or turned down for good.
 *
 * A view counts once per member per pop-up per half minute, whatever the
 * app sends — a sponsor's budget is spent on views, so a view is the one
 * figure a member's client may not inflate. A pop-up the panel sent as a
 * test is the tester's, and counts nowhere.
 */
export async function markPopup(userId: string, popupId: string, action: PopupAction, now = new Date()): Promise<{ ok: true }> {
  const popup = await PopupModel.findById(popupId).select('enabled').lean();
  if (!popup) throw Errors.notFound('That pop-up');

  // One id names both the member's test row and their view row.
  const viewId = `${popupId}:${userId}`;
  const test = await PopupTestModel.findOne({ _id: viewId, until: { $gt: now } }).lean();
  if (test) {
    if (action === 'view') await PopupTestModel.updateOne({ _id: viewId, shownAt: null }, { $set: { shownAt: now } });
    else await PopupTestModel.deleteOne({ _id: viewId });
    return { ok: true };
  }

  const config = await getConfig();
  const user = await UserModel.findById(userId, { timezone: 1 }).lean();
  const zone = user?.timezone && isValidTimeZone(user.timezone) ? user.timezone : config.locale.timezone;
  const memberDay = localDayOf(now, zone);
  const day = localDayOf(now, config.locale.timezone);
  const dayId = `${popupId}:${day}`;
  const bump = async (field: 'views' | 'members' | 'taps' | 'closes' | 'never', also: Record<string, number> = {}) => {
    await Promise.all([
      PopupModel.updateOne({ _id: popupId }, { $inc: { [`counters.${field}`]: 1, ...Object.fromEntries(Object.entries(also).map(([key, n]) => [`counters.${key}`, n])) } }),
      PopupDayModel.updateOne(
        { _id: dayId },
        { $inc: { [field]: 1, ...also }, $setOnInsert: { popupId, day } },
        { upsert: true },
      ),
    ]);
  };

  if (action === 'view') {
    if (!popup.enabled) return { ok: true };
    // Only a view not counted in the last half minute moves anything.
    const before = await PopupViewModel.findOneAndUpdate(
      {
        _id: viewId,
        $or: [{ lastShownAt: null }, { lastShownAt: { $lte: new Date(now.getTime() - VIEW_DEDUPE_MS) } }],
      },
      {
        $inc: { views: 1 },
        $set: { lastShownAt: now, lastShownDay: memberDay },
        $setOnInsert: { popupId, userId, firstShownAt: now },
      },
      { upsert: true, new: false },
    )
      .lean()
      .catch((error: { code?: number }) => {
        // The row exists and was seen inside the half minute: the filter
        // missed it and the upsert collided with its id. Not a view.
        if (error?.code === 11000) return 'duplicate' as const;
        throw error;
      });
    if (before === 'duplicate') return { ok: true };
    await Promise.all([
      before === null ? bump('views', { members: 1 }) : bump('views'),
      PopupMemberModel.updateOne({ _id: userId }, { $set: { lastShownAt: now, lastPopupId: popupId } }, { upsert: true }),
    ]);
    return { ok: true };
  }

  // A tap, close or refusal is only believed of a pop-up this member saw.
  const seen = await PopupViewModel.findById(viewId, { _id: 1 }).lean();
  if (!seen) return { ok: true };
  if (action === 'tap') {
    await PopupViewModel.updateOne({ _id: viewId }, { $inc: { taps: 1 } });
    await PopupViewModel.updateOne({ _id: viewId, firstTappedAt: null }, { $set: { firstTappedAt: now } });
    await bump('taps');
  } else if (action === 'close') {
    await PopupViewModel.updateOne({ _id: viewId }, { $inc: { closes: 1 } });
    await bump('closes');
  } else {
    const changed = await PopupViewModel.updateOne({ _id: viewId, neverAt: null }, { $set: { neverAt: now } });
    if (changed.modifiedCount > 0) await bump('never');
  }
  return { ok: true };
}

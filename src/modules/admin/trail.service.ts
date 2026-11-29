import { z } from 'zod';
import { addDays, localDayOf, localMidnightUtc } from '../../lib/dates.js';
import { Errors } from '../../lib/errors.js';
import { UserModel } from '../identity/models.js';
import { EventModel } from '../telemetry/models.js';
import { limitField, offsetField, page } from './paging.js';

/**
 * The trail read across every member at once (RULES P13, PRD ADV2).
 *
 * A member's own trail answers "what did this person do". This answers the
 * question the other way round: "who did this" — how many members opened
 * Home yesterday, and which ones, each a link into their own trail. It is
 * the same `events` rows, filtered by screen, event and platform over a
 * window of local days, read three ways:
 *
 *   - **summary** — events, members, visits, the daily line, and the
 *     screens and events seen in the window (the panel's pickers);
 *   - **members** — one row per member the filter matched, with how often
 *     and when, paged by offset because it has a total;
 *   - **events** — the rows themselves, newest first, cursored like a
 *     member's own trail.
 *
 * Two things to read it with. The trail is dropped on arrival for an
 * account with usage analytics switched off (RULES P7), so "members who
 * opened Home" is "members who opened Home *and let us watch*" — the
 * dashboard's active counts come from the heartbeat instead, and the two are
 * never added. And `at` is the phone's clock: an event queued offline lands
 * on the day it happened, not the day it arrived.
 */

const DAY_MS = 86_400_000;
/** The longest window one read covers: enough for a quarter, short enough to aggregate on demand. */
const MAX_SPAN_DAYS = 90;

const isoDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'A day is YYYY-MM-DD')
  .refine(day => new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day, 'Not a real day');

const filterFields = {
  /** Local days, inclusive, in the operator's zone (`X-Vokve-Timezone`). */
  from: isoDay.optional(),
  to: isoDay.optional(),
  /** Without `from`, the window is the last this-many days ending on `to` (today by default). */
  days: z.coerce.number().int().min(1).max(MAX_SPAN_DAYS).default(7),
  /** The screen the event happened on — `Home` covers opening it and anything done there. */
  screen: z.string().trim().max(60).optional(),
  /** One event name: `screen_view` for opens alone, `order_paid` for orders. */
  name: z.string().trim().max(60).optional(),
  platform: z.enum(['ios', 'android']).optional(),
};

export const fleetTrailSummaryQuery = z.object(filterFields);
export const fleetTrailMembersQuery = z.object({
  ...filterFields,
  /** `recent` is last seen doing it first; `most` is whoever did it most often. */
  sort: z.enum(['recent', 'most']).default('recent'),
  limit: limitField(25),
  offset: offsetField(),
});
export const fleetTrailEventsQuery = z.object({
  ...filterFields,
  cursor: z.string().max(80).optional(),
  limit: limitField(50, 200),
});

type Filter = z.infer<typeof fleetTrailSummaryQuery>;

interface TrailWindow {
  from: string;
  to: string;
  days: number;
  timezone: string;
}

/**
 * The window, as local days in the operator's zone and as the instants they
 * cover. `to` is the end of its day, so "today" includes the last minute.
 */
function resolveWindow(query: Filter, timezone: string) {
  const today = localDayOf(new Date(), timezone);
  const to = query.to ?? today;
  const from = query.from ?? addDays(to, -(query.days - 1));
  const span = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
  if (span < 1) throw Errors.validation({ from: 'The window starts after it ends.' });
  if (span > MAX_SPAN_DAYS) throw Errors.validation({ from: `A window is at most ${MAX_SPAN_DAYS} days.` });
  const window: TrailWindow = { from, to, days: span, timezone };
  return {
    window,
    since: localMidnightUtc(from, timezone),
    until: localMidnightUtc(addDays(to, 1), timezone),
  };
}

/** The rows a filter covers. `narrow: false` is the window alone, which the pickers are read over. */
function matchOf(query: Filter, since: Date, until: Date, narrow = true): Record<string, unknown> {
  const match: Record<string, unknown> = { at: { $gte: since, $lt: until } };
  if (query.platform) match.platform = query.platform;
  if (narrow && query.screen) match.screen = query.screen;
  if (narrow && query.name) match.name = query.name;
  return match;
}

const count = (rows: { n: number }[] | undefined) => rows?.[0]?.n ?? 0;
const iso = (at: Date | null | undefined) => at?.toISOString() ?? null;

/** Who each row is: enough to recognise them, and whether the account is still there. */
async function membersById(ids: string[]) {
  if (ids.length === 0) return new Map<string, { id: string; name: string; email: string | null; phone: string | null; deleted: boolean }>();
  const users = await UserModel.find({ _id: { $in: ids } }).select({ name: 1, email: 1, phone: 1, deletedAt: 1 }).lean();
  return new Map(
    users.map(user => [
      String(user._id),
      {
        id: String(user._id),
        name: user.name ?? '',
        email: user.email ?? null,
        phone: user.phone ?? null,
        deleted: Boolean(user.deletedAt),
      },
    ]),
  );
}

/** A member a row names who is no longer in `users` at all. */
const unknownMember = (id: string) => ({ id, name: '', email: null, phone: null, deleted: true });

// ─── How many ──────────────────────────────────────────────────────────────

export async function fleetTrailSummary(query: Filter, timezone: string) {
  const { window, since, until } = resolveWindow(query, timezone);
  const match = matchOf(query, since, until);
  const dayBucket = { $dateToString: { date: '$at', format: '%Y-%m-%d', timezone } };

  const [facets, screens, actions] = await Promise.all([
    EventModel.aggregate<{
      events: { n: number }[];
      screenViews: { n: number }[];
      members: { n: number }[];
      sessions: { n: number }[];
      byDay: { _id: string; events: number; members: number }[];
    }>([
      { $match: match },
      {
        $facet: {
          events: [{ $count: 'n' }],
          screenViews: [{ $match: { name: 'screen_view' } }, { $count: 'n' }],
          // Grouped and then counted rather than `$addToSet`: the set of every
          // member in a quarter is one array in memory, the count is a number.
          members: [{ $group: { _id: '$userId' } }, { $count: 'n' }],
          // A build that sends no session id still writes rows; a null is not a visit.
          sessions: [
            { $match: { sessionId: { $nin: [null, ''] } } },
            { $group: { _id: '$sessionId' } },
            { $count: 'n' },
          ],
          byDay: [
            { $group: { _id: { day: dayBucket, userId: '$userId' }, events: { $sum: 1 } } },
            { $group: { _id: '$_id.day', members: { $sum: 1 }, events: { $sum: '$events' } } },
          ],
        },
      },
    ]).allowDiskUse(true),
    // The pickers: every screen and every event in the window, whatever is
    // picked — narrowing them by the pick would leave one option to choose.
    EventModel.aggregate<{ _id: string; views: number; members: number }>([
      { $match: { ...matchOf(query, since, until, false), name: 'screen_view', screen: { $ne: null } } },
      { $group: { _id: { screen: '$screen', userId: '$userId' }, views: { $sum: 1 } } },
      { $group: { _id: '$_id.screen', views: { $sum: '$views' }, members: { $sum: 1 } } },
      { $sort: { views: -1, _id: 1 } },
      { $limit: 100 },
    ]).allowDiskUse(true),
    EventModel.aggregate<{ _id: string; count: number; members: number }>([
      { $match: matchOf(query, since, until, false) },
      { $group: { _id: { name: '$name', userId: '$userId' }, count: { $sum: 1 } } },
      { $group: { _id: '$_id.name', count: { $sum: '$count' }, members: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: 100 },
    ]).allowDiskUse(true),
  ]);

  const row = facets[0];
  const byDate = new Map((row?.byDay ?? []).map(day => [day._id, day]));
  // Every day of the window, a quiet one as a zero: a missing bar reads as
  // missing data, and a short window is mostly the days somebody asks about.
  const byDay: { date: string; members: number; events: number }[] = [];
  for (let day = window.from; day <= window.to; day = addDays(day, 1)) {
    const found = byDate.get(day);
    byDay.push({ date: day, members: found?.members ?? 0, events: found?.events ?? 0 });
  }

  return {
    window,
    filter: { screen: query.screen ?? null, name: query.name ?? null, platform: query.platform ?? null },
    events: count(row?.events),
    screenViews: count(row?.screenViews),
    members: count(row?.members),
    sessions: count(row?.sessions),
    byDay,
    screens: screens.map(screen => ({ screen: screen._id, views: screen.views, members: screen.members })),
    actions: actions.map(action => ({ name: action._id, count: action.count, members: action.members })),
  };
}

// ─── Which members ─────────────────────────────────────────────────────────

/**
 * One row per member the filter matched: how many times, over how many
 * visits, and the first and last time in the window — the "which ones"
 * behind the summary's member count, which is this list's `total`.
 */
export async function fleetTrailMembers(query: z.infer<typeof fleetTrailMembersQuery>, timezone: string) {
  const { window, since, until } = resolveWindow(query, timezone);
  const order: Record<string, 1 | -1> =
    query.sort === 'most' ? { events: -1, lastAt: -1, _id: 1 } : { lastAt: -1, _id: 1 };

  const [result] = await EventModel.aggregate<{
    total: { n: number }[];
    rows: { _id: string; events: number; screenViews: number; sessions: (string | null)[]; firstAt: Date; lastAt: Date }[];
  }>([
    { $match: matchOf(query, since, until) },
    {
      $group: {
        _id: '$userId',
        events: { $sum: 1 },
        screenViews: { $sum: { $cond: [{ $eq: ['$name', 'screen_view'] }, 1, 0] } },
        sessions: { $addToSet: '$sessionId' },
        firstAt: { $min: '$at' },
        lastAt: { $max: '$at' },
      },
    },
    {
      $facet: {
        total: [{ $count: 'n' }],
        rows: [{ $sort: order }, { $skip: query.offset }, { $limit: query.limit }],
      },
    },
  ]).allowDiskUse(true);

  const rows = result?.rows ?? [];
  const members = await membersById(rows.map(row => row._id));
  const data = rows.map(row => ({
    member: members.get(row._id) ?? unknownMember(row._id),
    events: row.events,
    screenViews: row.screenViews,
    visits: row.sessions.filter(id => typeof id === 'string' && id.length > 0).length,
    firstAt: iso(row.firstAt),
    lastAt: iso(row.lastAt),
  }));
  return { window, ...page(data, count(result?.total), query) };
}

// ─── The rows themselves ───────────────────────────────────────────────────

/**
 * Every matching event, newest first by when it happened, each with the
 * member who did it.
 *
 * Ordered by `at` rather than by `_id` (which is when we *received* it):
 * the window is a range of `at`, the table prints `at`, and an event sent
 * late from offline would otherwise sit among the rows that arrived with it
 * instead of the ones it happened beside. The cursor is the last row's
 * `at` and `_id` together, so rows sharing an instant are neither skipped
 * nor repeated, and a page cannot shift as new rows arrive.
 */
export async function fleetTrailEvents(query: z.infer<typeof fleetTrailEventsQuery>, timezone: string) {
  const { window, since, until } = resolveWindow(query, timezone);
  const filter = matchOf(query, since, until);
  if (query.cursor) {
    const after = readCursor(query.cursor);
    filter.$or = [{ at: { $lt: after.at } }, { at: after.at, _id: { $lt: after.id } }];
  }

  const rows = await EventModel.find(filter).sort({ at: -1, _id: -1 }).limit(query.limit + 1).lean();
  const pageRows = rows.slice(0, query.limit);
  const members = await membersById([...new Set(pageRows.map(row => row.userId))]);
  return {
    window,
    data: pageRows.map(row => ({
      id: row._id,
      member: members.get(row.userId) ?? unknownMember(row.userId),
      name: row.name,
      screen: row.screen ?? null,
      at: row.at.toISOString(),
      receivedAt: row.receivedAt.toISOString(),
      sessionId: row.sessionId ?? null,
      props: row.props ?? null,
      platform: row.platform ?? null,
      appVersion: row.appVersion ?? null,
    })),
    nextCursor: rows.length > query.limit ? cursorOf(pageRows[pageRows.length - 1]) : null,
  };
}

/** `<epoch ms>_<event id>` — the last row a page showed. */
const cursorOf = (row: { at: Date; _id: string }) => `${row.at.getTime()}_${row._id}`;

function readCursor(cursor: string): { at: Date; id: string } {
  const match = /^(\d{1,15})_(.+)$/.exec(cursor);
  if (!match) throw Errors.validation({ cursor: 'Not a cursor this list gave out.' });
  return { at: new Date(Number(match[1])), id: match[2] };
}

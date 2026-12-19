import { addDays, isValidTimeZone, localMidnightUtc } from '../../lib/dates.js';
import type { SignedSnapshot } from './snapshot.js';

/**
 * Counting starts at sign-in (D-56). A phone's step counter and Health
 * Connect both hold the whole day — the counter claims what it counted since
 * boot or while the app was signed out, and Health Connect has every app's
 * records from midnight — but only the steps taken while the account was
 * signed in on the phone are the account's. What the server holds for a
 * device-day is cut to that time before it is judged, so the dashboard, the
 * coins, the streak and the board all start from the sign-in.
 */

/** One stretch the account counted on an install: a sign-in to its sign-out, or still open. */
export interface CountingPeriod {
  from: Date;
  /** Null, or absent, while the account is still signed in there. */
  to?: Date | null;
}

/** Epoch-ms `[from, to)` spans, sorted and apart. */
export type CountingWindow = [number, number][];

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/**
 * How far before the sign-in the phone's `countFrom` may read and still be
 * that sign-in: it is taken on the phone's clock and the period on ours.
 */
const CLOCK_SLACK_MS = 2 * MINUTE_MS;

/**
 * The part of `day` — local to `timezone` — the account counted on the
 * install, or null when the whole day counts: a day one period covers end
 * to end, or an install that never kept periods and has no `installedAt`
 * either. A day no period touches is an empty window: the account was not
 * signed in on that phone, so none of it is theirs.
 *
 * **Counting starts at the sign-in, and nothing before it ever counts.** A
 * day that ends before the install's first period is an empty window, not a
 * whole one: a phone signed into today for the first time holds whatever
 * its sensor and Health Connect have had all week, and none of that was
 * walked for this account on this phone. This is what stops a fresh install
 * claiming `maxAgeDays` of history on its first sync.
 *
 * `installedAt` is the install's `firstSeenAt`, and it stands in for the
 * period an install with **none** has not had written yet. Registering and
 * recording the first sign-in are two writes, and an upload can land
 * between them: with nothing to go on, "no periods kept" reads as the whole
 * day, so that upload is handed a day the member walked before Vokve was
 * ever on the phone — and loses it again the moment the period appears, the
 * figure shown and then taken away. A phone cannot have counted for the
 * account before it registered, so the install day is cut there.
 *
 * An install row with neither a period nor a `firstSeenAt` is from before
 * either was kept, and is the one thing left as it was.
 */
export function countingWindow(
  periods: CountingPeriod[] | null | undefined,
  day: string,
  timezone: string,
  installedAt?: Date | null,
): CountingWindow | null {
  const zone = isValidTimeZone(timezone) ? timezone : 'UTC';
  const start = localMidnightUtc(day, zone).getTime();
  const end = localMidnightUtc(addDays(day, 1), zone).getTime();

  if (!periods || periods.length === 0) {
    // No period written. The install's own age is all there is to go on; a
    // row from before `firstSeenAt` was kept has not even that, and is
    // left exactly as it was.
    const floor = installedAt?.getTime();
    if (floor === undefined || !Number.isFinite(floor) || floor <= start) return null;
    return floor >= end ? [] : [[floor, end]];
  }
  const clipped = periods
    .map((period): [number, number] => [
      Math.max(period.from.getTime(), start),
      Math.min(period.to?.getTime() ?? Infinity, end),
    ])
    .filter(([from, to]) => from < to)
    .sort((a, b) => a[0] - b[0]);
  const window: CountingWindow = [];
  for (const [from, to] of clipped) {
    const last = window.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else window.push([from, to]);
  }
  return window.length === 1 && window[0][0] === start && window[0][1] === end ? null : window;
}

/**
 * A snapshot as if the phone had counted only inside `window`:
 *
 * - **The phone's own count** is the steps it placed in minutes inside the
 *   window. Steps recovered in one go are left out with the rest. Steps
 *   parked untimed in the minute they arrived — a lump after a silence: the
 *   backlog the counter hands over when it starts again, or a batch the
 *   sensor hub held with the screen off — are kept only when the phone's
 *   previous minute with steps is in the same stretch of the window
 *   (D-134): a lump is everything since the sample before it, so then all
 *   of it was walked signed in. One whose previous minute is before the
 *   sign-in may hold steps from any time before it, and is left out -
 *   unless the phone says it counted nothing before that same sign-in
 *   (`countFrom`, D-148): the first walk after a sign-in with the screen
 *   off has no minute before it, and arrives as just such a lump.
 * - **Each Health Connect app** keeps the share of its records inside the
 *   window, by their own times; without records, the share of its hours;
 *   without either, nothing — it cannot be told apart.
 * - **What the phone showed** is recounted from the same figures.
 *
 * `leftOut` is how many fewer steps the day shows for it.
 */
export function cutToWindow(
  snapshot: SignedSnapshot,
  window: CountingWindow,
): { snapshot: SignedSnapshot; leftOut: number } {
  const inside = (at: number) => window.some(([from, to]) => at >= from && at < to);
  const overlap = (from: number, to: number) =>
    window.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(to, b) - Math.max(from, a)), 0);
  /** How much of a span lies inside the window, 0–1; an instant is in or out. */
  const share = (from: number, to: number) => (to > from ? overlap(from, to) / (to - from) : inside(from) ? 1 : 0);

  /** The stretch of the window an instant is in, or -1. */
  const stretchOf = (at: number) => window.findIndex(([from, to]) => at >= from && at < to);
  // Every minute the phone put steps in, oldest first: what says when the
  // sample before an untimed lump came.
  const withSteps = (snapshot.minutes ?? [])
    .filter(minute => minute.steps + minute.untimedSteps > 0)
    .map(minute => minute.minuteStart)
    .sort((a, b) => a - b);
  /**
   * Whether a minute's untimed steps were all walked signed in: the minute
   * with steps before it — where the sample the lump is measured from fell,
   * or later — is in the same stretch of the window as the lump itself. A
   * lump only ever follows a silence of over a minute, so that minute is
   * always an earlier one.
   *
   * Or the phone started counting in that stretch: the tracker drops
   * whatever its counter moved before `countFrom`, so nothing older can be
   * in the lump. A `countFrom` from an earlier stretch proves nothing about
   * the signed-out time between, and is not enough.
   */
  const countFrom = snapshot.countFrom ?? 0;
  const startedCountingIn = (stretch: number, minuteStart: number) =>
    stretch >= 0 && countFrom >= window[stretch][0] - CLOCK_SLACK_MS && countFrom < minuteStart + MINUTE_MS;
  const untimedInside = (minuteStart: number) => {
    if (startedCountingIn(stretchOf(minuteStart), minuteStart)) return true;
    let before: number | undefined;
    for (const start of withSteps) {
      if (start >= minuteStart) break;
      before = start;
    }
    return before !== undefined && stretchOf(before) === stretchOf(minuteStart);
  };

  const minutes = snapshot.minutes
    ?.filter(minute => inside(minute.minuteStart))
    .map(minute => {
      const untimedSteps = minute.untimedSteps > 0 && untimedInside(minute.minuteStart) ? minute.untimedSteps : 0;
      // The tags cover both kinds of step; what is left out takes its share.
      const kept = minute.steps + untimedSteps;
      return {
        ...minute,
        untimedSteps,
        chargingSteps: Math.min(minute.chargingSteps, kept),
        stillSteps: Math.min(minute.stillSteps, kept),
        vehicleSteps: Math.min(minute.vehicleSteps, kept),
      };
    });
  const deviceSteps = (minutes ?? []).reduce((sum, minute) => sum + minute.steps + minute.untimedSteps, 0);
  const suspectSteps =
    snapshot.deviceSteps > 0 ? Math.min(deviceSteps, Math.round((snapshot.suspectSteps * deviceSteps) / snapshot.deviceSteps)) : 0;

  // Each app's records inside the window, by their own times.
  const records = snapshot.healthConnectRecords;
  const byApp = new Map<string, { steps: number; manual: number; unknown: number; distance: number }>();
  if (records && !records.truncated) {
    for (const record of records.records) {
      const part = share(record.startTime, record.endTime);
      const app = byApp.get(record.packageName) ?? { steps: 0, manual: 0, unknown: 0, distance: 0 };
      const type = record.recordType ?? (record.count !== undefined ? 'steps' : 'distance');
      if (type === 'steps') {
        const steps = (record.count ?? 0) * part;
        app.steps += steps;
        if (record.recordingMethod === 'manual') app.manual += steps;
        if (record.recordingMethod === 'unknown') app.unknown += steps;
      } else {
        app.distance += (record.distanceMeters ?? 0) * part;
      }
      byApp.set(record.packageName, app);
    }
  }

  const dayStart = localMidnightUtc(
    snapshot.date,
    isValidTimeZone(snapshot.clock.timezone) ? snapshot.clock.timezone : 'UTC',
  ).getTime();
  const hourShares = Array.from({ length: 24 }, (_, hour) =>
    share(dayStart + hour * HOUR_MS, dayStart + (hour + 1) * HOUR_MS),
  );

  const sources = snapshot.sources.map(source => {
    const hoursKnown = source.hourlySteps.length === 24 && source.hourlySteps.every(inHour => inHour >= 0);
    const fromRecords = byApp.get(source.packageName);
    const steps = fromRecords
      ? fromRecords.steps
      : hoursKnown
        ? source.hourlySteps.reduce((sum, inHour, hour) => sum + inHour * hourShares[hour], 0)
        : 0;
    const part = source.steps > 0 ? steps / source.steps : 0;
    // Not computed stays not computed: the split cannot be made up here.
    const split = (all: number, fromApp: number | undefined) =>
      all < 0 ? all : Math.round(fromApp ?? all * part);
    return {
      ...source,
      steps: Math.round(steps),
      manualSteps: split(source.manualSteps, fromRecords?.manual),
      unknownMethodSteps: split(source.unknownMethodSteps, fromRecords?.unknown),
      distance: fromRecords && fromRecords.distance > 0 ? fromRecords.distance : source.distance * part,
      hourlySteps: hoursKnown
        ? source.hourlySteps.map((inHour, hour) => Math.round(inHour * hourShares[hour]))
        : source.hourlySteps,
    };
  });

  const shown = snapshot.resolved.usedExternal
    ? sources.find(source => source.packageName === snapshot.resolved.packageName)
    : undefined;
  const manualStepsExcluded = shown && snapshot.resolved.manualStepsExcluded > 0 ? Math.max(0, shown.manualSteps) : 0;
  const resolvedSteps = shown ? Math.max(0, shown.steps - manualStepsExcluded) : deviceSteps;

  // What the whole day would have shown, measured the way the cut day is:
  // the gated share is in none of the minutes the cut is rebuilt from, so
  // counting it here would read as steps the sign-in took away (A29).
  const before = Math.max(snapshot.resolved.steps, snapshot.deviceSteps - snapshot.gatedSteps);
  const after = Math.max(resolvedSteps, deviceSteps);
  return {
    snapshot: {
      ...snapshot,
      deviceSteps,
      recoveredSteps: 0,
      suspectSteps,
      // The cut count is summed from the minutes, and the motion gate's
      // steps reach no minute: they are already out of `deviceSteps` above,
      // so nothing is left to take off a second time.
      gatedSteps: 0,
      sources,
      resolved: { ...snapshot.resolved, steps: resolvedSteps, manualStepsExcluded },
      minutes,
      motionWindows: snapshot.motionWindows?.filter(motion => inside(motion.startedAt)),
    },
    leftOut: Math.max(0, Math.round(before - after)),
  };
}

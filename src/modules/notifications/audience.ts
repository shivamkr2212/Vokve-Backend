import { z } from 'zod';
import { EventModel } from '../telemetry/models.js';

/**
 * Who a campaign is for, by what they do in the app (RULES M13).
 *
 * The broadcast's segment says who a member *is* — a tier, a platform, how
 * lately they were here. This says what they *do*: where in the app they
 * spend their time, which screens they keep opening, which things they did
 * and which they did not. "Members who spend most of their time in the
 * shop" is a segment the discount campaign is written for; "members who
 * keep opening Nutrition" is the one a diet suggestion is.
 *
 * Read from the event trail (RULES P13), so it carries the trail's blind
 * spot: a member with usage analytics off has no behaviour here and is in
 * no behavioural audience. That is the consent working, not a gap.
 */

const DAY_MS = 86_400_000;
/**
 * The longest one screen view counts for. `fromDurationMs` is the time from
 * opening a screen to opening the next, so an app left in the background on
 * the shop for an afternoon would otherwise make that member a shopper.
 */
const VIEW_CAP_MS = 30 * 60_000;

/**
 * The app's areas: its screens grouped by what a member is doing there.
 *
 * The names are the app's route names, which is what `screen_view` reports.
 * A closed list because it describes the app — a screen added in a release
 * joins its area here in the same change — and a screen that is in no area
 * (settings, sign-in) is time nobody would write a campaign about.
 */
export const AREAS = {
  home: { label: 'Home', screens: ['Home'] },
  steps: {
    label: 'Steps & streak',
    screens: ['StepTracking', 'StepGoal', 'StepSources', 'Streak', 'StreakDay', 'StreakHistory', 'Analytics', 'Progress'],
  },
  challenges: {
    label: 'Challenges & leaderboard',
    screens: ['Challenges', 'ChallengeList', 'ChallengeDetail', 'Achievements', 'AchievementDetail', 'LeaderboardBoard', 'LeaderboardRewards'],
  },
  shop: {
    label: 'Shop',
    screens: [
      'Shop', 'ShopBrowse', 'ShopSearch', 'ProductDetail', 'Cart', 'Checkout', 'Payment', 'Wishlist', 'Reviews',
      'WriteReview', 'OrderConfirmation', 'Orders', 'OrderDetail', 'ShippingAddress',
    ],
  },
  nutrition: { label: 'Nutrition', screens: ['Nutrition', 'NutritionHistory', 'AddMeal', 'FoodLibrary', 'DietPlan', 'DietPlans'] },
  hydration: { label: 'Hydration', screens: ['Hydration', 'HydrationHistory', 'HydrationReminder'] },
  workouts: { label: 'Workouts', screens: ['Workouts', 'WorkoutDetail', 'ActiveWorkout'] },
  health: { label: 'Health & vitals', screens: ['HealthCheckup', 'HeartRate', 'BloodPressure', 'VitalsHistory', 'VitalsTrends'] },
  wallet: { label: 'Coins & referrals', screens: ['Wallet', 'CoinHistory', 'Referral'] },
} as const;

export type AreaKey = keyof typeof AREAS;
export const AREA_KEYS = Object.keys(AREAS) as AreaKey[];
export const areaKeySchema = z.enum(AREA_KEYS as [AreaKey, ...AreaKey[]]);

const AREA_OF = new Map<string, AreaKey>(
  AREA_KEYS.flatMap(key => AREAS[key].screens.map(screen => [screen, key] as [string, AreaKey])),
);
export const areaOfScreen = (screen: string | null | undefined): AreaKey | null =>
  (screen && AREA_OF.get(screen)) || null;

/**
 * The behaviour half of a segment. Every rule present must hold (AND);
 * `didNot` takes members out. All of it over the last `days`.
 */
export const behaviourSchema = z
  .object({
    days: z.coerce.number().int().min(1).max(90).default(14),
    /** The area they spent the most time in. */
    topArea: areaKeySchema.optional(),
    /** At least this much in one area — minutes, opens, or both. */
    area: areaKeySchema.optional(),
    areaMinMinutes: z.coerce.number().min(0).max(100_000).optional(),
    areaMinOpens: z.coerce.number().int().min(0).max(100_000).optional(),
    /** Opened this one screen at least `screenMinOpens` times. */
    screen: z.string().trim().min(1).max(60).optional(),
    screenMinOpens: z.coerce.number().int().min(1).max(100_000).optional(),
    /** Did this event at least once (`order_placed`, `water_logged`). */
    did: z.string().trim().min(1).max(60).optional(),
    /** And did not do this one — "opened the cart, never ordered". */
    didNot: z.string().trim().min(1).max(60).optional(),
  })
  .strict();
export type Behaviour = z.infer<typeof behaviourSchema>;

/** Whether a behaviour says anything at all, rather than just carrying a window. */
export const hasBehaviour = (behaviour: Behaviour | undefined): behaviour is Behaviour =>
  Boolean(behaviour && (behaviour.topArea || behaviour.area || behaviour.screen || behaviour.did || behaviour.didNot));

export interface AreaUse {
  /** Minutes on the area's screens, each view capped at 30. */
  minutes: number;
  opens: number;
}

/**
 * Every member's time and opens per area over the window, from the trail's
 * screen views. Two passes grouped by (member, screen) rather than one per
 * row: the answer is members × screens, not events.
 */
export async function areaUseByMember(days: number, now = new Date(), userIds?: string[]): Promise<Map<string, Map<AreaKey, AreaUse>>> {
  const since = new Date(now.getTime() - days * DAY_MS);
  const base: Record<string, unknown> = { name: 'screen_view', at: { $gte: since, $lte: now } };
  if (userIds) base.userId = { $in: userIds };

  const [opens, time] = await Promise.all([
    EventModel.aggregate<{ _id: { u: string; s: string }; n: number }>([
      { $match: { ...base, screen: { $ne: null } } },
      { $group: { _id: { u: '$userId', s: '$screen' }, n: { $sum: 1 } } },
    ]).allowDiskUse(true),
    // Time on a screen is reported by the *next* view, as where it came from
    // and how long it was there (`trackScreen` in the app).
    EventModel.aggregate<{ _id: { u: string; s: string }; ms: number }>([
      { $match: { ...base, 'props.from': { $type: 'string' }, 'props.fromDurationMs': { $type: 'number', $gt: 0 } } },
      { $group: { _id: { u: '$userId', s: '$props.from' }, ms: { $sum: { $min: ['$props.fromDurationMs', VIEW_CAP_MS] } } } },
    ]).allowDiskUse(true),
  ]);

  const byMember = new Map<string, Map<AreaKey, AreaUse>>();
  const use = (userId: string, area: AreaKey): AreaUse => {
    let areas = byMember.get(userId);
    if (!areas) byMember.set(userId, (areas = new Map()));
    let found = areas.get(area);
    if (!found) areas.set(area, (found = { minutes: 0, opens: 0 }));
    return found;
  };
  for (const row of opens) {
    const area = areaOfScreen(row._id.s);
    if (area) use(row._id.u, area).opens += row.n;
  }
  for (const row of time) {
    const area = areaOfScreen(row._id.s);
    if (area) use(row._id.u, area).minutes += row.ms / 60_000;
  }
  return byMember;
}

/**
 * The area a member spent the most time in. Opens decide where no time was
 * reported (a build from before `fromDurationMs`), and Home never wins a
 * tie against somewhere a member chose to go.
 */
export function topAreaOf(areas: Map<AreaKey, AreaUse> | undefined): AreaKey | null {
  if (!areas || areas.size === 0) return null;
  let best: AreaKey | null = null;
  let bestUse: AreaUse | null = null;
  for (const [area, use] of areas) {
    if (
      !bestUse ||
      use.minutes > bestUse.minutes ||
      (use.minutes === bestUse.minutes && use.opens > bestUse.opens) ||
      (use.minutes === bestUse.minutes && use.opens === bestUse.opens && best === 'home')
    ) {
      best = area;
      bestUse = use;
    }
  }
  return best;
}

/**
 * Who a behaviour picks: `include` is the members every positive rule holds
 * for (null when there is no positive rule, which means "anyone"), and
 * `exclude` the members `didNot` takes out.
 */
export async function membersByBehaviour(
  behaviour: Behaviour,
  now = new Date(),
): Promise<{ include: Set<string> | null; exclude: Set<string> }> {
  const since = new Date(now.getTime() - behaviour.days * DAY_MS);
  const window = { $gte: since, $lte: now };
  const sets: Set<string>[] = [];

  if (behaviour.topArea || behaviour.area) {
    const use = await areaUseByMember(behaviour.days, now);
    if (behaviour.topArea) {
      sets.push(new Set([...use].filter(([, areas]) => topAreaOf(areas) === behaviour.topArea).map(([userId]) => userId)));
    }
    if (behaviour.area) {
      const minMinutes = behaviour.areaMinMinutes ?? 0;
      // With neither threshold given, "used it at all" is one open.
      const minOpens = behaviour.areaMinOpens ?? (behaviour.areaMinMinutes ? 0 : 1);
      sets.push(
        new Set(
          [...use]
            .filter(([, areas]) => {
              const found = areas.get(behaviour.area!);
              return Boolean(found && found.minutes >= minMinutes && found.opens >= minOpens);
            })
            .map(([userId]) => userId),
        ),
      );
    }
  }
  if (behaviour.screen) {
    const rows = await EventModel.aggregate<{ _id: string }>([
      { $match: { name: 'screen_view', screen: behaviour.screen, at: window } },
      { $group: { _id: '$userId', n: { $sum: 1 } } },
      { $match: { n: { $gte: behaviour.screenMinOpens ?? 1 } } },
    ]).allowDiskUse(true);
    sets.push(new Set(rows.map(row => row._id)));
  }
  if (behaviour.did) {
    sets.push(new Set((await EventModel.distinct('userId', { name: behaviour.did, at: window })).map(String)));
  }

  const include = sets.length === 0 ? null : sets.reduce((kept, set) => new Set([...kept].filter(id => set.has(id))));
  const exclude = behaviour.didNot
    ? new Set((await EventModel.distinct('userId', { name: behaviour.didNot, at: window })).map(String))
    : new Set<string>();
  return { include, exclude };
}

/**
 * Whether one member is in a behaviour audience — the same rules as
 * `membersByBehaviour`, asked of one member's trail rather than everyone's,
 * for a read that happens while they wait (an app-open pop-up, RULES M14).
 */
export async function memberMatchesBehaviour(userId: string, behaviour: Behaviour, now = new Date()): Promise<boolean> {
  if (!hasBehaviour(behaviour)) return true;
  const since = new Date(now.getTime() - behaviour.days * DAY_MS);
  const window = { $gte: since, $lte: now };

  if (behaviour.topArea || behaviour.area) {
    const areas = (await areaUseByMember(behaviour.days, now, [userId])).get(userId);
    if (behaviour.topArea && topAreaOf(areas) !== behaviour.topArea) return false;
    if (behaviour.area) {
      const found = areas?.get(behaviour.area);
      const minMinutes = behaviour.areaMinMinutes ?? 0;
      const minOpens = behaviour.areaMinOpens ?? (behaviour.areaMinMinutes ? 0 : 1);
      if (!found || found.minutes < minMinutes || found.opens < minOpens) return false;
    }
  }
  if (behaviour.screen) {
    const opens = await EventModel.countDocuments({ userId, name: 'screen_view', screen: behaviour.screen, at: window });
    if (opens < (behaviour.screenMinOpens ?? 1)) return false;
  }
  if (behaviour.did && !(await EventModel.exists({ userId, name: behaviour.did, at: window }))) return false;
  if (behaviour.didNot && (await EventModel.exists({ userId, name: behaviour.didNot, at: window }))) return false;
  return true;
}

/**
 * Where members spend their time, as the panel's "interests" read: per
 * area, how many members it is the top area of, how many used it at all,
 * and the minutes and opens behind that.
 */
export async function areaFigures(days: number, now = new Date()) {
  const use = await areaUseByMember(days, now);
  const figures = new Map(AREA_KEYS.map(key => [key, { top: 0, members: 0, minutes: 0, opens: 0 }]));
  for (const areas of use.values()) {
    const top = topAreaOf(areas);
    if (top) figures.get(top)!.top += 1;
    for (const [area, found] of areas) {
      const figure = figures.get(area)!;
      figure.members += 1;
      figure.minutes += found.minutes;
      figure.opens += found.opens;
    }
  }
  return {
    days,
    members: use.size,
    areas: AREA_KEYS.map(key => {
      const figure = figures.get(key)!;
      return {
        key,
        label: AREAS[key].label,
        screens: [...AREAS[key].screens],
        topOf: figure.top,
        members: figure.members,
        minutes: Math.round(figure.minutes),
        opens: figure.opens,
      };
    }).sort((a, b) => b.topOf - a.topOf || b.minutes - a.minutes),
  };
}

import { getConfig } from '../../config/remote.js';
import { addDays, localDayOf } from '../../lib/dates.js';
import { dailyActivitySchema, type DailyActivity } from '../../contracts/index.js';
import { heldBackReason } from '../economy/holds.service.js';
import { CoinHoldModel, CoinLedgerModel } from '../economy/models.js';
import { credit, hold, type EarnResult } from '../economy/service.js';
import { ActivityDailyModel } from './models.js';

/** `askedBy`: the phone asking, whose own share of the day the answer carries (D-134). */
export async function getDay(userId: string, localDay: string, askedBy?: string): Promise<DailyActivity> {
  const d = await ActivityDailyModel.findById(`${userId}:${localDay}`).lean();
  return toDaily(localDay, d, askedBy);
}

export async function getWeek(userId: string, timeZone: string, askedBy?: string): Promise<DailyActivity[]> {
  const today = localDayOf(new Date(), timeZone);
  const days = Array.from({ length: 7 }, (_, i) => addDays(today, i - 6));
  const rows = await ActivityDailyModel.find({ _id: { $in: days.map(d => `${userId}:${d}`) } }).lean();
  const byDay = new Map(rows.map(r => [r.localDay, r]));
  return days.map(d => toDaily(d, byDay.get(d), askedBy));
}

/**
 * A day as the client reads it. Calories are the walking and the workouts
 * together. With `askedBy`, the phone asking is told its own share of the
 * day as well.
 */
export function toDaily(localDay: string, d: Record<string, any> | null | undefined, askedBy?: string): DailyActivity {
  return dailyActivitySchema.parse({
    date: localDay, steps: d?.steps ?? 0, verifiedSteps: d?.verifiedSteps ?? 0, distanceKm: d?.distanceKm ?? 0,
    activeMinutes: d?.activeMinutes ?? 0,
    caloriesBurned: Math.round(((d?.caloriesBurned ?? 0) + (d?.stepCalories ?? 0)) * 10) / 10,
    workoutsCompleted: d?.workoutsCompleted ?? 0,
    source: d?.source ?? null, verified: d?.verified ?? false,
    ...(askedBy ? { ownSteps: ownStepsOf(d, askedBy) } : {}),
  });
}

/**
 * Of a day's steps, what the server holds from one phone (D-134): what that
 * phone's own evidence showed when the day was last scored. The phone shows
 * its own live count plus the day's other steps, and it used to work out
 * "other" from what it believed it had sent — which a sign-in on a fresh
 * install, a phone that changed hands or a pruned mark all get wrong: a day
 * already holding another install's 689 read as this phone's own, and the
 * walk the phone had just counted vanished from its notification on the
 * next app open.
 *
 * 0 when the phone sent nothing for the day, or its day was rejected by
 * hand (D-88) and is in none of it; null when the day keeps no per-phone
 * record to say — a row from before the breakdown, or one set by the dev
 * route — and the phone falls back on its own reckoning.
 */
export function ownStepsOf(d: Record<string, any> | null | undefined, deviceId: string): number | null {
  if (!d || !((d.steps ?? 0) > 0)) return 0;
  const devices = d.breakdown?.devices;
  if (!Array.isArray(devices)) return null;
  const own = devices.find((device: { deviceId?: string }) => device.deviceId === deviceId);
  if (!own) return 0;
  // Never more than the day: the day is at least every phone's own figure,
  // so this only guards a row written by something else.
  return Math.min(Math.max(0, Math.round(own.displaySteps ?? 0)), Math.round(d.steps));
}

export interface StepCredit extends EarnResult {
  /** When the held coins are due out of escrow; null while held for review, or when nothing was held. */
  releaseAfter: Date | null;
}

/**
 * Step credit for a day, by high-water mark (RULES A4, D-26):
 *   owed = floor(min(verified, tierCap) / unitSteps) × coinsPerUnit − already
 * A clean day's coins go straight to the wallet (`credit`, ⚙
 * `coins.steps.instant`, RULES E15a, D-150), answerable for the tier's hold
 * window by `settleInstantStepCredits`; any other day's go to escrow
 * (`hold`), as every day's did before. Either consumes the daily ceiling.
 * The rollup calls this once `coins.steps.enabled` is on; the dev endpoint
 * calls it directly. In shadow mode (RULES T9) every user is `normal` here —
 * the tier's cap and window are computed elsewhere, never applied.
 */
export async function creditStepsForDay(userId: string, localDay: string, verifiedSteps: number, trustTier = 'normal'): Promise<StepCredit> {
  const config = await getConfig();
  const tier = config.trust.shadow ? 'normal' : trustTier;
  const tierCap = (config.trust.stepCaps as Record<string, number>)[tier] ?? config.trust.stepCaps.normal;
  const countable = Math.min(verifiedSteps, tierCap);
  const units = Math.floor(countable / config.coins.steps.unitSteps);
  const owedTotal = units * config.coins.steps.coinsPerUnit;

  const doc = await ActivityDailyModel.findById(`${userId}:${localDay}`).lean();
  const alreadyUnits = Math.floor((doc?.stepsCredited ?? 0) / config.coins.steps.unitSteps);
  const owed = Math.round((owedTotal - alreadyUnits * config.coins.steps.coinsPerUnit) * 1000) / 1000;
  if (owed <= 0) return { granted: 0, requested: 0, capped: 0, status: 'already_done', releaseAfter: null };

  const holdHours = (config.trust.holdHours as Record<string, number | null>)[tier];
  const releaseAfter = holdHours === null ? null : new Date(Date.now() + (holdHours ?? 72) * 3_600_000);

  // A fresh reference per tranche keeps each incremental credit or hold
  // idempotent while the day's total grows. The same reference either way:
  // `credit` only looks in the ledger and `hold` only in escrow, so a
  // tranche one path already took (a run that died before the mark below,
  // then the day changing path) is found here and not paid a second time.
  const event = {
    userId, source: 'steps' as const, referenceType: 'activity_day', referenceId: `${localDay}:${units}`, amount: owed,
    title: `${countable.toLocaleString('en-IN')} steps walked`, localDay,
  };
  const ref = { userId, source: 'steps', referenceType: 'activity_day', referenceId: event.referenceId };
  const [paid, held] = await Promise.all([CoinLedgerModel.exists(ref), CoinHoldModel.exists(ref)]);
  const result: EarnResult = paid || held
    ? { granted: 0, requested: owed, capped: 0, status: 'already_done' }
    : (await heldBackReason(userId, localDay, tier)) === null
      ? await credit(event)
      : await hold(event, releaseAfter);
  // `already_done` here is this tranche found already paid or held — a run
  // that died before the mark below — so the mark catches up with it.
  if (result.status === 'held' || result.status === 'credited' || result.status === 'cap_reached' || result.status === 'already_done') {
    await ActivityDailyModel.updateOne(
      { _id: `${userId}:${localDay}` },
      { $setOnInsert: { _id: `${userId}:${localDay}`, userId, localDay }, $set: { stepsCredited: units * config.coins.steps.unitSteps } },
      { upsert: true },
    );
  }
  return { ...result, releaseAfter: result.status === 'held' ? releaseAfter : null };
}

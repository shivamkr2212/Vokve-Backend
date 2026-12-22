import { getConfig } from '../../config/remote.js';
import { toCoins } from '../../lib/coins.js';
import { logger } from '../../lib/logger.js';
import { ActivityDailyModel } from '../activity/models.js';
import { REVIEW_FLAG_KINDS } from '../activity/layers.js';
import { UserModel } from '../identity/models.js';
import { FraudFlagModel } from '../integrity/models.js';
import { CoinHoldModel, CoinLedgerModel } from './models.js';
import { clawbackStepDay, release, voidHold } from './service.js';

/** Holds handled per run; the hourly tick takes the rest next time. */
const BATCH = 500;

export interface ReleaseResult {
  released: number;
  voided: number;
  /** In shadow mode: holds that would have been voided, released instead. */
  wouldVoid: number;
  /** Holds left where they are because their day waits for a person (D-139). */
  awaitingReview: number;
  /** In shadow mode: holds that would have waited for a person, released instead. */
  wouldAwaitReview: number;
}

/**
 * Why a step hold should not be paid, or null. A day is judged again
 * whenever a later snapshot arrives, so by the end of the window it may be
 * unverified, or carry a hard flag that first appeared after the coins were
 * held — on another of the user's phones, say. A flag that was already
 * there when the day was paid for was already weighed.
 */
async function voidReason(hold: { userId: string; source: string; referenceType: string; referenceId: string; createdAt?: Date }): Promise<string | null> {
  if (hold.source !== 'steps' || hold.referenceType !== 'activity_day') return null;
  const localDay = hold.referenceId.split(':')[0];
  const day = await ActivityDailyModel.findById(`${hold.userId}:${localDay}`, { verified: 1 }).lean();
  if (day && day.verified === false) return 'day_unverified';
  const flagged = await FraudFlagModel.exists({
    userId: hold.userId,
    localDay,
    severity: 'hard',
    status: { $ne: 'dismissed' },
    ...(hold.createdAt ? { createdAt: { $gt: hold.createdAt } } : {}),
  });
  return flagged ? 'new_flag' : null;
}

/**
 * Whether a step hold's day waits for a person (A27, D-139): its phone looked
 * shaken through most of the day (`motion_shaken` — a sample or two shaken
 * waits for nobody since D-145), and nobody has said yet whether the rest of
 * it stands. Dismissing the flag lets the hold go on the next run; confirming it
 * voids the hold (`confirmFlag`).
 */
async function awaitsReview(hold: { userId: string; source: string; referenceType: string; referenceId: string }): Promise<boolean> {
  if (hold.source !== 'steps' || hold.referenceType !== 'activity_day') return false;
  const localDay = hold.referenceId.split(':')[0];
  return Boolean(
    await FraudFlagModel.exists({ userId: hold.userId, localDay, kind: { $in: [...REVIEW_FLAG_KINDS] }, status: 'open' }),
  );
}

// ─── Coins paid at once (RULES E15a, D-150) ────────────────────────────────

/** The tiers whose clean days pay at once; below them the escrow stays. */
const INSTANT_TIERS = new Set(['trusted', 'normal']);

/**
 * Whether a day's step coins may go straight to the wallet, and if not, why.
 * Null means pay now. Otherwise the coins are held as they always were:
 * `off` (⚙ `coins.steps.instant`), `tier` (watch, restricted — their
 * window is the point of being in them), `awaits_review` (the release job
 * would wait for a person, A27), or `clawed_back` (the day was already
 * found wanting once, and does not pay at once again).
 */
export async function heldBackReason(userId: string, localDay: string, tier: string): Promise<string | null> {
  const config = await getConfig();
  if (!config.coins.steps.instant) return 'off';
  if (!INSTANT_TIERS.has(tier)) return 'tier';
  const [day, review] = await Promise.all([
    ActivityDailyModel.findById(`${userId}:${localDay}`, { clawback: 1 }).lean(),
    FraudFlagModel.exists({ userId, localDay, kind: { $in: [...REVIEW_FLAG_KINDS] }, status: 'open' }),
  ]);
  if (day?.clawback) return 'clawed_back';
  if (review) return 'awaits_review';
  return null;
}

/** The tier the hold window is read for: everybody's is `normal` in shadow mode (T9). */
async function windowHours(userId: string): Promise<number> {
  const config = await getConfig();
  const tier = config.trust.shadow
    ? 'normal'
    : ((await UserModel.findById(userId, { trust: 1 }).lean())?.trust?.tier ?? 'normal');
  const hours = (config.trust.holdHours as Record<string, number | null | undefined>)[tier];
  // A tier with no window waits for a person; nothing it was paid lapses.
  return hours === null ? Number.POSITIVE_INFINITY : (hours ?? config.trust.holdHours.normal);
}

export interface InstantSettlement {
  outcome: 'none' | 'clean' | 'clawed_back' | 'would_claw_back' | 'already_done';
  reason: string | null;
  /** Coins: what the answerable rows came to, what came back, what could not. */
  owed: number;
  taken: number;
  short: number;
}

/**
 * Asks of a day's coins that were paid at once what the release job asks of
 * a hold (`voidReason`, `releaseDueHolds`), and takes them back where it
 * would have voided one (RULES E15a, D-150).
 *
 * Only for as long as the hold would have lasted: a row is answerable for
 * the tier's ⚙ `trust.holdHours` after it was paid, so paying at once moves
 * the coins forward and nothing else — what escrow caught, this catches; a
 * day found wanting after the window is what a released hold always was, a
 * matter for the operator's own tools. Rows from a released hold carry a
 * `holdId` and were judged as holds; they are not asked again.
 *
 *  - day unverified now → every answerable row of the day
 *  - a hard flag, not dismissed, raised after a row was paid → those rows
 *    (a flag already there when it was paid was already weighed)
 *  - `force` (an operator confirming a flag, T7) → every answerable row
 *
 * In shadow mode (T9) only `force` takes anything; the rest is logged as
 * `holds.would_claw_back`, the way a hold that would have been voided is
 * paid and counted. Once per day: the day's `clawback` stamp says it has
 * been done, and the reversal's unique reference says it twice.
 */
export async function settleInstantStepCredits(
  userId: string,
  localDay: string,
  options: { now?: Date; force?: string; actor?: string } = {},
): Promise<InstantSettlement> {
  const now = options.now ?? new Date();
  const none: InstantSettlement = { outcome: 'none', reason: null, owed: 0, taken: 0, short: 0 };
  const day = await ActivityDailyModel.findById(`${userId}:${localDay}`, { verified: 1, clawback: 1 }).lean();
  if (day?.clawback) return { ...none, outcome: 'already_done', reason: day.clawback.reason ?? null };

  const hours = await windowHours(userId);
  const since = Number.isFinite(hours) ? new Date(now.getTime() - hours * 3_600_000) : new Date(0);
  const rows = await CoinLedgerModel.find(
    {
      userId,
      source: 'steps',
      referenceType: 'activity_day',
      referenceId: new RegExp(`^${localDay}:`),
      holdId: null,
      amountMc: { $gt: 0 },
      createdAt: { $gte: since },
    },
    { amountMc: 1, createdAt: 1 },
  ).lean();
  if (rows.length === 0) return none;

  let reason: string | null = null;
  let answerable = rows;
  if (options.force) {
    reason = options.force;
  } else if (day && day.verified === false) {
    reason = 'day_unverified';
  } else {
    const firstPaid = rows.reduce((a, b) => (a.createdAt < b.createdAt ? a : b)).createdAt;
    const flag = await FraudFlagModel.findOne(
      { userId, localDay, severity: 'hard', status: { $ne: 'dismissed' }, createdAt: { $gt: firstPaid } },
      { createdAt: 1, kind: 1 },
    ).sort({ createdAt: 1 }).lean();
    if (flag) {
      reason = 'new_flag';
      answerable = rows.filter(row => row.createdAt < flag.createdAt!);
    }
  }
  const owedMc = answerable.reduce((total, row) => total + row.amountMc, 0);
  if (!reason || owedMc === 0) return { ...none, outcome: 'clean' };

  const config = await getConfig();
  if (config.trust.shadow && !options.force) {
    logger.info({ userId, localDay, reason, owedMc }, 'holds.would_claw_back');
    return { outcome: 'would_claw_back', reason, owed: toCoins(owedMc), taken: 0, short: 0 };
  }

  const result = await clawbackStepDay({ userId, localDay, amountMc: owedMc, reason, actor: options.actor });
  // Stamped whatever the ledger said, so a run that died between the two is
  // finished by the next one rather than asked again for ever.
  await ActivityDailyModel.updateOne(
    { _id: `${userId}:${localDay}`, clawback: { $exists: false } },
    {
      $set: {
        clawback: {
          at: now, reason, owedMc, takenMc: Math.round(result.taken * 1000), shortMc: Math.round(result.short * 1000),
          ledgerId: result.ledgerId, actor: options.actor ?? 'system',
        },
      },
    },
  );
  if (result.short > 0) {
    // Spent before the day was found wanting: what escrow would have kept.
    logger.warn({ userId, localDay, reason, shortMc: Math.round(result.short * 1000) }, 'holds.clawback_short');
  }
  return {
    outcome: result.status === 'already_done' ? 'already_done' : 'clawed_back',
    reason, owed: result.owed, taken: result.taken, short: result.short,
  };
}

/**
 * The `releaseHolds` job (RULES E15): every hold whose window has passed is
 * paid out, unless the day has since been found wanting, in which case it is
 * voided with the reason. A hold with no `releaseAfter` waits for a person
 * (the restricted tier's manual review) and is never touched here.
 *
 * In shadow mode (T9) nothing is voided on a flag — the flags are not yet
 * trusted to cost anyone anything — but each one that would have been is
 * logged, so the thresholds can be judged on what they would have done.
 */
export async function releaseDueHolds(now = new Date()): Promise<ReleaseResult> {
  const config = await getConfig();
  const result: ReleaseResult = { released: 0, voided: 0, wouldVoid: 0, awaitingReview: 0, wouldAwaitReview: 0 };
  const due = await CoinHoldModel.find({ status: 'held', releaseAfter: { $ne: null, $lte: now } })
    .sort({ releaseAfter: 1 })
    .limit(BATCH)
    .lean();

  for (const hold of due) {
    try {
      const reason = await voidReason(hold);
      if (reason && !config.trust.shadow) {
        if ((await voidHold(hold._id, reason)) === 'voided') result.voided += 1;
        continue;
      }
      if (reason) {
        result.wouldVoid += 1;
        logger.info({ holdId: hold._id, userId: hold.userId, reason }, 'holds.would_void');
      } else if (await awaitsReview(hold)) {
        // Waiting is a cost too, so shadow mode only says it would have.
        if (!config.trust.shadow) {
          result.awaitingReview += 1;
          continue;
        }
        result.wouldAwaitReview += 1;
        logger.info({ holdId: hold._id, userId: hold.userId }, 'holds.would_await_review');
      }
      if ((await release(hold._id)) === 'released') result.released += 1;
    } catch (err) {
      // One hold that cannot move must not stop the rest; it is due again next hour.
      logger.error({ err, holdId: hold._id }, 'holds.release_failed');
    }
  }
  return result;
}

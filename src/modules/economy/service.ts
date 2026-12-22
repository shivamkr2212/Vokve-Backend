import type { ClientSession } from 'mongoose';
import { getConfig } from '../../config/remote.js';
import { withTransaction } from '../../db/mongo.js';
import { ApiError } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { toCoins, toMilli } from '../../lib/coins.js';
import { logger } from '../../lib/logger.js';
import { balanceRaised } from './events.js';
import { CoinBalanceModel, CoinDailyCapModel, CoinHoldModel, CoinLedgerModel, type CoinSource } from './models.js';

/**
 * The only door to the ledger (RULES D1, D-03). Five verbs:
 *   credit   — pay coins now (workout, streak, challenge, referral, refund; steps of a clean day, D-150)
 *   hold     — escrow coins (steps), released or voided later
 *   release  — move a hold into the ledger
 *   debit    — spend coins (purchase, streak restore)
 *   clawback — take back a day's step coins paid at once, when the day is later found wanting
 * Each is one MongoDB transaction and idempotent by (user, source, referenceType, referenceId).
 */

export interface EarnEvent {
  userId: string;
  source: Exclude<CoinSource, 'purchase'>;
  referenceType: string;
  referenceId: string;
  /** In coins. Converted to milli-coins here. */
  amount: number;
  title: string;
  localDay: string;
  /** Skip the daily ceiling — refunds and leaderboard payouts only (RULES E8d). */
  exemptFromCap?: boolean;
  actor?: string;
  deviceId?: string;
  appVersion?: string;
}

export interface EarnResult {
  granted: number;
  requested: number;
  capped: number;
  status: 'credited' | 'held' | 'already_done' | 'cap_reached';
  ledgerId?: string;
  holdId?: string;
}

// ─── Caps ──────────────────────────────────────────────────────────────────

interface CapDecision { grantMc: number; cappedMc: number }

/**
 * Consumes daily-cap headroom atomically. The conditional filter on
 * `totalMc` (and the per-source counter) is what stops two concurrent
 * credits from both passing (BACKEND §8.2.1). Partial grants are allowed;
 * the remainder is recorded as capped and dropped (RULES E8b).
 */
async function applyCaps(event: EarnEvent, requestedMc: number, session: ClientSession): Promise<CapDecision> {
  if (event.exemptFromCap || requestedMc <= 0) return { grantMc: requestedMc, cappedMc: 0 };

  const config = await getConfig();
  const dailyCapMc = toMilli(config.coins.dailyCap);
  const sourceCapCoins = (config.coins.sourceCaps as Record<string, number | undefined>)[event.source];
  const sourceCapMc = sourceCapCoins === undefined ? dailyCapMc : toMilli(sourceCapCoins);
  const id = `${event.userId}:${event.localDay}`;

  await CoinDailyCapModel.updateOne(
    { _id: id },
    { $setOnInsert: { _id: id, userId: event.userId, localDay: event.localDay, totalMc: 0, cappedMc: 0 } },
    { upsert: true, session },
  );

  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = await CoinDailyCapModel.findById(id).session(session).lean();
    const usedTotal = doc?.totalMc ?? 0;
    const usedSource = (doc?.bySource as unknown as Record<string, number> | undefined)?.[event.source] ?? 0;
    const grantMc = Math.max(0, Math.min(requestedMc, dailyCapMc - usedTotal, sourceCapMc - usedSource));
    const cappedMc = requestedMc - grantMc;

    if (grantMc === 0) {
      await CoinDailyCapModel.updateOne({ _id: id }, { $inc: { cappedMc } }, { session });
      return { grantMc: 0, cappedMc };
    }

    const updated = await CoinDailyCapModel.updateOne(
      {
        _id: id,
        totalMc: { $lte: dailyCapMc - grantMc },
        $or: [{ [`bySource.${event.source}`]: { $exists: false } }, { [`bySource.${event.source}`]: { $lte: sourceCapMc - grantMc } }],
      },
      { $inc: { totalMc: grantMc, [`bySource.${event.source}`]: grantMc, cappedMc } },
      { session },
    );
    if (updated.modifiedCount === 1) return { grantMc, cappedMc };
    // Someone else consumed headroom between the read and the write — re-read.
  }
  throw new ApiError(409, 'CAP_CONTENTION', 'Please try again in a moment.');
}

// ─── Verbs ─────────────────────────────────────────────────────────────────

export async function credit(event: EarnEvent): Promise<EarnResult> {
  const requestedMc = toMilli(event.amount);
  if (requestedMc <= 0) return { granted: 0, requested: event.amount, capped: 0, status: 'already_done' };

  const result = await creditInTransaction(event, requestedMc);
  // After the commit, never inside it: a listener reads the balance it
  // is being told about (RULES M12).
  if (result.status === 'credited') await balanceRaised(event.userId);
  return result;
}

function creditInTransaction(event: EarnEvent, requestedMc: number): Promise<EarnResult> {
  return withTransaction(async session => {
    const existing = await CoinLedgerModel.findOne(refFilter(event)).session(session).lean();
    if (existing) return { granted: toCoins(existing.amountMc), requested: event.amount, capped: 0, status: 'already_done', ledgerId: existing._id };

    const { grantMc, cappedMc } = await applyCaps(event, requestedMc, session);
    if (grantMc === 0) {
      logger.info({ userId: event.userId, source: event.source, requestedMc }, 'economy.cap_reached');
      return { granted: 0, requested: event.amount, capped: toCoins(cappedMc), status: 'cap_reached' };
    }

    const ledgerId = newId('led');
    await CoinLedgerModel.create([{
      _id: ledgerId, userId: event.userId, amountMc: grantMc, source: event.source,
      title: cappedMc > 0 ? `${event.title} (daily limit reached)` : event.title,
      referenceType: event.referenceType, referenceId: event.referenceId,
      actor: event.actor ?? 'system', deviceId: event.deviceId, appVersion: event.appVersion,
    }], { session });
    await CoinBalanceModel.updateOne(
      { _id: event.userId },
      { $inc: { balanceMc: grantMc, lifetimeEarnedMc: grantMc }, $set: { lastCreditAt: new Date() } },
      { upsert: true, session },
    );
    return { granted: toCoins(grantMc), requested: event.amount, capped: toCoins(cappedMc), status: 'credited', ledgerId };
  });
}

export async function hold(event: EarnEvent, releaseAfter: Date | null): Promise<EarnResult> {
  const requestedMc = toMilli(event.amount);
  if (requestedMc <= 0) return { granted: 0, requested: event.amount, capped: 0, status: 'already_done' };

  return withTransaction(async session => {
    const existing = await CoinHoldModel.findOne(refFilter(event)).session(session).lean();
    if (existing) return { granted: toCoins(existing.amountMc), requested: event.amount, capped: 0, status: 'already_done', holdId: existing._id };

    // Holds consume the cap on the day earned (RULES E8a).
    const { grantMc, cappedMc } = await applyCaps(event, requestedMc, session);
    if (grantMc === 0) return { granted: 0, requested: event.amount, capped: toCoins(cappedMc), status: 'cap_reached' };

    const holdId = newId('hld');
    await CoinHoldModel.create([{
      _id: holdId, userId: event.userId, amountMc: grantMc, source: event.source, title: event.title,
      referenceType: event.referenceType, referenceId: event.referenceId, releaseAfter, status: 'held',
    }], { session });
    await CoinBalanceModel.updateOne({ _id: event.userId }, { $inc: { pendingMc: grantMc } }, { upsert: true, session });
    return { granted: toCoins(grantMc), requested: event.amount, capped: toCoins(cappedMc), status: 'held', holdId };
  });
}

export async function release(holdId: string): Promise<'released' | 'noop'> {
  const released = await withTransaction(async session => {
    const h = await CoinHoldModel.findOneAndUpdate({ _id: holdId, status: 'held' }, { $set: { status: 'released' } }, { session, new: true });
    if (!h) return null;
    await CoinLedgerModel.create([{
      _id: newId('led'), userId: h.userId, amountMc: h.amountMc, source: h.source, title: h.title,
      referenceType: h.referenceType, referenceId: h.referenceId, holdId: h._id,
    }], { session });
    await CoinBalanceModel.updateOne(
      { _id: h.userId },
      { $inc: { balanceMc: h.amountMc, pendingMc: -h.amountMc, lifetimeEarnedMc: h.amountMc }, $set: { lastCreditAt: new Date() } },
      { session },
    );
    return { userId: h.userId };
  });
  if (!released) return 'noop';
  await balanceRaised(released.userId);
  return 'released';
}

export async function voidHold(holdId: string, reason: string): Promise<'voided' | 'noop'> {
  return withTransaction(async session => {
    const h = await CoinHoldModel.findOneAndUpdate({ _id: holdId, status: 'held' }, { $set: { status: 'voided', reason } }, { session, new: true });
    if (!h) return 'noop';
    await CoinBalanceModel.updateOne({ _id: h.userId }, { $inc: { pendingMc: -h.amountMc } }, { session });
    return 'voided';
  });
}

export interface StepClawback {
  status: 'clawed_back' | 'nothing_to_take' | 'already_done';
  /** What the day's coins came to. */
  owed: number;
  /** What the balance gave back. */
  taken: number;
  /** What it could not: coins already spent. Left for a person to answer (D-150). */
  short: number;
  ledgerId: string | null;
}

/**
 * Takes back step coins that were paid at once for a day later found wanting
 * (RULES E15a, D-150) — what voiding the hold did when they were held.
 *
 * A compensating row, never an edit (RULES E2), in the shape every reversal
 * has: `refund`, `adjustment`, `reversal:activity_day:<day>`, so the history
 * says which day it is about (E17) and the unique index makes it once per
 * day. The balance cannot go below zero, so coins already spent are not
 * taken: the row is what the balance held, and the rest is returned as
 * `short` for the caller to record. `lifetimeEarned` is left alone — it is
 * the sum of the positive rows (E5) — and so is the daily ceiling, as a
 * voided hold leaves it.
 */
export async function clawbackStepDay(
  input: { userId: string; localDay: string; amountMc: number; reason: string; actor?: string },
): Promise<StepClawback> {
  const owed = toCoins(input.amountMc);
  const referenceId = `reversal:activity_day:${input.localDay}`;
  return withTransaction(async session => {
    const existing = await CoinLedgerModel.findOne({ userId: input.userId, source: 'refund', referenceType: 'adjustment', referenceId })
      .session(session).lean();
    if (existing) return { status: 'already_done', owed, taken: toCoins(-existing.amountMc), short: 0, ledgerId: existing._id };

    const balance = await CoinBalanceModel.findById(input.userId).session(session).lean();
    const takeMc = Math.max(0, Math.min(input.amountMc, balance?.balanceMc ?? 0));
    if (takeMc === 0) return { status: 'nothing_to_take', owed, taken: 0, short: owed, ledgerId: null };

    // Conditional like every debit (E4): a spend that landed since the read
    // fails the transaction here and it runs again on the balance that is left.
    const after = await CoinBalanceModel.findOneAndUpdate(
      { _id: input.userId, balanceMc: { $gte: takeMc } },
      { $inc: { balanceMc: -takeMc } },
      { session, new: true },
    ).lean();
    if (!after) throw new ApiError(409, 'BALANCE_MOVED', 'The balance moved; try again.');

    const ledgerId = newId('led');
    await CoinLedgerModel.create([{
      _id: ledgerId, userId: input.userId, amountMc: -takeMc, source: 'refund',
      title: 'Step coins reversed — the day failed its checks',
      referenceType: 'adjustment', referenceId, actor: input.actor ?? 'system',
    }], { session });
    logger.info({ userId: input.userId, localDay: input.localDay, reason: input.reason, owedMc: input.amountMc, takenMc: takeMc }, 'economy.step_clawback');
    return { status: 'clawed_back', owed, taken: toCoins(takeMc), short: toCoins(input.amountMc - takeMc), ledgerId };
  });
}

export interface SpendIntent {
  userId: string;
  source: 'purchase' | 'streak';
  referenceType: string;
  referenceId: string;
  amount: number;
  title: string;
  idempotencyKey?: string;
  deviceId?: string;
  appVersion?: string;
}

export interface DebitResult {
  ledgerId: string;
  balance: number;
  /** The event was already paid for: the earlier row is the answer, nothing moved now. */
  replayed: boolean;
}

/** Conditional `$gte` on the balance is the overspend guard (RULES E4, D-03). */
export async function debit(intent: SpendIntent): Promise<DebitResult> {
  return withTransaction(session => debitInSession(intent, session));
}

/**
 * `debit()` inside a transaction the caller already holds, for a spend that
 * must land together with the thing it buys — a streak restore's protected
 * days (RULES S7). Either both commit or neither does.
 */
export async function debitInSession(intent: SpendIntent, session: ClientSession): Promise<DebitResult> {
  const amountMc = toMilli(intent.amount);
  if (amountMc <= 0) throw new ApiError(422, 'INVALID_AMOUNT', 'Nothing to spend.');

  const existing = await CoinLedgerModel.findOne(refFilter(intent)).session(session).lean();
  if (existing) {
    const bal = await CoinBalanceModel.findById(intent.userId).session(session).lean();
    return { ledgerId: existing._id, balance: toCoins(bal?.balanceMc ?? 0), replayed: true };
  }
  const bal = await CoinBalanceModel.findOneAndUpdate(
    { _id: intent.userId, balanceMc: { $gte: amountMc } },
    { $inc: { balanceMc: -amountMc } },
    { session, new: true },
  ).lean();
  if (!bal) {
    const current = await CoinBalanceModel.findById(intent.userId).session(session).lean();
    const balance = toCoins(current?.balanceMc ?? 0);
    throw new ApiError(422, 'INSUFFICIENT_COINS', `You need ${fmt(intent.amount - balance)} more coins for this.`, { required: intent.amount, balance });
  }
  const ledgerId = newId('led');
  await CoinLedgerModel.create([{
    _id: ledgerId, userId: intent.userId, amountMc: -amountMc, source: intent.source, title: intent.title,
    referenceType: intent.referenceType, referenceId: intent.referenceId, idempotencyKey: intent.idempotencyKey ?? null,
    actor: 'user', deviceId: intent.deviceId, appVersion: intent.appVersion,
  }], { session });
  return { ledgerId, balance: toCoins(bal.balanceMc), replayed: false };
}

function refFilter(e: { userId: string; source: string; referenceType: string; referenceId: string }) {
  return { userId: e.userId, source: e.source, referenceType: e.referenceType, referenceId: e.referenceId };
}

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

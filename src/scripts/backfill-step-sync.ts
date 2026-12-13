import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectMongo, disconnectMongo } from '../db/mongo.js';
import { DeviceModel } from '../modules/devices/models.js';
import { CoinBalanceModel } from '../modules/economy/models.js';

/**
 * Backfills `coin_balances.lastStepSyncAt` from the installs that have
 * already reported (RULES E9).
 *
 *   npm run coins:backfill-sync -- --dry    # count, change nothing
 *   npm run coins:backfill-sync
 *
 * The idle-expiry window used to run from the newest credit and now runs
 * from the newest step sync, which the ingest path stamps as it accepts a
 * snapshot. Every member who synced *before* that shipped has no stamp, so
 * without this they look like a member who has never synced and stay on the
 * old credit clock until their next upload — which for someone who last
 * earned eighty-five days ago means a wallet swept while their phone was
 * reporting every single day. Run it once, with the deploy.
 *
 * Revoked installs count: the question is whether this member has ever
 * reported, and a phone they have since replaced reported all the same.
 * Being generous here costs a member nothing and being strict costs them
 * their balance.
 *
 * Idempotent. A wallet that already carries a stamp is left alone, so a
 * second run cannot drag a live one backwards, and a wallet that does not
 * exist yet is skipped rather than created — nothing with no coins in it can
 * expire, and its first credit will arrive with a fresh clock anyway.
 */
export interface BackfillResult {
  /** Members with at least one install that has reported. */
  members: number;
  /** Wallets with no stamp yet — what a dry run would stamp. */
  pending: number;
  /** Wallets actually stamped; 0 on a dry run. */
  stamped: number;
  dry: boolean;
}

/** The backfill itself, for the command below and the panel's script catalogue. */
export async function backfillStepSync(options: { dry: boolean }): Promise<BackfillResult> {
  const synced = await DeviceModel.aggregate<{ _id: string; at: Date }>([
    { $match: { 'stepSync.uploadedAt': { $ne: null } } },
    { $group: { _id: '$userId', at: { $max: '$stepSync.uploadedAt' } } },
  ]);

  if (synced.length === 0) return { members: 0, pending: 0, stamped: 0, dry: options.dry };

  // `lastStepSyncAt: null` also matches the documents written before the
  // field existed, which have no such key at all.
  const pending = await CoinBalanceModel.countDocuments({
    _id: { $in: synced.map(row => row._id) },
    lastStepSyncAt: null,
  });

  if (options.dry) return { members: synced.length, pending, stamped: 0, dry: true };

  const result = await CoinBalanceModel.bulkWrite(
    synced.map(row => ({
      updateOne: {
        filter: { _id: row._id, lastStepSyncAt: null },
        update: { $set: { lastStepSyncAt: row.at } },
      },
    })),
  );
  return { members: synced.length, pending, stamped: result.modifiedCount, dry: false };
}

async function main(): Promise<void> {
  const dry = process.argv.slice(2).includes('--dry');
  const result = await backfillStepSync({ dry });

  if (result.members === 0) {
    console.log('No install has reported yet; nothing to backfill.');
  } else if (dry) {
    console.log(`${result.members} member(s) have reported; ${result.pending} wallet(s) would be stamped.`);
  } else {
    console.log(`Stamped ${result.stamped} wallet(s) from ${result.members} member(s) that have reported.`);
  }
}

/** Run as a command, not imported: the scheduler's catalogue imports `backfillStepSync`. */
const runAsCommand = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (runAsCommand) {
  connectMongo()
    .then(main)
    .catch(err => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    })
    .finally(disconnectMongo);
}

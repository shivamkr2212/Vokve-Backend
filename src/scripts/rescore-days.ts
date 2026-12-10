import mongoose from 'mongoose';
import { connectMongo, disconnectMongo } from '../db/mongo.js';
import { getConfig } from '../config/remote.js';
import { resummariseDeviceDay } from '../modules/activity/ingest.service.js';
import { DeviceDayModel } from '../modules/activity/models.js';
import { dismissFlag, rescoreDay } from '../modules/admin/fraud.service.js';
import { CoinHoldModel } from '../modules/economy/models.js';
import { FraudFlagModel } from '../modules/integrity/models.js';

/**
 * Judges a member's days again under the step rules standing now (D-139),
 * from the evidence the server already holds — nothing is asked of the phone.
 *
 *   npm run steps:rescore -- --user usr_… --days 2026-12-08,2026-12-10           # says what it would do
 *   npm run steps:rescore -- --user usr_… --days 2026-12-08,2026-12-10 --apply   # does it
 *
 * For each day, oldest first (a day's checks read the days before it):
 *
 *   1. each phone's evidence is built again from its kept raw snapshot
 *      (⚙ `activity.rawSnapshotRetentionDays`), so the day has the motion
 *      samples D-139 reads and is summarised the way a new upload would be;
 *   2. the day is scored again through the panel's own re-score (audited;
 *      coins only for what is newly owed, RULES A4's high-water mark);
 *   3. a `motion_non_walk` flag still open on it is dismissed with a note —
 *      the rule that raised it is retired, and an open hard flag would
 *      still void the day's holds once shadow mode ends.
 *
 * Writes to the database `MONGODB_URI` names (`.env`) — read the first line
 * it prints before adding `--apply`.
 */

const ACTOR = 'script:steps-rescore';
const RETIRED_KINDS = ['motion_non_walk'];
const NOTE = 'Rule retired (D-139): a bad motion sample now costs its own minutes, not the day. Day scored again.';

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const userId = arg('user');
  const days = (arg('days') ?? '').split(',').map(day => day.trim()).filter(Boolean).sort();
  if (!userId || days.length === 0 || days.some(day => !/^\d{4}-\d{2}-\d{2}$/.test(day))) {
    throw new Error('Usage: npm run steps:rescore -- --user <userId> --days YYYY-MM-DD[,YYYY-MM-DD…] [--apply]');
  }
  const uri = process.env.MONGODB_URI ?? '';
  const host = uri.replace(/^mongodb(\+srv)?:\/\/([^@]*@)?/, '').split(/[/?]/)[0];
  const database = mongoose.connection.db?.databaseName ?? '?';
  console.log(`\n${apply ? 'Re-scoring' : 'Dry run against'} ${host} / ${database} — ${userId}, ${days.join(', ')}\n`);
  await getConfig();

  for (const day of days) {
    const phones = await DeviceDayModel.find({ userId, localDay: day }, { deviceId: 1 }).lean();
    if (phones.length === 0) {
      console.log(`${day}: no phone sent this day — skipped.`);
      continue;
    }
    for (const { deviceId } of phones) {
      const result = await resummariseDeviceDay(deviceId, day, apply);
      if (!result) {
        console.log(`${day} ${deviceId}: raw snapshot gone — scored on the evidence already stored.`);
        continue;
      }
      const read = (m: typeof result.after) =>
        `${m.stepWindows} samples: walk ${m.walk}, still ${m.still}, shake ${m.shake}, other ${m.other}`;
      console.log(`${day} ${deviceId}\n  stored: ${read(result.before)}\n  now:    ${read(result.after)} (${result.windowsReclassified} stored windows re-labelled)`);
    }

    const open = await FraudFlagModel.find({ userId, localDay: day, kind: { $in: RETIRED_KINDS }, status: 'open' }, { kind: 1 }).lean();
    if (!apply) {
      console.log(`  would re-score the day${open.length > 0 ? ` and dismiss ${open.map(f => f.kind).join(', ')}` : ''}\n`);
      continue;
    }

    const scored = await rescoreDay(ACTOR, userId, day);
    for (const flag of open) await dismissFlag(ACTOR, flag._id, NOTE);
    const holds = await CoinHoldModel.find({ userId, source: 'steps', referenceId: new RegExp(`^${day}:`) }, { title: 1, status: 1 }).lean();
    console.log(
      `  before: verified ${scored.before.verified}, ${scored.before.verifiedSteps} steps` +
        `\n  after:  verified ${scored.after.verified}, ${scored.after.verifiedSteps} steps, hard [${scored.after.hardRejects.join(', ')}], flags [${scored.after.flags.join(', ')}]` +
        (open.length > 0 ? `\n  dismissed: ${open.map(f => f.kind).join(', ')}` : '') +
        `\n  step holds: ${holds.map(h => `${h.title} (${h.status})`).join('; ') || 'none'}\n`,
    );
  }
  if (!apply) console.log('Run again with --apply to make the change.\n');
}

connectMongo()
  .then(main)
  .catch(err => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(disconnectMongo);

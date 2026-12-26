import { z } from 'zod';
import { unpinRetiredDefaults } from '../config/retired.js';
import { raiseAlert } from '../lib/alerts.js';
import { takeBackup } from '../lib/backup.js';
import { purgeScheduledDeletions } from '../modules/account/service.js';
import { nudgeStaleSyncs } from '../modules/activity/nudge.job.js';
import { announceDueOrders } from '../modules/commerce/orderNews.service.js';
import { retryDueRefunds } from '../modules/commerce/refunds.service.js';
import { expireUnpaidOrders } from '../modules/commerce/service.js';
import { sweepWishlistGoals } from '../modules/commerce/wishlistGoals.service.js';
import { releaseDueHolds } from '../modules/economy/holds.service.js';
import { expireIdleWallets, warnExpiringWallets } from '../modules/economy/wallet.service.js';
import { sweepReminders } from '../modules/hydration/reminders.job.js';
import { closeDueWeeks } from '../modules/leaderboard/service.js';
import { runAutomations } from '../modules/notifications/automations.service.js';
import { flushDeferredPushes } from '../modules/notifications/service.js';
import { warnStreaksAtRisk } from '../modules/streak/service.js';
import { sweepFleetAlerts } from '../modules/telemetry/alerts.job.js';
import { sweepLatency } from '../modules/telemetry/latency.service.js';
import { auditCoins } from '../scripts/audit-coins.js';
import { backfillStepSync } from '../scripts/backfill-step-sync.js';
import { reconcileCoins, reconcileScope } from '../scripts/reconcile-coins.js';
import { reindexUsers } from '../scripts/reindex-users.js';

/**
 * Everything the scheduler can run (spec: cron-jobs §1–2).
 *
 * Scripts are code, registered here with typed parameters, and nothing
 * else can be run: the panel picks a script and fills in its parameters,
 * it never supplies code. A script that backs a built-in job carries that
 * job's code default (`builtIn`), which the scheduler seeds once and the
 * panel can reschedule or reset to.
 */

export interface ScriptParam {
  key: string;
  label: string;
  help?: string;
  type: 'boolean' | 'number' | 'string' | 'enum';
  default?: boolean | number | string;
  required?: boolean;
  min?: number;
  max?: number;
  maxLength?: number;
  options?: { value: string; label: string }[];
}

export interface ScriptContext {
  /** The tick time (scheduled) or the click time (manual). */
  now: Date;
  trigger: 'schedule' | 'manual';
  actor: string | null;
  /** Aborted on timeout; long loops should check it. */
  signal: AbortSignal;
  /** Captured onto the run: the last 200 lines, each cut to 500 characters. */
  log(line: string): void;
}

export const SCRIPT_CATEGORIES = ['Economy', 'Messages', 'Commerce', 'Members', 'Fitness', 'System'] as const;
export type ScriptCategory = (typeof SCRIPT_CATEGORIES)[number];

export interface ScriptDefinition {
  key: string;
  label: string;
  description: string;
  category: ScriptCategory;
  /** Moves money or coins, deletes data, changes config or indexes — needs `jobs.dangerous`. */
  danger: boolean;
  params: ScriptParam[];
  timeoutMs: number;
  /** False for the scripts behind a built-in job: one schedule each, the built-in's. */
  allowCustomJobs: boolean;
  builtIn?: { jobId: string; name: string; schedule: string; timezone: string; group: string; order: number };
  run(params: Record<string, unknown>, ctx: ScriptContext): Promise<unknown>;
}

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

type Daily = { group: 'daily'; schedule: '0 0 * * *' };
type Hourly = { group: 'hourly'; schedule: '0 * * * *' };
/** The jobs on a clock of their own. A group each: none may wait on another's work, nor hold it up. */
type Upkeep = { group: 'reminders'; schedule: '* * * * *' } | { group: 'orders'; schedule: '*/5 * * * *' } | { group: 'watch'; schedule: '*/10 * * * *' } | { group: 'backup'; schedule: '30 21 * * *' };

/** A built-in job's script, with the fields every one of them shares filled in. */
function builtIn(
  spec: Omit<ScriptDefinition, 'params' | 'allowCustomJobs' | 'builtIn' | 'timeoutMs' | 'danger'> & {
    danger?: boolean;
    timeoutMs?: number;
    job: (Daily | Hourly | Upkeep) & { name: string; order: number };
  },
): ScriptDefinition {
  const { job, ...rest } = spec;
  return {
    danger: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    ...rest,
    params: [],
    allowCustomJobs: false,
    builtIn: { jobId: spec.key, name: job.name, schedule: job.schedule, timezone: 'UTC', group: job.group, order: job.order },
  };
}

const DAILY = { group: 'daily', schedule: '0 0 * * *' } as const;
const HOURLY = { group: 'hourly', schedule: '0 * * * *' } as const;

export const SCRIPTS: readonly ScriptDefinition[] = [
  // ─── Daily, in order ──────────────────────────────────────────────────────
  // The warnings go out before the sweep, so a wallet on its last day is
  // told "tonight" rather than being emptied without a word.
  builtIn({
    key: 'coin-expiry-warn',
    label: 'Warn wallets about to expire',
    description: 'Tells members whose coins expire soon, before the expiry sweep runs.',
    category: 'Economy',
    job: { ...DAILY, name: 'Coin expiry warnings', order: 1 },
    run: () => warnExpiringWallets(),
  }),
  builtIn({
    key: 'coin-expiry',
    label: 'Expire idle wallets',
    description: 'Empties the wallets of members whose phone has stopped reporting for longer than the idle window.',
    category: 'Economy',
    danger: true,
    job: { ...DAILY, name: 'Coin expiry', order: 2 },
    run: () => expireIdleWallets(),
  }),
  builtIn({
    key: 'account-purge',
    label: 'Purge deleted accounts',
    description: 'Erases the accounts whose deletion grace period has run out.',
    category: 'Members',
    danger: true,
    job: { ...DAILY, name: 'Account purge', order: 3 },
    run: () => purgeScheduledDeletions(),
  }),

  // ─── Hourly, in order ─────────────────────────────────────────────────────
  // Each is idempotent over its own rows, and running on two instances at
  // once only means the work is split, not doubled.
  builtIn({
    key: 'flush-deferred-pushes',
    label: 'Send deferred pushes',
    description: 'Sends the pushes held back for quiet hours once each member is out of them.',
    category: 'Messages',
    job: { ...HOURLY, name: 'Deferred pushes', order: 1 },
    run: () => flushDeferredPushes(),
  }),
  builtIn({
    key: 'expire-unpaid-orders',
    label: 'Expire unpaid orders',
    description: 'Releases the stock held by orders that were never paid for.',
    category: 'Commerce',
    job: { ...HOURLY, name: 'Unpaid orders', order: 2 },
    run: () => expireUnpaidOrders(),
  }),
  // Money owed back that has not gone through yet — the gateway refused or
  // timed out, or the process stopped between a cancel and its refund
  // (RULES R6). Each row backs off on its own clock, so hourly is a ceiling.
  builtIn({
    key: 'retry-refunds',
    label: 'Retry refunds',
    description: 'Retries the refunds the payment gateway refused or timed out on.',
    category: 'Commerce',
    job: { ...HOURLY, name: 'Refund retries', order: 3 },
    run: () => retryDueRefunds(),
  }),
  // Step coins out of escrow once their window has passed (RULES E15). A
  // hold is moved by a conditional update, so two instances split the work.
  builtIn({
    key: 'release-holds',
    label: 'Release coin holds',
    description: 'Moves step coins out of escrow once their holding window has passed.',
    category: 'Economy',
    job: { ...HOURLY, name: 'Coin holds', order: 4 },
    run: () => releaseDueHolds(),
  }),
  // Installs that are counting but not reporting (RULES A28): a silent push
  // each, and the member told after three days of it. Its own cooldown is
  // stamped per install, so an hourly tick does not mean an hourly push.
  builtIn({
    key: 'sync-nudge',
    label: 'Nudge stale step syncs',
    description: 'Wakes installs that are counting steps but not reporting them, and tells the member after three days.',
    category: 'Fitness',
    job: { ...HOURLY, name: 'Sync nudges', order: 5 },
    run: () => nudgeStaleSyncs(),
  }),
  // The evening nudge for a streak not yet covered today (RULES S10): each
  // user in the hour that is 19:00 for them, told once a day.
  builtIn({
    key: 'streak-at-risk',
    label: 'Warn streaks at risk',
    description: 'The evening nudge for members whose streak is not yet covered today.',
    category: 'Fitness',
    job: { ...HOURLY, name: 'Streak at risk', order: 6 },
    run: () => warnStreaksAtRisk(),
  }),
  // Last week's board, frozen and paid a few hours into Monday in each
  // country's zone (RULES L6, L10). A week already closed is skipped.
  builtIn({
    key: 'leaderboard-close',
    label: 'Close leaderboard weeks',
    description: "Freezes and pays last week's leaderboard in each country once its week is over.",
    category: 'Fitness',
    job: { ...HOURLY, name: 'Leaderboard close', order: 7 },
    run: () => closeDueWeeks(),
  }),
  // The automated messages and the operator's scheduled ones, each at the
  // member's own local hour (RULES M11). Every message is keyed to its
  // occasion, so a second instance running the same hour writes nothing.
  builtIn({
    key: 'automations',
    label: 'Send automated messages',
    description: "Sends the automated and scheduled messages due at each member's local hour.",
    category: 'Messages',
    job: { ...HOURLY, name: 'Automated messages', order: 8 },
    run: () => runAutomations(),
  }),
  // Saved rewards the wallet now covers, for what no credit announces — a
  // restock, a price cut — and goals to re-arm (RULES M12).
  builtIn({
    key: 'wishlist-goals',
    label: 'Wishlist goals',
    description: 'Tells members when a saved reward has come within reach through a restock or price cut.',
    category: 'Commerce',
    job: { ...HOURLY, name: 'Wishlist goals', order: 9 },
    run: () => sweepWishlistGoals(),
  }),
  // Whether the app is working, for everybody (RULES P17). Last, because it
  // reads what the jobs above have just written — a nudge sent this tick is
  // part of the push-delivery figure on the next one.
  builtIn({
    key: 'fleet-alerts',
    label: 'Fleet health alerts',
    description: 'Checks whether the app is working for everybody and raises an alert when it is not.',
    category: 'System',
    job: { ...HOURLY, name: 'Fleet alerts', order: 10 },
    run: () => sweepFleetAlerts(),
  }),

  // ─── Every minute ─────────────────────────────────────────────────────────
  // A reminder the member set for 07:15 has to go at 07:15, and an hourly job
  // can only ever be right on the hour. It claims each minute in Mongo before
  // sending (RULES Y6), so two instances racing the same minute means one of
  // them sends. The sweep's own catch-up covers a minute lost to a slow run.
  // The timeout is under a minute so one slow sweep cannot sit on the next.
  builtIn({
    key: 'hydration-reminders',
    label: 'Hydration reminders',
    description: 'Sends the water reminders members set for this minute.',
    category: 'Fitness',
    timeoutMs: 50_000,
    job: { group: 'reminders', schedule: '* * * * *', name: 'Hydration reminders', order: 1 },
    run: (_params, ctx) => sweepReminders(ctx.now),
  }),

  // ─── Every five minutes ───────────────────────────────────────────────────
  // The news of an order goes out as it is placed; this sends what did not
  // get through then (RULES R30). Hourly would be too late to be told of one.
  builtIn({
    key: 'order-news',
    label: 'Send missed order alerts',
    description: 'Sends the new-order messages (to the team, and the receipt to the buyer) that did not go through when the order was placed.',
    category: 'Commerce',
    timeoutMs: 4 * 60_000,
    job: { group: 'orders', schedule: '*/5 * * * *', name: 'Order alerts', order: 1 },
    run: (_params, ctx) => announceDueOrders(ctx.now),
  }),

  // ─── Upkeep ───────────────────────────────────────────────────────────────
  builtIn({
    key: 'api-speed-alerts',
    label: 'API speed alerts',
    description: 'Raises an alert when an API route is slow (p95) or failing.',
    category: 'System',
    timeoutMs: 60_000,
    job: { group: 'watch', schedule: '*/10 * * * *', name: 'API speed alerts', order: 1 },
    run: (_params, ctx) => sweepLatency(ctx.now),
  }),
  // 03:00 in India, when the fewest members are walking.
  builtIn({
    key: 'database-backup',
    label: 'Back up the database',
    description: 'Copies the whole database to the private backup bucket. Takes nothing until BACKUP_S3_BUCKET is set.',
    category: 'System',
    timeoutMs: 60 * 60_000,
    job: { group: 'backup', schedule: '30 21 * * *', name: 'Database backup', order: 1 },
    async run(_params, ctx) {
      try {
        return await takeBackup({ now: ctx.now, signal: ctx.signal, log: line => ctx.log(line) });
      } catch (err) {
        // Said out loud: a backup that quietly stopped is found on the day it is needed.
        await raiseAlert({
          key: 'backup.failed',
          severity: 'critical',
          title: 'The database backup failed',
          lines: [err instanceof Error ? err.message.slice(0, 300) : String(err), 'The next one is tomorrow night; run it by hand from the panel once this is fixed.'],
          path: '/dashboard/jobs',
        });
        throw err;
      }
    },
  }),

  // ─── Catalogue only ───────────────────────────────────────────────────────
  {
    key: 'coins-audit',
    label: 'Audit the coin books',
    description:
      'Checks every wallet against its ledger, the daily ceiling and the challenge payouts. Changes nothing; raises a warning alert when it finds something.',
    category: 'Economy',
    danger: false,
    params: [
      { key: 'alertOnFindings', label: 'Alert on findings', help: 'Raise a warning alert when anything is wrong.', type: 'boolean', default: true },
    ],
    timeoutMs: DEFAULT_TIMEOUT_MS,
    allowCustomJobs: true,
    async run(params, ctx) {
      const findings = await auditCoins();
      const byCheck: Record<string, number> = {};
      for (const finding of findings) byCheck[finding.check] = (byCheck[finding.check] ?? 0) + 1;
      ctx.log(findings.length === 0 ? 'Every book balances.' : `${findings.length} finding(s): ${JSON.stringify(byCheck)}`);
      if (findings.length > 0 && params.alertOnFindings) {
        await raiseAlert({
          key: 'coins.audit',
          severity: 'warning',
          title: 'The coin audit found problems',
          lines: [`${findings.length} finding(s)`, ...Object.entries(byCheck).map(([check, n]) => `${check}: ${n}`)],
          path: '/dashboard/jobs',
        });
      }
      return { findings: findings.length, byCheck, sample: findings.slice(0, 50) };
    },
  },
  {
    key: 'coins-reconcile',
    label: 'Reconcile the coin books',
    description:
      'Puts right what the coin audit found: reverses challenge payouts made after the grace, and records a top-up for one named wallet holding coins its ledger never recorded. Dry unless "Apply" is on.',
    category: 'Economy',
    danger: true,
    params: [
      { key: 'apply', label: 'Apply', help: 'Off: say what would be written. On: write it.', type: 'boolean', default: false },
      {
        key: 'retro',
        label: 'Late challenge payouts',
        help: 'Reverse challenge coins paid after the grace. Implied when no member is named below.',
        type: 'boolean',
        default: false,
      },
      { key: 'drift', label: 'Member for drift', help: 'A member id: record a top-up for coins their wallet holds that the ledger never recorded.', type: 'string', maxLength: 64 },
    ],
    timeoutMs: DEFAULT_TIMEOUT_MS,
    allowCustomJobs: true,
    async run(params, ctx) {
      const drift = typeof params.drift === 'string' && params.drift !== '' ? params.drift : null;
      const result = await reconcileCoins({ apply: Boolean(params.apply), ...reconcileScope(Boolean(params.retro), drift) });
      for (const write of result.writes) {
        ctx.log(`${result.apply ? 'wrote' : 'would write'} ${write.userId} ${write.amountMc / 1000} coins ${write.referenceType}:${write.referenceId} — ${write.why}`);
      }
      return {
        applied: result.apply,
        writes: result.writes.length,
        alreadyDone: result.alreadyDone.length,
        remainingFindings: result.remaining?.length ?? null,
        unhandled: result.unhandled.length,
        sample: result.writes.slice(0, 50),
      };
    },
  },
  {
    key: 'config-retired-defaults',
    label: 'Unpin retired config defaults',
    description: "Unpins stored config that is exactly an older build's default, so it follows the code again. Lists anything else naming the old domain.",
    category: 'System',
    danger: true,
    params: [{ key: 'apply', label: 'Apply', help: 'Off: say what would change. On: change it.', type: 'boolean', default: false }],
    timeoutMs: DEFAULT_TIMEOUT_MS,
    allowCustomJobs: true,
    async run(params, ctx) {
      const report = await unpinRetiredDefaults(Boolean(params.apply));
      for (const row of report.unpinned) ctx.log(`${params.apply ? 'unpinned' : 'would unpin'} ${row.path} (was ${JSON.stringify(row.was)})`);
      for (const row of report.kept) ctx.log(`kept ${row.path}: ${JSON.stringify(row.value)}`);
      return { applied: Boolean(params.apply), ...report };
    },
  },
  {
    key: 'coins-backfill-sync',
    label: 'Backfill step-sync stamps',
    description: "Stamps each wallet's last step sync from the installs that have already reported, so idle expiry measures from the phone, not the last credit.",
    category: 'Economy',
    danger: true,
    params: [{ key: 'dry', label: 'Dry run', help: 'Count, change nothing.', type: 'boolean', default: true }],
    timeoutMs: DEFAULT_TIMEOUT_MS,
    allowCustomJobs: true,
    async run(params, ctx) {
      const result = await backfillStepSync({ dry: Boolean(params.dry) });
      ctx.log(`${result.members} member(s) have reported; ${result.pending} wallet(s) unstamped; ${result.stamped} stamped.`);
      return result;
    },
  },
  {
    key: 'users-reindex',
    label: 'Rebuild the member indexes',
    description: "Makes the users collection's indexes match the code: drops the ones it no longer declares and builds the ones it does.",
    category: 'System',
    danger: true,
    params: [],
    timeoutMs: DEFAULT_TIMEOUT_MS,
    allowCustomJobs: true,
    run: (_params, ctx) => reindexUsers(line => ctx.log(line)),
  },
];

const BY_KEY = new Map(SCRIPTS.map(script => [script.key, script]));

export function getScript(key: string): ScriptDefinition | undefined {
  return BY_KEY.get(key);
}

/** The scripts that back a built-in job, in the order their jobs run. */
export const BUILT_IN_SCRIPTS = SCRIPTS.filter(
  (script): script is ScriptDefinition & { builtIn: NonNullable<ScriptDefinition['builtIn']> } => Boolean(script.builtIn),
);

export function builtInScriptFor(jobId: string) {
  return BUILT_IN_SCRIPTS.find(script => script.builtIn.jobId === jobId);
}

/**
 * The zod schema for a script's parameters, built from the same descriptors
 * the panel draws its form from, so the two cannot drift apart. Unknown keys
 * are refused; a missing key takes its default.
 */
export function paramsSchema(params: readonly ScriptParam[]) {
  const shape: Record<string, z.ZodType> = {};
  for (const param of params) {
    let field: z.ZodType;
    switch (param.type) {
      case 'boolean':
        field = z.boolean();
        break;
      case 'number': {
        let number = z.number();
        if (param.min !== undefined) number = number.min(param.min);
        if (param.max !== undefined) number = number.max(param.max);
        field = number;
        break;
      }
      case 'string': {
        let string = z.string().trim().max(param.maxLength ?? 200);
        if (param.required) string = string.min(1, 'Required.');
        field = string;
        break;
      }
      case 'enum': {
        const values = (param.options ?? []).map(option => option.value);
        field = z.string().refine(value => values.includes(value), `Pick one of: ${values.join(', ')}.`);
        break;
      }
    }
    if (param.default !== undefined) field = field.default(param.default as never);
    else if (!param.required) field = field.optional();
    shape[param.key] = field;
  }
  return z.object(shape).strict();
}

/** What a script runs with when nobody chose anything. */
export function defaultParams(script: ScriptDefinition): Record<string, unknown> {
  const result = paramsSchema(script.params).safeParse({});
  return result.success ? (result.data as Record<string, unknown>) : {};
}

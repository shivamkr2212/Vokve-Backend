import mongoose from 'mongoose';
import { env } from './config/env.js';
import { connectMongo, disconnectMongo } from './db/mongo.js';
import { getKV } from './db/redis.js';
import { closeCronQueue, cronQueueConfigured, prepareSchedules } from './jobs/queue.js';
import { startCronWorker, type CronWorkerHandle } from './jobs/worker.js';
import { alertOnOpenBreakers } from './lib/breakerAlerts.js';
import { logger } from './lib/logger.js';
import { configurePlayIntegrityFromEnv } from './lib/playIntegrity.js';
import { configurePushFromEnv } from './lib/push.js';
import { stopTracing } from './tracing.js';

/**
 * The job worker (spec: cron-bullmq §3): `npm run worker`, run under PM2 as
 * `vokve-worker`. It is the only process that runs scheduled jobs and
 * "Run now"; the API only puts them on the queue.
 *
 * It needs what the scripts need — Mongo, the push provider (reminders,
 * nudges), Play Integrity config — configured the same way `index.ts` does.
 */
async function main() {
  logger.info(`starting vokve-worker (${env.NODE_ENV})…`);
  await connectMongo();
  getKV();
  const push = await configurePushFromEnv();
  await configurePlayIntegrityFromEnv();
  await prepareSchedules('worker');
  alertOnOpenBreakers();

  let handle: CronWorkerHandle | null = null;
  if (cronQueueConfigured()) {
    handle = startCronWorker();
    logger.info(
      { db: mongoose.connection.name, concurrency: env.CRON_WORKER_CONCURRENCY, prefix: env.BULLMQ_PREFIX, push: push ? 'FCM' : 'off', instanceId: handle.instanceId },
      'vokve-worker is taking jobs',
    );
  } else {
    // Stays up rather than exiting: PM2 would only restart it in a loop.
    // The panel shows the worker offline until Redis is configured.
    logger.error('vokve-worker has no REDIS_URL — it is idle and NO scheduled job will run until one is set');
  }

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'worker shutting down — letting running jobs finish');
    await handle?.stop().catch(err => logger.error({ err }, 'worker.stop_failed'));
    await closeCronQueue();
    await stopTracing();
    await getKV().quit();
    await disconnectMongo();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch(err => {
  logger.fatal({ err }, 'worker failed to start');
  process.exit(1);
});

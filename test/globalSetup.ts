import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { RedisMemoryServer } from 'redis-memory-server';
import type { TestProject } from 'vitest/node';

/**
 * One throwaway Mongo and one throwaway Redis for the whole run — no
 * Docker, neither on the machine. Files run one at a time and `setup.ts`
 * empties the database between tests, so they can share it; a sharded run
 * (`vitest --shard`) is a process per shard, and each starts its own.
 *
 * Redis is for the tests that need BullMQ (spec: cron-bullmq §7); its URL
 * goes to the job queue as `CRON_REDIS_URL`, while the rate limits stay in
 * memory. Both addresses reach the test files through `inject()`.
 */
let mongo: MongoMemoryReplSet | undefined;
let redis: RedisMemoryServer | undefined;

export async function setup(project: TestProject) {
  // Transactions need a replica set — a single-node one is enough.
  [mongo, redis] = await Promise.all([
    MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } }),
    RedisMemoryServer.create(),
  ]);
  project.provide('mongoUri', mongo.getUri('vokve_test'));
  project.provide('cronRedisUrl', `redis://${await redis.getHost()}:${await redis.getPort()}`);
}

export async function teardown() {
  await Promise.all([mongo?.stop(), redis?.stop()]);
}

declare module 'vitest' {
  export interface ProvidedContext {
    mongoUri: string;
    cronRedisUrl: string;
  }
}

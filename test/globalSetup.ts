import { RedisMemoryServer } from 'redis-memory-server';
import type { TestProject } from 'vitest/node';

/**
 * One throwaway Redis for the whole run, for the tests that need BullMQ
 * (spec: cron-bullmq §7) — no Docker, no Redis on the machine. Its URL goes
 * to the test files through `inject('cronRedisUrl')`; `setup.ts` hands it to
 * the job queue as `CRON_REDIS_URL`, while the rate limits stay in memory.
 */
let server: RedisMemoryServer | undefined;

export async function setup(project: TestProject) {
  server = await RedisMemoryServer.create();
  project.provide('cronRedisUrl', `redis://${await server.getHost()}:${await server.getPort()}`);
}

export async function teardown() {
  await server?.stop();
}

declare module 'vitest' {
  export interface ProvidedContext {
    cronRedisUrl: string;
  }
}

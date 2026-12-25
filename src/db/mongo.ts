import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';

/**
 * How long one read may run for a member (RULES D14). The app stops waiting
 * after 15 s, so past this the database is working for nobody. Set by the
 * API alone — a job may honestly need longer.
 */
export const API_QUERY_TIMEOUT_MS = 20_000;

export async function connectMongo(uri = env.MONGODB_URI, options: { queryTimeoutMs?: number } = {}): Promise<void> {
  mongoose.set('strictQuery', true);
  if (options.queryTimeoutMs) mongoose.set('maxTimeMS', options.queryTimeoutMs);
  await mongoose.connect(uri, {
    autoIndex: true,
    // The driver's defaults are 30 s to find a server and no limit at all on
    // waiting for a free connection: a database that is gone, or a pool that
    // is spent, held every request until the phone had given up on it.
    serverSelectionTimeoutMS: 8_000,
    connectTimeoutMS: 10_000,
    waitQueueTimeoutMS: 10_000,
  });
  logger.info({ db: mongoose.connection.name }, 'mongo connected');
}

export async function disconnectMongo(): Promise<void> {
  await mongoose.disconnect();
}

/** Every coin movement runs inside one of these (RULES D1). */
export async function withTransaction<T>(fn: (session: mongoose.ClientSession) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession();
  try {
    let result!: T;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

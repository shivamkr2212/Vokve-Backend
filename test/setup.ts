import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, inject } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.OTP_DEV_ECHO = 'true';
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret';
// The operator's door is open in tests, so the admin API can be exercised.
process.env.ADMIN_API_KEY = 'test-admin-key-test-admin-key';
delete process.env.REDIS_URL;
// The job queue (BullMQ) needs a real Redis: the one `globalSetup.ts` started.
// Each file gets its own key prefix, so no file sees another's queue.
process.env.CRON_REDIS_URL = inject('cronRedisUrl');
process.env.BULLMQ_PREFIX = `t${process.pid}${Math.random().toString(36).slice(2, 8)}`;
// No reaching out to a real mail server either. A developer's own `.env`
// carries working SMTP credentials, and every `signUpAndRegister` sends the
// email OTP — so a full run was quietly sending hundreds of real emails and
// then failing with `EMAIL_UNAVAILABLE` once the provider rate-limited it.
// `auth.test.ts` stands up a capturing transport and sets these on `env`
// itself for the tests that are actually about email.
// Emptied rather than deleted: `config/env.ts` does `import 'dotenv/config'`,
// and dotenv fills a variable that is *missing* — it leaves one that is
// already set, even to ''. A delete here would simply be undone by `.env`.
process.env.SMTP_HOST = '';
process.env.SMTP_USER = '';
process.env.SMTP_PASS = '';
process.env.MAIL_FROM = '';
// And no live push provider: a developer's `.env` now carries a real Firebase
// service account, and a suite that initialised it would be one `sendPush`
// away from putting a test notification on a real phone. The tests that are
// about push stand up their own capturing transport (`setPushTransport`).
// Every form the resolver accepts has to be emptied, not just one — leaving
// the three keys set would hand the suite working credentials by the back door.
process.env.FIREBASE_PROJECT_ID = '';
process.env.FIREBASE_CLIENT_EMAIL = '';
process.env.FIREBASE_PRIVATE_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT = '';
// No reaching out to Google from a test: the revocation list is stubbed where it matters.
process.env.ATTESTATION_STATUS_URL = '';
process.env.PLAY_INTEGRITY_PROJECT_ID = '';
process.env.PLAY_INTEGRITY_CLIENT_EMAIL = '';
process.env.PLAY_INTEGRITY_PRIVATE_KEY = '';
process.env.PLAY_INTEGRITY_SERVICE_ACCOUNT = '';
delete process.env.PLAY_INTEGRITY_CLOUD_PROJECT_NUMBER;
// Nor to Apple's token endpoints: with the developer's own Sign in with
// Apple key in `.env`, any test that confirms with Apple would exchange a
// made-up code with Apple for real. `appleRevocation.test.ts` sets its own
// key and stubs the transport (RULES O16).
process.env.APPLE_TEAM_ID = '';
process.env.APPLE_KEY_ID = '';
process.env.APPLE_PRIVATE_KEY = '';
process.env.APPLE_REDIRECT_URI = '';
// Security knobs a developer's `.env` may carry: a second factor on the
// admin door, a CORS allowlist, a secret mid-rotation. Each changes what
// the suite's requests get back, so `security.test.ts` sets them itself.
process.env.ADMIN_TOTP_SECRET = '';
process.env.CORS_ORIGINS = '';
process.env.JWT_SECRET_PREVIOUS = '';
// Nor to the public website: a developer's `.env` may point the refresh hook
// at the live site. `contactDetails.test.ts` sets its own and stubs fetch.
process.env.SITE_REVALIDATE_URL = '';
process.env.SITE_REVALIDATE_SECRET = '';
// Nor to the owner's ops channels: a developer's `.env` carries the real
// Telegram bot, and the suite drives failure paths on purpose (no Apple key,
// Apple answering 503, a 500 route) — each of which raises an alert. Those
// landed on the owner's phone tagged "[test]". `alerting.test.ts` sets its
// own channels on `env` and stubs fetch.
process.env.OPS_TELEGRAM_BOT_TOKEN = '';
process.env.OPS_TELEGRAM_CHAT_ID = '';
process.env.OPS_WEBHOOK_URL = '';
process.env.OPS_EMAIL = '';

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  // Transactions need a replica set — a single-node one is enough.
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  process.env.MONGODB_URI = replSet.getUri('vokve_test');
  const { connectMongo } = await import('../src/db/mongo.js');
  await connectMongo(process.env.MONGODB_URI);
  await mongoose.connection.db!.admin().command({ ping: 1 });
  // Ensure indexes exist before tests rely on unique constraints.
  await Promise.all(Object.values(mongoose.models).map(m => m.syncIndexes()));
});

afterEach(async () => {
  // Counts a test left waiting (D-143) are written before the wipe, onto rows
  // about to go — never onto the next test's seeded row of the same id.
  const { flushCounters } = await import('../src/lib/counters.js');
  await flushCounters();
  const collections = await mongoose.connection.db!.collections();
  await Promise.all(collections.map(c => c.deleteMany({})));
  const { invalidateConfig } = await import('../src/config/remote.js');
  invalidateConfig();
  // The in-memory KV holds rate-limit counters, idempotency replays and
  // burned step-up tokens; each test starts with none of another's. In
  // tests `quit()` only empties the map — the instance stays usable.
  const { getKV } = await import('../src/db/redis.js');
  await getKV().quit();
  // And the per-member request ceiling, kept in this process (D-143).
  const { resetMemberLimit } = await import('../src/middleware/memberLimit.js');
  resetMemberLimit();
});

afterAll(async () => {
  const { closeCronQueue } = await import('../src/jobs/queue.js');
  await closeCronQueue();
  await mongoose.disconnect();
  await replSet?.stop();
});

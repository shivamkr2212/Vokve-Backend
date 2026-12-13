import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectMongo, disconnectMongo } from '../db/mongo.js';
import { UserModel } from '../modules/identity/models.js';

/**
 * Rebuilds the `users` indexes that Google sign-in changed (RULES O12).
 *
 *   npm run users:reindex
 *
 * Mongoose creates an index it does not find. It will not *alter* one it
 * does: a definition that changed in the code leaves the old index in
 * place on a database that has been running, silently, with no warning
 * anywhere. Two of them changed.
 *
 *  - **`phone`** was uniquely indexed and is now uniquely *sparse*
 *    indexed. An account that arrived through Google has no phone, and
 *    under the old index every one of them is the same missing value —
 *    so the first Google member signs in and the second is refused with
 *    a duplicate key error naming a field they were never asked for.
 *
 *  - **`googleId`** is new, unique and sparse.
 *
 * Safe to run more than once, and safe to run before anybody has signed
 * in with Google — it drops nothing that is not being replaced, and
 * `syncIndexes` builds exactly what the schema now says.
 *
 * Run it **before** the build that offers the Google button reaches
 * anybody. Afterwards is still a fix, but the people who hit it first
 * will have been told their account could not be created.
 */
export interface ReindexResult {
  dropped: unknown;
  indexes: { name: string; key: unknown; sparse: boolean; unique: boolean }[];
}

/** The rebuild itself, for the command below and the panel's script catalogue. */
export async function reindexUsers(log: (line: string) => void = () => {}): Promise<ReindexResult> {
  const before = await UserModel.collection.indexes();
  const phone = before.find(index => index.name === 'phone_1');
  log(`phone index before: ${phone ? JSON.stringify(phone) : 'none'}`);

  // `syncIndexes` drops indexes the schema no longer declares and
  // creates the ones it does — which, for a definition that merely
  // changed, means the old one goes and the new one is built.
  const dropped = await UserModel.syncIndexes();
  log(`dropped: ${JSON.stringify(dropped)}`);

  const after = await UserModel.collection.indexes();
  const indexes = after.map(index => ({ name: String(index.name), key: index.key, sparse: Boolean(index.sparse), unique: Boolean(index.unique) }));
  for (const index of indexes) {
    log(`  ${index.name}: ${JSON.stringify(index.key)}${index.sparse ? ' (sparse)' : ''}${index.unique ? ' (unique)' : ''}`);
  }
  return { dropped, indexes };
}

async function main(): Promise<void> {
  await connectMongo();
  try {
    await reindexUsers(line => console.log(line));
  } finally {
    await disconnectMongo();
  }
}

/** Run as a command, not imported: the scheduler's catalogue imports `reindexUsers`. */
const runAsCommand = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (runAsCommand) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

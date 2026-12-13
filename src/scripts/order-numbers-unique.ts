import mongoose from 'mongoose';
import { env } from '../config/env.js';

/**
 * Makes the order number unique in a database that already has orders (D-143).
 *
 *   npm run orders:unique-numbers             # says what it would do
 *   npm run orders:unique-numbers -- --apply  # does it
 *
 * The orders collection has carried a plain index on `number` since orders
 * began; the schema now asks for a unique one of the same name, which the
 * server cannot build over the old one, so on boot it is quietly skipped.
 * This swaps them. It first looks for two orders sharing a number — the old
 * random numbering could give one — and if there are any, lists them and
 * changes nothing: which order keeps its number is a person's call, since a
 * member may already have read it out to support.
 *
 * Nothing waits on it: checkouts number orders from a per-day counter that
 * never repeats, and the unique index is the backstop behind that.
 */
async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const collection = mongoose.connection.collection('orders');

  const shared = await collection.aggregate<{ _id: string; orders: string[] }>([
    { $match: { number: { $type: 'string' } } },
    { $group: { _id: '$number', orders: { $push: '$_id' }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
    { $sort: { _id: 1 } },
  ]).toArray();
  if (shared.length > 0) {
    console.log(`\n${shared.length} order number(s) are held by more than one order — nothing was changed:\n`);
    for (const row of shared) console.log(`  ${row._id.padEnd(18)} ${row.orders.join(', ')}`);
    console.log('\nDecide which order keeps each number and renumber the others, then run this again.\n');
    process.exitCode = 1;
    return;
  }

  const indexes = await collection.indexes();
  const current = indexes.find(index => index.name === 'number_1');
  if (current?.unique) {
    console.log('\nThe order number is already unique. Nothing to do.\n');
    return;
  }
  if (!apply) {
    console.log(`\nNo two orders share a number. Would ${current ? 'replace the plain index number_1 with' : 'create'} a unique index on number.`);
    console.log('Run again with --apply to do it.\n');
    return;
  }
  if (current) await collection.dropIndex('number_1');
  await collection.createIndex({ number: 1 }, { unique: true, name: 'number_1' });
  console.log('\nDone: number_1 is now unique.\n');
}

// No models and no automatic index builds: the server's own index build on
// boot would race this one over the same index, and this touches nothing
// but `orders`' indexes.
mongoose
  .connect(env.MONGODB_URI, { autoIndex: false, autoCreate: false })
  .then(main)
  .catch(err => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());

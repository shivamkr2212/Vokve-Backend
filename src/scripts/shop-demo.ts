import mongoose from 'mongoose';
import { connectMongo, disconnectMongo } from '../db/mongo.js';
import { DEMO_PRODUCTS, loadDemoCatalogue, removeDemoCatalogue } from '../seed/demoCatalogue.js';

/**
 * A hundred demo products for testing the shop (D-129).
 *
 *   npm run shop:demo                  # says which database, and what it would do
 *   npm run shop:demo -- --apply       # the standard structure + the 100 products
 *   npm run shop:demo -- --remove      # takes those 100 back out
 *
 * Writes to the database `MONGODB_URI` names — read the first line it
 * prints before adding `--apply`. Upload the photos (`<id>-1.jpg` …) on the
 * panel's Images page first, or run `--apply` again afterwards: each run
 * attaches photos to any demo product that has none, and changes nothing
 * else a member could have caused (stock, popularity).
 */
async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const remove = process.argv.includes('--remove');
  const { host, name } = mongoose.connection;
  console.log(`\nDatabase: ${name} on ${host}`);

  if (remove) {
    const { deleted, retired } = await removeDemoCatalogue();
    console.log(`Deleted ${deleted} demo product(s).`);
    if (retired.length > 0) console.log(`Retired ${retired.length} that an order holds: ${retired.join(', ')}`);
    console.log('');
    return;
  }

  const result = await loadDemoCatalogue({ dryRun: !apply });
  if (result.dryRun) {
    console.log(`Would add ${result.created} and update ${result.updated} of the ${result.products} demo products,`);
    console.log('after adding whatever of the standard structure is missing (Men, Women, Kids, Sports, Nutrition, Tech & Wearables).');
    console.log(`Photos already in the image library for ${result.withPhotos} of them.`);
    console.log('\nRun again with --apply to write them.\n');
    return;
  }

  const tree = result.tree!;
  console.log(
    `Standard structure: added ${tree.departments} department(s), ${tree.shelves} shelf/shelves, ${tree.subcategories} subcategories.`,
  );
  console.log(`Products: ${result.created} added, ${result.updated} updated; ${result.withPhotos} of ${DEMO_PRODUCTS.length} have photos.`);
  if (result.withPhotos < DEMO_PRODUCTS.length) {
    console.log('Upload the photos on the panel (Images → upload the folder), then run this again to attach them.');
  }
  if (result.failed.length > 0) {
    console.log(`\nSkipped ${result.failed.length}:`);
    for (const row of result.failed) console.log(`  ${row.id.padEnd(28)} ${row.reason}`);
    process.exitCode = 1;
  }
  console.log('');
}

connectMongo()
  .then(main)
  .catch(err => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(disconnectMongo);

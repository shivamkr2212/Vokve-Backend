import mongoose from 'mongoose';
import { connectMongo, disconnectMongo } from '../db/mongo.js';
import { deleteItem, retireItem } from '../modules/admin/catalogue.service.js';
import { deleteCategory, deleteDepartment } from '../modules/admin/categories.service.js';
import { OrderModel, ShopCategoryModel, ShopDepartmentModel, ShopItemModel } from '../modules/commerce/models.js';
import { adminDeleteFood } from '../modules/nutrition/admin.service.js';
import { FoodItemModel } from '../modules/nutrition/models.js';

/**
 * Empties the shop and the food library, to start them again from the panel
 * (D-137, owner: "saare product db se hta do or category bhi … Nutrition
 * wale food list bhi delete kr do").
 *
 *   npm run catalogue:clear                 # says which database, and what it would do
 *   npm run catalogue:clear -- --apply      # does it
 *
 * Writes to the database `MONGODB_URI` names (`.env`; the live one with
 * `DOTENV_CONFIG_PATH=.env.prod`) — read the first line it prints before
 * adding `--apply`.
 *
 * Every delete goes through the panel's own service, so it tidies what the
 * panel's buttons tidy (stock, baskets, saves, reviews, questions, views,
 * ads) and is audited. Two rules of the shop are kept rather than broken:
 *
 *   - **A product an order holds is never deleted** — it is retired and
 *     moved onto one hidden shelf, "Archived", so the order still links
 *     back to what was bought.
 *   - **The shop is never without a shelf**: a database with none gets the
 *     four it opened with on its next read (`ensureShelves`). The hidden
 *     "Archived" shelf is what stops them coming back; delete it on the
 *     panel once the new shelves exist.
 *
 * Members' own foods are theirs and are not touched; what anybody already
 * logged keeps its own copy of the figures (N2). Images in the library are
 * not touched either. `npm run seed` would put the 31 seeded products, the
 * shelves and the seeded foods back — do not run it on this database after.
 */

const ACTOR = 'script:catalogue-clear';
const NOTE = 'Catalogue cleared to start again (D-137)';
const ARCHIVE = 'archived';

export interface ClearReport {
  applied: boolean;
  products: number;
  /** Deleted, or to be. */
  productsDeleted: number;
  /** Held by an order: retired onto the hidden shelf instead. */
  productsArchived: string[];
  shelves: string[];
  departments: string[];
  foods: number;
  /** Members' own foods, never touched. */
  ownFoods: number;
  failed: string[];
}

/** What would go, or — with `apply` — what went. */
export async function clearCatalogue({ apply }: { apply: boolean }): Promise<ClearReport> {
  const [items, heldIds, shelves, departments, foods, ownFoods] = await Promise.all([
    ShopItemModel.find({}, { _id: 1 }).lean<{ _id: string }[]>(),
    OrderModel.distinct('items.itemId') as Promise<unknown[]>,
    ShopCategoryModel.find({}, { _id: 1, name: 1 }).lean<{ _id: string; name: string }[]>(),
    ShopDepartmentModel.find({}, { _id: 1, name: 1 }).lean<{ _id: string; name: string }[]>(),
    FoodItemModel.find({ ownerUserId: null }, { _id: 1 }).lean<{ _id: string }[]>(),
    FoodItemModel.countDocuments({ ownerUserId: { $ne: null } }),
  ]);
  const held = new Set(heldIds.map(String));
  const keep = items.filter(item => held.has(item._id));
  const drop = items.filter(item => !held.has(item._id));
  const doomedShelves = shelves.filter(shelf => shelf._id !== ARCHIVE);
  const report: ClearReport = {
    applied: apply,
    products: items.length,
    productsDeleted: drop.length,
    productsArchived: keep.map(item => item._id),
    shelves: doomedShelves.map(shelf => shelf.name),
    departments: departments.map(row => row.name),
    foods: foods.length,
    ownFoods,
    failed: [],
  };
  if (!apply) return report;

  // The hidden shelf first: it is what keeps the shop from refilling itself
  // with the four default shelves once the others are gone.
  await ShopCategoryModel.updateOne(
    { _id: ARCHIVE },
    {
      $setOnInsert: {
        _id: ARCHIVE, name: 'Archived', description: 'Hidden. Products old orders still point at.', icon: 'category',
        sort: 999, active: false, department: null, imageUrl: null, subcategories: [],
      },
    },
    { upsert: true },
  );

  let deleted = 0;
  for (const item of drop) {
    try {
      await deleteItem(ACTOR, item._id, NOTE);
      deleted += 1;
    } catch (error) {
      report.failed.push(`${item._id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  report.productsDeleted = deleted;
  for (const item of keep) {
    await retireItem(ACTOR, item._id, false, NOTE);
  }
  if (keep.length > 0) {
    await ShopItemModel.updateMany(
      { _id: { $in: keep.map(item => item._id) } },
      { $set: { category: ARCHIVE, subcategory: null, alsoIn: [], featured: false, isDeal: false } },
    );
  }

  const shelvesGone: string[] = [];
  for (const shelf of doomedShelves) {
    try {
      await deleteCategory(ACTOR, shelf._id, { note: NOTE });
      shelvesGone.push(shelf.name);
    } catch (error) {
      report.failed.push(`shelf ${shelf._id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  report.shelves = shelvesGone;
  for (const department of departments) {
    await deleteDepartment(ACTOR, department._id, { note: NOTE });
  }
  for (const food of foods) {
    await adminDeleteFood(ACTOR, String(food._id));
  }
  return report;
}

const list = (names: string[]) => (names.length > 0 ? ` (${names.join(', ')})` : '');

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const { host, name } = mongoose.connection;
  console.log(`\nDatabase: ${name} on ${host}`);

  const report = await clearCatalogue({ apply });
  const verb = apply ? 'Deleted' : 'Would delete';
  console.log(`${verb} ${report.productsDeleted} of ${report.products} product(s).`);
  if (report.productsArchived.length > 0) {
    console.log(`${report.productsArchived.length} held by an order ${apply ? 'were' : 'would be'} retired onto the hidden “Archived” shelf: ${report.productsArchived.join(', ')}`);
  }
  console.log(`${verb} ${report.shelves.length} shelf/shelves${list(report.shelves)}.`);
  console.log(`${verb} ${report.departments.length} department(s)${list(report.departments)}.`);
  console.log(`${verb} ${report.foods} food(s) from the library. Members' own foods (${report.ownFoods}) stay.`);
  if (report.failed.length > 0) {
    console.log(`\nNot done (${report.failed.length}):`);
    for (const line of report.failed) console.log(`  ${line}`);
    process.exitCode = 1;
  }
  console.log(apply ? '' : '\nNothing written. Run again with --apply to do it.\n');
}

const isEntry = process.argv[1]?.endsWith('catalogue-clear.ts') || process.argv[1]?.endsWith('catalogue-clear.js');
if (isEntry) {
  connectMongo()
    .then(main)
    .catch(err => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    })
    .finally(disconnectMongo);
}

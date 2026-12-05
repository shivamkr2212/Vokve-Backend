import { z } from 'zod';
import { getConfig } from '../../config/remote.js';
import { Errors } from '../../lib/errors.js';
import { shopModeInForce } from '../../lib/payments.js';
import { shopCategoryIconSchema } from '../../contracts/index.js';
import {
  CartModel,
  OrderModel,
  ShopCategoryModel,
  ShopDepartmentModel,
  ShopInventoryModel,
  ShopItemModel,
  WishlistModel,
} from '../commerce/models.js';
import { ensureShelves, listDepartmentRows, placementsOf, slugifyShelf, type Shelf } from '../commerce/shelves.js';
import { STARTER_TREE } from '../commerce/starterTree.js';
import { AuditLogModel } from '../platform/models.js';
import { mediaByName, nameKeyOf } from './media.service.js';

/**
 * The shelves, and everything an operator does to them (RULES R1, R9).
 *
 * The four top-level categories used to be a contract rather than data: a
 * zod enum the app validated every shop response against, so a fifth shelf
 * was a code change and an app release. They are rows now — `shop_categories`
 * — and the app is told each one's label and icon, so a shelf added this
 * afternoon draws itself on a phone installed last month.
 *
 * Two things still hold, and they are what the writes below are careful
 * about:
 *
 *   - **A slug is a key.** Every item's `category` is a shelf's `_id`, so a
 *     shelf is never renamed into a different slug: the label is what a
 *     member reads and the label is what changes. Deleting a shelf that has
 *     items on it means saying where they go.
 *   - **A subcategory is a name on the item.** The shelf lists them so the
 *     panel can offer a dropdown instead of a text box — which is what stops
 *     "T-Shirts" appearing beside "T-shirts" — but the item still carries
 *     the string, so renaming one is a write across the items that hold it,
 *     and renaming it onto a name already in use is how two are merged.
 */

const ICONS = shopCategoryIconSchema.removeCatch().options;

type Sold = { _id: string; units: number; goods: number; coinsUsed: number; moneyPaid: number; orders: number };

/** An order that happened: cancelled and refunded ones are not sales (RULES R10). */
const SOLD_STATUSES = ['placed', 'confirmed', 'shipped', 'delivered'];

/** The shelf by that slug, or a 404 naming it. */
async function shelfOr404(slug: string): Promise<Shelf> {
  const shelves = await ensureShelves();
  const shelf = shelves.find(row => row._id === slug);
  if (!shelf) throw Errors.notFound(`A “${slug}” shelf`);
  return shelf;
}

/** Two subcategory names are the same name when only their capitals differ. */
const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * What an item write is allowed to file itself under.
 *
 * Called by the catalogue before it saves an item, because a dropdown in
 * the panel is a convenience and not a guarantee: the API is also called by
 * hand, and a typo'd shelf would put an item somewhere no list reads.
 */
export async function assertShelf(category: string, subcategory?: string | null): Promise<void> {
  const shelves = await ensureShelves();
  const shelf = shelves.find(row => row._id === category);
  if (!shelf) {
    throw Errors.validation({
      category: `There is no “${category}” shelf. The shelves are: ${shelves.map(row => row._id).join(', ')} — add one on Categories first.`,
    });
  }
  if (subcategory) {
    const sub = shelf.subcategories.find(entry => sameName(entry.name, subcategory));
    if (!sub) {
      throw Errors.validation({
        subcategory: `“${subcategory}” is not a subcategory of ${shelf.name}${
          shelf.subcategories.length > 0 ? ` — it has ${shelf.subcategories.map(entry => entry.name).join(', ')}` : ', which has none yet'
        }.`,
      });
    }
  }
}

/** The department by that slug, or a 422 naming the ones there are (D-127). */
export async function assertDepartment(slug: string): Promise<void> {
  const departments = await listDepartmentRows();
  if (!departments.some(row => row._id === slug)) {
    throw Errors.validation({
      department: `There is no “${slug}” department. ${
        departments.length > 0 ? `The departments are: ${departments.map(row => row._id).join(', ')}.` : 'Add one on Categories first.'
      }`,
    });
  }
}

/**
 * A tile's photo as the operator gave it: a full address passes through,
 * and anything else is a name in the image library (`men-tile`,
 * `men-tile.jpg`, `tiles/men-tile.jpg` are one) — the same way a product
 * sheet names its pictures (RULES R18). A name the library has never heard
 * of is refused rather than drawing a broken tile.
 */
export async function resolveTileImage(value: string | null | undefined): Promise<string | null | undefined> {
  if (value === undefined) return undefined;
  const trimmed = (value ?? '').trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const url = (await mediaByName()).get(nameKeyOf(trimmed));
  if (!url) {
    throw Errors.validation({
      imageUrl: `No uploaded image called “${trimmed}”. Upload it in Images first, or paste the picture's full address.`,
    });
  }
  return url;
}

/**
 * Every shelf with what it is actually carrying, and every subcategory
 * under it.
 *
 * The whole catalogue is read rather than aggregated per shelf: it is a few
 * hundred rows at most, and reading it once makes the subcategory rollups —
 * a group-by on a name the item carries — arithmetic instead of one more
 * round trip per shelf.
 */
export async function listCategories() {
  const config = await getConfig();
  const [shelves, departments, items, stock, sold, saved, baskets] = await Promise.all([
    ensureShelves(),
    listDepartmentRows(),
    ShopItemModel.find(
      {},
      { title: 1, price: 1, category: 1, subcategory: 1, alsoIn: 1, active: 1, ratingAverage: 1, ratingCount: 1, popularity: 1 },
    ).lean(),
    ShopInventoryModel.find({}).lean(),
    OrderModel.aggregate<Sold>([
      { $match: { status: { $in: SOLD_STATUSES } } },
      { $unwind: '$items' },
      {
        $group: {
          _id: '$items.itemId',
          units: { $sum: '$items.quantity' },
          goods: { $sum: { $multiply: ['$items.price', '$items.quantity'] } },
          coinsUsed: { $sum: { $ifNull: ['$items.coinsUsed', 0] } },
          moneyPaid: { $sum: { $ifNull: ['$items.moneyPaid', 0] } },
          orders: { $sum: 1 },
        },
      },
    ]),
    WishlistModel.aggregate<{ _id: string; saves: number }>([{ $group: { _id: '$itemId', saves: { $sum: 1 } } }]),
    CartModel.aggregate<{ _id: string; units: number }>([
      { $unwind: '$lines' },
      { $group: { _id: '$lines.itemId', units: { $sum: '$lines.quantity' } } },
    ]),
  ]);

  const stockOf = new Map(stock.map(row => [row._id, row]));
  const soldOf = new Map(sold.map(row => [row._id, row]));
  const savedOf = new Map(saved.map(row => [row._id, row.saves]));
  const basketOf = new Map(baskets.map(row => [row._id, row.units]));

  const measure = (rows: typeof items) => {
    let onHandUnits = 0;
    let stockValue = 0;
    let out = 0;
    let low = 0;
    let units = 0;
    let goods = 0;
    let coinsUsed = 0;
    let moneyPaid = 0;
    let wanted = 0;
    let ratingSum = 0;
    let ratingCount = 0;
    for (const row of rows) {
      const inventory = stockOf.get(row._id);
      const onHand = inventory?.onHand ?? 0;
      const lowStockAt = inventory?.lowStockAt ?? 5;
      onHandUnits += onHand;
      stockValue += onHand * row.price;
      if (onHand === 0) out += 1;
      else if (onHand <= lowStockAt) low += 1;
      const sale = soldOf.get(row._id);
      units += sale?.units ?? 0;
      goods += sale?.goods ?? 0;
      coinsUsed += sale?.coinsUsed ?? 0;
      moneyPaid += sale?.moneyPaid ?? 0;
      wanted += (savedOf.get(row._id) ?? 0) + (basketOf.get(row._id) ?? 0);
      if ((row.ratingCount ?? 0) > 0) {
        ratingSum += (row.ratingAverage ?? 0) * (row.ratingCount ?? 0);
        ratingCount += row.ratingCount ?? 0;
      }
    }
    return {
      items: rows.length,
      active: rows.filter(row => row.active !== false).length,
      retired: rows.filter(row => row.active === false).length,
      outOfStock: out,
      lowStock: low,
      onHandUnits,
      /** Paise of stock sitting on the shelf, at selling price. */
      stockValue,
      unitsSold: units,
      /** Paise of goods sold, at the price each order charged. */
      goodsSold: goods,
      /** Whole coins and paise, as the till split them (RULES R11). */
      coinsUsed,
      moneyPaid,
      /** Saves plus basket units: what people want that is not an order yet. */
      wanted,
      rating: {
        average: ratingCount === 0 ? 0 : Math.round((ratingSum / ratingCount) * 10) / 10,
        count: ratingCount,
      },
    };
  };

  /** Items listed on a shelf (or one of its names) from somewhere else — `alsoIn` (D-127). */
  const listedHere = (slug: string, name?: string) =>
    items.filter(
      row =>
        row.category !== slug &&
        (row.alsoIn ?? []).some(place => place.category === slug && (name === undefined || place.subcategory === name)),
    ).length;

  const data = shelves.map(shelf => {
    const mine = items.filter(row => row.category === shelf._id);
    const department = departments.find(row => row._id === shelf.department) ?? null;
    return {
      /** The slug, which is what an item carries and what a filter sends. */
      category: shelf._id,
      name: shelf.name,
      description: shelf.description,
      icon: shelf.icon,
      sort: shelf.sort,
      /** A retired shelf is kept off the app: nothing on it is listed. */
      shelfActive: shelf.active,
      /** The department it hangs under, or null while nobody has placed it (D-127). */
      department: department?._id ?? null,
      /**
       * How an operator tells shelves apart: Men, Women and Kids each have a
       * "Clothing", so a dropdown reads "Men › Clothing" (D-127).
       */
      path: department ? `${department.name} › ${shelf.name}` : shelf.name,
      imageUrl: shelf.imageUrl,
      ...measure(mine),
      /** Items filed elsewhere and also listed here; the measures above are of what is filed here. */
      alsoListed: listedHere(shelf._id),
      subcategories: shelf.subcategories.map(sub => ({
        name: sub.name,
        sort: sub.sort,
        subActive: sub.active,
        ...measure(mine.filter(row => row.subcategory === sub.name)),
        alsoListed: listedHere(shelf._id, sub.name),
      })),
      /** Items on this shelf filed under no subcategory at all. */
      unfiled: mine.filter(row => !row.subcategory).length,
    };
  });

  /**
   * The top of the tree, each with what is found under it: every item
   * listed on any of its shelves, once (D-127).
   */
  const tree = departments.map(department => {
    const shelvesUnder = data.filter(shelf => shelf.department === department._id).map(shelf => shelf.category);
    const under = items.filter(row => placementsOf(row).some(place => shelvesUnder.includes(place.category)));
    return {
      department: department._id,
      name: department.name,
      description: department.description,
      icon: department.icon,
      imageUrl: department.imageUrl,
      sort: department.sort,
      departmentActive: department.active,
      shelves: shelvesUnder,
      ...measure(under),
    };
  });

  return {
    /** The glyphs a shelf may be drawn with, so the panel can offer them. */
    icons: ICONS,
    shop: {
      paymentMode: shopModeInForce(config.commerce.paymentMode),
      coinValuePaise: config.commerce.coinValuePaise,
      currency: config.commerce.currency,
    },
    totals: measure(items),
    /** Men, Women, Kids, Sports — what the shelves hang under (D-127). */
    departments: tree,
    /** Shelves under no department: the app lists them under "More". */
    unplaced: data.filter(shelf => shelf.department === null).map(shelf => shelf.category),
    data,
    nextCursor: null,
  };
}

// ─── The shelves themselves ────────────────────────────────────────────────

export const categoryBody = z
  .object({
    /** The slug every item will carry. Derived from the name when left out, and fixed once created. */
    slug: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{1,39}$/, 'A slug looks like yoga-pilates').optional(),
    /** What a member reads on the chip and the tile. */
    name: z.string().trim().min(1).max(40),
    description: z.string().trim().max(300).optional(),
    icon: z.enum(ICONS).optional(),
    sort: z.number().int().min(-10_000).max(10_000).optional(),
    active: z.boolean().optional(),
    /** The department it hangs under — Men, Women, Kids, Sports — or null to leave it unplaced (D-127). */
    department: z.string().trim().max(40).nullable().optional(),
    /** A library image name or a full address for its tile; null or empty draws the icon. */
    imageUrl: z.string().trim().max(500).nullable().optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export type CategoryBody = z.infer<typeof categoryBody>;

/** Everything but the slug, every field optional: the shelf is renamed, never re-keyed. */
export const categoryPatch = categoryBody.partial().omit({ slug: true }).strict();
export type CategoryPatch = z.infer<typeof categoryPatch>;

/** Adds a shelf. The slug is the key, so a second one by that slug is refused rather than merged. */
export async function createCategory(actor: string, body: CategoryBody) {
  const slug = body.slug ?? slugifyShelf(body.name);
  if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(slug)) {
    throw Errors.validation({ slug: `“${body.name}” does not make a slug — give one, like yoga-pilates.` });
  }
  const shelves = await ensureShelves();
  if (shelves.some(shelf => shelf._id === slug)) {
    throw Errors.validation({ slug: `There is already a “${slug}” shelf — ${shelves.find(shelf => shelf._id === slug)!.name}.` });
  }
  const department = body.department ? body.department : null;
  if (department) await assertDepartment(department);
  const imageUrl = (await resolveTileImage(body.imageUrl)) ?? null;

  await ShopCategoryModel.create({
    _id: slug,
    name: body.name,
    description: body.description ?? '',
    icon: body.icon ?? 'category',
    // Last on the row unless somebody says otherwise, so adding one never
    // reshuffles the shelves a member already knows.
    sort: body.sort ?? shelves.reduce((top, shelf) => Math.max(top, shelf.sort), 0) + 1,
    active: body.active ?? true,
    department,
    imageUrl,
    subcategories: [],
  });

  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.category_created', subjectType: 'shop_category', subjectId: slug,
    before: null,
    after: { slug, name: body.name, icon: body.icon ?? 'category', active: body.active ?? true, department, note: body.note ?? null },
  });

  return { created: true, slug, ...(await listCategories()) };
}

/**
 * Renames a shelf, moves it along the row, or takes it off the app.
 *
 * The slug is not here on purpose: it is what every item, every filter link
 * and every saved search carries, so changing it would file a shelf's items
 * under a shelf that does not exist. The label is the part a member reads.
 */
export async function updateCategory(actor: string, slug: string, body: CategoryPatch) {
  const before = await shelfOr404(slug);
  const { note, ...fields } = body;
  if (Object.keys(fields).length === 0) throw Errors.validation({ name: 'Nothing to change.' });
  if (fields.department === '') fields.department = null;
  if (fields.department) await assertDepartment(fields.department);
  const imageUrl = await resolveTileImage(fields.imageUrl);
  const set = { ...fields, ...(imageUrl === undefined ? {} : { imageUrl }) };

  await ShopCategoryModel.updateOne({ _id: slug }, { $set: set });

  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.category_updated', subjectType: 'shop_category', subjectId: slug,
    before: { name: before.name, icon: before.icon, sort: before.sort, active: before.active, department: before.department },
    after: { ...set, note: note ?? null },
  });

  return listCategories();
}

export const categoryDeleteBody = z
  .object({
    /** The shelf its items move to. Required while any item is still on this one. */
    moveTo: z.string().trim().min(1).max(40).nullable().optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export type CategoryDeleteBody = z.infer<typeof categoryDeleteBody>;

/**
 * Deletes a shelf.
 *
 * Guarded the way every delete in the panel is guarded: an item whose
 * `category` names a shelf that has gone is an item no filter finds and no
 * tile counts, so the items come first. Either the shelf is empty, or
 * `moveTo` says which shelf they go to and they are moved in the same
 * write. Retiring it instead (`active: false`) takes it off the app and
 * leaves everything where it is.
 */
export async function deleteCategory(actor: string, slug: string, body: CategoryDeleteBody) {
  const shelf = await shelfOr404(slug);
  const holding = await ShopItemModel.countDocuments({ category: slug });
  const moveTo = body.moveTo ?? null;

  if (holding > 0 && moveTo === null) {
    throw Errors.validation({
      moveTo: `${holding} item(s) are on ${shelf.name}, so deleting it would leave them on a shelf that does not exist. Say which shelf they move to, or retire this one instead.`,
    });
  }
  if (moveTo !== null) {
    if (moveTo === slug) throw Errors.validation({ moveTo: 'They cannot move to the shelf being deleted.' });
    await shelfOr404(moveTo);
  }

  const moved = holding > 0 ? await ShopItemModel.updateMany({ category: slug }, { $set: { category: moveTo, subcategory: null } }) : null;
  // The other doors onto it close with it (D-127): an item listed here from
  // its own shelf stays on that shelf and simply stops being listed here.
  // One moved onto `moveTo` that was also listed there is listed once.
  const unlisted = await ShopItemModel.updateMany({ 'alsoIn.category': slug }, { $pull: { alsoIn: { category: slug } } });
  if (moveTo !== null) await ShopItemModel.updateMany({ category: moveTo }, { $pull: { alsoIn: { category: moveTo, subcategory: null } } });
  await ShopCategoryModel.deleteOne({ _id: slug });

  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.category_deleted', subjectType: 'shop_category', subjectId: slug,
    before: { name: shelf.name, icon: shelf.icon, subcategories: shelf.subcategories.map(sub => sub.name), items: holding },
    after: { deleted: true, movedTo: moveTo, items: moved?.modifiedCount ?? 0, unlisted: unlisted.modifiedCount ?? 0, note: body.note ?? null },
  });

  return {
    deleted: true,
    /** Items that changed shelf, each one unfiled as it went: their old subcategory was this shelf's. */
    moved: moved?.modifiedCount ?? 0,
    movedTo: moveTo,
    ...(await listCategories()),
  };
}

// ─── Putting them in order ─────────────────────────────────────────────────

export const reorderBody = z
  .object({
    direction: z.enum(['up', 'down']),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export type ReorderBody = z.infer<typeof reorderBody>;

/**
 * The sequence `1 … n` with the item at `index` moved one place.
 *
 * Renumbering the whole row rather than swapping two numbers, because the
 * numbers are what the next shelf is inserted against: a row that has been
 * nudged a dozen times otherwise ends up `-3, 0, 0, 7, 7, 41`, where "one
 * place up" stops meaning anything and two shelves tie. After this the
 * numbers are the positions, which is also what the panel can show.
 *
 * A move off either end is the identity, so the first shelf's "up" is a
 * no-op rather than an error — the control is disabled there anyway, and a
 * 422 for pressing it twice quickly would be the wrong answer.
 */
function reordered<T>(all: readonly T[], index: number, direction: 'up' | 'down'): T[] {
  const to = direction === 'up' ? index - 1 : index + 1;
  const next = [...all];
  if (to < 0 || to >= all.length) return next;
  [next[index], next[to]] = [next[to], next[index]];
  return next;
}

/**
 * Moves a shelf one place along the row the member sees.
 *
 * The order is already the operator's — `sort` has been on the row and in
 * the form since the shop opened, and `ensureShelves` serves by it. What was
 * missing is this: a way to say "put this one first" without working out
 * which number does it, which is the only way anybody actually thinks about
 * the order of four shelves.
 */
export async function reorderCategory(actor: string, slug: string, body: ReorderBody) {
  const shelves = await ensureShelves();
  const index = shelves.findIndex(shelf => shelf._id === slug);
  if (index === -1) throw Errors.notFound(`A “${slug}” shelf`);

  // One place among its own department's shelves, which is the row a member
  // sees it in (D-127): swapping it with whichever shelf happens to sit next
  // to it in the whole list would, across a department boundary, change
  // nothing anybody can see. The whole list is still renumbered 1 … n.
  const department = shelves[index].department;
  const siblings = shelves.flatMap((shelf, at) => (shelf.department === department ? [at] : []));
  const position = siblings.indexOf(index);
  const other = siblings[body.direction === 'up' ? position - 1 : position + 1];
  const order = [...shelves];
  if (other !== undefined) [order[index], order[other]] = [order[other], order[index]];
  // Only the rows whose number actually changed, so an audit row and a write
  // are not spent on four shelves to move one.
  const writes = order
    .map((shelf, position) => ({ shelf, sort: position + 1 }))
    .filter(entry => entry.shelf.sort !== entry.sort);
  await Promise.all(
    writes.map(entry => ShopCategoryModel.updateOne({ _id: entry.shelf._id }, { $set: { sort: entry.sort } })),
  );

  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.category_reordered', subjectType: 'shop_category', subjectId: slug,
    before: { position: index + 1, order: shelves.map(shelf => shelf._id) },
    after: { position: order.findIndex(shelf => shelf._id === slug) + 1, order: order.map(shelf => shelf._id), note: body.note ?? null },
  });

  return listCategories();
}

/** The same, for a name inside one shelf's own list of subcategories. */
export async function reorderSubcategory(actor: string, slug: string, name: string, body: ReorderBody) {
  const shelf = await shelfOr404(slug);
  const index = shelf.subcategories.findIndex(sub => sameName(sub.name, name));
  if (index === -1) throw Errors.notFound(`A “${name}” under ${shelf.name}`);

  const order = reordered(shelf.subcategories, index, body.direction);
  await Promise.all(
    order.map((sub, position) =>
      sub.sort === position + 1
        ? null
        : ShopCategoryModel.updateOne(
            { _id: slug, 'subcategories.name': sub.name },
            { $set: { 'subcategories.$.sort': position + 1 } },
          ),
    ),
  );

  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.subcategory_reordered', subjectType: 'shop_category', subjectId: slug,
    before: { name: shelf.subcategories[index].name, position: index + 1 },
    after: {
      position: order.findIndex(sub => sameName(sub.name, name)) + 1,
      order: order.map(sub => sub.name),
      note: body.note ?? null,
    },
  });

  return listCategories();
}

// ─── The subcategories under them ──────────────────────────────────────────

/**
 * The other half of renaming a subcategory (D-127): items filed elsewhere
 * and *listed* under the old name follow it too, or a rename would quietly
 * drop them off the page. `to: null` lists them on the shelf with no name.
 */
async function renameListings(slug: string, from: string, to: string | null): Promise<void> {
  await ShopItemModel.updateMany(
    { alsoIn: { $elemMatch: { category: slug, subcategory: from } } },
    { $set: { 'alsoIn.$[place].subcategory': to } },
    { arrayFilters: [{ 'place.category': slug, 'place.subcategory': from }] },
  );
}

export const subcategoryCreateBody = z
  .object({
    name: z.string().trim().min(1).max(60),
    sort: z.number().int().min(-10_000).max(10_000).optional(),
    active: z.boolean().optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export type SubcategoryCreateBody = z.infer<typeof subcategoryCreateBody>;

/** Adds a name to a shelf's list, which is what the item form's second dropdown offers. */
export async function createSubcategory(actor: string, slug: string, body: SubcategoryCreateBody) {
  const shelf = await shelfOr404(slug);
  if (shelf.subcategories.some(sub => sameName(sub.name, body.name))) {
    throw Errors.validation({ name: `${shelf.name} already has a “${body.name}”.` });
  }

  await ShopCategoryModel.updateOne(
    { _id: slug },
    {
      $push: {
        subcategories: {
          name: body.name,
          sort: body.sort ?? shelf.subcategories.reduce((top, sub) => Math.max(top, sub.sort), 0) + 1,
          active: body.active ?? true,
        },
      },
    },
  );

  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.subcategory_created', subjectType: 'shop_category', subjectId: `${slug}:${body.name}`,
    before: null, after: { category: slug, name: body.name, note: body.note ?? null },
  });

  return { created: true, ...(await listCategories()) };
}

export const subcategoryPatchBody = z
  .object({
    /** The new name. Written across every item that holds the old one; an existing name merges the two. */
    name: z.string().trim().min(1).max(60).optional(),
    sort: z.number().int().min(-10_000).max(10_000).optional(),
    active: z.boolean().optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export type SubcategoryPatchBody = z.infer<typeof subcategoryPatchBody>;

/**
 * Renames a subcategory — and merges two by renaming one onto the other.
 *
 * The item carries the name, so this is two writes that have to agree: the
 * shelf's list, and every item filed under the old name. A member's basket
 * and a placed order are both untouched — a basket keys on the item's slug,
 * and an order carries its own snapshot of what was bought (RULES R11).
 */
export async function updateSubcategory(actor: string, slug: string, from: string, body: SubcategoryPatchBody) {
  const shelf = await shelfOr404(slug);
  const current = shelf.subcategories.find(sub => sameName(sub.name, from));
  if (!current) throw Errors.notFound(`A “${from}” subcategory under ${shelf.name}`);

  const to = body.name ?? current.name;
  const merging = to !== current.name ? shelf.subcategories.find(sub => sameName(sub.name, to)) : undefined;
  let moved = 0;

  if (to !== current.name) {
    const result = await ShopItemModel.updateMany({ category: slug, subcategory: current.name }, { $set: { subcategory: to } });
    moved = result.modifiedCount ?? 0;
    await renameListings(slug, current.name, to);
    if (merging) {
      // Two rows for one name would show the shelf twice and give the item
      // form two identical options, so the one being renamed goes.
      await ShopCategoryModel.updateOne({ _id: slug }, { $pull: { subcategories: { name: current.name } } });
    }
  }

  if (!merging) {
    const set: Record<string, unknown> = {};
    if (body.name !== undefined) set['subcategories.$.name'] = to;
    if (body.sort !== undefined) set['subcategories.$.sort'] = body.sort;
    if (body.active !== undefined) set['subcategories.$.active'] = body.active;
    if (Object.keys(set).length > 0) {
      await ShopCategoryModel.updateOne({ _id: slug, 'subcategories.name': current.name }, { $set: set });
    }
  }

  await AuditLogModel.create({
    actorType: 'admin', actorId: actor,
    action: merging ? 'shop.subcategory_merged' : 'shop.subcategory_renamed',
    subjectType: 'shop_category', subjectId: `${slug}:${current.name}`,
    before: { category: slug, name: current.name, sort: current.sort, active: current.active },
    after: { name: to, sort: body.sort ?? current.sort, active: body.active ?? current.active, items: moved, note: body.note ?? null },
  });

  return {
    moved,
    /** Set when the new name already had a row: this was a merge, not a rename. */
    mergedWith: merging ? to : null,
    ...(await listCategories()),
  };
}

export const subcategoryDeleteBody = z
  .object({
    /** Where its items are filed instead: another subcategory of the same shelf, or null to unfile them. */
    reassignTo: z.string().trim().max(60).nullable().default(null),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export type SubcategoryDeleteBody = z.infer<typeof subcategoryDeleteBody>;

/**
 * Removes a subcategory, and says where its items went.
 *
 * Unlike a shelf, there is nothing to guard against: an item with no
 * subcategory is a perfectly ordinary item, which is why `reassignTo` is
 * null by default. It is there for the other case — the name was a
 * duplicate, and the items belong under its neighbour.
 */
export async function deleteSubcategory(actor: string, slug: string, name: string, body: SubcategoryDeleteBody) {
  const shelf = await shelfOr404(slug);
  const current = shelf.subcategories.find(sub => sameName(sub.name, name));
  if (!current) throw Errors.notFound(`A “${name}” subcategory under ${shelf.name}`);

  const to = body.reassignTo === '' ? null : body.reassignTo;
  if (to !== null) {
    if (sameName(to, current.name)) throw Errors.validation({ reassignTo: 'That is the subcategory being deleted.' });
    if (!shelf.subcategories.some(sub => sameName(sub.name, to))) {
      throw Errors.validation({ reassignTo: `${shelf.name} has no “${to}” to move them to.` });
    }
  }

  const result = await ShopItemModel.updateMany({ category: slug, subcategory: current.name }, { $set: { subcategory: to } });
  await renameListings(slug, current.name, to);
  await ShopCategoryModel.updateOne({ _id: slug }, { $pull: { subcategories: { name: current.name } } });

  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.subcategory_deleted', subjectType: 'shop_category', subjectId: `${slug}:${current.name}`,
    before: { category: slug, name: current.name, items: result.matchedCount ?? 0 },
    after: { deleted: true, reassignedTo: to, items: result.modifiedCount ?? 0, note: body.note ?? null },
  });

  return {
    deleted: true,
    /** Items that were filed under it, now under `reassignedTo` or under nothing. */
    moved: result.modifiedCount ?? 0,
    reassignedTo: to,
    ...(await listCategories()),
  };
}

// ─── Moving items between shelves ──────────────────────────────────────────

export const subcategoryBody = z
  .object({
    category: z.string().trim().min(1).max(40),
    /** The name as it is typed on the items now. */
    from: z.string().trim().min(1).max(60),
    /** The name to give them, or null to leave them unfiled. */
    to: z.string().trim().max(60).nullable(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export type SubcategoryBody = z.infer<typeof subcategoryBody>;

/**
 * Renames a subcategory across every item that holds it — and merges two by
 * renaming one to the other's name.
 *
 * The older of the two ways to do this, kept because it works on a name the
 * shelf has never listed: an item filed by hand, or a row imported from
 * somewhere else. `updateSubcategory` is the one the panel's pencil calls.
 */
export async function renameSubcategory(actor: string, body: SubcategoryBody) {
  const to = body.to === null || body.to === '' ? null : body.to;
  if (to === body.from) throw Errors.validation({ to: 'That is the name it already has.' });

  const holding = await ShopItemModel.countDocuments({ category: body.category, subcategory: body.from });
  if (holding === 0) {
    throw Errors.notFound(`A “${body.from}” subcategory under ${body.category}`);
  }
  const merging = to === null ? 0 : await ShopItemModel.countDocuments({ category: body.category, subcategory: to });

  const result = await ShopItemModel.updateMany(
    { category: body.category, subcategory: body.from },
    { $set: { subcategory: to } },
  );
  await renameListings(body.category, body.from, to);

  // The shelf's own list has to follow the items, or the item form would go
  // on offering a name nothing is filed under.
  await ShopCategoryModel.updateOne({ _id: body.category }, { $pull: { subcategories: { name: body.from } } });
  if (to !== null && merging === 0) {
    await ShopCategoryModel.updateOne({ _id: body.category }, { $push: { subcategories: { name: to, sort: 0, active: true } } });
  }

  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: to === null ? 'shop.subcategory_cleared' : merging > 0 ? 'shop.subcategory_merged' : 'shop.subcategory_renamed',
    subjectType: 'shop_category',
    subjectId: `${body.category}:${body.from}`,
    before: { category: body.category, subcategory: body.from, items: holding },
    after: { subcategory: to, items: result.modifiedCount ?? 0, mergedInto: merging > 0 ? to : null, note: body.note ?? null },
  });

  return {
    moved: result.modifiedCount ?? 0,
    /** Set when the new name already had items: this was a merge, not a rename. */
    mergedWith: merging > 0 ? merging : null,
    ...(await listCategories()),
  };
}

export const recategoriseBody = z
  .object({
    /** The slugs to move. */
    ids: z.array(z.string().trim().min(1).max(80)).min(1).max(100),
    category: z.string().trim().min(1).max(40),
    /** Optional: set, or clear with null, as they move. */
    subcategory: z.string().trim().max(60).nullable().optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export type RecategoriseBody = z.infer<typeof recategoriseBody>;

/** Moves a handful of items onto another shelf, in one write and one audit row. */
export async function recategoriseItems(actor: string, body: RecategoriseBody) {
  await assertShelf(body.category, body.subcategory ?? null);
  const ids = [...new Set(body.ids)];
  const before = await ShopItemModel.find({ _id: { $in: ids } }, { category: 1, subcategory: 1, title: 1 }).lean();
  if (before.length === 0) throw Errors.notFound('Those items');
  const missing = ids.filter(id => !before.some(row => row._id === id));

  const result = await ShopItemModel.updateMany(
    { _id: { $in: before.map(row => row._id) } },
    {
      $set: {
        category: body.category,
        ...(body.subcategory === undefined ? {} : { subcategory: body.subcategory === '' ? null : body.subcategory }),
      },
    },
  );

  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'shop.items_recategorised',
    subjectType: 'shop_category',
    subjectId: body.category,
    before: before.map(row => ({ id: row._id, category: row.category, subcategory: row.subcategory ?? null })),
    after: { category: body.category, subcategory: body.subcategory ?? null, items: result.modifiedCount ?? 0, note: body.note ?? null },
  });

  return {
    moved: result.modifiedCount ?? 0,
    /** Slugs nothing matched — a typed id that is not on the shelf. */
    missing,
    ...(await listCategories()),
  };
}

// ─── Departments: the top of the tree (D-127) ──────────────────────────────

const SLUG = /^[a-z0-9][a-z0-9-]{1,39}$/;

export const departmentBody = z
  .object({
    /** The slug a shelf's `department` carries. Derived from the name when left out, and fixed once created. */
    slug: z.string().trim().regex(SLUG, 'A slug looks like men or all-sports').optional(),
    /** What a member reads on the tab: "Men", "Women", "Kids", "Sports". */
    name: z.string().trim().min(1).max(40),
    description: z.string().trim().max(300).optional(),
    icon: z.enum(ICONS).optional(),
    /** A library image name or a full address for its tile; null or empty draws the icon. */
    imageUrl: z.string().trim().max(500).nullable().optional(),
    sort: z.number().int().min(-10_000).max(10_000).optional(),
    active: z.boolean().optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export type DepartmentBody = z.infer<typeof departmentBody>;

/** Everything but the slug: a department is renamed, never re-keyed — its shelves carry the slug. */
export const departmentPatch = departmentBody.partial().omit({ slug: true }).strict();
export type DepartmentPatch = z.infer<typeof departmentPatch>;

async function departmentOr404(slug: string) {
  const row = (await listDepartmentRows()).find(entry => entry._id === slug);
  if (!row) throw Errors.notFound(`A “${slug}” department`);
  return row;
}

/** Adds a department. Last in the row unless somebody says otherwise. */
export async function createDepartment(actor: string, body: DepartmentBody) {
  const slug = body.slug ?? slugifyShelf(body.name);
  if (!SLUG.test(slug)) throw Errors.validation({ slug: `“${body.name}” does not make a slug — give one, like all-sports.` });
  const departments = await listDepartmentRows();
  const taken = departments.find(row => row._id === slug || sameName(row.name, body.name));
  if (taken) throw Errors.validation({ name: `There is already a department called ${taken.name} (${taken._id}).` });

  const row = {
    _id: slug,
    name: body.name,
    description: body.description ?? '',
    icon: body.icon ?? 'category',
    imageUrl: (await resolveTileImage(body.imageUrl)) ?? null,
    sort: body.sort ?? departments.reduce((top, entry) => Math.max(top, entry.sort), 0) + 1,
    active: body.active ?? true,
  };
  await ShopDepartmentModel.create(row);
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.department_created', subjectType: 'shop_department', subjectId: slug,
    before: null, after: { ...row, note: body.note ?? null },
  });
  return { created: true, slug, ...(await listCategories()) };
}

/** Renames a department, changes its tile, or takes it off the app (its shelves then read as unplaced). */
export async function updateDepartment(actor: string, slug: string, body: DepartmentPatch) {
  const before = await departmentOr404(slug);
  const { note, ...fields } = body;
  if (Object.keys(fields).length === 0) throw Errors.validation({ name: 'Nothing to change.' });
  if (fields.name && !sameName(fields.name, before.name)) {
    const clash = (await listDepartmentRows()).find(row => row._id !== slug && sameName(row.name, fields.name!));
    if (clash) throw Errors.validation({ name: `There is already a department called ${clash.name}.` });
  }
  const imageUrl = await resolveTileImage(fields.imageUrl);
  const set = { ...fields, ...(imageUrl === undefined ? {} : { imageUrl }) };
  await ShopDepartmentModel.updateOne({ _id: slug }, { $set: set });
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.department_updated', subjectType: 'shop_department', subjectId: slug,
    before: { name: before.name, icon: before.icon, sort: before.sort, active: before.active, imageUrl: before.imageUrl },
    after: { ...set, note: note ?? null },
  });
  return listCategories();
}

export const departmentDeleteBody = z
  .object({
    /** The department its shelves move under; null or absent leaves them unplaced ("More" in the app). */
    moveTo: z.string().trim().max(40).nullable().optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export type DepartmentDeleteBody = z.infer<typeof departmentDeleteBody>;

/**
 * Deletes a department.
 *
 * Nothing is filed on a department — items sit on shelves — so there is no
 * item to strand: its shelves either move under `moveTo` or are left
 * unplaced, which the app still lists (under "More") rather than hiding.
 */
export async function deleteDepartment(actor: string, slug: string, body: DepartmentDeleteBody) {
  const before = await departmentOr404(slug);
  const moveTo = body.moveTo ? body.moveTo : null;
  if (moveTo === slug) throw Errors.validation({ moveTo: 'They cannot move to the department being deleted.' });
  if (moveTo) await departmentOr404(moveTo);

  const moved = await ShopCategoryModel.updateMany({ department: slug }, { $set: { department: moveTo } });
  await ShopDepartmentModel.deleteOne({ _id: slug });
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.department_deleted', subjectType: 'shop_department', subjectId: slug,
    before: { name: before.name, icon: before.icon },
    after: { deleted: true, movedTo: moveTo, shelves: moved.modifiedCount ?? 0, note: body.note ?? null },
  });
  return { deleted: true, moved: moved.modifiedCount ?? 0, movedTo: moveTo, ...(await listCategories()) };
}

/** Moves a department one place along the row of tabs; the row is renumbered 1 … n. */
export async function reorderDepartment(actor: string, slug: string, body: ReorderBody) {
  const departments = await listDepartmentRows();
  const index = departments.findIndex(row => row._id === slug);
  if (index === -1) throw Errors.notFound(`A “${slug}” department`);
  const order = reordered(departments, index, body.direction);
  await Promise.all(
    order.map((row, position) =>
      row.sort === position + 1 ? null : ShopDepartmentModel.updateOne({ _id: row._id }, { $set: { sort: position + 1 } }),
    ),
  );
  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.department_reordered', subjectType: 'shop_department', subjectId: slug,
    before: { position: index + 1, order: departments.map(row => row._id) },
    after: { position: order.findIndex(row => row._id === slug) + 1, order: order.map(row => row._id), note: body.note ?? null },
  });
  return listCategories();
}

export const starterBody = z.object({ note: z.string().trim().max(300).optional() }).strict();
export type StarterBody = z.infer<typeof starterBody>;

/**
 * Writes the standard tree (`STARTER_TREE`) where it is missing.
 *
 * Additive and safe to press twice: a department is matched by slug or by
 * name, a shelf by slug or by its name inside that department, a
 * subcategory by name — and only what matches nothing is created. Nothing
 * is renamed, moved, retired or deleted, so a shop an operator has already
 * arranged keeps every choice they made. Items are never touched: filing
 * them into the new shelves is the operator's call (the product form, the
 * bulk move, or a sheet with a Department column).
 */
export async function applyStarterTree(actor: string, body: StarterBody) {
  const [departments, shelves] = await Promise.all([listDepartmentRows(), ensureShelves()]);
  let departmentSort = departments.reduce((top, row) => Math.max(top, row.sort), 0);
  let shelfSort = shelves.reduce((top, row) => Math.max(top, row.sort), 0);
  const created = { departments: 0, shelves: 0, subcategories: 0 };

  for (const starter of STARTER_TREE) {
    let department = departments.find(row => row._id === starter.slug || sameName(row.name, starter.name));
    if (!department) {
      departmentSort += 1;
      const row = {
        _id: starter.slug, name: starter.name, description: starter.description, icon: starter.icon,
        imageUrl: null, sort: departmentSort, active: true,
      };
      await ShopDepartmentModel.create(row);
      departments.push(row);
      department = row;
      created.departments += 1;
    }

    for (const shelf of starter.shelves) {
      const existing =
        shelves.find(row => row._id === shelf.slug) ??
        shelves.find(row => row.department === department!._id && sameName(row.name, shelf.name));
      if (!existing) {
        shelfSort += 1;
        const row = {
          _id: shelf.slug, name: shelf.name, description: '', icon: shelf.icon, sort: shelfSort, active: true,
          department: department._id, imageUrl: null,
          subcategories: shelf.subcategories.map((name, index) => ({ name, sort: index + 1, active: true })),
        };
        await ShopCategoryModel.create(row);
        shelves.push(row);
        created.shelves += 1;
        created.subcategories += shelf.subcategories.length;
        continue;
      }
      const missing = shelf.subcategories.filter(name => !existing.subcategories.some(sub => sameName(sub.name, name)));
      if (missing.length > 0) {
        const top = existing.subcategories.reduce((max, sub) => Math.max(max, sub.sort), 0);
        await ShopCategoryModel.updateOne(
          { _id: existing._id },
          { $push: { subcategories: { $each: missing.map((name, index) => ({ name, sort: top + index + 1, active: true })) } } },
        );
        created.subcategories += missing.length;
      }
    }
  }

  await AuditLogModel.create({
    actorType: 'admin', actorId: actor, action: 'shop.starter_tree_applied', subjectType: 'shop_department', subjectId: 'starter',
    before: null, after: { ...created, note: body.note ?? null },
  });
  return { created, ...(await listCategories()) };
}

// ─── The places an item is listed (D-127) ──────────────────────────────────

/** One extra place for an item, as the form and the API send it. */
export const placementBody = z
  .object({
    category: z.string().trim().min(1).max(40),
    subcategory: z.string().trim().max(60).nullable().optional(),
  })
  .strict();
export type PlacementBody = z.infer<typeof placementBody>;

/**
 * The extra places an item is listed, checked and tidied: every shelf has
 * to exist and every name has to be one it lists (spelt the way it lists
 * it, so a later rename finds it), the item's own place is not repeated,
 * and no place appears twice.
 */
export async function checkPlacements(
  primary: { category: string; subcategory?: string | null },
  places: readonly PlacementBody[],
): Promise<{ category: string; subcategory: string | null }[]> {
  const shelves = await ensureShelves();
  const out: { category: string; subcategory: string | null }[] = [];
  for (const place of places) {
    await assertShelf(place.category, place.subcategory ?? null);
    const shelf = shelves.find(row => row._id === place.category)!;
    const listed = place.subcategory ? shelf.subcategories.find(sub => sameName(sub.name, place.subcategory!)) : undefined;
    const tidy = { category: place.category, subcategory: listed?.name ?? null };
    const own = tidy.category === primary.category && (tidy.subcategory ?? null) === (primary.subcategory ?? null);
    if (own || out.some(seen => seen.category === tidy.category && seen.subcategory === tidy.subcategory)) continue;
    out.push(tidy);
  }
  return out;
}

/**
 * A place as a person writes it in a spreadsheet: `Men > Clothing >
 * T-shirts`, `Sports › Running`, `men-clothing / T-shirts` or a bare shelf
 * slug. `›`, `>` and `/` all separate. With a department first, the shelf
 * is looked for by name inside it — which is what makes "Clothing" mean
 * Men's in one row and Women's in the next; without one, by slug, or by a
 * name only one shelf has.
 */
export async function placementFromPath(path: string): Promise<{ category: string; subcategory: string | null }> {
  const [shelves, departments] = await Promise.all([ensureShelves(), listDepartmentRows()]);
  const parts = path
    .split(/\s*[>›/]\s*/)
    .map(part => part.trim())
    .filter(Boolean);
  if (parts.length === 0) throw Errors.validation({ alsoIn: 'An empty place.' });

  const department = parts.length > 1 ? departments.find(row => row._id === parts[0] || sameName(row.name, parts[0])) : undefined;
  const rest = department ? parts.slice(1) : parts;
  const shelfName = rest[0];
  const candidates = shelves.filter(
    row => (!department || row.department === department._id) && (row._id === shelfName || sameName(row.name, shelfName)),
  );
  if (candidates.length === 0) {
    throw Errors.validation({
      alsoIn: department
        ? `${department.name} has no “${shelfName}” shelf — it has ${
            shelves.filter(row => row.department === department._id).map(row => row.name).join(', ') || 'none yet'
          }.`
        : `There is no “${shelfName}” shelf. Start with the department — “Men > Clothing > T-shirts” — or use the shelf's slug.`,
    });
  }
  if (candidates.length > 1) {
    throw Errors.validation({
      alsoIn: `“${shelfName}” is the name of ${candidates.length} shelves — say which department: ${candidates
        .map(row => `${departments.find(entry => entry._id === row.department)?.name ?? 'More'} > ${row.name}`)
        .join(', ')}.`,
    });
  }
  const subcategory = rest.slice(1).join(' / ') || null;
  await assertShelf(candidates[0]._id, subcategory);
  return { category: candidates[0]._id, subcategory };
}

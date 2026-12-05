import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { resetMediaNamesForTests } from '../src/modules/admin/media.service.js';
import { OrderModel, ShopCategoryModel, ShopInventoryModel, ShopItemModel } from '../src/modules/commerce/models.js';
import { STARTER_TREE } from '../src/modules/commerce/starterTree.js';
import { MediaAssetModel } from '../src/modules/platform/models.js';
import { DEMO_PRODUCTS, loadDemoCatalogue, removeDemoCatalogue } from '../src/seed/demoCatalogue.js';
import { SHOP_CATEGORIES } from '../src/seed/data.js';
import { seed } from '../src/seed/seed.js';
import { app, authed, signUpAndRegister } from './helpers.js';

/**
 * The demo catalogue (D-129): a hundred products for testing, written by
 * `npm run shop:demo -- --apply` and never by the seed. What is checked is
 * that every one of them lands where it says on a real seeded shop, that a
 * second run is harmless, and that `--remove` takes back exactly these.
 */
const SHELF_NAMES = new Map(STARTER_TREE.flatMap(department => department.shelves.map(shelf => [shelf.slug, shelf.subcategories])));

describe('demo catalogue: the data itself', () => {
  it('has a hundred products with unique ids, each on a shelf of the standard tree', () => {
    expect(DEMO_PRODUCTS).toHaveLength(100);
    const ids = DEMO_PRODUCTS.map(product => product.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).toMatch(/^[a-z0-9][a-z0-9-]{1,48}$/);
      // `<id>-2.jpg` is the second photo of `<id>`; no product may be named like one.
      expect(ids.some(other => other !== id && new RegExp(`^${other}-\\d+$`).test(id))).toBe(false);
    }

    const legacyGym = SHOP_CATEGORIES.find(shelf => shelf._id === 'gym')!.subcategories as readonly string[];
    for (const product of DEMO_PRODUCTS) {
      for (const [slug, wanted] of [product.at, ...(product.also ?? [])]) {
        const listed = [...(SHELF_NAMES.get(slug) ?? []), ...(slug === 'gym-fitness' ? legacyGym : [])];
        expect(listed.length, `${product.id} → ${slug}`).toBeGreaterThan(0);
        expect(wanted.split('|').some(name => listed.includes(name)), `${product.id} → ${slug} › ${wanted}`).toBe(true);
      }
      if (product.mrp) expect(product.mrp).toBeGreaterThan(product.price);
    }
  });

  it('keeps shelf slugs unique across the tree, and every department has shelves', () => {
    const slugs = STARTER_TREE.flatMap(department => [department.slug, ...department.shelves.map(shelf => shelf.slug)]);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(STARTER_TREE.map(department => department.slug)).toEqual(['men', 'women', 'kids', 'sports', 'nutrition', 'tech']);
    for (const department of STARTER_TREE) expect(department.shelves.length).toBeGreaterThan(0);
  });
});

describe('demo catalogue: writing it', () => {
  it('says what it would do without writing, then writes the tree and every product', async () => {
    await seed();
    const seeded = await ShopItemModel.countDocuments();

    const dry = await loadDemoCatalogue({ dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, created: 100, updated: 0, tree: null });
    expect(await ShopItemModel.countDocuments()).toBe(seeded);
    expect(await ShopCategoryModel.findById('protein-supplements')).toBeNull();

    const done = await loadDemoCatalogue();
    expect(done.failed).toEqual([]);
    expect(done).toMatchObject({ created: 100, updated: 0 });
    expect(done.tree!.departments).toBe(0); // the seed already made all six
    expect(await ShopItemModel.countDocuments()).toBe(seeded + 100);

    // The shop's first Gym & Fitness shelf is the one used, under its own names.
    expect(await ShopItemModel.findById('hex-dumbbells-5kg').lean()).toMatchObject({ category: 'gym', subcategory: 'Weights' });
    expect(await ShopCategoryModel.findById('gym-fitness')).toBeNull();
    // Rupees in the file, paise in the database; stock and the sort figures set.
    expect(await ShopItemModel.findById('men-cloudrun-running-shoes').lean()).toMatchObject({
      price: 299_900, mrp: 499_900, category: 'men-footwear', subcategory: 'Running Shoes', popularity: 410,
      alsoIn: [{ category: 'running', subcategory: 'Shoes' }],
    });
    expect(await ShopInventoryModel.findById('kids-inline-skates').lean()).toMatchObject({ onHand: 0 });

    // The app is told about the two new departments now that they hold something.
    const session = await signUpAndRegister();
    const tree = await request(app).get('/v1/shop/categories').set(authed(session));
    const departments = (tree.body.departments as { department: string; count: number }[]).map(row => row.department);
    expect(departments).toEqual(['men', 'women', 'kids', 'sports', 'nutrition', 'tech']);
    const nutrition = await request(app).get('/v1/shop/items').query({ department: 'nutrition', limit: 50 }).set(authed(session));
    expect(nutrition.body.total).toBe(8);
  });

  it('runs again without undoing a sale, and attaches photos named after a product', async () => {
    await seed();
    await loadDemoCatalogue();
    await ShopInventoryModel.updateOne({ _id: 'pulse-smartwatch' }, { $set: { onHand: 1 } });
    await ShopItemModel.updateOne({ _id: 'pulse-smartwatch' }, { $set: { popularity: 999 } });

    const at = new Date();
    await MediaAssetModel.collection.insertMany(
      ['pulse-smartwatch-1.jpg', 'pulse-smartwatch-2.jpg', 'pulse-smartwatch-3.jpg'].map((filename, index) => ({
        _id: `med_${index}`, key: `shop/${filename}`, url: `https://cdn.vokve.test/shop/${filename}`, filename,
        nameKey: filename.replace('.jpg', ''), folder: 'Demo products', kind: 'shop', contentType: 'image/jpeg', bytes: 10,
        uploadedBy: 't', createdAt: at, updatedAt: at,
      })) as never,
    );
    resetMediaNamesForTests();

    const again = await loadDemoCatalogue();
    expect(again).toMatchObject({ created: 0, updated: 100, withPhotos: 1, failed: [] });
    expect(await ShopInventoryModel.findById('pulse-smartwatch').lean()).toMatchObject({ onHand: 1 });
    expect(await ShopItemModel.findById('pulse-smartwatch').lean()).toMatchObject({
      popularity: 999,
      imageUrl: 'https://cdn.vokve.test/shop/pulse-smartwatch-1.jpg',
      images: [1, 2, 3].map(n => `https://cdn.vokve.test/shop/pulse-smartwatch-${n}.jpg`),
    });
  });

  it('removes exactly its own products, retiring one an order holds', async () => {
    await seed();
    const seeded = await ShopItemModel.countDocuments();
    await loadDemoCatalogue();
    await OrderModel.collection.insertOne({ _id: 'ord_demo', userId: 'u', items: [{ itemId: 'basketball', qty: 1 }] } as never);

    const gone = await removeDemoCatalogue();
    expect(gone).toEqual({ deleted: 99, retired: ['basketball'] });
    expect(await ShopItemModel.countDocuments()).toBe(seeded + 1);
    expect(await ShopItemModel.findById('basketball').lean()).toMatchObject({ active: false });
    expect(await ShopInventoryModel.findById('men-dryfit-running-tee')).toBeNull();
  });
});

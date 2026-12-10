import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { OrderModel, ShopCategoryModel, ShopDepartmentModel, ShopInventoryModel, ShopItemModel } from '../src/modules/commerce/models.js';
import { FoodItemModel } from '../src/modules/nutrition/models.js';
import { clearCatalogue } from '../src/scripts/catalogue-clear.js';
import { seed } from '../src/seed/seed.js';
import { app, authed, signUpAndRegister } from './helpers.js';

/**
 * Emptying the shop and the food library to start again (D-137):
 * `npm run catalogue:clear`. What is checked is that the dry run writes
 * nothing, that `--apply` leaves no product, shelf, department or library
 * food behind — except a product an order holds, retired onto a hidden
 * shelf — that members' own foods are untouched, and that the shop does
 * not refill itself with the four default shelves on its next read.
 */
describe('catalogue clear', () => {
  it('says what it would do and writes nothing without --apply', async () => {
    await seed();
    const before = {
      items: await ShopItemModel.countDocuments(),
      shelves: await ShopCategoryModel.countDocuments(),
      departments: await ShopDepartmentModel.countDocuments(),
      foods: await FoodItemModel.countDocuments({ ownerUserId: null }),
    };
    expect(before.items).toBeGreaterThan(0);
    expect(before.foods).toBeGreaterThan(0);

    const report = await clearCatalogue({ apply: false });
    expect(report).toMatchObject({ applied: false, products: before.items, productsDeleted: before.items, foods: before.foods });
    expect(report.shelves).toHaveLength(before.shelves);
    expect(report.departments).toHaveLength(before.departments);

    expect(await ShopItemModel.countDocuments()).toBe(before.items);
    expect(await ShopCategoryModel.countDocuments()).toBe(before.shelves);
    expect(await FoodItemModel.countDocuments({ ownerUserId: null })).toBe(before.foods);
  });

  it('empties the shop and the library, archives what an order holds, and keeps members’ own foods', async () => {
    // Signed up first: the test helper seeds the shop as it signs a member up.
    const session = await signUpAndRegister();
    const [held] = await ShopItemModel.find({}, { _id: 1 }).limit(1).lean<{ _id: string }[]>();
    // An order is the one thing that keeps a product: only its link matters here.
    await OrderModel.collection.insertOne({ _id: 'order-held' as never, userId: 'someone', items: [{ itemId: held._id, quantity: 1 }] });
    await FoodItemModel.collection.insertOne({ _id: 'member-1:own-food' as never, ownerUserId: 'member-1', name: 'My dal', calories: 180 });

    const report = await clearCatalogue({ apply: true });
    expect(report.failed).toEqual([]);
    expect(report.productsArchived).toEqual([held._id]);

    const left = await ShopItemModel.find({}).lean();
    expect(left.map(item => item._id)).toEqual([held._id]);
    expect(left[0]).toMatchObject({ active: false, category: 'archived', subcategory: null, alsoIn: [] });
    expect(await ShopInventoryModel.countDocuments({ _id: { $ne: held._id } })).toBe(0);

    const shelves = await ShopCategoryModel.find({}).lean();
    expect(shelves.map(shelf => shelf._id)).toEqual(['archived']);
    expect(shelves[0]).toMatchObject({ active: false, department: null });
    expect(await ShopDepartmentModel.countDocuments()).toBe(0);

    expect(await FoodItemModel.countDocuments({ ownerUserId: null })).toBe(0);
    expect(await FoodItemModel.countDocuments({ ownerUserId: 'member-1' })).toBe(1);

    // The next read does not bring the four default shelves back, and a
    // member's shop is empty.
    const shop = await request(app).get('/v1/shop/categories').set(authed(session));
    expect(shop.status).toBe(200);
    expect(await ShopCategoryModel.countDocuments()).toBe(1);
    const items = await request(app).get('/v1/shop/items').query({ limit: 100 }).set(authed(session));
    expect(items.status).toBe(200);
    expect(items.body.data).toEqual([]);

    // A second run finds nothing more to do.
    const again = await clearCatalogue({ apply: true });
    expect(again).toMatchObject({ productsDeleted: 0, productsArchived: [held._id], shelves: [], departments: [], foods: 0 });
    expect(await ShopCategoryModel.countDocuments()).toBe(1);
  });
});

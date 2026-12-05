import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { ShopCategoryModel, ShopDepartmentModel, ShopItemModel } from '../src/modules/commerce/models.js';
import { AuditLogModel } from '../src/modules/platform/models.js';
import { seed } from '../src/seed/seed.js';
import { app, authed, signUpAndRegister } from './helpers.js';

const ADMIN = { 'x-admin-key': 'test-admin-key-test-admin-key' };

type Summary = { category: string; department: string | null; count: number; subcategories: { name: string; count: number }[] };
type DepartmentSummary = { department: string; label: string; count: number; categories: string[] };
type Item = { id: string; departments: string[] };

/**
 * The shop as a tree (RULES R9, D-127): departments (Men, Women, Kids,
 * Sports) → shelves → subcategories, and an item filed on one shelf but
 * listed on others. What is checked is that every door onto an item opens
 * on it, every count says what the page behind it shows, and every write
 * that renames or removes a place carries the listings with it.
 */
describe('shop tree: what the app is told', () => {
  it('sends the departments beside the shelves, each counted by where its items are listed', async () => {
    const session = await signUpAndRegister();
    const res = await request(app).get('/v1/shop/categories').set(authed(session));
    expect(res.status).toBe(200);

    const departments = res.body.departments as DepartmentSummary[];
    expect(departments.map(row => row.department)).toEqual(['men', 'women', 'kids', 'sports']);
    expect(departments[0]).toMatchObject({ label: 'Men', categories: ['men-clothing', 'men-accessories'] });

    const shelves = res.body.data as Summary[];
    const menClothing = shelves.find(row => row.category === 'men-clothing')!;
    // Listed, not filed: every one of these lives on Sports › Sportswear.
    expect(menClothing).toMatchObject({ department: 'men' });
    expect(menClothing.subcategories.find(sub => sub.name === 'T-shirts')).toEqual({ name: 'T-shirts', count: 2 });
    // The shelves the shop opened with now hang under Sports.
    expect(shelves.find(row => row.category === 'clothing')).toMatchObject({ department: 'sports', count: 8 });

    // A department counts an item once however many of its shelves list it.
    const men = await request(app).get('/v1/shop/items').query({ department: 'men', limit: 100 }).set(authed(session));
    expect(men.body.total).toBe(departments[0].count);
  });

  it('opens a shelf, a subcategory and a department on everything listed there', async () => {
    const session = await signUpAndRegister();
    const tees = await request(app)
      .get('/v1/shop/items')
      .query({ category: 'men-clothing', subcategory: 'T-shirts' })
      .set(authed(session));
    expect(tees.body.data.map((item: Item) => item.id).sort()).toEqual(['tank-top', 'tee']);

    // Each item says which departments it is found in, so the app can narrow
    // a shelf it already holds without asking again.
    const tee = (await request(app).get('/v1/shop/items/tee').set(authed(session))).body as Item;
    expect(tee.departments).toEqual(['sports', 'men', 'women']);

    const kids = await request(app).get('/v1/shop/items').query({ department: 'kids', limit: 100 }).set(authed(session));
    expect(kids.body.data.map((item: Item) => item.id).sort()).toEqual(['badminton-set', 'football', 'swim-goggles', 'tennis-balls']);

    // Search inside a department still has to match every word.
    const found = await request(app).get('/v1/shop/items').query({ department: 'women', q: 'hoodie' }).set(authed(session));
    expect(found.body.data.map((item: Item) => item.id)).toEqual(['hoodie']);

    // A department nobody knows opens on nothing rather than everything.
    const none = await request(app).get('/v1/shop/items').query({ department: 'pets' }).set(authed(session));
    expect(none.body.total).toBe(0);
  });

  it('leaves an empty department out, and a retired one puts its shelves under More', async () => {
    const session = await signUpAndRegister();
    await ShopDepartmentModel.create({ _id: 'outdoor', name: 'Outdoor', sort: 9 });
    await ShopDepartmentModel.updateOne({ _id: 'kids' }, { $set: { active: false } });

    const res = await request(app).get('/v1/shop/categories').set(authed(session));
    const slugs = (res.body.departments as DepartmentSummary[]).map(row => row.department);
    expect(slugs).not.toContain('outdoor');
    expect(slugs).not.toContain('kids');
    expect((res.body.data as Summary[]).find(row => row.category === 'kids-sports')).toMatchObject({ department: null });
  });
});

describe('shop tree: what an operator does to it', () => {
  it('adds a department, hangs a shelf under it and orders shelves within their department', async () => {
    await seed();
    const created = await request(app).post('/v1/admin/shop/departments').set(ADMIN).send({ name: 'Outdoor', icon: 'mountain' });
    expect(created.status).toBe(201);
    expect(created.body.departments.map((row: { department: string }) => row.department)).toContain('outdoor');

    const twice = await request(app).post('/v1/admin/shop/departments').set(ADMIN).send({ name: 'outdoor' });
    expect(twice.status).toBe(422);

    const unknown = await request(app).post('/v1/admin/shop/categories').set(ADMIN).send({ name: 'Camping', department: 'nowhere' });
    expect(unknown.status).toBe(422);
    const shelf = await request(app).post('/v1/admin/shop/categories').set(ADMIN).send({ name: 'Camping', department: 'outdoor' });
    expect(shelf.status).toBe(201);
    expect(shelf.body.data.find((row: { category: string }) => row.category === 'camping')).toMatchObject({
      department: 'outdoor',
      path: 'Outdoor › Camping',
    });

    // Up past the first of its own department: nothing moves, even though a
    // shelf of another department sits right above it in the whole list.
    const before = await request(app).get('/v1/admin/shop/categories').set(ADMIN);
    const order = (body: { data: { category: string }[] }) => body.data.map(row => row.category);
    const stuck = await request(app).post('/v1/admin/shop/categories/men-clothing/reorder').set(ADMIN).send({ direction: 'up' });
    expect(order(stuck.body)).toEqual(order(before.body));

    // Down: it swaps with the next shelf *of Men*, not the next in the list.
    const moved = await request(app).post('/v1/admin/shop/categories/men-clothing/reorder').set(ADMIN).send({ direction: 'down' });
    const men = order(moved.body).filter(slug => slug.startsWith('men-'));
    expect(men).toEqual(['men-accessories', 'men-clothing']);
  });

  it('deleting a department leaves its shelves unplaced, or moves them under another', async () => {
    await seed();
    const kept = await request(app).delete('/v1/admin/shop/departments/kids').set(ADMIN).send({});
    expect(kept.status).toBe(200);
    expect(kept.body).toMatchObject({ deleted: true, moved: 1, movedTo: null });
    expect(kept.body.unplaced).toContain('kids-sports');

    const merged = await request(app).delete('/v1/admin/shop/departments/women').set(ADMIN).send({ moveTo: 'men' });
    expect(merged.body.moved).toBe(2);
    expect(await ShopCategoryModel.countDocuments({ department: 'men' })).toBe(4);
    expect(await AuditLogModel.countDocuments({ action: 'shop.department_deleted' })).toBe(2);
  });

  it('writes the standard tree where it is missing, and a second press adds nothing', async () => {
    await seed();
    const first = await request(app).post('/v1/admin/shop/departments/starter').set(ADMIN).send({});
    expect(first.status).toBe(200);
    // The seed already made the four departments and five of the shelves.
    expect(first.body.created.departments).toBe(0);
    expect(first.body.created.shelves).toBeGreaterThan(10);
    expect(await ShopCategoryModel.findById('running').lean()).toMatchObject({ department: 'sports', name: 'Running' });

    const again = await request(app).post('/v1/admin/shop/departments/starter').set(ADMIN).send({});
    expect(again.body.created).toEqual({ departments: 0, shelves: 0, subcategories: 0 });

    // A renamed department is matched by its slug and keeps its new name.
    await ShopDepartmentModel.updateOne({ _id: 'men' }, { $set: { name: 'Him' } });
    await request(app).post('/v1/admin/shop/departments/starter').set(ADMIN).send({});
    expect(await ShopDepartmentModel.findById('men').lean()).toMatchObject({ name: 'Him' });
  });
});

describe('shop tree: the other places an item is listed', () => {
  it('checks every place on the form, tidies its spelling and drops its own place', async () => {
    await seed();
    const body = { title: 'Dri-Fit Running Tee', price: 79_900, category: 'men-clothing', subcategory: 'T-shirts' };

    const wrong = await request(app)
      .post('/v1/admin/shop/items')
      .set(ADMIN)
      .send({ id: 'run-tee', ...body, alsoIn: [{ category: 'women-clothing', subcategory: 'Nothing' }] });
    expect(wrong.status).toBe(422);

    const saved = await request(app)
      .post('/v1/admin/shop/items')
      .set(ADMIN)
      .send({
        id: 'run-tee',
        ...body,
        alsoIn: [
          { category: 'women-clothing', subcategory: 't-shirts & tops' },
          { category: 'men-clothing', subcategory: 'T-shirts' },
          { category: 'women-clothing', subcategory: 'T-shirts & Tops' },
        ],
      });
    expect(saved.status).toBe(201);
    expect(saved.body.item.alsoIn).toEqual([{ category: 'women-clothing', subcategory: 'T-shirts & Tops' }]);
  });

  it('a sheet names places the way a person does', async () => {
    await seed();
    const imported = await request(app)
      .post('/v1/admin/shop/items/import')
      .set(ADMIN)
      .send({
        rows: [
          {
            line: 2, title: 'Trail Cap', price: 39_900, department: 'Women', category: 'Clothing', subcategory: 'Caps',
            alsoIn: ['Men > Clothing > Caps', 'kids-sports'],
          },
          // "Clothing" alone is three shelves' name, so it has to say whose.
          { line: 3, title: 'Plain Cap', price: 29_900, category: 'Clothing', alsoIn: ['Clothing > Caps'] },
          { line: 4, title: 'Path Cap', price: 29_900, category: 'Men > Clothing > Caps' },
          // A path longer than a slug may be.
          { line: 5, title: 'Sweat Band', price: 19_900, category: 'Women > Accessories > Headbands & Wristbands' },
        ],
      });
    expect(imported.status).toBe(200);
    expect(imported.body).toMatchObject({ created: 3 });
    expect(imported.body.failed).toEqual([expect.objectContaining({ line: 3 })]);
    expect(imported.body.failed[0].reason).toMatch(/department/);

    expect(await ShopItemModel.findById('trail-cap').lean()).toMatchObject({
      category: 'women-clothing',
      subcategory: 'Caps',
      alsoIn: [
        { category: 'men-clothing', subcategory: 'Caps' },
        { category: 'kids-sports', subcategory: null },
      ],
    });
    expect(await ShopItemModel.findById('path-cap').lean()).toMatchObject({ category: 'men-clothing', subcategory: 'Caps' });
    expect(await ShopItemModel.findById('sweat-band').lean()).toMatchObject({
      category: 'women-accessories',
      subcategory: 'Headbands & Wristbands',
    });
  });

  it('a renamed or deleted subcategory takes its listings with it, and a deleted shelf closes them', async () => {
    await seed();
    const renamed = await request(app)
      .put(`/v1/admin/shop/categories/men-clothing/subcategories/${encodeURIComponent('T-shirts')}`)
      .set(ADMIN)
      .send({ name: 'Tees' });
    expect(renamed.status).toBe(200);
    expect(await ShopItemModel.countDocuments({ alsoIn: { $elemMatch: { category: 'men-clothing', subcategory: 'Tees' } } })).toBe(2);

    await request(app).delete(`/v1/admin/shop/categories/men-clothing/subcategories/Tees`).set(ADMIN).send({});
    expect(await ShopItemModel.findById('tee').lean()).toMatchObject({
      alsoIn: expect.arrayContaining([{ category: 'men-clothing', subcategory: null }]),
    });

    const gone = await request(app).delete('/v1/admin/shop/categories/kids-sports').set(ADMIN).send({});
    expect(gone.status).toBe(200);
    expect(await ShopItemModel.countDocuments({ 'alsoIn.category': 'kids-sports' })).toBe(0);
    // The items stay on their own shelf.
    expect(await ShopItemModel.findById('football').lean()).toMatchObject({ category: 'sports', active: true });
  });
});

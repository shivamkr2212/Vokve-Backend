import request from 'supertest';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { env } from '../src/config/env.js';
import { imageSize, setStorageClient } from '../src/lib/storage.js';
import { MediaAssetModel, MediaFolderModel } from '../src/modules/platform/models.js';
import { OrderModel, ShopItemModel } from '../src/modules/commerce/models.js';
import { PopupModel } from '../src/modules/content/popups.models.js';
import { FoodItemModel } from '../src/modules/nutrition/models.js';
import { resetMediaNamesForTests } from '../src/modules/admin/media.service.js';
import { app } from './helpers.js';

const adminHeaders = () => ({ 'x-admin-key': 'test-admin-key-test-admin-key' });

/**
 * The catalogue's image library (RULES R18).
 *
 * The part worth the most tests is the spreadsheet, because it is the part
 * an operator uses on five hundred products at once and the part where a
 * quiet failure costs the most: a row written without its picture is a gap
 * nobody sees until it is on a shelf, found one item at a time. So a name
 * that matches nothing stops the row, and says which name, in the dry run
 * that exists precisely to be read before anything is written.
 *
 * The bucket is a double. What is being checked is never S3's behaviour —
 * it is that the server asks the bucket what landed rather than believing
 * the panel, which is the only thing standing between a signed upload and
 * a bucket full of whatever anyone cared to put in it.
 */

/** What the bucket says about an object, for the double to answer with. */
let head: { ContentLength: number; ContentType: string } | null = null;
/** What a ranged read of the object's first bytes returns: a JPEG's header unless a test says otherwise. */
const JPEG_START = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01]);
let start: Buffer = JPEG_START;
let deleted: string[] = [];

beforeEach(() => {
  env.AWS_REGION = 'ap-south-1';
  env.AWS_S3_BUCKET = 'vokve-test';
  env.AWS_ACCESS_KEY_ID = 'key';
  env.AWS_SECRET_ACCESS_KEY = 'secret';
  env.AWS_S3_PUBLIC_BASE = 'https://cdn.vokve.test';
  head = { ContentLength: 120_000, ContentType: 'image/jpeg' };
  start = JPEG_START;
  deleted = [];

  setStorageClient({
    async send(command: { constructor: { name: string }; input: { Key: string } }) {
      const name = command.constructor.name;
      if (name === 'HeadObjectCommand') {
        if (!head) throw new Error('NotFound');
        return head;
      }
      if (name === 'GetObjectCommand') {
        return { Body: { transformToByteArray: async () => new Uint8Array(start) } };
      }
      if (name === 'DeleteObjectCommand') {
        deleted.push(command.input.Key);
        return {};
      }
      throw new Error(`unexpected ${name}`);
    },
  } as never);
});

afterEach(() => {
  setStorageClient(null);
  env.AWS_REGION = undefined;
  env.AWS_S3_BUCKET = undefined;
  env.AWS_ACCESS_KEY_ID = undefined;
  env.AWS_SECRET_ACCESS_KEY = undefined;
  env.AWS_S3_PUBLIC_BASE = undefined;
});

const confirm = (body: Record<string, unknown>) =>
  request(app).post('/v1/admin/media').set(adminHeaders()).send(body);

describe('recording an upload', () => {
  it('asks the bucket what landed, and reads it back through the CDN', async () => {
    const response = await confirm({
      key: 'shop/2026-11-05/abc.jpg',
      kind: 'shop',
      filename: 'Bottle-750.JPG',
    });

    expect(response.status).toBe(201);
    expect(response.body.url).toBe('https://cdn.vokve.test/shop/2026-11-05/abc.jpg');
    expect(response.body.bytes).toBe(120_000);
    // The filename is kept as written: it is the handle a person has for the
    // file, and the sheet will be matched against it without case.
    expect(response.body.filename).toBe('Bottle-750.JPG');
  });

  it('refuses an upload that never arrived', async () => {
    head = null;
    const response = await confirm({ key: 'shop/x.jpg', kind: 'shop', filename: 'x.jpg' });
    expect(response.status).toBe(404);
    expect(await MediaAssetModel.countDocuments({})).toBe(0);
  });

  it('deletes an oversized object rather than recording it', async () => {
    // A signed PUT cannot carry a size limit, so this is the only place one
    // can be applied — and leaving the object would be a bucket anyone with
    // the panel's key could fill.
    head = { ContentLength: 9 * 1024 * 1024, ContentType: 'image/jpeg' };

    const response = await confirm({ key: 'shop/big.jpg', kind: 'shop', filename: 'big.jpg' });

    expect(response.status).toBe(422);
    expect(deleted).toContain('shop/big.jpg');
    expect(await MediaAssetModel.countDocuments({})).toBe(0);
  });

  it('deletes anything that is not an image', async () => {
    head = { ContentLength: 2_000, ContentType: 'application/pdf' };

    const response = await confirm({ key: 'shop/doc.jpg', kind: 'shop', filename: 'doc.jpg' });

    expect(response.status).toBe(422);
    expect(deleted).toContain('shop/doc.jpg');
  });

  it('reads the bytes, not the declared type: HTML uploaded as image/jpeg is deleted', async () => {
    // The signed PUT pins the Content-Type header, not what is in the body,
    // so a page of script can arrive labelled as a photo. The bucket is
    // public; serving it is serving somebody else's page from our domain.
    start = Buffer.from('<!doctype html><script>alert(1)</script>');

    const response = await confirm({ key: 'shop/2026-11-21/fake.jpg', kind: 'shop', filename: 'fake.jpg' });

    expect(response.status).toBe(422);
    expect(deleted).toContain('shop/2026-11-21/fake.jpg');
    expect(await MediaAssetModel.countDocuments({})).toBe(0);
  });

  it('will not record an object from another shelf, or outside any', async () => {
    // Every key this API signs starts with its kind; anything else is
    // another object in the bucket being claimed.
    for (const key of ['avatars/2026-11-21/x.jpg', '../shop/x.jpg', 'shop/../secrets/x.jpg']) {
      const response = await confirm({ key, kind: 'shop', filename: 'x.jpg' });
      expect(response.status).toBe(404);
    }
    expect(deleted).toEqual([]);
    expect(await MediaAssetModel.countDocuments({})).toBe(0);
  });
});

describe('removing one from the library', () => {
  it('is refused while a product still shows it', async () => {
    const created = await confirm({ key: 'shop/a.jpg', kind: 'shop', filename: 'a.jpg' });
    await ShopItemModel.create({
      _id: 'bottle',
      title: 'Bottle',
      price: 49900,
      category: 'gym',
      images: [created.body.url],
    });

    const response = await request(app)
      .delete(`/v1/admin/media/${created.body.id}`)
      .set(adminHeaders())
      .send();

    // A shelf drawing a broken picture is worse than a shelf with none, and
    // whoever deleted it would never learn which item they had spoiled.
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('MEDIA_IN_USE');
    expect(deleted).toHaveLength(0);
  });
});

describe('a spreadsheet that names its images', () => {
  const importRows = (rows: unknown[], dryRun = true) =>
    request(app).post('/v1/admin/shop/items/import').set(adminHeaders()).send({ rows, dryRun });

  it('matches a filename against the library, without case', async () => {
    await confirm({ key: 'shop/a.jpg', kind: 'shop', filename: 'Bottle-750.JPG' });

    const response = await importRows([
      { line: 2, title: 'Travel Bottle', price: 49900, category: 'gym', images: ['bottle-750.jpg'] },
    ], false);

    expect(response.status).toBe(200);
    expect(response.body.failed).toEqual([]);
    const item = await ShopItemModel.findById('travel-bottle').lean();
    expect(item?.images).toEqual(['https://cdn.vokve.test/shop/a.jpg']);
  });

  it('stops a row whose image was never uploaded, and says which', async () => {
    const response = await importRows([
      { line: 7, title: 'Yoga Mat', price: 99900, category: 'gym', images: ['mat.jpg'] },
    ]);

    expect(response.body.created).toBe(0);
    expect(response.body.failed[0].line).toBe(7);
    // The name is in the message: "something is missing" sends an operator
    // hunting through five hundred rows for it.
    expect(response.body.failed[0].reason).toContain('mat.jpg');
  });

  it('lets a full URL through untouched', async () => {
    // Somebody already hosting their photos should not have to re-upload
    // them to use the importer.
    const response = await importRows([
      {
        line: 3,
        title: 'Shaker',
        price: 29900,
        category: 'gym',
        images: ['https://images.example.com/shaker.png'],
      },
    ], false);

    expect(response.body.failed).toEqual([]);
    const item = await ShopItemModel.findById('shaker').lean();
    expect(item?.images).toEqual(['https://images.example.com/shaker.png']);
  });
});

const PNG_START = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const ADMIN = adminHeaders();

describe('one name, one picture', () => {
  it('refuses a second image with the same name, whatever its case, extension or folder', async () => {
    const first = await confirm({ key: 'shop/2026-11-29/a.jpg', kind: 'shop', filename: 'Bottle-750.JPG' });
    expect(first.status).toBe(201);
    expect(first.body.nameKey).toBe('bottle-750');

    // A sheet saying `bottle-750` could mean either, so the second is refused
    // and its object taken back out of the bucket.
    const second = await confirm({ key: 'shop/2026-11-29/b.png', kind: 'shop', filename: 'bottle-750.png', folder: 'other' });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('MEDIA_NAME_TAKEN');
    expect(second.body.error.details.existing.id).toBe(first.body.id);
    expect(deleted).toContain('shop/2026-11-29/b.png');
    expect(await MediaAssetModel.countDocuments({})).toBe(1);
  });

  it('refuses a taken name when signing, before the bytes travel', async () => {
    await confirm({ key: 'shop/a.jpg', kind: 'shop', filename: 'mat.jpg' });
    const signed = await request(app)
      .post('/v1/admin/media/sign')
      .set(ADMIN)
      .send({ kind: 'shop', contentType: 'image/jpeg', filename: 'MAT.jpeg' });
    expect(signed.status).toBe(409);
    expect(signed.body.error.code).toBe('MEDIA_NAME_TAKEN');
  });

  it('refuses a rename onto a name another image holds', async () => {
    await confirm({ key: 'shop/a.jpg', kind: 'shop', filename: 'mat.jpg' });
    const other = await confirm({ key: 'shop/b.jpg', kind: 'shop', filename: 'IMG_2041.jpg' });

    const clash = await request(app).put(`/v1/admin/media/${other.body.id}`).set(ADMIN).send({ filename: 'Mat.png' });
    expect(clash.status).toBe(409);

    const fine = await request(app).put(`/v1/admin/media/${other.body.id}`).set(ADMIN).send({ filename: 'mat-blue.jpg' });
    expect(fine.status).toBe(200);
    expect(fine.body.nameKey).toBe('mat-blue');
  });

  it('records the same confirmation twice as one image, and keeps its object', async () => {
    const once = await confirm({ key: 'shop/a.jpg', kind: 'shop', filename: 'mat.jpg' });
    const twice = await confirm({ key: 'shop/a.jpg', kind: 'shop', filename: 'mat.jpg' });
    expect(twice.status).toBe(201);
    expect(twice.body.id).toBe(once.body.id);
    expect(deleted).toEqual([]);
  });

  it('says which of a batch of names are already there', async () => {
    await confirm({ key: 'shop/a.jpg', kind: 'shop', filename: 'Bottle-750.JPG' });
    const checked = await request(app)
      .post('/v1/admin/media/names')
      .set(ADMIN)
      .send({ names: ['bottle-750.png', 'new-one.jpg', 'Shoes/BOTTLE-750'] });
    expect(checked.status).toBe(200);
    expect(checked.body.taken.map((row: { name: string }) => row.name)).toEqual(['bottle-750.png', 'Shoes/BOTTLE-750']);
  });

  it('gives older rows that shared a name to the newest, and lists the rest to rename', async () => {
    // Rows from before names were unique: no nameKey, no folder.
    await MediaAssetModel.collection.insertMany([
      { _id: 'med_old', key: 'shop/old.jpg', url: 'https://cdn.vokve.test/shop/old.jpg', filename: 'mat.jpg', kind: 'shop', contentType: 'image/jpeg', bytes: 10, uploadedBy: 't', createdAt: new Date('2026-11-01'), updatedAt: new Date('2026-11-01') } as never,
      { _id: 'med_new', key: 'shop/new.jpg', url: 'https://cdn.vokve.test/shop/new.jpg', filename: 'Mat.JPG', kind: 'shop', contentType: 'image/jpeg', bytes: 10, uploadedBy: 't', createdAt: new Date('2026-11-20'), updatedAt: new Date('2026-11-20') } as never,
    ]);
    resetMediaNamesForTests();

    const tree = await request(app).get('/v1/admin/media/folders').set(ADMIN);
    expect(tree.body.duplicates).toBe(1);
    expect(tree.body.top.count).toBe(2);
    const dupes = await request(app).get('/v1/admin/media').query({ duplicates: 'true' }).set(ADMIN);
    expect(dupes.body.data.map((row: { id: string }) => row.id)).toEqual(['med_old']);
    expect((await MediaAssetModel.findById('med_new').lean())?.nameKey).toBe('mat');

    // The sheet keeps meaning the picture it meant before: the newest.
    const imported = await request(app)
      .post('/v1/admin/shop/items/import')
      .set(ADMIN)
      .send({ rows: [{ line: 2, title: 'Yoga Mat', price: 99900, category: 'gym', images: ['mat'] }], dryRun: false });
    expect(imported.body.failed).toEqual([]);
    expect((await ShopItemModel.findById('yoga-mat').lean())?.images).toEqual(['https://cdn.vokve.test/shop/new.jpg']);
    resetMediaNamesForTests();
  });
});

describe('folders', () => {
  it('files an upload in its folder, making the folders above it', async () => {
    const saved = await confirm({ key: 'shop/a.jpg', kind: 'shop', filename: 'nike-air.jpg', folder: 'Products/ Running Shoes ' });
    expect(saved.status).toBe(201);
    expect(saved.body.folder).toBe('products/running-shoes');

    const tree = await request(app).get('/v1/admin/media/folders').set(ADMIN);
    expect(tree.status).toBe(200);
    expect(tree.body.folders).toEqual([
      { path: 'products', name: 'products', parent: '', count: 0, bytes: 0 },
      { path: 'products/running-shoes', name: 'running-shoes', parent: 'products', count: 1, bytes: 120_000 },
    ]);
    expect(tree.body.total).toEqual({ count: 1, bytes: 120_000 });
    expect(tree.body.storage).toMatchObject({ configured: true, bucket: 'vokve-test', maxBytes: 5 * 1024 * 1024 });

    const inside = await request(app).get('/v1/admin/media').query({ folder: 'products/running-shoes' }).set(ADMIN);
    expect(inside.body.total).toBe(1);
    const top = await request(app).get('/v1/admin/media').query({ folder: '/' }).set(ADMIN);
    expect(top.body.total).toBe(0);
  });

  it('makes a folder once, and removes it only when it is empty', async () => {
    const made = await request(app).post('/v1/admin/media/folders').set(ADMIN).send({ path: 'Diwali 2026' });
    expect(made.body).toMatchObject({ path: 'diwali-2026', created: true });
    const again = await request(app).post('/v1/admin/media/folders').set(ADMIN).send({ path: 'diwali-2026' });
    expect(again.body.created).toBe(false);
    expect((await request(app).post('/v1/admin/media/folders').set(ADMIN).send({ path: '!!!' })).status).toBe(422);

    await confirm({ key: 'shop/a.jpg', kind: 'shop', filename: 'diya.jpg', folder: 'diwali-2026' });
    const full = await request(app).post('/v1/admin/media/folders/remove').set(ADMIN).send({ path: 'diwali-2026' });
    expect(full.status).toBe(409);
    expect(full.body.error.code).toBe('FOLDER_NOT_EMPTY');

    const id = (await MediaAssetModel.findOne({ filename: 'diya.jpg' }).lean())!._id;
    const moved = await request(app).post('/v1/admin/media/move').set(ADMIN).send({ ids: [id], folder: 'archive' });
    expect(moved.body).toEqual({ moved: 1, folder: 'archive' });
    expect(await MediaFolderModel.exists({ _id: 'archive' })).toBeTruthy();

    const gone = await request(app).post('/v1/admin/media/folders/remove').set(ADMIN).send({ path: 'diwali-2026' });
    expect(gone.status).toBe(200);
    expect(await MediaFolderModel.exists({ _id: 'diwali-2026' })).toBeNull();
  });

  it('deletes several at once and keeps, by name, any still on a product', async () => {
    const used = await confirm({ key: 'shop/a.jpg', kind: 'shop', filename: 'used.jpg' });
    const free = await confirm({ key: 'shop/b.jpg', kind: 'shop', filename: 'free.jpg' });
    await ShopItemModel.create({ _id: 'bottle', title: 'Bottle', price: 49900, category: 'gym', images: [used.body.url] });

    const removed = await request(app).post('/v1/admin/media/remove').set(ADMIN).send({ ids: [used.body.id, free.body.id] });
    expect(removed.status).toBe(200);
    expect(removed.body.deleted).toEqual([free.body.id]);
    expect(removed.body.blocked).toHaveLength(1);
    expect(removed.body.blocked[0]).toMatchObject({ id: used.body.id, filename: 'used.jpg' });
    expect(removed.body.blocked[0].reason).toContain('product');
    expect(deleted).toEqual(['shop/b.jpg']);
  });
});

describe('replacing a picture', () => {
  it('keeps the name, moves every product and pop-up to the new picture, and deletes the old object', async () => {
    const old = await confirm({ key: 'shop/old.jpg', kind: 'shop', filename: 'bottle.jpg', folder: 'bottles' });
    await ShopItemModel.create({
      _id: 'bottle', title: 'Bottle', price: 49900, category: 'gym',
      imageUrl: old.body.url, images: [old.body.url, 'https://images.example.com/other.jpg'],
    });
    await PopupModel.create({ _id: 'pop_1', name: 'Sale', imageUrl: old.body.url });

    head = { ContentLength: 80_000, ContentType: 'image/png' };
    start = PNG_START;
    const replaced = await confirm({ key: 'shop/new.png', kind: 'shop', filename: 'IMG_9.png', replace: old.body.id });

    expect(replaced.status).toBe(201);
    expect(replaced.body).toMatchObject({ id: old.body.id, filename: 'bottle.png', nameKey: 'bottle', folder: 'bottles', replaced: true });
    expect(replaced.body.url).toBe('https://cdn.vokve.test/shop/new.png');
    const item = await ShopItemModel.findById('bottle').lean();
    expect(item?.imageUrl).toBe(replaced.body.url);
    expect(item?.images).toEqual([replaced.body.url, 'https://images.example.com/other.jpg']);
    expect(replaced.body.repointed).toMatchObject({ products: 1, popups: 1 });
    expect((await PopupModel.findById('pop_1').lean())?.imageUrl).toBe(replaced.body.url);
    expect(deleted).toEqual(['shop/old.jpg']);
    expect(await MediaAssetModel.countDocuments({})).toBe(1);
  });

  it('leaves the old object in the bucket while an order shows it as placed', async () => {
    const old = await confirm({ key: 'shop/old.jpg', kind: 'shop', filename: 'bottle.jpg' });
    await OrderModel.create({
      _id: 'ord_1', number: 'VKV1', userId: 'usr_1', status: 'placed', subtotal: 100, total: 100, payable: 100,
      items: [{ itemId: 'bottle', title: 'Bottle', image: old.body.url, quantity: 1, price: 100 }],
      addressSnapshot: { name: 'Asha', line1: '1 Road', city: 'Pune', state: 'MH', postalCode: '411001' },
    });

    const replaced = await confirm({ key: 'shop/new.jpg', kind: 'shop', filename: 'bottle.jpg', replace: old.body.id });
    expect(replaced.status).toBe(201);
    expect(deleted).toEqual([]);
  });
});

describe('a spreadsheet that names its images, loosely', () => {
  const importRows = (rows: unknown[], dryRun = false) =>
    request(app).post('/v1/admin/shop/items/import').set(ADMIN).send({ rows, dryRun });

  it('matches a name without its extension, or with a folder in front', async () => {
    const saved = await confirm({ key: 'shop/a.jpg', kind: 'shop', filename: 'Bottle-750.JPG', folder: 'bottles' });

    const response = await importRows([
      { line: 2, title: 'Travel Bottle', price: 49900, category: 'gym', images: ['bottle-750', 'bottles/bottle-750.jpg'] },
    ]);

    expect(response.body.failed).toEqual([]);
    const item = await ShopItemModel.findById('travel-bottle').lean();
    expect(item?.images).toEqual([saved.body.url, saved.body.url]);
    // The cover goes to the single-photo field too, as the product form does.
    expect(item?.imageUrl).toBe(saved.body.url);
  });

  it('gives a row with no image column the photos named after its ID, in order', async () => {
    const cover = await confirm({ key: 'shop/1.jpg', kind: 'shop', filename: 'travel-bottle.jpg' });
    const second = await confirm({ key: 'shop/2.jpg', kind: 'shop', filename: 'Travel-Bottle-2.JPG', folder: 'bottles' });
    const third = await confirm({ key: 'shop/3.jpg', kind: 'shop', filename: 'travel-bottle-3.jpg' });

    const checked = await importRows([{ line: 2, title: 'Travel Bottle', price: 49900, category: 'gym' }], true);
    expect(checked.body).toMatchObject({ created: 1, imagesById: 1, failed: [] });

    const written = await importRows([{ line: 2, title: 'Travel Bottle', price: 49900, category: 'gym' }]);
    expect(written.body.imagesById).toBe(1);
    const item = await ShopItemModel.findById('travel-bottle').lean();
    expect(item?.images).toEqual([cover.body.url, second.body.url, third.body.url]);
    expect(item?.imageUrl).toBe(cover.body.url);
  });

  it('does not take another product’s photo as a numbered one', async () => {
    const bottle = await confirm({ key: 'shop/1.jpg', kind: 'shop', filename: 'bottle.jpg' });
    const bottleTwo = await confirm({ key: 'shop/2.jpg', kind: 'shop', filename: 'bottle-2.jpg' });

    await importRows([
      { line: 2, id: 'bottle', title: 'Bottle', price: 49900, category: 'gym' },
      { line: 3, id: 'bottle-2', title: 'Bottle Two', price: 59900, category: 'gym' },
    ]);

    expect((await ShopItemModel.findById('bottle').lean())?.images).toEqual([bottle.body.url]);
    expect((await ShopItemModel.findById('bottle-2').lean())?.images).toEqual([bottleTwo.body.url]);
  });

  it('never swaps the photos a product already has for a blank cell', async () => {
    await confirm({ key: 'shop/1.jpg', kind: 'shop', filename: 'bottle.jpg' });
    await ShopItemModel.create({ _id: 'bottle', title: 'Bottle', price: 49900, category: 'gym', images: ['https://images.example.com/chosen.jpg'] });

    const written = await importRows([{ line: 2, id: 'bottle', title: 'Bottle', price: 44900, category: 'gym' }]);

    expect(written.body).toMatchObject({ updated: 1, imagesById: 0 });
    expect((await ShopItemModel.findById('bottle').lean())?.images).toEqual(['https://images.example.com/chosen.jpg']);
  });
});

/** A PNG's first bytes, saying it is `width` × `height`. */
const pngOf = (width: number, height: number) => {
  const head = Buffer.alloc(33);
  PNG_START.copy(head, 0, 0, 8);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'ascii');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head;
};

/** A JPEG with an APP0 block before its frame header, as cameras write them. */
const jpegOf = (width: number, height: number) => {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const sof = Buffer.alloc(19);
  sof.writeUInt16BE(0xffc0, 0);
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
};

/** An extended WebP header. */
const webpOf = (width: number, height: number) => {
  const head = Buffer.alloc(30);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(1000, 4);
  head.write('WEBP', 8, 'ascii');
  head.write('VP8X', 12, 'ascii');
  head.writeUInt32LE(10, 16);
  head.writeUIntLE(width - 1, 24, 3);
  head.writeUIntLE(height - 1, 27, 3);
  return head;
};

describe('the size a picture has to be', () => {
  it('reads the size from a PNG, a JPEG and a WebP header', () => {
    expect(imageSize(pngOf(1080, 1080))).toEqual({ width: 1080, height: 1080 });
    expect(imageSize(jpegOf(1200, 800))).toEqual({ width: 1200, height: 800 });
    expect(imageSize(webpOf(640, 480))).toEqual({ width: 640, height: 480 });
    expect(imageSize(JPEG_START)).toBeNull();
  });

  const upload = (kind: string, key: string, header: Buffer, type = 'image/png') => {
    head = { ContentLength: 90_000, ContentType: type };
    start = header;
    return confirm({ key, kind, filename: `${key.split('/').pop()}` });
  };

  it('takes a square product photo and keeps its size', async () => {
    const saved = await upload('shop', 'shop/a.png', pngOf(1080, 1080));
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({ width: 1080, height: 1080 });
  });

  it('refuses a product photo that is not square, and takes it back out of the bucket', async () => {
    const refused = await upload('shop', 'shop/wide.jpg', jpegOf(1200, 800), 'image/jpeg');
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.file).toContain('1200 × 800');
    expect(refused.body.error.details.file).toContain('square');
    expect(deleted).toContain('shop/wide.jpg');
    expect(await MediaAssetModel.countDocuments({})).toBe(0);
  });

  it('refuses a product photo too small to look sharp', async () => {
    const refused = await upload('shop', 'shop/tiny.png', pngOf(500, 500));
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.file).toContain('at least 600 × 600');
  });

  it('holds food photos to their own rule: square, from 300 × 300', async () => {
    expect((await upload('food', 'food/dal.png', pngOf(300, 300))).status).toBe(201);
    expect((await upload('food', 'food/roti.webp', webpOf(800, 1000), 'image/webp')).status).toBe(422);
  });

  it('leaves pop-up pictures to their own shapes', async () => {
    expect((await upload('promo', 'promo/banner.png', pngOf(1080, 1350))).status).toBe(201);
  });

  it('takes a picture whose size cannot be read rather than refusing it', async () => {
    // A JPEG whose frame header is past the bytes read: the shelf would
    // rather have the photo than lose it to a parser.
    expect((await upload('shop', 'shop/odd.jpg', JPEG_START, 'image/jpeg')).status).toBe(201);
  });

  it('refuses a replacement of the wrong shape, and leaves the old picture where it was', async () => {
    const old = await upload('shop', 'shop/old.png', pngOf(1080, 1080));
    head = { ContentLength: 90_000, ContentType: 'image/png' };
    start = pngOf(1600, 900);
    const refused = await confirm({ key: 'shop/new.png', kind: 'shop', filename: 'x.png', replace: old.body.id });
    expect(refused.status).toBe(422);
    expect((await MediaAssetModel.findById(old.body.id).lean())?.url).toBe(old.body.url);
    expect(deleted).toEqual(['shop/new.png']);
  });
});

/**
 * A photo shared under an open licence carries its credit in its own file
 * (D-142): the library reads it as the picture lands, the website's Photo
 * credits page lists it by what it shows, and a photo of ours put behind
 * the same name has none — so its line goes without anyone remembering to
 * take it off.
 */
describe('a photo that carries its credit', () => {
  const credited = Buffer.concat([
    JPEG_START,
    Buffer.from([0xff, 0xe1, 0x04, 0x00]),
    Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'),
    Buffer.from(
      `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">` +
        `<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:cc="http://creativecommons.org/ns#">` +
        `<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Poha, a snack</rdf:li></rdf:Alt></dc:title>` +
        `<dc:rights><rdf:Alt><rdf:li xml:lang="x-default">CC BY 2.0</rdf:li></rdf:Alt></dc:rights>` +
        `<cc:license rdf:resource="https://creativecommons.org/licenses/by/2.0/"/>` +
        `<cc:attributionName>rovingI</cc:attributionName>` +
        `<cc:attributionURL rdf:resource="https://commons.wikimedia.org/wiki/File:Poha.jpg"/>` +
        `</rdf:Description></rdf:RDF></x:xmpmeta>`,
      'utf8',
    ),
  ]);

  afterEach(() => {
    vi.restoreAllMocks();
    env.SITE_REVALIDATE_URL = undefined;
    env.SITE_REVALIDATE_SECRET = undefined;
  });

  it('keeps the credit as it lands, lists it by the food it is on, and drops it when a photo of ours replaces it', async () => {
    env.SITE_REVALIDATE_URL = 'https://vokve.test/api/revalidate';
    env.SITE_REVALIDATE_SECRET = 'site-secret-site-secret';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));

    start = credited;
    const photo = await confirm({ key: 'food/poha.jpg', kind: 'food', filename: 'food-poha.jpg', folder: 'Foods' });
    expect(photo.status).toBe(201);
    expect(photo.body.credit).toEqual({
      title: 'Poha, a snack',
      author: 'rovingI',
      licence: 'CC BY 2.0',
      licenceUrl: 'https://creativecommons.org/licenses/by/2.0/',
      sourceUrl: 'https://commons.wikimedia.org/wiki/File:Poha.jpg',
    });
    await FoodItemModel.create({ _id: 'food_poha', name: 'Poha', portion: '1 plate', calories: 250, imageUrl: photo.body.url });

    // A photo with no credit in it is not on the page.
    start = JPEG_START;
    const ours = await confirm({ key: 'food/upma.jpg', kind: 'food', filename: 'food-upma.jpg' });
    expect(ours.body.credit).toBeNull();

    const page = await request(app).get('/v1/site/pages/photo-credits');
    expect(page.status).toBe(200);
    expect(page.body.photos).toEqual([
      {
        imageUrl: photo.body.url,
        usedFor: 'Poha',
        title: 'Poha, a snack',
        author: 'rovingI',
        licence: 'CC BY 2.0',
        licenceUrl: 'https://creativecommons.org/licenses/by/2.0/',
        sourceUrl: 'https://commons.wikimedia.org/wiki/File:Poha.jpg',
      },
    ]);
    expect(page.body.hero.title).toBe('Photo credits');
    const tagsSent = fetchSpy.mock.calls.map(call => JSON.parse(String(call[1]!.body)).tags);
    expect(tagsSent).toEqual([['site:photo-credits']]);

    // Our own photo put behind the same name: the food moves to it, the credit goes.
    start = JPEG_START;
    const replaced = await confirm({ key: 'food/poha-own.jpg', kind: 'food', filename: 'IMG_2041.jpg', replace: photo.body.id });
    expect(replaced.status).toBe(201);
    expect(replaced.body).toMatchObject({ filename: 'food-poha.jpg', credit: null });
    expect((await FoodItemModel.findById('food_poha').lean())?.imageUrl).toBe(replaced.body.url);
    expect((await request(app).get('/v1/site/pages/photo-credits')).body.photos).toEqual([]);
    expect(fetchSpy.mock.calls.map(call => JSON.parse(String(call[1]!.body)).tags)).toEqual([['site:photo-credits'], ['site:photo-credits']]);
  });

  it('names a credited photo on no food by its file', async () => {
    start = credited;
    await confirm({ key: 'food/spare.jpg', kind: 'food', filename: 'food-spare.jpg' });
    const page = await request(app).get('/v1/site/pages/photo-credits');
    expect(page.body.photos.map((photo: { usedFor: string }) => photo.usedFor)).toEqual(['food-spare.jpg']);
  });
});

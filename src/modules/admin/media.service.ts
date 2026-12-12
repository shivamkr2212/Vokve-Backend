import { z } from 'zod';
import { env } from '../../config/env.js';
import { ApiError, Errors } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { imageCredit, sameCredit, type ImageCredit } from '../../lib/imageCredit.js';
import {
  IMAGE_TYPES,
  MAX_IMAGE_BYTES,
  deleteObject,
  describeObject,
  imageSize,
  isStorageConfigured,
  keyFor,
  publicUrl,
  readObjectStart,
  signUpload,
  sniffImage,
  type ImageType,
} from '../../lib/storage.js';
import { refreshWebsite } from '../../lib/website.js';
import { AuditLogModel, MediaAssetModel, MediaFolderModel } from '../platform/models.js';
import { OrderModel, ShopBannerModel, ShopCategoryModel, ShopDepartmentModel, ShopItemModel } from '../commerce/models.js';
import { PopupModel } from '../content/popups.models.js';
import { DietPlanModel, FoodItemModel } from '../nutrition/models.js';

/** What a library image may belong to. The picker narrows on it. `promo` is an app-open pop-up's picture (RULES M14). */
export const MEDIA_KINDS = ['shop', 'food', 'plan', 'promo'] as const;

/**
 * What the panel is told when no bucket is wired.
 *
 * A 503 rather than a 500: nothing is broken, the feature simply has no
 * credentials, and the message says which four to set rather than leaving
 * an operator reading a stack trace.
 */
const storageMissing = () =>
  Errors.conflict(
    'STORAGE_NOT_CONFIGURED',
    'Image storage is not set up. Set AWS_REGION, AWS_S3_BUCKET, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY on the API.',
  );
export type MediaKind = (typeof MEDIA_KINDS)[number];

/**
 * The shape and size a picture must have, by what it is for (RULES R18).
 *
 * **Square** for both, because of where they are drawn: a product photo is
 * a landscape tile on a shelf (about 1.3 : 1), a portrait page (0.82 : 1)
 * and a square in the basket, the checkout and an order; a food photo is a
 * circle. A square photo with the subject in the middle loses only its
 * edges in each — anything else loses part of the product somewhere. The
 * minimum is what still looks sharp at the largest of those on a 3× phone.
 *
 * The panel fixes a wrong shape or an oversized file before sending (white
 * edges, or a centre crop, at `target`); this is the check that holds
 * whatever sent it. Pop-ups (their own shapes, chosen per pop-up) and diet
 * plans (no picture in the app yet) have no rule.
 */
export const MEDIA_SPECS: Partial<Record<MediaKind, { label: string; minSide: number; target: number }>> = {
  shop: { label: 'A product photo', minSide: 600, target: 1080 },
  food: { label: 'A food photo', minSide: 300, target: 800 },
};

/** How far from square still counts as square: 1080 × 1100 is, 1080 × 1200 is not. */
const SQUARE_TOLERANCE = 0.02;

/** Why a picture of this size will not do for this kind, or null when it will (or its size is unknown). */
export function sizeProblem(kind: string, size: { width: number; height: number } | null): string | null {
  const spec = MEDIA_SPECS[kind as MediaKind];
  if (!spec || !size) return null;
  const { width, height } = size;
  const said = `That picture is ${width} × ${height}.`;
  if (Math.max(width, height) < spec.minSide || (Math.abs(width / height - 1) <= SQUARE_TOLERANCE && Math.min(width, height) < spec.minSide)) {
    return `${said} ${spec.label} needs at least ${spec.minSide} × ${spec.minSide}, or it looks blurred on a phone (${spec.target} × ${spec.target} is best).`;
  }
  if (Math.abs(width / height - 1) > SQUARE_TOLERANCE) {
    return `${said} ${spec.label} has to be square (1 : 1), with the subject in the middle — the app crops the edges of anything else. ${spec.target} × ${spec.target} is best.`;
  }
  return null;
}

// ─── Names and folders ────────────────────────────────────────────────────

/** The endings a picture's name may carry, and which a sheet may leave off. */
const IMAGE_EXTENSION = /\.(jpe?g|png|webp|gif|avif|heic|heif|bmp|tiff?)$/i;

const EXTENSION_OF: Record<ImageType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/** The last part of a path: `shoes/nike-air.jpg` → `nike-air.jpg`. */
export function baseName(value: string): string {
  const parts = value.split(/[\\/]/);
  return (parts[parts.length - 1] ?? '').trim();
}

/**
 * A picture's name as a spreadsheet is matched against it, and as the
 * library keeps it unique: no folder, no image extension, no case, single
 * spaces. `Shoes/Nike Air.JPG`, `nike air.jpg` and `nike air` are one name.
 *
 * The extension is dropped on purpose: whoever types the sheet should not
 * have to remember whether the photo was a `.jpg` or a `.png`, and keeping
 * `bottle.jpg` and `bottle.png` apart would make `bottle` in a sheet mean
 * two pictures. The panel draws the same rule (`sections/media/names.ts`).
 */
export function nameKeyOf(value: string): string {
  return baseName(value)
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(IMAGE_EXTENSION, '')
    .trim()
    .toLowerCase();
}

/** How deep folders go: `catalogue/2026/shoes/running` is four. */
export const MAX_FOLDER_DEPTH = 6;

/**
 * One part of a folder's path, as the library writes it: lower case,
 * hyphens for spaces, nothing a URL or a path would trip on. Letters of any
 * script are kept, so `दिवाली` stays a folder name rather than vanishing.
 */
function folderSegment(raw: string): string {
  return raw
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60)
    .replace(/[-.]+$/g, '');
}

/**
 * A folder path as the library writes it: `Products / Shoes` → `products/shoes`,
 * '' or '/' for the top. A computer's own folder names come through here
 * when a whole folder is uploaded, so this tidies rather than refuses.
 */
export function folderPathOf(raw: string | null | undefined): string {
  const segments = String(raw ?? '')
    .split(/[\\/]/)
    .map(folderSegment)
    .filter(Boolean);
  if (segments.length > MAX_FOLDER_DEPTH) {
    throw Errors.validation({ folder: `Folders go ${MAX_FOLDER_DEPTH} deep at most.` });
  }
  return segments.join('/');
}

const parentOf = (path: string): string => path.split('/').slice(0, -1).join('/');

/** Makes a folder and every folder above it, as `mkdir -p` would. Idempotent. */
async function ensureFolder(path: string, actor: string): Promise<boolean> {
  if (!path) return false;
  const segments = path.split('/');
  let created = false;
  for (let depth = 1; depth <= segments.length; depth += 1) {
    const id = segments.slice(0, depth).join('/');
    try {
      const result = await MediaFolderModel.updateOne(
        { _id: id },
        { $setOnInsert: { _id: id, name: segments[depth - 1], parent: parentOf(id), createdBy: actor } },
        { upsert: true },
      );
      if (depth === segments.length) created = result.upsertedCount > 0;
    } catch (error) {
      // Two uploads into a new folder at the same moment both try to make
      // it; the second one finding it made is the outcome either wanted.
      if ((error as { code?: number }).code !== 11000) throw error;
    }
  }
  return created;
}

/**
 * Brings rows from before names were unique up to date, once per process.
 *
 * Each older row gets its `nameKey` and a folder (the top). Where two older
 * rows share a name, the newer keeps it — the one a sheet already matched,
 * since the import used to let the latest upload win — and the other is
 * left without, which is how the page finds it to ask for a rename.
 */
let backfill: Promise<void> | null = null;
export function ensureMediaNames(): Promise<void> {
  backfill ??= (async () => {
    await MediaAssetModel.updateMany({ folder: { $exists: false } }, { $set: { folder: '' } });
    const rows = await MediaAssetModel.find({ nameKey: { $exists: false } }, { _id: 1, filename: 1 })
      .sort({ createdAt: -1 })
      .lean();
    for (const row of rows) {
      const nameKey = nameKeyOf(row.filename);
      if (!nameKey) continue;
      try {
        await MediaAssetModel.updateOne({ _id: row._id, nameKey: { $exists: false } }, { $set: { nameKey } });
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error;
      }
    }
  })().catch(error => {
    backfill = null;
    throw error;
  });
  return backfill;
}

/** Tests start from an empty database each time; this lets the backfill run again. */
export function resetMediaNamesForTests(): void {
  backfill = null;
}

type AssetRow = {
  _id: string;
  key: string;
  url: string;
  filename: string;
  nameKey?: string | null;
  folder?: string | null;
  kind: string;
  contentType: string;
  bytes: number;
  width?: number | null;
  height?: number | null;
  credit?: ImageCredit | null;
  uploadedBy?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
};

/**
 * The website's Photo credits page lists every credited picture (D-142), so
 * one landing, being replaced or going changes it. Not awaited: a folder of
 * photos should not wait on the website, and the page re-reads within the
 * hour whatever happens here.
 */
const refreshPhotoCredits = () => {
  refreshWebsite(['site:photo-credits']).catch(() => undefined);
};

/** Whoever holds this name already, other than `exceptId`. */
async function holderOf(nameKey: string, exceptId?: string): Promise<AssetRow | null> {
  return MediaAssetModel.findOne({ nameKey, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }).lean<AssetRow>();
}

/**
 * The refusal for a name already in the library. It carries the image that
 * holds the name, so the panel can offer to replace that one instead.
 */
function nameTaken(holder: AssetRow): ApiError {
  return Errors.conflict(
    'MEDIA_NAME_TAKEN',
    `An image called ${holder.filename} is already in the library${
      holder.folder ? ` (in ${holder.folder})` : ''
    }. Every name is used once, so a spreadsheet always means one picture — rename this file, or replace that image.`,
    { existing: view(holder) },
  );
}

const isDuplicateKey = (error: unknown) => (error as { code?: number }).code === 11000;

// ─── Uploading ────────────────────────────────────────────────────────────

const folderField = z.string().trim().max(400);

export const signUploadBody = z
  .object({
    kind: z.enum(MEDIA_KINDS),
    contentType: z.enum(IMAGE_TYPES),
    /** What it is called on the operator's machine, kept as its label. */
    filename: z.string().trim().min(1).max(160),
    /** The library folder it goes in; '' or left out for the top. */
    folder: folderField.optional(),
    /** An image whose picture this upload takes over, keeping its name and every place it is shown. */
    replace: z.string().trim().min(1).max(64).optional(),
  })
  .strict();
export type SignUploadBody = z.infer<typeof signUploadBody>;

export const confirmUploadBody = z
  .object({
    key: z.string().trim().min(1).max(300),
    kind: z.enum(MEDIA_KINDS),
    filename: z.string().trim().min(1).max(160),
    folder: folderField.optional(),
    replace: z.string().trim().min(1).max(64).optional(),
  })
  .strict();
export type ConfirmUploadBody = z.infer<typeof confirmUploadBody>;

export interface MediaAssetView {
  id: string;
  key: string;
  url: string;
  filename: string;
  /** The name a sheet matches; null on an older row that shares its name with another. */
  nameKey: string | null;
  folder: string;
  kind: string;
  contentType: string;
  bytes: number;
  /** Pixels; null where the header was not read (older rows). */
  width: number | null;
  height: number | null;
  /** Who it is by and its open licence, read from the file (D-142); null for our own. */
  credit: ImageCredit | null;
  uploadedBy: string | null;
  uploadedAt: string | null;
  updatedAt: string | null;
}

/** The name an upload is filed under, or the reason it cannot be. */
function uploadName(filename: string): { filename: string; nameKey: string } {
  const base = baseName(filename);
  const nameKey = nameKeyOf(base);
  if (!nameKey) throw Errors.validation({ filename: 'The file needs a name, not only an extension.' });
  return { filename: base, nameKey };
}

/**
 * Hands back a URL the panel may put one file to.
 *
 * The key is the server's, never the filename: two operators uploading
 * `bottle.jpg` a week apart would otherwise overwrite each other, and a
 * filename is also a path. The content type is signed in, so S3 refuses
 * anything else without our code being involved.
 *
 * A name already in the library is refused here, before the bytes travel,
 * unless the upload says which image it replaces.
 */
export async function signMediaUpload(body: SignUploadBody) {
  if (!isStorageConfigured()) throw storageMissing();
  await ensureMediaNames();

  const { nameKey } = uploadName(body.filename);
  folderPathOf(body.folder);
  if (body.replace) {
    if (!(await MediaAssetModel.exists({ _id: body.replace }))) throw Errors.notFound('The image being replaced');
  } else {
    const holder = await holderOf(nameKey);
    if (holder) throw nameTaken(holder);
  }

  const key = keyFor(body.kind, body.contentType as ImageType);
  return {
    key,
    uploadUrl: await signUpload(key, body.contentType as ImageType),
    /** The panel must send exactly this, or the signature will not match. */
    contentType: body.contentType,
    /** Where it will be readable once it lands. Not usable before that. */
    url: publicUrl(key),
  };
}

/**
 * Records an upload the bucket has confirmed.
 *
 * Asked of the bucket rather than believed: a signed PUT cannot carry a size
 * limit, so this is where one is applied, and an object that never arrived
 * is the shape a failed upload takes. An oversized one is deleted rather
 * than recorded — the alternative is a bucket anyone holding the panel's key
 * can fill with whatever they like.
 */
export async function confirmMediaUpload(
  actor: string,
  body: ConfirmUploadBody,
): Promise<MediaAssetView & { replaced?: boolean; repointed?: Repointed }> {
  if (!isStorageConfigured()) throw storageMissing();

  // Only a key this API could have signed for this shelf: `signMediaUpload`
  // names every key `<kind>/…`, so anything else is somebody else's object
  // in the bucket being claimed as a catalogue image.
  if (!body.key.startsWith(`${body.kind}/`) || body.key.includes('..')) throw Errors.notFound('That upload');

  // The same confirmation twice — a panel retrying after a lost answer — is
  // the record it already made, not a second one, and certainly not a
  // reason to delete the object the first one recorded.
  const already = await MediaAssetModel.findOne({ key: body.key }).lean<AssetRow>();
  if (already) return view(already);

  const stored = await describeObject(body.key);
  if (!stored) throw Errors.notFound('That upload');

  if (stored.bytes > MAX_IMAGE_BYTES) {
    await deleteObject(body.key);
    throw Errors.validation({
      file: `That image is ${Math.round(stored.bytes / 1024 / 1024)} MB. The most a catalogue image may be is ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`,
    });
  }
  if (!IMAGE_TYPES.includes(stored.contentType as ImageType)) {
    await deleteObject(body.key);
    throw Errors.validation({ file: 'That file is not a JPEG, PNG or WebP.' });
  }
  // The type S3 reports is the one the upload *declared*. The bytes are
  // what a browser will be handed, so they are what is checked.
  // Enough of the file for a JPEG's frame header, which follows its EXIF.
  const start = await readObjectStart(body.key, 512 * 1024);
  if (!start || sniffImage(start) !== stored.contentType) {
    await deleteObject(body.key);
    throw Errors.validation({ file: 'That file is not really a JPEG, PNG or WebP image.' });
  }
  const size = imageSize(start);
  const credit = imageCredit(start);
  const wrongSize = sizeProblem(body.kind, size);
  if (wrongSize) {
    await deleteObject(body.key);
    throw Errors.validation({ file: wrongSize });
  }

  await ensureMediaNames();
  let name: { filename: string; nameKey: string };
  let folder: string;
  try {
    name = uploadName(body.filename);
    folder = folderPathOf(body.folder);
  } catch (error) {
    await deleteObject(body.key);
    throw error;
  }

  if (body.replace) {
    return replaceMedia(actor, body.replace, {
      key: body.key,
      contentType: stored.contentType as ImageType,
      bytes: stored.bytes,
      width: size?.width ?? null,
      height: size?.height ?? null,
      credit,
    });
  }

  const holder = await holderOf(name.nameKey);
  if (holder) {
    await deleteObject(body.key);
    throw nameTaken(holder);
  }
  await ensureFolder(folder, actor);

  try {
    const asset = await MediaAssetModel.create({
      _id: newId('med'),
      key: body.key,
      url: publicUrl(body.key),
      filename: name.filename,
      nameKey: name.nameKey,
      folder,
      kind: body.kind,
      contentType: stored.contentType,
      bytes: stored.bytes,
      width: size?.width ?? null,
      height: size?.height ?? null,
      credit,
      uploadedBy: actor,
    });
    if (credit) refreshPhotoCredits();
    return view(asset.toObject() as AssetRow);
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    // Lost a race: the same key confirmed at the same moment (that record is
    // the answer), or the same name from another upload (refused, as above).
    const sameKey = await MediaAssetModel.findOne({ key: body.key }).lean<AssetRow>();
    if (sameKey) return view(sameKey);
    await deleteObject(body.key);
    const winner = await holderOf(name.nameKey);
    if (winner) throw nameTaken(winner);
    throw error;
  }
}

/** Where a replaced picture was swapped in, by what shows it. */
export interface Repointed {
  products: number;
  foods: number;
  dietPlans: number;
  popups: number;
}

/**
 * Points everything that shows `from` at `to`.
 *
 * A replacement gets a key of its own rather than overwriting the old
 * object: an upload is only checked after it lands, and overwriting in
 * place would mean a bad file had already destroyed the good one by the
 * time it was refused. So the record moves to the new object and every
 * product, food, diet plan and pop-up showing the old address is moved with
 * it.
 */
async function repoint(from: string, to: string): Promise<Repointed> {
  const products = await ShopItemModel.countDocuments({ $or: [{ imageUrl: from }, { images: from }] });
  const [, , foods, dietPlans, popups] = await Promise.all([
    ShopItemModel.updateMany({ imageUrl: from }, { $set: { imageUrl: to } }),
    ShopItemModel.updateMany({ images: from }, { $set: { 'images.$[shot]': to } }, { arrayFilters: [{ shot: from }] }),
    FoodItemModel.updateMany({ imageUrl: from }, { $set: { imageUrl: to } }),
    DietPlanModel.updateMany({ imageUrl: from }, { $set: { imageUrl: to } }),
    PopupModel.updateMany({ imageUrl: from }, { $set: { imageUrl: to } }),
    // A shelf's or a department's tile (D-127).
    ShopCategoryModel.updateMany({ imageUrl: from }, { $set: { imageUrl: to } }),
    ShopDepartmentModel.updateMany({ imageUrl: from }, { $set: { imageUrl: to } }),
    // A product page banner (D-128).
    ShopBannerModel.updateMany({ imageUrl: from }, { $set: { imageUrl: to } }),
  ]);
  return { products, foods: foods.modifiedCount, dietPlans: dietPlans.modifiedCount, popups: popups.modifiedCount };
}

/** `Bottle-750.jpg` taking a PNG becomes `Bottle-750.png`: the same name, the right ending. */
function withExtension(filename: string, contentType: ImageType): string {
  const stem = baseName(filename).replace(IMAGE_EXTENSION, '');
  const current = /\.([a-z0-9]+)$/i.exec(baseName(filename))?.[1]?.toLowerCase();
  const fits = contentType === 'image/jpeg' ? current === 'jpg' || current === 'jpeg' : current === EXTENSION_OF[contentType];
  return fits ? baseName(filename) : `${stem}.${EXTENSION_OF[contentType]}`;
}

/**
 * Puts a new picture behind an existing name.
 *
 * The record keeps its id, its name and its folder — that name is what
 * sheets already say — and takes the new object's address, which every
 * product and pop-up showing the old one is moved to. The old object is
 * deleted unless an order still shows it: an order keeps the picture it was
 * placed with (RULES R11).
 */
async function replaceMedia(
  actor: string,
  targetId: string,
  upload: {
    key: string;
    contentType: ImageType;
    bytes: number;
    width: number | null;
    height: number | null;
    /** The new file's own credit — null for a photo of ours, which is how a replaced one's line goes. */
    credit: ImageCredit | null;
  },
): Promise<MediaAssetView & { replaced: true; repointed: Repointed }> {
  const target = await MediaAssetModel.findById(targetId).lean<AssetRow>();
  if (!target) {
    await deleteObject(upload.key);
    throw Errors.notFound('The image being replaced');
  }

  const url = publicUrl(upload.key);
  const filename = withExtension(target.filename, upload.contentType);
  await MediaAssetModel.updateOne(
    { _id: target._id },
    {
      $set: {
        key: upload.key,
        url,
        filename,
        contentType: upload.contentType,
        bytes: upload.bytes,
        width: upload.width,
        height: upload.height,
        credit: upload.credit,
        uploadedBy: actor,
      },
    },
  );
  const repointed = await repoint(target.url, url);
  const placed = await OrderModel.exists({ 'items.image': target.url });
  if (!placed) await deleteObject(target.key);

  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'media.replace',
    subjectType: 'media',
    subjectId: target._id,
    before: { filename: target.filename, url: target.url, bytes: target.bytes, credit: target.credit ?? null },
    after: { filename, url, bytes: upload.bytes, credit: upload.credit, repointed, oldObjectKept: Boolean(placed) },
  });
  if (!sameCredit(target.credit, upload.credit)) refreshPhotoCredits();

  const after = await MediaAssetModel.findById(target._id).lean<AssetRow>();
  return { ...view(after!), replaced: true, repointed };
}

// ─── Reading ──────────────────────────────────────────────────────────────

export const mediaQuery = z.object({
  kind: z.enum(MEDIA_KINDS).optional(),
  /** Matches the filename, which is the only name a person has for it. */
  q: z.string().trim().max(160).optional(),
  /** One folder's images; `/` is the top. Left out, the whole library. */
  folder: folderField.optional(),
  /** Only the older rows that share a name with another and need renaming. */
  duplicates: z.enum(['true', 'false']).optional(),
  sort: z.enum(['newest', 'name']).default('newest'),
  limit: z.coerce.number().int().min(1).max(200).default(60),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type MediaQuery = z.infer<typeof mediaQuery>;

export async function listMedia(query: MediaQuery) {
  await ensureMediaNames();
  const filter: Record<string, unknown> = {};
  if (query.kind) filter.kind = query.kind;
  if (query.folder !== undefined) filter.folder = folderPathOf(query.folder);
  if (query.duplicates === 'true') filter.nameKey = { $exists: false };
  if (query.q) {
    // Escaped, because a filename may legitimately contain regex characters
    // and a search box is not a place to let one through.
    filter.filename = { $regex: query.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  }

  const order: Record<string, 1 | -1> = query.sort === 'name' ? { filename: 1, _id: 1 } : { createdAt: -1, _id: -1 };
  const [total, rows] = await Promise.all([
    MediaAssetModel.countDocuments(filter),
    MediaAssetModel.find(filter).sort(order).skip(query.offset).limit(query.limit).lean<AssetRow[]>(),
  ]);

  return { total, limit: query.limit, offset: query.offset, data: rows.map(view) };
}

export interface MediaFolderView {
  path: string;
  name: string;
  parent: string;
  /** Images filed directly in it, not in the folders inside it. */
  count: number;
  bytes: number;
}

/**
 * Every folder, with what is in each, and the library's totals.
 *
 * One call for the whole tree: a library has tens of folders, not
 * thousands, and the sidebar draws all of them at once.
 */
export async function mediaFolders() {
  await ensureMediaNames();
  const [rows, counts, duplicates] = await Promise.all([
    MediaFolderModel.find({}).sort({ _id: 1 }).lean<{ _id: string; name: string; parent?: string }[]>(),
    MediaAssetModel.aggregate<{ _id: string | null; count: number; bytes: number }>([
      { $group: { _id: '$folder', count: { $sum: 1 }, bytes: { $sum: '$bytes' } } },
    ]),
    MediaAssetModel.countDocuments({ nameKey: { $exists: false } }),
  ]);

  const tally = new Map(counts.map(row => [row._id ?? '', row]));
  const folders = new Map<string, MediaFolderView>();
  const add = (path: string) => {
    if (!path || folders.has(path)) return;
    add(parentOf(path));
    const row = tally.get(path);
    folders.set(path, {
      path,
      name: path.split('/').pop()!,
      parent: parentOf(path),
      count: row?.count ?? 0,
      bytes: row?.bytes ?? 0,
    });
  };
  for (const row of rows) add(row._id);
  // A folder images say they are in but that has no row of its own still
  // shows: the images must stay reachable whatever happened to the row.
  for (const path of tally.keys()) add(path);

  const top = tally.get('');
  return {
    folders: [...folders.values()].sort((a, b) => a.path.localeCompare(b.path)),
    top: { count: top?.count ?? 0, bytes: top?.bytes ?? 0 },
    total: {
      count: counts.reduce((sum, row) => sum + row.count, 0),
      bytes: counts.reduce((sum, row) => sum + row.bytes, 0),
    },
    /** Older images that share their name with another; a sheet cannot tell them apart. */
    duplicates,
    storage: {
      configured: isStorageConfigured(),
      bucket: env.AWS_S3_BUCKET ?? null,
      region: env.AWS_REGION ?? null,
      maxBytes: MAX_IMAGE_BYTES,
      types: [...IMAGE_TYPES],
      /** The size rule per kind, so the panel says the same thing the API checks. */
      specs: MEDIA_SPECS,
    },
  };
}

// ─── Folders ──────────────────────────────────────────────────────────────

export const folderBody = z.object({ path: z.string().trim().min(1).max(400) }).strict();
export type FolderBody = z.infer<typeof folderBody>;

/** Makes a folder (and any above it that are missing). Making one that exists is not an error. */
export async function createMediaFolder(actor: string, body: FolderBody) {
  const path = folderPathOf(body.path);
  if (!path) throw Errors.validation({ path: 'Give the folder a name with at least one letter or number.' });
  const created = await ensureFolder(path, actor);
  if (created) {
    await AuditLogModel.create({
      actorType: 'admin',
      actorId: actor,
      action: 'media.folder_create',
      subjectType: 'media_folder',
      subjectId: path,
      before: null,
      after: { path },
    });
  }
  return { path, name: path.split('/').pop()!, parent: parentOf(path), created };
}

/**
 * Removes an empty folder.
 *
 * Only empty: deleting a folder full of product photos in one press is the
 * kind of thing nobody means, and the photos inside are on shelves.
 */
export async function removeMediaFolder(actor: string, body: FolderBody) {
  const path = folderPathOf(body.path);
  if (!path) throw Errors.validation({ path: 'The top of the library is not a folder that can be removed.' });

  const [images, folders] = await Promise.all([
    MediaAssetModel.countDocuments({ folder: path }),
    MediaFolderModel.countDocuments({ parent: path }),
  ]);
  if (images > 0 || folders > 0) {
    const parts = [
      images > 0 ? `${images} image${images === 1 ? '' : 's'}` : null,
      folders > 0 ? `${folders} folder${folders === 1 ? '' : 's'}` : null,
    ].filter(Boolean);
    throw Errors.conflict('FOLDER_NOT_EMPTY', `${path} still holds ${parts.join(' and ')}. Move or delete them first.`);
  }

  const removed = await MediaFolderModel.deleteOne({ _id: path });
  if (removed.deletedCount === 0) throw Errors.notFound('That folder');
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'media.folder_remove',
    subjectType: 'media_folder',
    subjectId: path,
    before: { path },
    after: null,
  });
  return { removed: true, path, parent: parentOf(path) };
}

// ─── Many at once ─────────────────────────────────────────────────────────

export const namesBody = z.object({ names: z.array(z.string().trim().min(1).max(300)).min(1).max(2000) }).strict();
export type NamesBody = z.infer<typeof namesBody>;

/**
 * Which of these names the library already holds.
 *
 * Asked once before a folder of photos goes up, so the operator can choose
 * — skip the ones already there, or replace them — before anything moves,
 * rather than finding out file by file halfway through.
 */
export async function takenMediaNames(body: NamesBody) {
  await ensureMediaNames();
  const keys = [...new Set(body.names.map(nameKeyOf).filter(Boolean))];
  const rows = await MediaAssetModel.find({ nameKey: { $in: keys } }).lean<AssetRow[]>();
  const byKey = new Map(rows.map(row => [row.nameKey!, row]));
  const taken = body.names
    .map(name => ({ name, holder: byKey.get(nameKeyOf(name)) }))
    .filter((entry): entry is { name: string; holder: AssetRow } => Boolean(entry.holder))
    .map(entry => ({ name: entry.name, existing: view(entry.holder) }));
  return { taken };
}

export const moveBody = z
  .object({ ids: z.array(z.string().trim().min(1).max(64)).min(1).max(500), folder: folderField })
  .strict();
export type MoveBody = z.infer<typeof moveBody>;

/** Files images in another folder. Their names and addresses stay as they are. */
export async function moveMedia(actor: string, body: MoveBody) {
  await ensureMediaNames();
  const folder = folderPathOf(body.folder);
  await ensureFolder(folder, actor);
  const result = await MediaAssetModel.updateMany({ _id: { $in: body.ids } }, { $set: { folder } });
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'media.move',
    subjectType: 'media',
    subjectId: body.ids.length === 1 ? body.ids[0] : 'many',
    before: null,
    after: { folder, ids: body.ids.slice(0, 50), moved: result.modifiedCount },
  });
  return { moved: result.modifiedCount, folder };
}

export const removeManyBody = z.object({ ids: z.array(z.string().trim().min(1).max(64)).min(1).max(200) }).strict();
export type RemoveManyBody = z.infer<typeof removeManyBody>;

/**
 * Deletes several images, each on its own terms: one still shown somewhere
 * is kept and named, and the rest go. One refusal does not stop the others.
 */
export async function removeMediaMany(actor: string, body: RemoveManyBody) {
  const deleted: string[] = [];
  const blocked: { id: string; filename: string | null; reason: string }[] = [];
  for (const id of [...new Set(body.ids)]) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await deleteMedia(actor, id);
      deleted.push(id);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      // eslint-disable-next-line no-await-in-loop
      const row = await MediaAssetModel.findById(id, { filename: 1 }).lean<{ filename: string }>();
      blocked.push({ id, filename: row?.filename ?? null, reason: error.message });
    }
  }
  return { deleted, blocked };
}

// ─── One image ────────────────────────────────────────────────────────────

/**
 * Removes one image from the library and the bucket.
 *
 * Refused while a product, food, diet plan or pop-up still points at it. A
 * shelf drawing a broken picture is worse than a shelf with none, and the
 * operator who deleted it would have no way of knowing which item they had
 * just spoiled.
 */
export async function deleteMedia(actor: string, id: string): Promise<{ deleted: true }> {
  const asset = await MediaAssetModel.findById(id).lean<AssetRow>();
  if (!asset) throw Errors.notFound('That image');

  const used = await ShopItemModel.countDocuments({
    $or: [{ imageUrl: asset.url }, { images: asset.url }],
  });
  if (used > 0) {
    throw Errors.conflict(
      'MEDIA_IN_USE',
      `${used} product${used === 1 ? ' still shows' : 's still show'} ${asset.filename}. Take it off ${used === 1 ? 'it' : 'them'} first.`,
    );
  }
  const [shelfTiles, departmentTiles] = await Promise.all([
    ShopCategoryModel.countDocuments({ imageUrl: asset.url }),
    ShopDepartmentModel.countDocuments({ imageUrl: asset.url }),
  ]);
  if (shelfTiles + departmentTiles > 0) {
    throw Errors.conflict(
      'MEDIA_IN_USE',
      `${shelfTiles + departmentTiles} shop categor${shelfTiles + departmentTiles === 1 ? 'y still shows' : 'ies still show'} ${asset.filename} on its tile. Change ${shelfTiles + departmentTiles === 1 ? 'it' : 'them'} on Categories first.`,
    );
  }
  const banners = await ShopBannerModel.countDocuments({ imageUrl: asset.url });
  if (banners > 0) {
    throw Errors.conflict(
      'MEDIA_IN_USE',
      `${banners} product page banner${banners === 1 ? ' still shows' : 's still show'} ${asset.filename}. Change or delete ${banners === 1 ? 'it' : 'them'} on Product page first.`,
    );
  }
  const popups = await PopupModel.countDocuments({ imageUrl: asset.url });
  if (popups > 0) {
    throw Errors.conflict(
      'MEDIA_IN_USE',
      `${popups} app-open pop-up${popups === 1 ? ' still shows' : 's still show'} ${asset.filename}. Change or delete ${popups === 1 ? 'it' : 'them'} first.`,
    );
  }
  const [foods, plans] = await Promise.all([
    FoodItemModel.countDocuments({ imageUrl: asset.url }),
    DietPlanModel.countDocuments({ imageUrl: asset.url }),
  ]);
  if (foods + plans > 0) {
    const what = [
      foods > 0 ? `${foods} food${foods === 1 ? '' : 's'}` : null,
      plans > 0 ? `${plans} diet plan${plans === 1 ? '' : 's'}` : null,
    ].filter(Boolean);
    throw Errors.conflict(
      'MEDIA_IN_USE',
      `${what.join(' and ')} still ${foods + plans === 1 ? 'shows' : 'show'} ${asset.filename}. Change ${foods + plans === 1 ? 'it' : 'them'} first.`,
    );
  }

  await deleteObject(asset.key);
  await MediaAssetModel.deleteOne({ _id: id });
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'media.delete',
    subjectType: 'media',
    subjectId: id,
    before: { filename: asset.filename, url: asset.url, folder: asset.folder ?? '' },
    after: null,
  });
  if (asset.credit) refreshPhotoCredits();

  return { deleted: true };
}

/**
 * Renames one, moves it to another folder, or to another shelf.
 *
 * The filename is the handle the spreadsheet import matches a row's image
 * column against, so renaming is how a picture uploaded as `IMG_2041.jpg`
 * becomes the `protein-bar.jpg` the sheet names — and a name another image
 * holds is refused. The URL and the object in the bucket stay exactly as
 * they are: anything already showing it keeps showing it.
 */
export const mediaPatch = z
  .object({
    filename: z.string().trim().min(1).max(160).optional(),
    kind: z.enum(MEDIA_KINDS).optional(),
    folder: folderField.optional(),
  })
  .strict()
  .refine(
    body => body.filename !== undefined || body.kind !== undefined || body.folder !== undefined,
    'Change something',
  );
export type MediaPatch = z.infer<typeof mediaPatch>;

export async function updateMedia(actor: string, id: string, patch: MediaPatch): Promise<MediaAssetView> {
  await ensureMediaNames();
  const before = await MediaAssetModel.findById(id).lean<AssetRow>();
  if (!before) throw Errors.notFound('That image');

  const set: Record<string, unknown> = {};
  if (patch.kind !== undefined) set.kind = patch.kind;
  if (patch.filename !== undefined) {
    const name = uploadName(patch.filename);
    const holder = await holderOf(name.nameKey, id);
    if (holder) throw nameTaken(holder);
    set.filename = name.filename;
    set.nameKey = name.nameKey;
  }
  if (patch.folder !== undefined) {
    set.folder = folderPathOf(patch.folder);
    await ensureFolder(set.folder as string, actor);
  }

  try {
    await MediaAssetModel.updateOne({ _id: id }, { $set: set });
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    const holder = await holderOf(set.nameKey as string, id);
    if (holder) throw nameTaken(holder);
    throw error;
  }
  await AuditLogModel.create({
    actorType: 'admin',
    actorId: actor,
    action: 'media.update',
    subjectType: 'media',
    subjectId: id,
    before: { filename: before.filename, kind: before.kind, folder: before.folder ?? '' },
    after: { ...set },
  });

  const after = await MediaAssetModel.findById(id).lean<AssetRow>();
  return view(after!);
}

/**
 * The library by name, for the spreadsheet import: `nameKeyOf(name)` → URL.
 *
 * One read for the whole sheet rather than a lookup per row: a two-thousand
 * row import would otherwise be two thousand round trips to answer a
 * question the library could have answered once. A row that holds its name
 * answers for it; an older row sharing that name only answers where no row
 * holds it, the newest first.
 */
export async function mediaByName(): Promise<Map<string, string>> {
  await ensureMediaNames();
  const rows = await MediaAssetModel.find({}, { filename: 1, url: 1, nameKey: 1 })
    .sort({ createdAt: -1 })
    .lean<{ filename: string; url: string; nameKey?: string | null }[]>();
  const byName = new Map<string, string>();
  for (const row of rows) if (row.nameKey) byName.set(row.nameKey, row.url);
  for (const row of rows) {
    const key = nameKeyOf(row.filename);
    if (key && !byName.has(key)) byName.set(key, row.url);
  }
  return byName;
}

function view(row: AssetRow): MediaAssetView {
  return {
    id: row._id,
    key: row.key,
    url: row.url,
    filename: row.filename,
    nameKey: row.nameKey ?? null,
    folder: row.folder ?? '',
    kind: row.kind,
    contentType: row.contentType,
    bytes: row.bytes,
    width: row.width ?? null,
    height: row.height ?? null,
    credit: row.credit ?? null,
    uploadedBy: row.uploadedBy ?? null,
    uploadedAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
  };
}

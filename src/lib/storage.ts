import { randomBytes } from 'node:crypto';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../config/env.js';
import { logger } from './logger.js';

/**
 * The catalogue's images (RULES R18).
 *
 * Nothing here ever holds the bytes. The browser is given a signed URL and
 * puts the file to the bucket itself, for two reasons that both matter: the
 * API runs on a platform with a four-and-a-half megabyte body limit, so a
 * four megabyte photo base64'd into a request is refused before any of our
 * code sees it — and an upload that went through the API would spend the
 * function's memory and its wall clock on bytes it does nothing with.
 *
 * What the server keeps is the decision and the record: it names the key, it
 * pins the content type into the signature, and afterwards it asks the
 * bucket what actually landed. A signed PUT cannot enforce a size, so the
 * size is checked after the fact and an oversized object is deleted rather
 * than recorded — the alternative is a bucket anyone with the panel's key
 * can fill.
 */

/** What a catalogue image may be. A `.jpg` that is really a PDF is not one. */
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];

const EXTENSION: Record<ImageType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/**
 * What the first bytes say a file is, whatever its name or its declared type
 * says. A `.jpg` that is really HTML or a PDF is not an image, and a public
 * bucket must not serve one as if it were.
 */
export function sniffImage(buffer: Buffer): ImageType | null {
  if (buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

/**
 * A picture's width and height, read from its header — no decoding, and
 * from the first bytes only: a JPEG's frame header sits after its EXIF and
 * colour-profile blocks, which is why `readObjectStart` is asked for more
 * than the sniff needs. Null where the header is not reached or not
 * understood; the caller decides what an unknown size means.
 *
 * These are the stored pixels. A phone photo may carry an EXIF rotation, so
 * a portrait shot can read 4000 × 3000 here — which changes nothing the
 * library checks (a square is square either way round).
 */
export function imageSize(buffer: Buffer): { width: number; height: number } | null {
  const type = sniffImage(buffer);
  if (type === 'image/png') {
    if (buffer.length < 24) return null;
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (type === 'image/webp') {
    const chunk = buffer.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X' && buffer.length >= 30) {
      return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 };
    }
    if (chunk === 'VP8 ' && buffer.length >= 30) {
      return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === 'VP8L' && buffer.length >= 25) {
      const bits = buffer.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    return null;
  }
  if (type === 'image/jpeg') {
    let at = 2;
    while (at + 9 < buffer.length) {
      if (buffer[at] !== 0xff) return null;
      const marker = buffer[at + 1];
      // Fill bytes, and the markers that carry no length.
      if (marker === 0xff) {
        at += 1;
        continue;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        at += 2;
        continue;
      }
      const length = buffer.readUInt16BE(at + 2);
      // Any start-of-frame but DHT (C4), JPG (C8) and DAC (CC).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: buffer.readUInt16BE(at + 7), height: buffer.readUInt16BE(at + 5) };
      }
      if (marker === 0xda || marker === 0xd9) return null;
      at += 2 + length;
    }
    return null;
  }
  return null;
}

/** The most one catalogue image may weigh. A product photo is not a RAW file. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** How long a signed upload stands. Long enough to choose a file, not to be passed on. */
const SIGNED_URL_TTL_SECONDS = 300;

let client: S3Client | null = null;

export function isStorageConfigured(): boolean {
  return Boolean(
    env.AWS_REGION && env.AWS_S3_BUCKET && env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY,
  );
}

function s3(): S3Client {
  if (client) return client;
  client = new S3Client({
    region: env.AWS_REGION!,
    // The SDK's own default is to wait for ever.
    requestHandler: { connectionTimeout: 5_000, requestTimeout: 15_000 },
    credentials: {
      accessKeyId: env.AWS_ACCESS_KEY_ID!,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY!,
    },
  });
  return client;
}

/** Tests swap the real bucket for a double. */
export function setStorageClient(next: S3Client | null): void {
  client = next;
}

/**
 * A key for one upload.
 *
 * The member's filename is kept as a *label* on the record and never as the
 * key: two operators uploading `bottle.jpg` a week apart would otherwise
 * overwrite each other's product photo, and a filename is also a path —
 * `../` and a leading slash are both things S3 will happily accept into a
 * key and nobody will enjoy later. The random half is what makes a key
 * unguessable, which matters for a bucket served publicly.
 */
export function keyFor(kind: string, type: ImageType): string {
  const day = new Date().toISOString().slice(0, 10);
  return `${kind}/${day}/${randomBytes(16).toString('hex')}.${EXTENSION[type]}`;
}

/** Where a stored object is read back from. */
export function publicUrl(key: string): string {
  const base = env.AWS_S3_PUBLIC_BASE
    ? env.AWS_S3_PUBLIC_BASE.replace(/\/+$/, '')
    : `https://${env.AWS_S3_BUCKET}.s3.${env.AWS_REGION}.amazonaws.com`;
  return `${base}/${key}`;
}

/**
 * A URL the browser may PUT one file to, once.
 *
 * The content type is part of the signature, so a request that sends
 * something else is refused by S3 rather than by us — which is the only
 * refusal that cannot be talked out of.
 */
export async function signUpload(key: string, contentType: ImageType): Promise<string> {
  return getSignedUrl(
    s3(),
    new PutObjectCommand({
      Bucket: env.AWS_S3_BUCKET!,
      Key: key,
      ContentType: contentType,
    }),
    { expiresIn: SIGNED_URL_TTL_SECONDS },
  );
}

export interface StoredObject {
  bytes: number;
  contentType: string;
}

/** What actually landed, or null if nothing did. */
export async function describeObject(key: string): Promise<StoredObject | null> {
  try {
    const head = await s3().send(
      new HeadObjectCommand({ Bucket: env.AWS_S3_BUCKET!, Key: key }),
    );
    return {
      bytes: head.ContentLength ?? 0,
      contentType: head.ContentType ?? 'application/octet-stream',
    };
  } catch {
    // A missing object is an answer, not a fault: it is what a confirmation
    // for an upload that never completed looks like.
    return null;
  }
}

/** The object's first bytes, for `sniffImage` — a ranged read, never the whole file. */
export async function readObjectStart(key: string, bytes = 16): Promise<Buffer | null> {
  try {
    const out = await s3().send(
      new GetObjectCommand({ Bucket: env.AWS_S3_BUCKET!, Key: key, Range: `bytes=0-${bytes - 1}` }),
    );
    const body = out.Body as { transformToByteArray?: () => Promise<Uint8Array> } | undefined;
    if (!body?.transformToByteArray) return null;
    return Buffer.from(await body.transformToByteArray());
  } catch {
    return null;
  }
}

/** Never throws: a bucket that will not delete must not fail the write that noticed. */
export async function deleteObject(key: string): Promise<void> {
  try {
    await s3().send(new DeleteObjectCommand({ Bucket: env.AWS_S3_BUCKET!, Key: key }));
  } catch (error) {
    logger.warn({ err: error, key }, 'storage.delete_failed');
  }
}

import { hash as argon2Hash, verify as argon2Verify } from '@node-rs/argon2';
import bcrypt from 'bcryptjs';
import { isTest } from '../config/env.js';
import { logger } from './logger.js';

/**
 * Every password the server keeps — members' and staff's (RULES Z2).
 *
 * New hashes are Argon2id. The ones written before are bcrypt, and stay
 * good: they are checked with bcrypt, and rewritten as Argon2id the next
 * time their owner signs in, which is the only moment the server holds the
 * password they were made from.
 *
 * It is also what keeps a busy minute answering. `bcryptjs` is JavaScript
 * and runs on the event loop: ten sign-ins together stopped every other
 * request in the process for a second. Argon2 runs on native threads.
 */

/** OWASP's first recommendation for Argon2id: 19 MiB, two passes, one lane. The library's default algorithm is Argon2id. */
const ARGON2 = { memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;
const CURRENT_PREFIX = `$argon2id$v=19$m=${ARGON2.memoryCost},t=${ARGON2.timeCost},p=${ARGON2.parallelism}$`;

/**
 * How long a refused sign-in takes to answer, whatever refused it. A
 * bcrypt check takes a quarter of a second and an Argon2 one a fiftieth of
 * that, so without a floor the clock would say which addresses hold an
 * account that has not signed in since the change — and which hold none.
 */
export const passwordTiming = { refusalFloorMs: isTest ? 0 : 400 };

/** Checked when there is no account, so a missing one does the same work as a present one. */
let nobody: Promise<string> | null = null;

export function hashPassword(password: string): Promise<string> {
  return argon2Hash(password, ARGON2);
}

const isBcrypt = (stored: string) => stored.startsWith('$2');
const isArgon2 = (stored: string) => stored.startsWith('$argon2');

/**
 * Whether a stored value is a password at all. Google, Apple, Facebook,
 * claimed and deleted accounts carry strings that never are.
 */
export function isPasswordHash(stored: string): boolean {
  return isArgon2(stored) || isBcrypt(stored);
}

/** Whether a hash should be rewritten at the next successful sign-in. */
export function needsRehash(stored: string): boolean {
  return !stored.startsWith(CURRENT_PREFIX);
}

/**
 * The sign-in's own check: `null` where there is no account, and every
 * refusal held to the same floor, so the answer's timing says nothing.
 */
export async function checkSignIn(password: string, stored: string | null): Promise<boolean> {
  const startedAt = performance.now();
  const ok = await verifyPassword(password, stored);
  if (!ok) {
    const left = passwordTiming.refusalFloorMs - (performance.now() - startedAt);
    if (left > 0) await new Promise(resolve => setTimeout(resolve, left));
  }
  return ok;
}

/** Whether this is the password a stored hash was made from. Anything that is not a hash matches nothing. */
export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  if (stored && isBcrypt(stored)) return bcrypt.compare(password, stored);
  if (stored && isArgon2(stored)) {
    try {
      return await argon2Verify(stored, password);
    } catch (err) {
      // A hash the library cannot read: a refusal, and worth knowing about.
      logger.error({ err }, 'auth.password_hash_unreadable');
      return false;
    }
  }
  nobody ??= hashPassword('nobody has this password');
  await argon2Verify(await nobody, password);
  return false;
}

/**
 * After a sign-in: rewrites an older hash with today's. `write` must be
 * conditional on the old hash still being there, so a password changed in
 * the same moment is never put back. Never fails the sign-in it follows.
 */
export async function upgradeHash(password: string, stored: string, write: (next: string) => Promise<unknown>): Promise<void> {
  if (!needsRehash(stored)) return;
  try {
    await write(await hashPassword(password));
  } catch (err) {
    logger.warn({ err }, 'auth.password_rehash_failed');
  }
}

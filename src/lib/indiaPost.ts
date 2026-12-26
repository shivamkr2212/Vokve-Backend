import { z } from 'zod';
import { isTest } from '../config/env.js';
import { Breaker } from './breaker.js';

/**
 * India Post's post offices by PIN code, from api.postalpincode.in: free, no
 * key, and no promise to be up (RULES R4, D-159). Six questions at once have
 * been answered with four 503s, so nothing may depend on it alone.
 *
 * Only the PIN is sent — nothing about the member who typed it.
 */
const API = 'https://api.postalpincode.in/pincode';
/** Somebody is looking at an empty City field meanwhile. */
const TIMEOUT_MS = 3_000;

const indiaPost = new Breaker('india_post');

const answerSchema = z
  .array(z.object({ PostOffice: z.array(z.object({ District: z.string().min(1), State: z.string().min(1) })).nullable() }))
  .min(1);

type Ask = (pin: string) => Promise<{ district: string; state: string }[]>;

const ask: Ask = async pin => {
  const response = await fetch(`${API}/${pin}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`India Post answered ${response.status}`);
  const [answer] = answerSchema.parse(await response.json());
  return (answer!.PostOffice ?? []).map(office => ({ district: office.District.trim(), state: office.State.trim() }));
};

/** Tests never reach the real one: they say what it answers, and until they do it is down. */
const down: Ask = async () => {
  throw new Error('India Post is not asked in tests');
};
let current: Ask = isTest ? down : ask;
export function setIndiaPost(next: Ask | null): void {
  current = next ?? (isTest ? down : ask);
}

/** The post offices of a PIN; empty for one India Post does not have. Throws when it cannot be asked. */
export function postOfficesOf(pin: string): ReturnType<Ask> {
  return indiaPost.run(() => current(pin));
}

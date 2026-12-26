import type { PostalPlace } from '../../contracts/index.js';
import { postOfficesOf } from '../../lib/indiaPost.js';
import { logger } from '../../lib/logger.js';
import { PIN_PLACES } from './pinCodes.data.js';
import { placeFrom } from './pinCodes.rules.js';

interface Place {
  city: string;
  state: string;
}

/** Our own table, spelt out once, on the first question India Post does not answer. */
let table: Map<number, Place> | null = null;

/** What our own table says of a PIN — the answer when India Post has none. */
export function placeInTable(pin: string): Place | null {
  if (!table) {
    table = new Map();
    for (const [city, state, pins] of PIN_PLACES) {
      const place = { city, state };
      for (const run of pins.split(' ')) {
        const [from, to = from] = run.split('-').map(Number) as [number, number?];
        for (let each = from; each <= to; each += 1) table.set(each, place);
      }
    }
  }
  return table.get(Number(pin)) ?? null;
}

/**
 * What India Post has answered, for as long as this process lives. Only
 * places are kept, so it cannot outgrow the country's 19,000 PINs.
 */
const answered = new Map<string, Place>();

/** For tests: forgets every answer. */
export function forgetPinAnswers(): void {
  answered.clear();
}

async function placeAtIndiaPost(pin: string): Promise<Place | null> {
  const known = answered.get(pin);
  if (known) return known;
  try {
    const place = placeFrom(Number(pin), await postOfficesOf(pin));
    if (place) answered.set(pin, place);
    return place;
  } catch (err) {
    logger.info({ err }, 'pin_lookup.india_post_unavailable');
    return null;
  }
}

/**
 * The city and state of an Indian PIN code, or null for one nobody knows
 * (RULES R4, D-159): India Post first, and our own table when it is down or
 * does not have the PIN — each has some the other lacks.
 *
 * A suggestion for the address form and nothing more: an address is never
 * refused for disagreeing with it, because a PIN can run over a border and
 * a new one is in use before any list has it.
 */
export async function placeOfPin(pin: string): Promise<PostalPlace | null> {
  if (!/^[1-9]\d{5}$/.test(pin)) return null;
  const place = (await placeAtIndiaPost(pin)) ?? placeInTable(pin);
  return place && { postalCode: pin, city: place.city, state: place.state, country: 'IN' };
}

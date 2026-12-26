import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setIndiaPost } from '../src/lib/indiaPost.js';
import { addressBody } from '../src/modules/commerce/service.js';
import { PIN_PLACES } from '../src/modules/commerce/pinCodes.data.js';
import { forgetPinAnswers, placeInTable, placeOfPin } from '../src/modules/commerce/pinCodes.service.js';
import { webAllows } from '../src/modules/web/access.js';
import { app, authed, baseHeaders, signUpAndRegister } from './helpers.js';

/** The city and state an address form fills in from a PIN code (RULES R4, D-159). */

const cityAndState = (place: { city: string; state: string } | null) => place && [place.city, place.state];

afterEach(() => {
  setIndiaPost(null);
  forgetPinAnswers();
});

describe('the PIN code table', () => {
  it('knows the country: about 19,000 PINs, each in one place', () => {
    const seen = new Set<number>();
    for (const [, , pins] of PIN_PLACES) {
      for (const run of pins.split(' ')) {
        expect(run).toMatch(/^[1-9]\d{5}(-[1-9]\d{5})?$/);
        const [from, to = from] = run.split('-').map(Number) as [number, number?];
        for (let pin = from; pin <= to; pin += 1) {
          expect(seen.has(pin), `${pin} is listed twice`).toBe(false);
          seen.add(pin);
        }
      }
    }
    expect(seen.size).toBeGreaterThan(19_000);
  });

  it('names only cities and states an address will take', () => {
    const field = addressBody.pick({ city: true, state: true });
    for (const [city, state] of PIN_PLACES) {
      expect(field.safeParse({ city, state }).success, `${city}, ${state}`).toBe(true);
      expect(`${city}${state}`, 'left as the source writes it').not.toMatch(/[&()|]/);
    }
    // 28 states and 8 union territories.
    expect(new Set(PIN_PLACES.map(([, state]) => state)).size).toBe(36);
  });

  it.each([
    ['302001', 'Jaipur', 'Rajasthan'],
    ['400001', 'Mumbai', 'Maharashtra'],
    ['411001', 'Pune', 'Maharashtra'],
    // The district has another name, or the city runs over several.
    ['110001', 'New Delhi', 'Delhi'],
    ['110041', 'New Delhi', 'Delhi'],
    ['201301', 'Noida', 'Uttar Pradesh'],
    ['201310', 'Greater Noida', 'Uttar Pradesh'],
    ['400703', 'Navi Mumbai', 'Maharashtra'],
    ['500032', 'Hyderabad', 'Telangana'],
    ['560001', 'Bengaluru', 'Karnataka'],
    ['600119', 'Chennai', 'Tamil Nadu'],
    ['682001', 'Kochi', 'Kerala'],
    ['700156', 'Kolkata', 'West Bengal'],
    ['781001', 'Guwahati', 'Assam'],
    // Renamed since the source was written.
    ['122001', 'Gurugram', 'Haryana'],
    ['194101', 'Leh', 'Ladakh'],
    ['211001', 'Prayagraj', 'Uttar Pradesh'],
    ['605001', 'Puducherry', 'Puducherry'],
  ])('%s is %s, %s', (pin, city, state) => {
    expect(cityAndState(placeInTable(pin))).toEqual([city, state]);
  });
});

describe('asking India Post', () => {
  const offices = (...list: [district: string, state: string][]) => list.map(([district, state]) => ({ district, state }));

  it('takes its answer over the table, under the name the address needs, and asks once', async () => {
    const ask = vi.fn(async (pin: string) =>
      pin === '110041' ? offices(['West Delhi', 'Delhi']) : pin === '211001' ? offices(['Allahabad', 'Uttar Pradesh']) : offices(['Nashik', 'Maharashtra'], ['Pune', 'Maharashtra'], ['Nashik', 'Maharashtra']));
    setIndiaPost(ask);
    expect(cityAndState(await placeOfPin('110041'))).toEqual(['New Delhi', 'Delhi']);
    expect(cityAndState(await placeOfPin('211001'))).toEqual(['Prayagraj', 'Uttar Pradesh']);
    // Not what the table says of it, and over a border: where most of its post offices are.
    expect(cityAndState(await placeOfPin('302001'))).toEqual(['Nashik', 'Maharashtra']);
    await placeOfPin('302001');
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['744101', 'South Andaman', 'Andaman & Nicobar', 'Andaman and Nicobar Islands'],
    ['396210', 'Daman', 'Daman & Diu', 'Dadra and Nagar Haveli and Daman and Diu'],
    ['673310', 'Mahe', 'Pondicherry', 'Puducherry'],
    ['194101', 'Leh', 'Jammu & Kashmir', 'Ladakh'],
    ['193221', 'Kupwara', 'Jammu & Kashmir', 'Jammu and Kashmir'],
  ])('names the state of %s as the table does', async (pin, district, state, expected) => {
    setIndiaPost(async () => offices([district, state]));
    expect((await placeOfPin(pin))?.state).toBe(expected);
    expect(placeInTable(pin)?.state).toBe(expected);
  });

  it('falls back on the table when it is down or does not have the PIN', async () => {
    setIndiaPost(async () => { throw new Error('503'); });
    expect(cityAndState(await placeOfPin('302001'))).toEqual(['Jaipur', 'Rajasthan']);
    setIndiaPost(async () => []);
    expect(cityAndState(await placeOfPin('121015'))).toEqual(['Faridabad', 'Haryana']);
    expect(await placeOfPin('999999')).toBeNull();
  });

  it('is not asked about something that is not a PIN', async () => {
    const ask = vi.fn(async () => []);
    setIndiaPost(ask);
    for (const pin of ['012345', '30200', '3020011', '302 01', '', 'abcdef']) expect(await placeOfPin(pin), pin).toBeNull();
    expect(ask).not.toHaveBeenCalled();
  });
});

describe('GET /postal-codes/:pin', () => {
  it('answers a signed-in member, on the phone or on the website, and nobody else', async () => {
    const session = await signUpAndRegister();
    const known = await request(app).get('/v1/postal-codes/302001').set(authed(session));
    expect(known.status, JSON.stringify(known.body)).toBe(200);
    expect(known.body).toEqual({ postalCode: '302001', city: 'Jaipur', state: 'Rajasthan', country: 'IN' });
    expect(known.headers['cache-control']).toBe('private, max-age=86400');

    const unknown = await request(app).get('/v1/postal-codes/999999').set(authed(session));
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('NOT_FOUND');

    expect((await request(app).get('/v1/postal-codes/302001').set(baseHeaders)).status).toBe(401);
    expect(webAllows('GET', '/v1/postal-codes/302001')).toBe(true);
    expect(webAllows('POST', '/v1/postal-codes/302001')).toBe(false);
  });

  it('never decides an address: one that disagrees with the PIN is saved as typed', async () => {
    const session = await signUpAndRegister();
    const saved = await request(app).post('/v1/me/addresses').set(authed(session)).send({
      label: 'Home', name: 'Asha Verma', phone: '+919876543210', line1: '12 MG Road', line2: '', city: 'Sanganer', state: 'Rajasthan', postalCode: '302029', country: 'IN', isDefault: true,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(saved.body.city).toBe('Sanganer');
  });
});

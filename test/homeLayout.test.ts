import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { CONFIG_DEFAULTS } from '../src/config/defaults.js';
import { invalidateConfig } from '../src/config/remote.js';
import { AppConfigModel } from '../src/modules/platform/models.js';
import { homeLayoutOf, normaliseHomeSections } from '../src/modules/content/home.service.js';
import { app, authed, signUpAndRegister } from './helpers.js';

const ADMIN = { 'x-admin-key': 'test-admin-key-test-admin-key' };

/**
 * Home's layout (RULES P23, D-126): which blocks the app draws, in what
 * order, under which heading — the panel's App home page, read live by every
 * phone, so a block is moved or switched off without a release.
 */

const setConfig = (body: Record<string, unknown>) => request(app).put('/v1/admin/config').set(ADMIN).send(body);

const shipped = CONFIG_DEFAULTS.home.sections;

describe('Home layout (RULES P23)', () => {
  it('serves the shipped blocks in order, a heading only over the ones that take one', async () => {
    const member = await signUpAndRegister();

    const res = await request(app).get('/v1/content/home').set(authed(member));

    expect(res.status).toBe(200);
    expect(res.body.sections.map((row: { id: string }) => row.id)).toEqual([
      'stepGoal', 'activity', 'savingFor', 'weeklySteps', 'quickActions',
      'challenges', 'foods', 'hydration', 'products', 'leaderboard', 'motivation',
    ]);
    const titles = Object.fromEntries(res.body.sections.map((row: { id: string; title: string | null }) => [row.id, row.title]));
    expect(titles).toMatchObject({
      stepGoal: null,
      hydration: null,
      products: 'Recommended products',
      foods: 'Recommended food',
      challenges: 'Your challenges',
    });
  });

  it('is a member read', async () => {
    const res = await request(app).get('/v1/content/home');
    expect(res.status).toBe(401);
  });

  it('follows the panel: a block moved, one switched off, one renamed', async () => {
    const member = await signUpAndRegister();
    const reordered = [
      { id: 'products', enabled: true, title: 'Spend your coins' },
      ...shipped.filter(row => row.id !== 'products').map(row => (row.id === 'leaderboard' ? { ...row, enabled: false } : row)),
    ];

    const saved = await setConfig({ set: { 'home.sections': reordered }, note: 'products first' });
    expect(saved.status).toBe(200);

    const res = await request(app).get('/v1/content/home').set(authed(member));
    const ids = res.body.sections.map((row: { id: string }) => row.id);
    expect(ids[0]).toBe('products');
    expect(res.body.sections[0].title).toBe('Spend your coins');
    expect(ids).not.toContain('leaderboard');
  });

  it('draws the shipped heading when the operator empties one, and none over a block that carries its own', async () => {
    const member = await signUpAndRegister();
    const rows = shipped.map(row =>
      row.id === 'foods' ? { ...row, title: '   ' } : row.id === 'hydration' ? { ...row, title: 'Water' } : row,
    );
    expect((await setConfig({ set: { 'home.sections': rows } })).status).toBe(200);

    const res = await request(app).get('/v1/content/home').set(authed(member));
    const titles = Object.fromEntries(res.body.sections.map((row: { id: string; title: string | null }) => [row.id, row.title]));
    expect(titles.foods).toBe('Recommended food');
    expect(titles.hydration).toBeNull();
  });

  it('refuses a block no build can draw, the same block twice, and a heading too long for a phone', async () => {
    const cases: [unknown, RegExp][] = [
      [[...shipped, { id: 'stories', enabled: true, title: null }], /'stories' is not a Home block/],
      [[...shipped, { ...shipped[0] }], /'stepGoal' is in the list twice/],
      [shipped.map(row => (row.id === 'products' ? { ...row, title: 'x'.repeat(41) } : row)), /longer than 40/],
      [shipped.map(row => (row.id === 'products' ? { ...row, enabled: 'yes' } : row)), /must be true or false/],
      [[{ id: 'products', enabled: true, title: null, colour: 'red' }], /does not read: 'colour'/],
    ];
    for (const [value, why] of cases) {
      const res = await setConfig({ set: { 'home.sections': value } });
      expect(res.status, JSON.stringify(value).slice(0, 80)).toBe(422);
      expect(JSON.stringify(res.body.error.details)).toMatch(why);
    }
  });

  it('gives a list saved before a block existed that block, where the shipped list puts it', async () => {
    const member = await signUpAndRegister();
    // As if saved by a panel that predates the recommendation shelves:
    // hydration moved to the top, and no foods / products / challenges / leaderboard.
    const old = [
      { id: 'hydration', enabled: true, title: null },
      { id: 'stepGoal', enabled: true, title: null },
      { id: 'activity', enabled: true, title: null },
      { id: 'savingFor', enabled: false, title: null },
      { id: 'weeklySteps', enabled: true, title: null },
      { id: 'quickActions', enabled: true, title: null },
      { id: 'motivation', enabled: true, title: null },
    ];
    await AppConfigModel.updateOne({ _id: 'home' }, { $set: { value: { sections: old }, updatedBy: 'test' } }, { upsert: true });
    invalidateConfig();

    const res = await request(app).get('/v1/content/home').set(authed(member));
    // Each new block follows the nearest block that precedes it in the
    // shipped list and is in the saved one: challenges and foods follow the
    // shortcuts, and products (shipped right after the water card) follow
    // the water card wherever the operator put it — then the leaderboard
    // after products. The saved blocks keep the operator's order.
    expect(res.body.sections.map((row: { id: string }) => row.id)).toEqual([
      'hydration', 'products', 'leaderboard', 'stepGoal', 'activity', 'weeklySteps',
      'quickActions', 'challenges', 'foods', 'motivation',
    ]);
  });

  it('places a missing first block at the top', () => {
    const rows = normaliseHomeSections(shipped.filter(row => row.id !== 'stepGoal'));
    expect(rows[0]?.id).toBe('stepGoal');
    expect(rows).toHaveLength(shipped.length);
  });

  it('answers an empty layout when everything is switched off, rather than the shipped one', () => {
    const config = structuredClone(CONFIG_DEFAULTS);
    config.home.sections = shipped.map(row => ({ ...row, enabled: false }));
    expect(homeLayoutOf(config).sections).toEqual([]);
  });
});

import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../src/config/env.js';
import { SitePageModel, SiteWaitlistModel } from '../src/modules/site/models.js';
import { loadPage, serveSeasonal } from '../src/modules/site/service.js';
import { seed } from '../src/seed/seed.js';
import { app, signUpAndRegister } from './helpers.js';

const ADMIN = { 'x-admin-key': 'test-admin-key-test-admin-key' };

/**
 * The website's festive looks, banners, launch page and waitlist (RULES
 * P22): what the panel sets, served by the day in India time, with the
 * moment it next changes so the site can re-read then.
 */

const get = (path: string) => request(app).get(`/v1${path}`);
const admin = (method: 'get' | 'put' | 'post' | 'delete', path: string) => request(app)[method](`/v1${path}`).set(ADMIN);

/** Opens a page on the panel, changes it, and saves it. */
async function edit(key: string, change: (content: Record<string, any>) => void) {
  const opened = (await admin('get', `/admin/site/pages/${key}`)).body;
  const content = structuredClone(opened.content);
  change(content);
  const saved = await admin('put', `/admin/site/pages/${key}`).send({ content, revision: opened.revision });
  expect(saved.status, JSON.stringify(saved.body.error?.details)).toBe(200);
  return saved.body;
}

/** Noon in India on that day. */
const istNoon = (day: string) => new Date(`${day}T06:30:00.000Z`);

describe('festive looks (RULES P22)', () => {
  beforeEach(async () => {
    await seed();
  });

  it('wears the look whose days include today, India time, and says when that next changes', async () => {
    // Before Christmas: no look; the next change is Christmas starting at midnight IST on the 20th.
    const december = await serveSeasonal(istNoon('2026-12-01'));
    expect(december.festive).toBeNull();
    expect(december.nextChangeAt).toBe('2026-12-19T18:30:00.000Z');

    const holi = await serveSeasonal(istNoon('2027-03-21'));
    expect(holi.festive).toEqual({ festival: 'holi', greeting: 'Happy Holi! Walk in colour today', link: null, strength: 'gentle', where: 'everywhere' });
    // Holi's last day ends at midnight IST.
    expect(holi.nextChangeAt).toBe('2027-03-23T18:30:00.000Z');

    // 00:10 IST on 1 January is still 31 December in UTC — the day is India's.
    const newYear = await serveSeasonal(new Date('2026-12-31T18:40:00.000Z'));
    expect(newYear.festive?.festival).toBe('newyear');
  });

  it('shows a look right now when asked, switches them all off, and refuses a calendar that ends before it starts', async () => {
    await edit('festive', content => {
      content.showNow = 'diwali';
      content.strength = 'lively';
    });
    const served = (await get('/site/seasonal')).body;
    expect(served.festive).toMatchObject({ festival: 'diwali', greeting: 'Happy Diwali! May every step bring light', strength: 'lively' });

    await edit('festive', content => {
      content.on = false;
    });
    expect((await get('/site/seasonal')).body.festive).toBeNull();

    const opened = (await admin('get', '/admin/site/pages/festive')).body;
    const content = structuredClone(opened.content);
    content.calendar[0].to = '2026-12-01';
    const refused = await admin('put', '/admin/site/pages/festive').send({ content, revision: opened.revision });
    expect(refused.status).toBe(422);
    expect(refused.body.error.details['calendar.0.to']).toMatch(/cannot come before/);
  });
});

describe('banners (RULES P22)', () => {
  beforeEach(async () => {
    await seed();
  });

  it('serves the shipped launch strip, keyed by its words', async () => {
    const served = (await get('/site/seasonal')).body;
    expect(served.banners).toHaveLength(1);
    expect(served.banners[0]).toMatchObject({ placement: 'bar', style: 'dark', badge: 'Coming soon', countdownTo: null, dismissible: true });
    expect(served.banners[0].key).toMatch(/^app-coming-soon-[0-9a-f]{8}$/);
    expect(served.words).toMatchObject({ days: 'days', close: 'Close' });

    // New words, new key: a visitor who closed the old one sees the new one.
    const before = served.banners[0].key;
    await edit('banners', content => {
      content.banners[0].title = 'Launching this month';
    });
    expect((await get('/site/seasonal')).body.banners[0].key).not.toBe(before);
  });

  it('keeps to its dates, its festival, the first bar and popup, and drops a countdown that has passed', async () => {
    await edit('banners', content => {
      const base = content.banners[0];
      content.banners = [
        { ...base, id: 'later-bar', from: '2027-01-10', title: 'Later' },
        { ...base, id: 'sale-bar', title: 'Sale on', countdownTo: '2027-01-05', to: '2027-01-06' },
        { ...base, id: 'second-bar', title: 'Never shown while the first is on' },
        { ...base, id: 'card-1', placement: 'home', title: 'Card one' },
        { ...base, id: 'card-2', placement: 'home', title: 'Card two' },
        { ...base, id: 'holi-pop', placement: 'popup', festival: 'holi', title: 'Holi popup' },
        { ...base, id: 'any-pop', placement: 'popup', title: 'Everyday popup' },
      ];
    });

    const jan = await serveSeasonal(istNoon('2027-01-03'));
    expect(jan.banners.map(banner => banner.title)).toEqual(['Sale on', 'Card one', 'Card two', 'Everyday popup']);
    // Midnight IST at the start of 5 January.
    expect(jan.banners[0]!.countdownTo).toBe('2027-01-04T18:30:00.000Z');
    expect(jan.nextChangeAt).toBe('2027-01-04T18:30:00.000Z');

    const fifth = await serveSeasonal(istNoon('2027-01-05'));
    expect(fifth.banners[0]).toMatchObject({ title: 'Sale on', countdownTo: null });

    const later = await serveSeasonal(istNoon('2027-01-12'));
    expect(later.banners.map(banner => banner.title)).toContain('Later');
    expect(later.banners.map(banner => banner.title)).not.toContain('Sale on');

    const holi = await serveSeasonal(istNoon('2027-03-21'));
    expect(holi.banners.find(banner => banner.placement === 'popup')?.title).toBe('Holi popup');
  });

  it('refuses two banners with one name', async () => {
    const opened = (await admin('get', '/admin/site/pages/banners')).body;
    const content = structuredClone(opened.content);
    content.banners[1].id = content.banners[0].id;
    const refused = await admin('put', '/admin/site/pages/banners').send({ content, revision: 0 });
    expect(refused.status).toBe(422);
    expect(refused.body.error.details['banners.1.id']).toMatch(/already has this name/);
  });
});

describe('the launch page and the home page’s sections (RULES P22)', () => {
  beforeEach(async () => {
    await seed();
  });

  it('serves the launch page with its countdown, and keeps the waiting count back until it is worth showing', async () => {
    const page = (await get('/site/pages/coming-soon')).body;
    expect(page.launch).toMatchObject({ date: null, at: null, launched: false });
    expect(page.waitlist).toMatchObject({ count: null, countMinimum: 50 });
    expect(page.features.items.length).toBeGreaterThan(3);
    // The website's own tokens are left for it.
    expect(page.waitlist.errorBody).toContain('{{email}}');

    await edit('comingSoon', content => {
      content.launch.date = '2030-01-15';
      content.waitlist.countMinimum = 2;
    });
    await SiteWaitlistModel.create([
      { _id: 'wl_1', email: 'a@example.com' },
      { _id: 'wl_2', email: 'b@example.com' },
    ]);
    const after = (await get('/site/pages/coming-soon')).body;
    expect(after.launch).toMatchObject({ at: '2030-01-14T18:30:00.000Z', launched: false });
    expect(after.waitlist.count).toBe(2);
  });

  it('brings a home layout saved before “Coming soon” existed up to date, without losing the owner’s order', async () => {
    const shipped = (await loadPage('home')).content as { layout: unknown };
    await SitePageModel.create({
      _id: 'home',
      content: {
        ...shipped,
        layout: ['download', 'stats', 'faq', 'howItWorks', 'features', 'challenges', 'fairPlay', 'privacy'].map(id => ({ id, show: id !== 'faq' })),
      },
      revision: 3,
      updatedBy: 'admin',
    });
    const loaded = await loadPage('home');
    expect(loaded.invalid).toBeNull();
    expect((loaded.content as { layout: { id: string }[] }).layout.map(entry => entry.id)).toEqual([
      'download', 'stats', 'comingSoon', 'faq', 'howItWorks', 'features', 'challenges', 'fairPlay', 'privacy',
    ]);
    expect((await get('/site/pages/home')).body.sections).toEqual([
      'download', 'stats', 'comingSoon', 'howItWorks', 'features', 'challenges', 'fairPlay', 'privacy',
    ]);
  });

  it('keeps the launch page’s address from a document', async () => {
    const res = await admin('post', '/admin/site/documents').send({ slug: 'coming-soon', title: 'Coming soon' });
    expect(res.status).toBe(422);
  });
});

describe('the waitlist (RULES P22)', () => {
  afterEach(() => {
    env.SITE_REVALIDATE_SECRET = undefined;
  });

  it('keeps one row per address, links members, answers alike every time, and lets the team read and remove it', async () => {
    const member = await signUpAndRegister();
    const join = (body: Record<string, unknown>) => request(app).post('/v1/site/waitlist').send(body);

    expect((await join({ email: 'Priya@Example.com', platform: 'android', page: '/coming-soon' })).body).toEqual({ joined: true });
    // Again, with a name this time and no phone: the name is kept, the phone is not blanked.
    expect((await join({ email: 'priya@example.com', name: 'Priya' })).status).toBe(201);
    expect((await join({ email: member.email, platform: 'ios' })).status).toBe(201);
    expect((await join({ email: 'bot@example.com', website: 'https://spam.example' })).body).toEqual({ joined: true });
    expect(await SiteWaitlistModel.countDocuments()).toBe(2);

    const bad = await join({ email: 'nope' });
    expect(bad.status).toBe(422);
    expect((await join({ email: 'x@example.com', platform: 'windows' })).status).toBe(422);
    expect((await join({ email: 'x@example.com', extra: 1 })).status).toBe(422);

    const list = (await admin('get', '/admin/site/waitlist')).body;
    expect(list).toMatchObject({ total: 2, everyone: 2, lastWeek: 2, platforms: { android: 1, ios: 1, unknown: 0 } });
    const priya = list.data.find((row: { email: string }) => row.email === 'priya@example.com');
    expect(priya).toMatchObject({ name: 'Priya', platform: 'android', page: '/coming-soon', userId: null });
    expect(list.data.find((row: { email: string }) => row.email === member.email.toLowerCase())).toMatchObject({ userId: member.userId });

    expect((await admin('get', '/admin/site/waitlist?platform=ios')).body.total).toBe(1);
    expect((await admin('get', '/admin/site/waitlist?q=PRIYA')).body.total).toBe(1);
    expect((await admin('get', '/admin/site')).body.waitlist).toEqual({ total: 2 });

    expect((await admin('delete', `/admin/site/waitlist/${priya.id}`)).body).toEqual({ removed: true });
    expect((await admin('delete', `/admin/site/waitlist/${priya.id}`)).status).toBe(404);
    expect(await SiteWaitlistModel.countDocuments()).toBe(1);
  });

  it('limits each visitor, believing the website’s word for who that is only with the shared secret', async () => {
    env.SITE_REVALIDATE_SECRET = 'site-secret-site-secret';
    const fromSite = (ip: string, n: number) =>
      request(app)
        .post('/v1/site/waitlist')
        .set({ 'x-vokve-site-key': 'site-secret-site-secret', 'x-vokve-visitor-ip': ip })
        .send({ email: `walker${n}@example.com` });
    for (let n = 0; n < 8; n++) expect((await fromSite('203.0.113.70', n)).status).toBe(201);
    expect((await fromSite('203.0.113.70', 8)).status).toBe(429);
    expect((await fromSite('198.51.100.40', 9)).status).toBe(201);
  });
});

describe('search engine settings (RULES P22)', () => {
  beforeEach(async () => {
    await seed();
  });

  it('ships the site open to search engines, and refuses a handle X would not take', async () => {
    const config = (await get('/site/config')).body;
    expect(config.seo).toMatchObject({
      indexing: true,
      shareImage: null,
      twitterHandle: null,
      verification: { google: null, bing: null },
      structuredData: { show: true, appCategory: 'HealthApplication' },
    });
    expect((await get('/site/pages/about')).body.seo).toMatchObject({ image: null, noindex: false });

    await edit('config', content => {
      content.seo.verification.google = 'abc123-google';
      content.seo.twitterHandle = '@vokve';
    });
    expect((await get('/site/config')).body.seo).toMatchObject({ twitterHandle: '@vokve', verification: { google: 'abc123-google' } });

    const opened = (await admin('get', '/admin/site/pages/config')).body;
    expect(opened.schema.properties.seo.properties.shareImage.anyOf[0].widget).toBe('image');
    const content = structuredClone(opened.content);
    content.seo.twitterHandle = 'not a handle!';
    const refused = await admin('put', '/admin/site/pages/config').send({ content, revision: opened.revision });
    expect(refused.status).toBe(422);
    expect(refused.body.error.details['seo.twitterHandle']).toMatch(/X handle/);
  });
});

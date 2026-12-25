import { get, type IncomingHttpHeaders } from 'node:http';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer, text } from 'node:stream/consumers';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import * as redis from '../src/db/redis.js';
import { takeBackup } from '../src/lib/backup.js';
import { Breaker, CircuitOpenError, onBreakerOpen, resetBreakers, serverFailed } from '../src/lib/breaker.js';
import { checked, countAttempt, isMarked, mark } from '../src/lib/kvSafe.js';
import { flushLatency, percentileOf, recordLatency } from '../src/lib/latency.js';
import { clearMemos, Memo, setMemoEnabled } from '../src/lib/memo.js';
import { createGatewayOrder, refundGatewayPayment } from '../src/lib/payments.js';
import { ShopItemModel } from '../src/modules/commerce/models.js';
import { listItems } from '../src/modules/commerce/service.js';
import { sweepLatency } from '../src/modules/telemetry/latency.service.js';
import { ApiLatencyModel } from '../src/modules/telemetry/models.js';
import { app, authed, signUpAndRegister } from './helpers.js';

/** RULES D13, D14, J5, P24, R28, X11: what the server does while something it leans on is slow, down or far away. */

const ADMIN = { 'x-admin-key': 'test-admin-key-test-admin-key' };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const down = async () => { throw new Error('connection refused'); };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setMemoEnabled(false);
  resetBreakers();
});

describe('circuit breakers', () => {
  it('opens after failures in a row, answers at once, and closes on a good trial', async () => {
    const opened: string[] = [];
    onBreakerOpen(service => opened.push(service));
    const breaker = new Breaker('probe', { failures: 3, openMs: 40 });
    const calls = vi.fn(down);

    for (let i = 0; i < 2; i += 1) await expect(breaker.run(calls)).rejects.toThrow('refused');
    await breaker.run(async () => 'fine'); // a success starts the count again
    for (let i = 0; i < 3; i += 1) await expect(breaker.run(calls)).rejects.toThrow('refused');
    expect([breaker.state, opened]).toEqual(['open', ['probe']]);

    await expect(breaker.run(calls)).rejects.toBeInstanceOf(CircuitOpenError);
    expect(calls).toHaveBeenCalledTimes(5);

    // The pause over, one call goes and the rest are still refused.
    await sleep(50);
    const slow = breaker.run(async () => { await sleep(20); return 'back'; });
    await expect(breaker.run(calls)).rejects.toBeInstanceOf(CircuitOpenError);
    expect(await slow).toBe('back');
    expect(breaker.state).toBe('closed');
  });

  it('counts a 5xx as down and a refusal as an answer', async () => {
    const breaker = new Breaker('probe-http', { failures: 2 });
    for (let i = 0; i < 4; i += 1) await breaker.run(async () => ({ status: 400 }), serverFailed);
    expect(breaker.state).toBe('closed');
    for (let i = 0; i < 2; i += 1) await breaker.run(async () => ({ status: 503 }), serverFailed);
    expect(breaker.state).toBe('open');
  });

  it('stops a checkout at a dead gateway but always sends a refund', async () => {
    const before = { provider: env.PAYMENT_PROVIDER, id: env.RAZORPAY_KEY_ID, secret: env.RAZORPAY_KEY_SECRET };
    Object.assign(env, { PAYMENT_PROVIDER: 'razorpay', RAZORPAY_KEY_ID: 'rzp_test', RAZORPAY_KEY_SECRET: 'secret' });
    try {
      const gateway = vi.fn(async () => new Response('down', { status: 503 }));
      vi.stubGlobal('fetch', gateway);
      const order = () => createGatewayOrder({ orderId: 'ord_1', amountPaise: 100, currency: 'INR' });
      for (let i = 0; i < 7; i += 1) await expect(order()).rejects.toMatchObject({ code: 'PAYMENT_UNAVAILABLE' });
      expect(gateway).toHaveBeenCalledTimes(5);

      expect((await refundGatewayPayment({ providerPaymentId: 'pay_1', amountPaise: 100 })).status).toBe('failed');
      expect(gateway).toHaveBeenCalledTimes(6);
      gateway.mockImplementation(async () => new Response('{}', { status: 200 }));
      expect((await refundGatewayPayment({ providerPaymentId: 'pay_1', amountPaise: 100 })).status).toBe('refunded');
    } finally {
      Object.assign(env, { PAYMENT_PROVIDER: before.provider, RAZORPAY_KEY_ID: before.id, RAZORPAY_KEY_SECRET: before.secret });
    }
  });
});

describe('when Redis is down', () => {
  const broken = { incrWithTtl: down, setIfAbsent: down, has: down, del: down, ping: down, quit: down, shared: null } as unknown as redis.KeyValue;

  it('keeps counting attempts, and still remembers a lock-out', async () => {
    vi.spyOn(redis, 'getKV').mockReturnValue(broken);
    expect([await countAttempt('t:down', 60), await countAttempt('t:down', 60)]).toEqual([1, 2]);
    await mark('t:lock', 60);
    expect(await isMarked('t:lock')).toBe(true);
    // A device is asked of the database instead of being vouched for from memory.
    await checked.set('t:device', 60);
    expect(await checked.has('t:device')).toBe(false);
  });

  it('answers a signed-in member', async () => {
    const session = await signUpAndRegister();
    const kv = redis.getKV();
    for (const method of ['incrWithTtl', 'setIfAbsent', 'has'] as const) vi.spyOn(kv, method).mockImplementation(down);
    expect((await request(app).get('/v1/me').set(authed(session))).status).toBe(200);
    expect((await request(app).get('/v1/shop/items').set(authed(session))).status).toBe(200);
  });
});

describe('reads shared between processes', () => {
  const connect = () => new Redis(process.env.CRON_REDIS_URL!, { maxRetriesPerRequest: 1 });

  it('answers one process from what another read, until a write on the panel', async () => {
    const client = connect();
    const kv = new redis.RedisKV(client);
    vi.spyOn(redis, 'getKV').mockReturnValue(kv);
    setMemoEnabled(true);
    await sleep(20);
    try {
      const name = `probe-${process.pid}-${Math.random()}`;
      // Two caches of one name stand in for two processes.
      const [here, there] = [new Memo<number>(name, 5_000, 10, { shared: true }), new Memo<number>(name, 5_000, 10, { shared: true })];
      let reads = 0;
      const load = async () => (reads += 1);
      expect(await here.get('k', load)).toBe(1);
      await sleep(20);
      expect(await there.get('k', load)).toBe(1);
      expect(reads).toBe(1);

      clearMemos();
      // Asked in the same breath as the write: Redis is passed over, not believed.
      expect(await here.get('k', load)).toBe(2);
      await sleep(20);
      there.clear();
      expect(await there.get('k', load)).toBe(3);
    } finally {
      setMemoEnabled(false);
      client.disconnect();
    }
  });

  it('never keeps an answer past its window by passing it on', async () => {
    const client = connect();
    vi.spyOn(redis, 'getKV').mockReturnValue(new redis.RedisKV(client));
    setMemoEnabled(true);
    await sleep(20);
    try {
      const name = `probe-age-${process.pid}-${Math.random()}`;
      const [here, there] = [new Memo<number>(name, 200, 10, { shared: true }), new Memo<number>(name, 200, 10, { shared: true })];
      let reads = 0;
      const load = async () => (reads += 1);
      await here.get('k', load);
      await sleep(120);
      expect(await there.get('k', load)).toBe(1);
      await sleep(120);
      expect(await there.get('k', load)).toBe(2);
    } finally {
      setMemoEnabled(false);
      client.disconnect();
    }
  });

  it('holds only answers that survive JSON', async () => {
    await ShopItemModel.create({ _id: 'json-tee', title: 'Tee', description: 'A tee', category: 'apparel', price: 100, emoji: '👕', sort: 1, active: true, listedAt: new Date() });
    const page = await listItems({});
    expect(page.data).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(page))).toEqual(page);
  });
});

describe('compression', () => {
  /** Over a plain socket: supertest unpacks an answer before a test can look at it. */
  const raw = async (path: string, encoding: string): Promise<{ headers: IncomingHttpHeaders; body: Buffer }> => {
    const { address, port } = app.address() as AddressInfo;
    return new Promise((resolve, reject) => {
      get({ host: address, port, path, headers: { 'accept-encoding': encoding } }, res => {
        buffer(res).then(body => resolve({ headers: res.headers, body }), reject);
      }).on('error', reject);
    });
  };

  it('sends Brotli, gzip to a client without it, and a small answer as it is', async () => {
    const br = await raw('/v1/config', 'gzip, deflate, br');
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers.vary).toMatch(/Accept-Encoding/i);
    const plain = brotliDecompressSync(br.body);
    expect(JSON.parse(plain.toString())).toHaveProperty('coins');
    expect(br.body.length).toBeLessThan(plain.length * 0.6);

    // Android's HTTP client asks for gzip alone.
    const gz = await raw('/v1/config', 'gzip');
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(gz.body).equals(plain)).toBe(true);

    expect((await raw('/v1/health', 'br')).headers['content-encoding']).toBeUndefined();
  });
});

describe('how fast the API answers', () => {
  it('reads percentiles off the histogram', () => {
    const buckets = new Array(19).fill(0);
    buckets[5] = 95; // 75–100 ms
    buckets[12] = 5; // 750–1000 ms
    expect(percentileOf(buckets, 0.5, 900)).toBeGreaterThan(75);
    expect(percentileOf(buckets, 0.95, 900)).toBe(100);
    expect(percentileOf(buckets, 0.99, 900)).toBeGreaterThan(750);
    expect(percentileOf(new Array(19).fill(0), 0.95, 0)).toBeNull();
  });

  it('records each request under its route, adds processes together, and shows the panel', async () => {
    const session = await signUpAndRegister();
    await flushLatency();
    await ApiLatencyModel.deleteMany({});
    await request(app).get('/v1/shop/items/no-such-item').set(authed(session));
    await request(app).get('/v1/shop/items/nor-this').set(authed(session));
    await request(app).get('/v1/nowhere').set(authed(session));
    // A second process's flush, racing this one to make the same rows.
    recordLatency('GET /raced', 40, 200);
    const first = flushLatency();
    recordLatency('GET /raced', 60, 500);
    await Promise.all([first, flushLatency()]);
    await flushLatency();

    const speed = await request(app).get('/v1/admin/health/api?hours=1').set(ADMIN);
    expect(speed.status).toBe(200);
    const routes = new Map<string, { requests: number; errorShare: number }>(speed.body.routes.map((row: { route: string }) => [row.route, row]));
    expect(routes.get('GET /shop/items/:id')?.requests).toBe(2);
    expect(routes.get('GET /raced')).toMatchObject({ requests: 2, errorShare: 0.5 });
    expect([...routes.keys()].some(route => route.includes('nowhere') || route.includes('no-such'))).toBe(false);
    expect(speed.body.series.length).toBeGreaterThan(0);
    expect(speed.body.services.map((s: { service: string }) => s.service)).toContain('razorpay');
  });

  it('raises an alarm for a slow route and a failing one, and none for a quiet or a panel route', async () => {
    for (let i = 0; i < 60; i += 1) {
      recordLatency('GET /slow', 2_500, 200);
      recordLatency('GET /failing', 20, i < 10 ? 500 : 200);
      recordLatency('GET /fine', 20, 200);
      recordLatency('GET /admin/reports', 9_000, 200);
    }
    for (let i = 0; i < 5; i += 1) recordLatency('GET /rare', 9_000, 500);
    await flushLatency();
    expect(await sweepLatency()).toEqual({ checked: 3, slow: 1, failing: 1 });
  });
});

describe('the database backup', () => {
  const tool = async (script: string) => {
    const path = join(await mkdtemp(join(tmpdir(), 'fake-mongodump-')), 'mongodump');
    await writeFile(path, `#!/bin/sh\n${script}\n`);
    await chmod(path, 0o755);
    return path;
  };

  it('streams the dump under a dated key, with the password off the command line', async () => {
    const seen = join(await mkdtemp(join(tmpdir(), 'backup-args-')), 'args');
    let sent = '';
    const result = await takeBackup({
      now: new Date('2026-12-25T21:30:00.000Z'),
      uri: 'mongodb://someone:hunter2@db.test/shop',
      command: await tool(`echo "$@" > ${seen}; cat "$2" > ${seen}.config; printf 'the whole database'`),
      send: async (_key, body) => { sent = await text(body); },
    });
    expect(result).toMatchObject({ taken: true, bytes: 18, key: 'mongo/2026-12-25/vokve_test-20261225T213000Z.archive.gz' });
    expect(sent).toBe('the whole database');
    expect(await readFile(seen, 'utf8')).not.toContain('hunter2');
    expect(await readFile(`${seen}.config`, 'utf8')).toBe('uri: "mongodb://someone:hunter2@db.test/shop"\n');
  });

  it('never lets half a dump through as a whole one', async () => {
    const half = await tool(`printf 'half of it'; echo 'lost mongodb://user:pass@host/db' >&2; exit 1`);
    let finished = false;
    const send = async (_key: string, body: NodeJS.ReadableStream) => { await text(body as never); finished = true; };
    const failure = await takeBackup({ command: half, send: send as never }).catch((err: Error) => err);
    expect((failure as Error).message).toMatch(/exited with 1/);
    expect((failure as Error).message).not.toContain('pass@');
    expect(finished).toBe(false);
    await expect(takeBackup({ command: await tool('exit 0'), send: send as never })).rejects.toThrow('without writing anything');
    await expect(takeBackup({ command: '/no/such/mongodump', send: send as never })).rejects.toThrow('not installed');
  });

  it('says so when no bucket is set, and refuses the public one', async () => {
    const before = { backup: env.BACKUP_S3_BUCKET, media: env.AWS_S3_BUCKET };
    try {
      env.BACKUP_S3_BUCKET = undefined;
      expect((await takeBackup()).taken).toBe(false);
      Object.assign(env, { BACKUP_S3_BUCKET: 'vokve-media', AWS_S3_BUCKET: 'vokve-media' });
      await expect(takeBackup({ send: async () => {} })).rejects.toThrow('public media bucket');
    } finally {
      Object.assign(env, { BACKUP_S3_BUCKET: before.backup, AWS_S3_BUCKET: before.media });
    }
  });
});

describe('tracing (RULES X12)', () => {
  it('sends no address, phone, query string or bot token out with a trace', async () => {
    const { ScrubbingExporter } = await import('../src/tracing.js');
    const sent: unknown[] = [];
    const exporter = new ScrubbingExporter({
      export: (spans, done) => { sent.push(...spans); done({ code: 0 }); },
      shutdown: async () => undefined,
    });
    const span = {
      attributes: {
        'url.full': 'https://graph.facebook.com/debug_token?access_token=app|secret',
        'url.path': '/bot123:abc/sendMessage',
        'url.query': 'q=asha%40example.com',
        'client.address': '203.0.113.9',
        'http.route': '/v1/admin/users',
        note: 'no user asha@example.com on +919876543210',
      },
      status: { code: 2, message: 'duplicate key: asha@example.com' },
      events: [{ attributes: { 'exception.message': 'asha@example.com is taken' } }],
    };
    exporter.export([span] as never, () => undefined);
    const text = JSON.stringify(sent);
    for (const secret of ['asha', 'secret', 'bot123', '203.0.113.9', '9876543210']) expect(text).not.toContain(secret);
    expect(text).toContain('/v1/admin/users');
  });
});

import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OtaSource } from '../src/lib/hotUpdater.js';
import { resetOtaCacheForTests } from '../src/modules/admin/ota.service.js';
import { DeviceModel } from '../src/modules/devices/models.js';
import { app, signUpAndRegister } from './helpers.js';

/**
 * D-131: the OTA page — Hot Updater's own figures per release, and the
 * members whose phones are not on their platform's newest update. Hot
 * Updater is stood in for: its reads are its library's, tested there.
 */

const mocked = vi.hoisted(() => ({ source: null as OtaSource | null }));
vi.mock('../src/lib/hotUpdater.js', () => ({ otaSource: async () => mocked.source }));

const ADMIN = { 'x-admin-key': 'test-admin-key-test-admin-key' };
const HOUR = 3_600_000;

const release = (id: string, platform: 'ios' | 'android', bundleId: string, hoursAgo: number, extra: Partial<{ enabled: boolean; message: string; rolloutCohorts: number }> = {}) => ({
  id,
  platform,
  bundleId,
  message: extra.message ?? `update ${id}`,
  enabled: extra.enabled ?? true,
  forced: false,
  rolloutCohorts: extra.rolloutCohorts ?? 1000,
  createdAtMs: Date.now() - hoursAgo * HOUR,
  fingerprint: 'abc',
  targetAppVersion: null,
});

function source(overrides: Partial<OtaSource> = {}): OtaSource {
  return {
    channel: 'production',
    releases: async () => [
      release('rel-a2', 'android', 'bundle-a2', 2, { message: 'Shop details', rolloutCohorts: 500 }),
      release('rel-i1', 'ios', 'bundle-i1', 3),
      release('rel-a1', 'android', 'bundle-a1', 48),
    ],
    commitOf: async bundleId => `commit-of-${bundleId}`,
    activity: async releases =>
      new Map(releases.map(r => [r.releaseId, r.releaseId === 'rel-a2' ? { downloads: 4, applies: 3, failedLaunches: 1 } : { downloads: 1, applies: 1, failedLaunches: 0 }])),
    usage: async () => ({
      activeInstallations: 6,
      distribution: [
        { platform: 'android', appVersion: '1.0', releaseId: 'rel-a2', installations: 3 },
        { platform: 'android', appVersion: '1.0', releaseId: 'rel-a1', installations: 1 },
        { platform: 'android', appVersion: '1.0', releaseId: null, installations: 1 },
        { platform: 'ios', appVersion: '1.0', releaseId: null, installations: 1 },
      ],
    }),
    failures: async platform => ({
      failedUpdates: platform === 'android' ? 2 : 0,
      failedInstallations: platform === 'android' ? 1 : 0,
      downloads: 5,
      patchDownloads: 2,
      patchFallbacks: 0,
      checkFailures: 0,
      breakdown: platform === 'android' ? [{ stage: 'download', reason: 'network', events: 2 }] : [],
    }),
    ...overrides,
  };
}

const runs = (deviceId: string, bundle: string | null) =>
  DeviceModel.updateOne({ _id: deviceId }, { $set: { 'app.otaUpdate': bundle, lastSeenAt: new Date() } });

beforeEach(() => {
  resetOtaCacheForTests();
  mocked.source = source();
});

describe('GET /admin/ota (D-131)', () => {
  it('lays each release beside what phones reported, and lists the members still behind', async () => {
    const onLatest = await signUpAndRegister();
    const behind = await signUpAndRegister();
    const builtIn = await signUpAndRegister();
    await runs(onLatest.deviceId, 'bundle-a2');
    await runs(behind.deviceId, 'bundle-a1');
    await runs(builtIn.deviceId, null);

    const res = await request(app).get('/v1/admin/ota').set(ADMIN);
    expect(res.status).toBe(200);
    expect(res.body.configured).toBe(true);
    expect(res.body.problem).toBeNull();

    const android = res.body.platforms.find((p: { platform: string }) => p.platform === 'android');
    expect(android).toMatchObject({ installs: 5, onLatest: 3, onOlder: 1, onBuiltIn: 1 });
    expect(android.latest).toMatchObject({ id: 'rel-a2', message: 'Shop details', bundleId: 'bundle-a2' });
    expect(android.failures).toMatchObject({ failedUpdates: 2, breakdown: [{ stage: 'download', reason: 'network', events: 2 }] });

    const [newest] = res.body.releases;
    expect(newest).toMatchObject({
      id: 'rel-a2', latest: true, rolloutPercent: 50, commit: 'commit-of-bundle-a2',
      downloads: 4, applies: 3, failedLaunches: 1, running: 3,
    });
    expect(res.body.releases.find((r: { id: string }) => r.id === 'rel-a1')).toMatchObject({ latest: false, running: 1 });

    // Behind is the default list: the older update and the store build, not the one up to date.
    const ids = res.body.members.rows.map((row: { userId: string }) => row.userId);
    expect(ids).toEqual(expect.arrayContaining([behind.userId, builtIn.userId]));
    expect(ids).not.toContain(onLatest.userId);
    const row = res.body.members.rows.find((r: { userId: string }) => r.userId === behind.userId);
    expect(row).toMatchObject({ email: behind.email, platform: 'android', bundleId: 'bundle-a1', onLatest: false });
    expect(row.release).toMatchObject({ id: 'rel-a1' });
    expect(res.body.members.behind).toBeGreaterThanOrEqual(2);

    const all = await request(app).get('/v1/admin/ota?show=all').set(ADMIN);
    const everyone = all.body.members.rows.map((r: { userId: string }) => r.userId);
    expect(everyone).toContain(onLatest.userId);
    // Behind first, then the rest.
    expect(everyone.indexOf(behind.userId)).toBeLessThan(everyone.indexOf(onLatest.userId));
  });

  it('a switched-off release is not the one phones are measured against', async () => {
    mocked.source = source({
      releases: async () => [
        release('rel-a3', 'android', 'bundle-a3', 1, { enabled: false }),
        release('rel-a2', 'android', 'bundle-a2', 2),
      ],
    });
    const member = await signUpAndRegister();
    await runs(member.deviceId, 'bundle-a2');

    const res = await request(app).get('/v1/admin/ota?show=all').set(ADMIN);
    expect(res.body.platforms.find((p: { platform: string }) => p.platform === 'android').latest.id).toBe('rel-a2');
    expect(res.body.members.rows.find((r: { userId: string }) => r.userId === member.userId).onLatest).toBe(true);
  });

  it('when Hot Updater cannot be read, says why and still lists the members', async () => {
    mocked.source = source({ usage: async () => { throw new Error('PERMISSION_DENIED: Missing or insufficient permissions.'); } });
    const member = await signUpAndRegister();
    await runs(member.deviceId, 'bundle-a1');

    const res = await request(app).get('/v1/admin/ota?show=all').set(ADMIN);
    expect(res.status).toBe(200);
    expect(res.body.problem).toContain('PERMISSION_DENIED');
    expect(res.body.releases).toEqual([]);
    expect(res.body.members.rows.map((r: { userId: string }) => r.userId)).toContain(member.userId);
  });

  it('a server without a Firebase credential says so rather than showing zeros as facts', async () => {
    mocked.source = null;
    const res = await request(app).get('/v1/admin/ota').set(ADMIN);
    expect(res.status).toBe(200);
    expect(res.body.configured).toBe(false);
    expect(res.body.releases).toEqual([]);
  });

  it('checks its window', async () => {
    const res = await request(app).get('/v1/admin/ota?days=0').set(ADMIN);
    expect(res.status).toBe(422);
  });
});

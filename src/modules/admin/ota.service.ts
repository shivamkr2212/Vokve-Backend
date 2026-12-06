import { z } from 'zod';
import { logger } from '../../lib/logger.js';
import { otaSource, type OtaFailures, type OtaPlatform, type OtaRelease } from '../../lib/hotUpdater.js';
import { DeviceModel } from '../devices/models.js';
import { UserModel } from '../identity/models.js';

/**
 * The OTA page (D-131): how each over-the-air update went — how many phones
 * downloaded it, how many are running it, how many failed and why, how many
 * crashed on it and went back — and which members are still behind.
 *
 * Two sources, each for what only it knows:
 *
 *   - **Hot Updater's own reads** (`lib/hotUpdater.ts`) for the releases and
 *     what phones reported about them: downloads, applies, crash rollbacks,
 *     failures with their stage and reason, and which release each phone
 *     that checked in is running. It counts installations, not members:
 *     the app does not tell Hot Updater who is signed in.
 *   - **Our own device rows** for the members: every request carries the
 *     bundle the app runs (`X-Vokve-Ota-Update`, D-111), so each install
 *     knows its member, phone and bundle.
 *
 * "Behind" is measured against the newest switched-on release of the
 * phone's platform. With one native build per platform in the wild that is
 * exact; once an older native build is still around, its phones can only
 * take the releases made for it, and show as behind here although they are
 * on the newest their build accepts — Hot Updater's own figures above the
 * list are per release and stay right.
 */

export const otaQuery = z.object({
  days: z.coerce.number().int().min(1).max(90).default(7),
  show: z.enum(['behind', 'all']).default('behind'),
});
export type OtaQuery = z.infer<typeof otaQuery>;

const DAY_MS = 86_400_000;
/** Releases shown per platform: months of updates at the pace they ship. */
const RELEASES_PER_PLATFORM = 30;
const MEMBER_ROWS = 200;
/** Hot Updater's figures are read at most this often; a page load costs Firestore reads. */
const CACHE_MS = 60_000;

type ReleaseRef = { id: string; message: string | null; createdAt: string; bundleId: string };

export interface OtaReport {
  /** False when this server has no Firebase credential, so nothing can be read. */
  configured: boolean;
  /** Why Hot Updater's figures are missing, when reading them failed. Members still show. */
  problem: string | null;
  channel: string;
  days: number;
  measuredAt: string;
  platforms: {
    platform: OtaPlatform;
    latest: ReleaseRef | null;
    /** Phones on this platform that checked for updates in the window. */
    installs: number;
    onLatest: number;
    onOlder: number;
    /** Running the JavaScript the store build shipped with: no update applied yet. */
    onBuiltIn: number;
    failures: OtaFailures | null;
  }[];
  releases: {
    id: string;
    platform: OtaPlatform;
    bundleId: string;
    message: string | null;
    createdAt: string;
    enabled: boolean;
    forced: boolean;
    rolloutPercent: number;
    commit: string | null;
    latest: boolean;
    /** Since its first report. */
    downloads: number;
    applies: number;
    failedLaunches: number;
    /** Phones that checked in during the window and are running it. */
    running: number;
  }[];
  members: {
    /** Installs seen in the window, and those not on their platform's newest release. */
    total: number;
    behind: number;
    rows: {
      deviceId: string;
      userId: string;
      name: string | null;
      email: string | null;
      platform: OtaPlatform;
      model: string | null;
      appVersion: string | null;
      /** The bundle it runs; null for the one inside the store build. */
      bundleId: string | null;
      release: ReleaseRef | null;
      onLatest: boolean;
      lastSeenAt: string | null;
    }[];
  };
}

type HotUpdaterPart = Pick<OtaReport, 'releases'> & {
  latest: Map<OtaPlatform, ReleaseRef>;
  byBundle: Map<string, ReleaseRef>;
  installs: Map<OtaPlatform, { installs: number; onLatest: number; onOlder: number; onBuiltIn: number }>;
  failures: Map<OtaPlatform, OtaFailures>;
};

const cache = new Map<number, { at: number; part: HotUpdaterPart }>();
/** A bundle's commit never changes once it is deployed. */
const commits = new Map<string, string | null>();

export function resetOtaCacheForTests(): void {
  cache.clear();
  commits.clear();
}

const refOf = (release: OtaRelease): ReleaseRef => ({
  id: release.id,
  message: release.message,
  createdAt: new Date(release.createdAtMs).toISOString(),
  bundleId: release.bundleId,
});

async function readHotUpdater(days: number, now: number): Promise<HotUpdaterPart | null> {
  const cached = cache.get(days);
  if (cached && now - cached.at < CACHE_MS) return cached.part;

  const source = await otaSource();
  if (!source) return null;

  const range = { start: now - days * DAY_MS, end: now };
  const releases = await source.releases(RELEASES_PER_PLATFORM * 2);
  const [activity, usage, androidFailures, iosFailures] = await Promise.all([
    source.activity(releases.map(release => ({ releaseId: release.id, platform: release.platform }))),
    source.usage(range),
    source.failures('android', range),
    source.failures('ios', range),
  ]);
  await Promise.all(
    releases
      .filter(release => !commits.has(release.bundleId))
      .map(async release => commits.set(release.bundleId, await source.commitOf(release.bundleId))),
  );

  const latest = new Map<OtaPlatform, ReleaseRef>();
  for (const release of releases) {
    if (release.enabled && !latest.has(release.platform)) latest.set(release.platform, refOf(release));
  }

  const running = new Map<string, number>();
  const installs = new Map<OtaPlatform, { installs: number; onLatest: number; onOlder: number; onBuiltIn: number }>();
  for (const row of usage.distribution) {
    const tally = installs.get(row.platform) ?? { installs: 0, onLatest: 0, onOlder: 0, onBuiltIn: 0 };
    tally.installs += row.installations;
    if (row.releaseId === null) tally.onBuiltIn += row.installations;
    else if (row.releaseId === latest.get(row.platform)?.id) tally.onLatest += row.installations;
    else tally.onOlder += row.installations;
    installs.set(row.platform, tally);
    if (row.releaseId) running.set(row.releaseId, (running.get(row.releaseId) ?? 0) + row.installations);
  }

  const part: HotUpdaterPart = {
    releases: releases.map(release => {
      const counts = activity.get(release.id) ?? { downloads: 0, applies: 0, failedLaunches: 0 };
      return {
        id: release.id,
        platform: release.platform,
        bundleId: release.bundleId,
        message: release.message,
        createdAt: new Date(release.createdAtMs).toISOString(),
        enabled: release.enabled,
        forced: release.forced,
        rolloutPercent: Math.round(release.rolloutCohorts / 10),
        commit: commits.get(release.bundleId) ?? null,
        latest: latest.get(release.platform)?.id === release.id,
        ...counts,
        running: running.get(release.id) ?? 0,
      };
    }),
    latest,
    byBundle: new Map(releases.map(release => [release.bundleId, refOf(release)])),
    installs,
    failures: new Map([
      ['android', androidFailures],
      ['ios', iosFailures],
    ]),
  };
  cache.set(days, { at: now, part });
  return part;
}

type DeviceRow = {
  _id: string;
  userId: string;
  platform: OtaPlatform;
  info?: { model?: string };
  app?: { version?: string; otaUpdate?: string | null };
  lastSeenAt?: Date;
};

export async function otaReport(query: OtaQuery, now = Date.now()): Promise<OtaReport> {
  let part: HotUpdaterPart | null = null;
  let problem: string | null = null;
  let configured = true;
  try {
    part = await readHotUpdater(query.days, now);
    if (!part) configured = false;
  } catch (error) {
    // The members below are still worth reading when Hot Updater is not.
    logger.warn({ err: error }, 'ota: hot updater read failed');
    problem = error instanceof Error ? error.message : 'Hot Updater could not be read.';
  }

  const devices = await DeviceModel.find(
    { revokedAt: null, lastSeenAt: { $gte: new Date(now - query.days * DAY_MS) } },
    { userId: 1, platform: 1, 'info.model': 1, 'app.version': 1, 'app.otaUpdate': 1, lastSeenAt: 1 },
  )
    .sort({ lastSeenAt: -1 })
    .lean<DeviceRow[]>();

  const latestBundle = (platform: OtaPlatform) => part?.latest.get(platform)?.bundleId ?? null;
  // Without a newest release for the platform there is nothing to be behind on.
  const isOnLatest = (device: DeviceRow) => {
    const newest = latestBundle(device.platform);
    return newest === null || (device.app?.otaUpdate ?? null) === newest;
  };
  const behind = devices.filter(device => !isOnLatest(device));
  const shown = (query.show === 'behind' ? behind : [...behind, ...devices.filter(isOnLatest)]).slice(0, MEMBER_ROWS);

  const users = await UserModel.find({ _id: { $in: [...new Set(shown.map(device => device.userId))] } }, { name: 1, email: 1 })
    .lean<{ _id: string; name?: string; email?: string }[]>();
  const userOf = new Map(users.map(user => [user._id, user]));

  return {
    configured,
    problem,
    channel: 'production',
    days: query.days,
    measuredAt: new Date(now).toISOString(),
    platforms: (['android', 'ios'] as const).map(platform => ({
      platform,
      latest: part?.latest.get(platform) ?? null,
      ...(part?.installs.get(platform) ?? { installs: 0, onLatest: 0, onOlder: 0, onBuiltIn: 0 }),
      failures: part?.failures.get(platform) ?? null,
    })),
    releases: part?.releases ?? [],
    members: {
      total: devices.length,
      behind: behind.length,
      rows: shown.map(device => {
        const bundleId = device.app?.otaUpdate ?? null;
        const user = userOf.get(device.userId);
        return {
          deviceId: device._id,
          userId: device.userId,
          name: user?.name || null,
          email: user?.email ?? null,
          platform: device.platform,
          model: device.info?.model ?? null,
          appVersion: device.app?.version ?? null,
          bundleId,
          release: bundleId ? (part?.byBundle.get(bundleId) ?? null) : null,
          onLatest: isOnLatest(device),
          lastSeenAt: device.lastSeenAt ? device.lastSeenAt.toISOString() : null,
        };
      }),
    },
  };
}

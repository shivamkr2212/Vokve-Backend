import { env } from '../config/env.js';
import { firebaseAdminApp } from './firebaseAdmin.js';

/**
 * What the panel reads about over-the-air updates (D-131), from Hot
 * Updater's own server library — the same reads its CLI and console make —
 * never from the rows it keeps in Firestore, which are its business and
 * change shape between its versions.
 *
 * Read-only by construction: the library can deploy and delete releases
 * too, and nothing here exposes that. Shipping an update stays a
 * `hot-updater deploy` on a developer's machine.
 *
 * Null when the server has no Firebase credential (a laptop, a test), and
 * loaded lazily so the library is only imported where the page is opened.
 */
export interface OtaSource {
  /** The channel phones are on. One today; the panel reads only this one. */
  channel: string;
  /** This channel's releases, newest first. */
  releases(limit: number): Promise<OtaRelease[]>;
  /** The git commit a bundle was built from, when the deploy recorded one. */
  commitOf(bundleId: string): Promise<string | null>;
  /** Since each release's first report: downloads, applies, and crashes that rolled back. */
  activity(releases: readonly { releaseId: string; platform: OtaPlatform }[]): Promise<Map<string, OtaActivity>>;
  /** Installations that reported in the window, and which release each runs. */
  usage(range: OtaRange): Promise<OtaUsage>;
  /** Update failures in the window, by stage and reason. */
  failures(platform: OtaPlatform, range: OtaRange): Promise<OtaFailures>;
}

export type OtaPlatform = 'ios' | 'android';
export type OtaRange = { start: number; end: number };

export interface OtaRelease {
  id: string;
  platform: OtaPlatform;
  bundleId: string;
  message: string | null;
  enabled: boolean;
  forced: boolean;
  /** Of 1000 cohorts; 1000 is every phone. */
  rolloutCohorts: number;
  createdAtMs: number;
  /** The native build it is for (the fingerprint strategy), or the app version it targets. */
  fingerprint: string | null;
  targetAppVersion: string | null;
}

export interface OtaActivity {
  downloads: number;
  applies: number;
  /** Launches that crashed on the release, after which the phone went back to the one before. */
  failedLaunches: number;
}

export interface OtaUsage {
  activeInstallations: number;
  distribution: { platform: OtaPlatform; appVersion: string; releaseId: string | null; installations: number }[];
}

export interface OtaFailures {
  failedUpdates: number;
  failedInstallations: number;
  downloads: number;
  patchDownloads: number;
  patchFallbacks: number;
  /** Failed update checks, when the read covers them. */
  checkFailures: number | null;
  breakdown: { stage: string; reason: string; events: number }[];
}

const CHANNEL = 'production';
/** The most releases the activity read takes at once. */
const ACTIVITY_BATCH = 100;

let source: Promise<OtaSource | null> | null = null;

export function otaSource(): Promise<OtaSource | null> {
  source ??= build().catch(error => {
    // A failed start is not cached: the next page load tries again.
    source = null;
    throw error;
  });
  return source;
}

async function build(): Promise<OtaSource | null> {
  const firebase = await firebaseAdminApp();
  if (!firebase) return null;

  const [{ firebaseDatabase, firebaseStorage }, { createHotUpdater }, { apiKeys, insights, remoteConfig }] =
    await Promise.all([import('@hot-updater/firebase'), import('@hot-updater/server'), import('@hot-updater/server/plugins')]);

  // The adapters reuse the app `firebaseAdminApp` started: one default app,
  // one credential, the same project the phones and the Function use.
  const options = { ...firebase.app.options, projectId: firebase.projectId };
  const server = createHotUpdater({
    database: firebaseDatabase(options),
    storage: firebaseStorage({
      ...options,
      storageBucket: env.HOT_UPDATER_STORAGE_BUCKET ?? `${firebase.projectId}.firebasestorage.app`,
    }),
    // The plugins the deployed Function runs, so the schema the database
    // checks before its first read is the one it wrote.
    plugins: [apiKeys(), insights(), remoteConfig()],
  });
  const reads = server.api.insights;
  const channel = await server.core.findChannelByName(CHANNEL);

  return {
    channel: CHANNEL,

    async releases(limit) {
      if (!channel) return [];
      const rows = await Promise.all(
        (['android', 'ios'] as const).map(platform =>
          server.core.listReleases({ filter: { kind: 'channelPlatform', channelId: channel.id, platform }, limit, order: 'desc' }),
        ),
      );
      return rows
        .flat()
        .filter(row => row.kind === 'BUNDLE' && row.bundle_id)
        .map(row => ({
          id: row.id,
          platform: row.platform,
          bundleId: row.bundle_id as string,
          message: row.message ?? null,
          enabled: row.enabled,
          forced: row.should_force_update,
          rolloutCohorts: row.rollout_cohort_count,
          createdAtMs: row.created_at_ms,
          fingerprint: row.fingerprint_hash ?? null,
          targetAppVersion: row.target_app_version ?? null,
        }))
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
        .slice(0, limit);
    },

    async commitOf(bundleId) {
      const detail = await server.core.getBundle(bundleId);
      return detail?.bundle.git_commit_hash ?? null;
    },

    async activity(releases) {
      const out = new Map<string, OtaActivity>();
      for (let at = 0; at < releases.length; at += ACTIVITY_BATCH) {
        const batch = releases.slice(at, at + ACTIVITY_BATCH).map(release => ({ ...release, channel: CHANNEL }));
        const { data } = await reads.getReleaseActivity({ releases: batch });
        for (const row of data) out.set(row.release.releaseId, { ...row.metrics });
      }
      return out;
    },

    async usage(range) {
      const result = await reads.getAppUsage({
        channel: CHANNEL,
        platform: 'all',
        timeRange: range,
        intervalMs: Math.max(3_600_000, range.end - range.start),
      });
      return {
        activeInstallations: result.activeInstallations,
        distribution: result.bundleDistribution.map(row => ({
          platform: row.platform,
          appVersion: row.appVersion,
          releaseId: row.releaseId,
          installations: row.installations,
        })),
      };
    },

    async failures(platform, range) {
      const result = await reads.getUpdateFailures({ platform, channel: CHANNEL, timeRange: range });
      return {
        failedUpdates: result.failedUpdates,
        failedInstallations: result.failedInstallations,
        downloads: result.downloads,
        patchDownloads: result.patchDownloads,
        patchFallbacks: result.patchFallbacks,
        checkFailures: result.checks?.failures ?? null,
        breakdown: (result.breakdown ?? []).map(row => ({ stage: row.stage, reason: row.reason, events: row.events })),
      };
    },
  };
}

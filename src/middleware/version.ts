import type { RequestHandler } from 'express';
import { getConfig } from '../config/remote.js';
import { Errors } from '../lib/errors.js';
import { Memo } from '../lib/memo.js';
import { AppReleaseModel } from '../modules/devices/models.js';

/**
 * Whether a build is blocked, kept a minute per build (D-143): this gate
 * runs on every request, and a build's status changes when an operator
 * blocks it — which clears this process's copy at once (`app.ts`).
 */
const releaseStatus = new Memo<string | null>('release-status', 60_000, 200);

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(n => parseInt(n, 10) || 0);
  const pb = b.split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The endpoints a refused build still has to reach: the health check, the
 * remote config, the About screen, and `/app/update` — which is how that
 * build learns it must update and where the store is (RULES DV12). Gating
 * those would leave a blocked app with nothing to say but "something went
 * wrong".
 */
const ALWAYS_ALLOWED = new Set(['/v1/health', '/v1/config', '/v1/app/about', '/v1/app/update']);

/**
 * Blocks builds the product has retired (RULES DV6): either below the
 * per-platform minimum, or explicitly marked `blocked` in app_releases.
 */
export const versionGate: RequestHandler = async (req, _res, next) => {
  const { platform, appVersion, build } = req.ctx;
  if (!platform || !appVersion) return next();
  if (ALWAYS_ALLOWED.has(req.path)) return next();

  const config = await getConfig();
  const min = config.app.minVersion[platform];
  if (compareVersions(appVersion, min) < 0) {
    return next(Errors.upgradeRequired(config.app.storeUrl[platform], min));
  }
  if (build) {
    const status = await releaseStatus.get(`${platform}|${appVersion}|${build}`, async () => {
      const release = await AppReleaseModel.findOne({ platform, version: appVersion, build }, { status: 1 }).lean();
      return release?.status ?? null;
    });
    if (status === 'blocked') {
      return next(Errors.upgradeRequired(config.app.storeUrl[platform], min));
    }
  }
  next();
};

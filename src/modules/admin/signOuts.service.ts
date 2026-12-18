import { z } from 'zod';
import { DeviceModel } from '../devices/models.js';
import { SESSION_END_REASONS, SessionEndModel, UserModel } from '../identity/models.js';
import { page, pageFields, type PageQuery } from './paging.js';

/**
 * The sign-out log, read (D-146): one member's, and the fleet's by reason.
 */

const iso = (date: Date | null | undefined) => (date ? date.toISOString() : null);

type SessionEndRow = {
  _id: string;
  userId?: string | null;
  deviceId?: string | null;
  reason: string;
  source: string;
  detail?: string | null;
  method?: string | null;
  sessionSince?: Date | null;
  endedAt?: Date | null;
  platform?: string | null;
  appVersion?: string | null;
  otaUpdate?: string | null;
  at: Date;
};

/** The phone behind each row, from the device record it names. */
async function phonesFor(rows: SessionEndRow[]) {
  const ids = [...new Set(rows.map(row => row.deviceId).filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return new Map<string, { model: string | null; osVersion: string | null; platform: string | null }>();
  const devices = await DeviceModel.find({ _id: { $in: ids } }, { info: 1, platform: 1 }).lean();
  return new Map(devices.map(device => [
    device._id,
    { model: device.info?.model ?? null, osVersion: device.info?.osVersion ?? null, platform: device.platform ?? null },
  ]));
}

function toRow(row: SessionEndRow, phones: Awaited<ReturnType<typeof phonesFor>>) {
  const phone = row.deviceId ? phones.get(row.deviceId) : undefined;
  return {
    id: row._id,
    at: row.at.toISOString(),
    reason: row.reason,
    source: row.source,
    detail: row.detail ?? null,
    method: row.method ?? null,
    sessionSince: iso(row.sessionSince),
    endedAt: iso(row.endedAt),
    deviceId: row.deviceId ?? null,
    platform: row.platform ?? phone?.platform ?? null,
    model: phone?.model ?? null,
    osVersion: phone?.osVersion ?? null,
    appVersion: row.appVersion ?? null,
    otaUpdate: row.otaUpdate ?? null,
  };
}

export const memberSignOutsQuery = z.object(pageFields(20, 200));

export async function memberSignOuts(userId: string, query: PageQuery) {
  const filter = { userId };
  const [rows, total] = await Promise.all([
    SessionEndModel.find(filter).sort({ at: -1 }).skip(query.offset).limit(query.limit).lean<SessionEndRow[]>(),
    SessionEndModel.countDocuments(filter),
  ]);
  const phones = await phonesFor(rows);
  return page(rows.map(row => toRow(row, phones)), total, query);
}

export const fleetSignOutsQuery = z.object({
  days: z.coerce.number().int().min(1).max(180).default(7),
  reason: z.enum(['', ...SESSION_END_REASONS]).default(''),
  /** `auto`: everything but a sign-out the member chose. */
  kind: z.enum(['all', 'auto', 'chosen']).default('auto'),
  ...pageFields(50, 200),
});
export type FleetSignOutsQuery = z.infer<typeof fleetSignOutsQuery>;

/** The sign-outs a member asked for; every other reason happened to them. */
export const CHOSEN_REASONS = ['signed_out', 'signed_out_offline'] as const;

export async function fleetSignOuts(query: FleetSignOutsQuery) {
  const since = new Date(Date.now() - query.days * 86_400_000);
  const window: Record<string, unknown> = { at: { $gte: since } };
  const kindFilter =
    query.kind === 'auto' ? { reason: { $nin: CHOSEN_REASONS } }
      : query.kind === 'chosen' ? { reason: { $in: CHOSEN_REASONS } }
        : {};
  const filter = { ...window, ...kindFilter, ...(query.reason ? { reason: query.reason } : {}) };

  const [byReason, rows, total] = await Promise.all([
    // Every reason in the window, whatever the filters: the tiles are what
    // the filters are picked from.
    SessionEndModel.aggregate<{ _id: string; count: number; members: number; lastAt: Date }>([
      { $match: window },
      { $group: { _id: '$reason', count: { $sum: 1 }, users: { $addToSet: '$userId' }, lastAt: { $max: '$at' } } },
      { $project: { count: 1, lastAt: 1, members: { $size: '$users' } } },
      { $sort: { count: -1 } },
    ]),
    SessionEndModel.find(filter).sort({ at: -1 }).skip(query.offset).limit(query.limit).lean<SessionEndRow[]>(),
    SessionEndModel.countDocuments(filter),
  ]);

  const userIds = [...new Set(rows.map(row => row.userId).filter((id): id is string => Boolean(id)))];
  const [phones, users] = await Promise.all([
    phonesFor(rows),
    userIds.length > 0
      ? UserModel.find({ _id: { $in: userIds } }, { name: 1, email: 1 }).lean()
      : Promise.resolve([]),
  ]);
  const members = new Map(users.map(user => [String(user._id), { id: String(user._id), name: user.name ?? null, email: user.email ?? null }]));

  return {
    days: query.days,
    since: since.toISOString(),
    byReason: byReason.map(entry => ({
      reason: entry._id,
      count: entry.count,
      members: entry.members,
      lastAt: entry.lastAt.toISOString(),
      chosen: (CHOSEN_REASONS as readonly string[]).includes(entry._id),
    })),
    ...page(
      rows.map(row => ({ ...toRow(row, phones), member: row.userId ? members.get(row.userId) ?? { id: row.userId, name: null, email: null } : null })),
      total,
      query,
    ),
  };
}

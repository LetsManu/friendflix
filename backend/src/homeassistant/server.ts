// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Home Assistant (MQTT discovery), the server facts: streams (a count of the `Live` records), the Systemcheck level with its failing
 * issue ids, "update available" with the newest version, and the running recordings. Counts and ids only, no user, title or device.
 * Each source is read on its own: a failing one is `undefined` in `serverParts` (the publisher keeps that sensor's last value).
 */
import type { Ctx } from '../ctx.js';
import { getSnapshot } from '../health.js';
import { listLive } from '../live.js';
import { updateInfo } from '../updates.js';

export interface ServerValues { streams: number; systemcheck: 'ok' | 'warning' | 'error'; failing: string[]; update: boolean; version: string | null; recordings: number }
export interface ServerParts {
  streams?: number;
  systemcheck?: { level: ServerValues['systemcheck']; failing: string[] };
  update?: { on: boolean; version: string | null };
  recordings?: number;
}

const attempt = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
  try { return await fn(); } catch { return undefined; }
};

const UPDATE_EVERY_MS = 600_000;
/** per ctx: when updateInfo was last asked (a success or a failure alike) and its last good answer */
const updateSeen = new WeakMap<Ctx, { at: number; part?: NonNullable<ServerParts['update']> }>();

export async function serverParts(ctx: Ctx, now: () => number = Date.now): Promise<ServerParts> {
  const [streams, check, update, recordings] = await Promise.all([
    attempt(async () => (await listLive(ctx)).length),
    attempt(async () => {
      const s = await getSnapshot(ctx);
      const level: ServerValues['systemcheck'] = s.worst === 'err' ? 'error' : s.worst === 'warn' ? 'warning' : 'ok';
      return { level, failing: s.issues.map((i) => i.id) };
    }),
    // updateInfo answers from its 10-min cache and asks GitHub on a miss (a failure is not cached): asked here at most every 10 min,
    // a failure included, so this never costs more GitHub calls than the Admin update card; in between the last good answer stands
    attempt(async () => {
      const seen = updateSeen.get(ctx);
      if (seen && now() - seen.at < UPDATE_EVERY_MS) return seen.part;
      updateSeen.set(ctx, { at: now(), part: seen?.part });
      const u = await updateInfo(ctx);
      if (u.error) throw new Error('update info unavailable'); // GitHub unreachable: the last value stays
      const part = { on: u.updateAvailable === true, version: u.release?.version ?? u.latest?.sha.slice(0, 7) ?? null };
      updateSeen.set(ctx, { at: now(), part });
      return part;
    }),
    attempt(async () => Number((await ctx.db.query<{ n: string }>("select count(*) as n from livetv_recordings where state = 'recording'")).rows[0]?.n ?? 0)),
  ]);
  return { streams, systemcheck: check, update, recordings };
}

export async function serverValues(ctx: Ctx): Promise<ServerValues> {
  const p = await serverParts(ctx);
  return {
    streams: p.streams ?? 0,
    systemcheck: p.systemcheck?.level ?? 'ok',
    failing: p.systemcheck?.failing ?? [],
    update: p.update?.on ?? false,
    version: p.update?.version ?? null,
    recordings: p.recordings ?? 0,
  };
}

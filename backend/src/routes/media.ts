// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../ctx.js';
import { parseClientCaps } from '../media/clientCaps.js';
import { MediaError, type CapReason, type ItemDto, type PlaybackDto, type TranscodeReason } from '../media/types.js';
import type { JfUser, ProfileRow, UserRow } from '../types.js';
import { methodOf } from '../playstats.js';
import { countStreams, forgetServed, streamDeviceOf, streamSerial } from '../streamclaim.js';
import { clearLive, clearStopped, getLive, listLive, markStopped, setLive, type Live } from '../live.js';
import { noteHandoff, REC_ITEM_RE, selectHandoff, type HandoffVia } from '../handoff.js';
import { isHomeRequest } from '../netaddr.js';
import { effectiveLimits } from '../limits.js';
import { remoteBitrateCap } from '../roles.js';
import { uploadCap } from '../uploadcap.js';
import { requireGrownUp } from '../kids.js';
import { requireUser } from '../session.js';
import { playbackHooks } from '../hooks.js';
import { bumpHome } from '../homegen.js';
import { nextUpItems, resumeItems } from '../resumeRows.js';
import { createHash } from 'node:crypto';
import { hevcStatus, noteHevcFailure, type HevcState } from '../hevcenc.js';
import { convertsOf, copyFitsCap, filmGate, releaseGrants } from '../filmgate.js';
import { itemsByIds, libraryBecause } from './discover.js';
import { id32 as itemId, wrap as sharedWrap } from './_shared.js';

const psId = z.string().regex(/^[\w-]{8,64}$/);

const listQuery = z.object({
  parentId: itemId.optional(),
  q: z.string().max(100).optional(),
  types: z.string().regex(/^[A-Za-z,]+$/).max(80).optional(),
  sort: z.enum(['SortName', 'DateCreated', 'PremiereDate', 'CommunityRating', 'Random']).optional(),
  desc: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  start: z.coerce.number().int().min(0).optional(),
  filter: z.enum(['favorites', 'unplayed', 'played']).optional(),
  genre: z.string().max(300).optional(), // several genres separated by | (Jellyfin: any of)
  studio: z.string().max(80).optional(),
  decade: z.coerce.number().int().min(1900).max(2090).refine((n) => n % 10 === 0).optional(),
  year: z.coerce.number().int().min(1900).max(2100).optional(),
  minRating: z.coerce.number().min(0).max(10).optional(),
  person: itemId.optional(),
  audio: z.string().regex(/^[a-z]{3}$/).optional(), // audio language (ISO 639-2/T), answered from the item_langs index
  subs: z.string().regex(/^[a-z]{3}$/).optional(),
});

const reportBody = z.object({
  itemId,
  playSessionId: psId,
  mediaSourceId: z.string().regex(/^[\w-]{1,64}$/),
  positionTicks: z.number().int().min(0),
  isPaused: z.boolean().default(false),
  audioIndex: z.number().int().optional(),
  subtitleIndex: z.number().int().optional(),
  playMethod: z.enum(['DirectPlay', 'DirectStream', 'Transcode']).optional(),
  /** the cast engine's reports for a cast it runs (device hand-off: how this device played it); absent = on the device itself */
  via: z.enum(['airplay', 'chromecast']).optional(),
  /** the TV diagnostic probe's report (web/src/lib/tvprobe/target.ts): a test play, never a hand-off source */
  probe: z.boolean().optional(),
});

export type PlaybackKind = 'Playing' | 'Playing/Progress' | 'Playing/Stopped';
export type PlaybackReportBody = z.infer<typeof reportBody>;
/** who reports: a signed-in session, or a cast receiver's report token (routes/cast.ts, resolved to the same identity) */
export interface PlaybackReporter {
  user: UserRow; jfUser: JfUser; profile?: ProfileRow; deviceId?: string; via?: HandoffVia;
  /** the device the gateway counts this session's streams under (streamclaim.ts streamDeviceOf); a stop ends those served records */
  streamDevice?: string;
}

/**
 * start / progress / stop of a play session: live record (stream limit), media server report, statistics hooks.
 * Shared by /api/playback/* (session) and /api/cast/report (cast receiver, routes/cast.ts); same rules for both.
 */
/** the server's HEVC state as the coarse answer of /api/playback/abilities */
export const abilityOf = (st: HevcState): 'ready' | 'off' | 'unproven' | 'unhealthy' =>
  st === 'ready' ? 'ready' : st === 'unproven' ? 'unproven' : st === 'failed' || st === 'slow' || st === 'runtime_failed' ? 'unhealthy' : 'off';

/** an episode's season and episode number (Home Assistant attributes); nothing for other items or when the server does not know them */
const episodeOf = (item: ItemDto): { season?: number; episode?: number } => item.type !== 'Episode' ? {} : {
  ...(Number.isInteger(item.parentIndexNumber) ? { season: item.parentIndexNumber } : {}),
  ...(Number.isInteger(item.indexNumber) ? { episode: item.indexNumber } : {}),
};

/**
 * `opts.elapsedMs`: the watch time this report closes, when the caller knows it better than the live record's last update (continuous
 * AirPlay: the server is the only reporter and the token refresh moves `updatedAt` every 20 s). Absent = since the last update, at most 30 s.
 */
export async function playbackReport(ctx: Ctx, kind: PlaybackKind, b: PlaybackReportBody, who: PlaybackReporter, opts: { elapsedMs?: number } = {}): Promise<{ ok: true } | { error: 'max_streams'; max: number }> {
  const user = who.user;
  const ticks = Math.floor(b.positionTicks);
  let live = await getLive(ctx, user.id, b.playSessionId);
  // the play session id is the client's: a live record of another device or title under it is another stream (review B). A start
  // under that id is refused, a progress or stop report is forwarded but touches nothing of it.
  if (live && ((live.deviceId && who.deviceId && live.deviceId !== who.deviceId) || live.itemId.toLowerCase() !== b.itemId.toLowerCase())) {
    if (kind === 'Playing') return { error: 'max_streams', max: (await effectiveLimits(ctx, user))!.maxStreams };
    await ctx.jf.report(who.jfUser, {
      event: kind === 'Playing/Stopped' ? 'stop' : 'progress',
      itemId: b.itemId, mediaSourceId: b.mediaSourceId, playSessionId: b.playSessionId, positionTicks: ticks, paused: b.isPaused,
      audioIndex: b.audioIndex, subtitleIndex: b.subtitleIndex, playMethod: b.playMethod,
    });
    return { ok: true };
  }
  const wasLive = live !== null;
  let elapsed = true;
  /** a progress report beyond the limit: forwarded (the position is kept), but no live record is rebuilt that the gateway would serve */
  let untracked = false;
  /** this report wrote the live record that takes the slot: given back when the media server report fails (review round 2, a) */
  let reserved = false;
  if (!live) {
    // Start takes a stream slot; so does a progress report that would rebuild an expired live record (security audit G1: a record
    // the client builds by reports alone must not open a stream beyond the limit). Not counted: the caller's own play session and its
    // own stream (same device and item: a quality switch, a resume). Progress / Stopped after TTL expiry are always forwarded, so a
    // sleeping tab does not lose its position.
    const item = await ctx.jf.item(who.jfUser, b.itemId); // access check: the user must be able to see the item
    elapsed = false;
    const fresh: Live = {
      userId: user.id, userName: user.name, profileName: who.profile?.is_owner ? undefined : who.profile?.name, kids: Boolean(who.profile?.kids) || undefined, itemId: b.itemId, title: item.name, seriesName: item.seriesName, seriesId: item.seriesId, type: item.type ?? 'Unknown', ...episodeOf(item),
      positionTicks: ticks, runtimeTicks: item.runtimeTicks, isPaused: false, playSessionId: b.playSessionId, updatedAt: Date.now(), source: 'portal', deviceId: who.deviceId,
      ...(b.probe ? { probe: true as const } : {}),
    };
    live = fresh;
    if (kind !== 'Playing/Stopped') {
      // only the count and the write that takes the slot are queued with the gateway's claims (streamclaim.ts), never a media server
      // call: a start and a claim never both take the last slot, and no claim waits for the media server
      const r = await streamSerial(user.id, async () => {
        if (await getLive(ctx, user.id, b.playSessionId)) return 'ok' as const; // a parallel report of the same play session took it
        const role = (await effectiveLimits(ctx, user))!;
        const over = (await countStreams(ctx, user.id, { ps: [b.playSessionId], deviceId: who.deviceId, itemId: b.itemId })) >= role.maxStreams;
        if (over) return kind === 'Playing' ? { error: 'max_streams' as const, max: role.maxStreams } : 'untracked' as const;
        await setLive(ctx, fresh);
        return 'reserved' as const;
      });
      if (typeof r === 'object') return r;
      untracked = r === 'untracked';
      reserved = r === 'reserved';
    }
  } else if (live.type === undefined && live.itemId === b.itemId) {
    // a live record the cast token's touch made before the first report (cast.ts touch: item id and title only): the item's facts
    // once (hand-off series and runtime). The token's creation already checked access, so a failed lookup keeps the record as it is.
    const item = await ctx.jf.item(who.jfUser, b.itemId).catch(() => null);
    if (item) live = { ...live, title: live.title || item.name, seriesName: item.seriesName, seriesId: item.seriesId, type: item.type ?? 'Unknown', runtimeTicks: item.runtimeTicks, ...episodeOf(item) };
  }
  const prev = live.updatedAt;
  // every report states the reporting profile's kids flag and the cast hand-off: a record the cast token's touch wrote before the first
  // report (cast.ts) gets them here at the latest, before the report adds the device the Home Assistant publisher shows it on. Once
  // kids, the play session stays kids.
  const kids = Boolean(who.profile?.kids || live.kids);
  live = { ...live, ...(kids ? { kids: true } : {}), ...(who.via ? { via: who.via } : {}), positionTicks: ticks, isPaused: b.isPaused, updatedAt: Date.now(), ...(b.probe ? { probe: true as const } : {}) };
  if (kind === 'Playing' || (kind !== 'Playing/Stopped' && !live.playMethod)) {
    // Block 22: play method (client) + the reason the server gave at /info time, device and server identity for the admin view
    const raw = await ctx.kv.get(`pbinfo:${user.id}:${b.playSessionId}`).catch(() => null);
    let rec: { reason?: TranscodeReason | null; bitrate?: unknown; remote?: unknown } = {};
    try { rec = raw ? (JSON.parse(raw) as typeof rec) : {}; } catch { rec = {}; }
    const reason = rec.reason ?? undefined;
    const playMethod = methodOf(b.playMethod, reason);
    const load = typeof rec.bitrate === 'number' && rec.bitrate > 0 && typeof rec.remote === 'boolean' ? { bitrate: rec.bitrate, remote: rec.remote } : {};
    live = { ...live, playMethod, ...(playMethod === 'transcode' && reason ? { transcodeReason: reason } : {}), deviceId: who.deviceId, serverUserId: who.jfUser.jellyfin_user_id, ...load };
  }
  try {
    await ctx.jf.report(who.jfUser, {
      event: kind === 'Playing' ? 'start' : kind === 'Playing/Stopped' ? 'stop' : 'progress',
      itemId: b.itemId, mediaSourceId: b.mediaSourceId, playSessionId: b.playSessionId, positionTicks: ticks, paused: b.isPaused,
      audioIndex: b.audioIndex, subtitleIndex: b.subtitleIndex, playMethod: b.playMethod,
    });
  } catch (e) {
    if (reserved) await clearLive(ctx, user.id, b.playSessionId);
    throw e;
  }
  // device hand-off: what this device played for the profile, how far and when (best effort, never fails the report)
  if (who.profile && who.deviceId && !b.probe) {
    await noteHandoff(ctx, {
      userId: user.id, profileId: who.profile.id, deviceId: who.deviceId, itemId: b.itemId, seriesId: live.seriesId, positionTicks: ticks,
      runtimeTicks: live.runtimeTicks, via: who.via ?? null, start: kind === 'Playing',
    });
  }
  if (kind === 'Playing/Stopped') {
    await clearLive(ctx, user.id, b.playSessionId);
    await forgetServed(ctx, user.id, { ps: b.playSessionId, deviceId: who.deviceId ?? who.streamDevice, itemId: b.itemId, running: wasLive });
    // the cast drain mark (live.ts draining) only for a stream that was running, so once per run (review round 2 A): a stop report
    // for anything else, or a second one, opens no window in which a cast is served uncounted
    if (wasLive) await markStopped(ctx, user.id, b.playSessionId);
    // a stream stopped within its first 30 s: its grants go now (only the caller's own play session: /api/playback/info or cast wrote its record)
    if (await ctx.kv.get(`pbinfo:${user.id}:${b.playSessionId}`).catch(() => null)) await releaseGrants(ctx, b.playSessionId);
  }
  else if (!untracked) { if (kind === 'Playing') await clearStopped(ctx, user.id, b.playSessionId); await setLive(ctx, live); }
  await playbackHooks.run(ctx, { kind, user, live, elapsedMs: opts.elapsedMs ?? (elapsed ? Math.min(Date.now() - prev, 30_000) : 0) });
  return { ok: true };
}

/** Maps upstream errors to a clean 502/4xx without leaking details. */
const wrap = <T extends (...a: any[]) => Promise<any>>(fn: T): T => sharedWrap(fn, { zod: 'issues', passthrough: [404, 403] });

function shuffle<T>(a: T[]): T[] {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

const LANG_CAP = 5000;
const LANG_CHUNK = 80; // ids per Jellyfin call: keeps the request line well under 8 KB
const LANG_CACHE_TTL = 120;
const LANG_RATE_MAX = 30; // language-path queries per user and minute

export function mediaRoutes(app: FastifyInstance, ctx: Ctx) {
  const pre = { preHandler: requireUser(ctx) };
  const grown = { preHandler: requireGrownUp(ctx) }; // friends' activity (now playing): not on kids profiles

  /**
   * Language path of /api/library/items: candidate ids come from the item_langs index, details (and with them visibility and every
   * other filter) from Jellyfin with the viewer's token, then sorted/paginated here. The merged id order is cached briefly.
   */
  async function itemsByLanguage(req: any, q: z.infer<typeof listQuery>): Promise<{ items: ItemDto[]; total: number; capped?: true }> {
    const start = q.start ?? 0;
    const limit = Math.min(q.limit ?? 60, 200);
    const desc = q.desc === 'true';
    const { audio, subs, start: _s, limit: _l, ...rest } = q;
    const jfUser = req.jfUser!;
    const key = `langitems:${jfUser.jellyfin_user_id}:${createHash('sha256').update(JSON.stringify(Object.entries({ ...rest, audio, subs }).sort())).digest('hex')}`;
    const hit = await ctx.kv.get(key).catch(() => null);
    if (hit) {
      try {
        const parsed = JSON.parse(hit) as string[] | { ids: string[]; capped?: boolean };
        const ids = Array.isArray(parsed) ? parsed : parsed.ids;
        const capped = !Array.isArray(parsed) && parsed.capped === true;
        const page = ids.slice(start, start + limit);
        const got: ItemDto[] = [];
        for (let i = 0; i < page.length; i += LANG_CHUNK) got.push(...(await ctx.jf.items(jfUser, { ids: page.slice(i, i + LANG_CHUNK), types: q.types ?? 'Movie,Series', limit: LANG_CHUNK })).items);
        await ctx.kv.set(key, hit, LANG_CACHE_TTL).catch(() => undefined); // paging extends the lifetime so "Mehr laden" never reshuffles mid-scroll
        const byId = new Map(got.map((i) => [i.id, i]));
        return { items: page.map((id) => byId.get(id)).filter((x): x is ItemDto => Boolean(x)), total: ids.length, ...(capped ? { capped: true as const } : {}) };
      } catch (e) {
        if (e instanceof MediaError) throw e;
        // corrupt cache entry: recompute
      }
    }
    const wanted = (q.types ?? 'Movie,Series').split(',').filter((t) => t === 'Movie' || t === 'Series');
    let ids: string[] = [];
    let capped = false;
    if (wanted.length) {
      const where: string[] = ['type = any($1)'];
      const params: unknown[] = [wanted];
      if (audio) { params.push([audio]); where.push(`audio @> $${params.length}::text[]`); }
      if (subs) { params.push([subs]); where.push(`subs @> $${params.length}::text[]`); }
      ids = (await ctx.db.query<{ item_id: string }>(`select item_id from item_langs where ${where.join(' and ')} order by item_id limit ${LANG_CAP + 1}`, params)).rows.map((r) => r.item_id);
      if (ids.length > LANG_CAP) { capped = true; ids = ids.slice(0, LANG_CAP); }
    }
    const chunks: string[][] = [];
    for (let i = 0; i < ids.length; i += LANG_CHUNK) chunks.push(ids.slice(i, i + LANG_CHUNK));
    const parts: ItemDto[][] = new Array(chunks.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, chunks.length) }, async () => {
      while (next < chunks.length) {
        const n = next++;
        parts[n] = (await ctx.jf.items(jfUser, { ...rest, desc: false, ids: chunks[n], limit: LANG_CHUNK, start: 0, parentId: rest.parentId })).items;
      }
    }));
    const items = parts.flat();
    const date = (s?: string) => (s ? Date.parse(s) || 0 : 0);
    const sort = q.sort ?? 'SortName';
    const ts = (i: ItemDto) => (sort === 'DateCreated' ? date(i.dateCreated) || date(i.premiereDate) : date(i.premiereDate));
    if (sort === 'Random') shuffle(items);
    else {
      const cmp = sort === 'CommunityRating' ? (a: ItemDto, b: ItemDto) => (a.communityRating ?? 0) - (b.communityRating ?? 0)
        : sort === 'PremiereDate' || sort === 'DateCreated' ? (a: ItemDto, b: ItemDto) => ts(a) - ts(b)
        : (a: ItemDto, b: ItemDto) => a.name.localeCompare(b.name, 'de');
      items.sort((a, b) => (desc ? -1 : 1) * (cmp(a, b) || a.name.localeCompare(b.name, 'de')));
    }
    await ctx.kv.set(key, JSON.stringify({ ids: items.map((i) => i.id), capped }), LANG_CACHE_TTL).catch(() => undefined);
    return { items: items.slice(start, start + limit), total: items.length, ...(capped ? { capped: true as const } : {}) };
  }

  // Audio/subtitle languages present in the library (codes + counts only, no titles -> nothing visibility-dependent leaks).
  app.get('/api/library/languages', pre, async () => {
    const hit = await ctx.kv.get('langs:summary').catch(() => null);
    if (hit) return JSON.parse(hit) as { audio: Array<{ code: string; count: number }>; subs: Array<{ code: string; count: number }> };
    const top = async (col: 'audio' | 'subs') =>
      (await ctx.db.query<{ code: string; count: number }>(`select c as code, count(*)::int as count from item_langs, unnest(${col}) c group by c order by count desc, code limit 20`)).rows;
    const out = { audio: await top('audio'), subs: await top('subs') };
    await ctx.kv.set('langs:summary', JSON.stringify(out), 600).catch(() => undefined);
    return out;
  });

  app.get('/api/library/views', pre, wrap(async (req) => ({ items: await ctx.jf.views(req.jfUser!) })));

  app.get('/api/library/items', pre, wrap(async (req, reply) => {
    const q = listQuery.parse(req.query);
    if (q.audio || q.subs) {
      // the language path fans out to many Jellyfin calls: cap it per user (Fastify's per-route limit cannot be conditional)
      if ((await ctx.kv.incr(`ratelimit:langitems:${req.user!.id}`, 60).catch(() => 0)) > LANG_RATE_MAX) return reply.code(429).send({ error: 'rate_limited' });
      return itemsByLanguage(req, q);
    }
    const { audio: _a, subs: _b, ...plain } = q;
    return ctx.jf.items(req.jfUser!, { ...plain, desc: q.desc === 'true' });
  }));

  app.get('/api/library/genres', pre, wrap(async (req) => ({ genres: await ctx.jf.genres(req.jfUser!) })));

  // "Überrasch mich": one random title, optionally by type/genre, unwatched by default.
  app.get('/api/library/random', pre, wrap(async (req, reply) => {
    const q = z.object({
      type: z.enum(['Movie', 'Series']).default('Movie'),
      genre: z.string().max(300).optional(), // several genres separated by | (Jellyfin: any of)
      unplayed: z.enum(['true', 'false']).default('true'),
    }).parse(req.query);
    const r = await ctx.jf.items(req.jfUser!, { types: q.type, genre: q.genre, sort: 'Random', limit: 1, filter: q.unplayed === 'true' ? 'unplayed' : undefined });
    return r.items[0] ? { item: r.items[0] } : reply.code(404).send({ error: 'nothing_found' });
  }));

  // device hand-off: what this profile last played on another device (selection and answer: handoff.ts)
  app.get('/api/handoff', { ...pre, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, wrap(async (req, reply) => {
    // a recording (`rec:<uuid>`, Live TV Phase 3) is offered like a title; handoff.ts checks that the profile still sees it
    const q = z.object({ item: z.union([itemId, z.string().regex(REC_ITEM_RE)]).optional() }).parse(req.query);
    const deviceId = req.session!.deviceId;
    reply.header('Cache-Control', 'no-store');
    if (!deviceId) return { handoff: null };
    return { handoff: await selectHandoff(ctx, { userId: req.user!.id, profileId: req.profile!.id, deviceId, jfUser: req.jfUser!, role: req.user!.role, kids: Boolean(req.profile!.kids) }, q.item) };
  }));

  app.get('/api/library/resume', pre, wrap(async (req) => ({ items: await resumeItems(ctx, req.jfUser!, req.profile!.id) })));
  // "Remove from Weiterschauen": hides the item for this profile until it is played again (progress itself stays).
  app.delete('/api/library/resume/:id', pre, wrap(async (req) => {
    const id = itemId.parse((req.params as any).id);
    // tidyResume keeps one entry per series, so an episode is hidden by its series id
    const it = await ctx.jf.item(req.jfUser!, id).catch(() => null);
    await ctx.db.query(
      'insert into resume_hidden(profile_id,item_id) values ($1,$2) on conflict (profile_id,item_id) do update set hidden_at=now()',
      [req.profile!.id, it?.seriesId ?? id],
    );
    await bumpHome(ctx, req.profile!.id);
    return { ok: true };
  }));

  // Viewing history (Jellyfin played items + in-progress), removal marks unplayed.
  app.get('/api/history', pre, wrap(async (req) => {
    const q = z.object({ start: z.coerce.number().int().min(0).optional(), limit: z.coerce.number().int().min(1).max(200).optional() }).parse(req.query);
    return { items: await ctx.jf.history(req.jfUser!, q) };
  }));
  app.delete('/api/history/:id', pre, wrap(async (req) => {
    const id = itemId.parse((req.params as any).id);
    const { scope } = z.object({ scope: z.enum(['item', 'series']).default('item') }).parse(req.query);
    let target = id;
    if (scope === 'series') {
      const it = await ctx.jf.item(req.jfUser!, id);
      if (it.seriesId) target = it.seriesId;
    }
    await ctx.jf.setPlayed(req.jfUser!, target, false); // Jellyfin cascades unplayed to a series' episodes
    await ctx.db.query('delete from resume_hidden where profile_id=$1 and item_id in ($2,$3)', [req.profile!.id, id, target]);
    await bumpHome(ctx, req.profile!.id);
    return { ok: true };
  }));
  // ?seriesId= asks Jellyfin for that series' next episode directly (the global list is capped at 20, so a client-side filter can miss it)
  app.get('/api/library/nextup', pre, wrap(async (req) => {
    const { seriesId } = z.object({ seriesId: itemId.optional() }).parse(req.query);
    return { items: await nextUpItems(ctx, req.jfUser!, req.profile!.id, seriesId) };
  }));

  app.get('/api/items/:id', pre, wrap(async (req) => {
    const id = itemId.parse((req.params as any).id);
    const item = await ctx.jf.item(req.jfUser!, id);
    const inWatchlist = (await ctx.db.query('select 1 from watchlist where profile_id=$1 and item_id=$2', [req.profile!.id, id])).rowCount! > 0;
    const th = await ctx.db.query<{ value: number }>('select value from thumbs where profile_id=$1 and item_id=$2', [req.profile!.id, id]);
    const lr = (await ctx.db.query<{ audio: string[]; subs: string[] }>('select audio, subs from item_langs where item_id=$1', [item.type === 'Episode' && item.seriesId ? item.seriesId : id])).rows[0];
    return { item, inWatchlist, thumb: th.rows[0]?.value ?? 0, ...(lr ? { langs: { audio: lr.audio, subs: lr.subs } } : {}) };
  }));
  // Subtitles served by FriendFlix (capabilities.subtitleExtract: PlaybackDto subtitle URLs point here); works for every server.
  app.get('/api/items/:id/subtitle/:ms/:index/stream.vtt', pre, sharedWrap(async (req, reply) => {
    const p = z.object({ id: itemId, ms: z.string().regex(/^[\w-]{1,64}$/), index: z.coerce.number().int().min(0).max(999) }).parse(req.params);
    await ctx.jf.item(req.jfUser!, p.id); // 404/403 for items the profile cannot see
    const res = await ctx.jf.subtitleStream(req.jfUser!, p.id, p.ms, p.index, 'vtt');
    if (!res.ok) return reply.code(404).send({ error: 'not_found' });
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > 10 * 1024 * 1024) return reply.code(502).send({ error: 'jellyfin', reason: 'too_large' });
    return reply.header('content-type', 'text/vtt; charset=utf-8').header('cache-control', 'private, no-store').send(body);
  }, { zod: 'plain', notFound: [400, 403, 404] }));

  app.get('/api/items/:id/segments', pre, wrap(async (req) => ({ segments: await ctx.jf.segments(req.jfUser!, itemId.parse((req.params as any).id)) })));
  app.get('/api/items/:id/similar', pre, wrap(async (req) => ({ items: await ctx.jf.similar(req.jfUser!, itemId.parse((req.params as any).id)) })));
  app.get('/api/library/because', pre, wrap(async (req) => libraryBecause(ctx, req.jfUser!, req.profile!.id)));
  app.get('/api/items/:id/seasons', pre, wrap(async (req) => ({ items: await ctx.jf.seasons(req.jfUser!, itemId.parse((req.params as any).id)) })));
  app.get('/api/items/:id/episodes', pre, wrap(async (req) => {
    const seasonId = z.object({ seasonId: itemId.optional() }).parse(req.query).seasonId;
    return { items: await ctx.jf.episodes(req.jfUser!, itemId.parse((req.params as any).id), seasonId) };
  }));

  for (const [path, fn] of [
    ['favorite', 'setFavorite'],
    ['played', 'setPlayed'],
  ] as const) {
    app.post(`/api/items/:id/${path}`, pre, wrap(async (req) => { await ctx.jf[fn](req.jfUser!, itemId.parse((req.params as any).id), true); return { ok: true }; }));
    app.delete(`/api/items/:id/${path}`, pre, wrap(async (req) => { await ctx.jf[fn](req.jfUser!, itemId.parse((req.params as any).id), false); return { ok: true }; }));
  }

  // Watchlist lives in Postgres (Jellyfin has no equivalent).
  app.get('/api/watchlist', pre, wrap(async (req) => {
    const r = await ctx.db.query<{ item_id: string }>('select item_id from watchlist where profile_id=$1 order by added_at desc limit 200', [req.profile!.id]);
    if (!r.rows.length) return { items: [] };
    return { items: (await ctx.jf.items(req.jfUser!, { ids: r.rows.map((x) => x.item_id), types: 'Movie,Series,Episode', limit: 200 })).items };
  }));
  // Lightweight id list so cards can show the "Merkliste" state without loading every item.
  app.get('/api/watchlist/ids', pre, async (req) => ({
    ids: (await ctx.db.query<{ item_id: string }>('select item_id from watchlist where profile_id=$1', [req.profile!.id])).rows.map((r) => r.item_id),
  }));
  app.post('/api/items/:id/watchlist', pre, wrap(async (req) => {
    const id = itemId.parse((req.params as any).id);
    await ctx.db.query('insert into watchlist(profile_id,user_id,item_id) values ($1,$2,$3) on conflict do nothing', [req.profile!.id, req.user!.id, id]);
    await ctx.db.query('delete from dropped where profile_id=$1 and item_id=$2', [req.profile!.id, id]); // planning a title again ends "abgebrochen"
    return { ok: true };
  }));
  app.delete('/api/items/:id/watchlist', pre, wrap(async (req) => {
    await ctx.db.query('delete from watchlist where profile_id=$1 and item_id=$2', [req.profile!.id, itemId.parse((req.params as any).id)]);
    return { ok: true };
  }));

  // ---- Playback ----
  /** coarse on purpose (Diagnose "Picture and sound"): no speed, no times, no settings, only the four states and the surround switch */
  app.get('/api/playback/abilities', { ...pre, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, wrap(async () => {
    const st = await hevcStatus(ctx).then((x) => x.state, (): HevcState => 'off');
    return { hevc: abilityOf(st), surround: ctx.jf.kind === 'jellyfin' && ctx.cfg.SURROUND_AUDIO !== 'false' };
  }));
  app.post('/api/playback/info', pre, wrap(async (req, reply) => {
    const b = z.object({
      itemId, startTicks: z.number().int().min(0).optional(), audioIndex: z.number().int().min(0).optional(), maxBitrate: z.number().int().min(300_000).max(200_000_000).optional(),
      /** preferred audio language (saved pref / detail-page pick): applied in this same request, so the player needs no second round trip */
      audioLang: z.string().max(16).optional(),
      /** why the viewer lowered maxBitrate (menu pick or auto-ABR); only used when that choice is the binding cap */
      reasonHint: z.enum(['network', 'manual']).optional(),
      /** Android app: what the device can direct-play (parseClientCaps; anything invalid is ignored, never an error) */
      caps: z.unknown().optional(),
      /** the player's one automatic fallback: which feature failed, and the play session it replaces (accepted here, used by later steps) */
      fellBack: z.enum(['hevc', 'surround', 'both']).optional(),
      prevPs: psId.optional(),
      /** maxBitrate is the player's 720p start on a device without a bandwidth estimate (a guess, not a pick or a measured line) */
      startRung: z.literal(true).optional(),
      /** asked by a hover / focus prefetch of the web (prefetch.ts), not by a player */
      prefetch: z.literal(true).optional(),
    }).parse(req.body);
    const clientCaps = parseClientCaps(b.caps);
    const role = (await effectiveLimits(ctx, req.user!))!;
    // running streams: reported, served by the gateway (security audit G1) and unfetched live tokens; the same item on this device is
    // the same stream (the player asks again for a quality or audio switch, or a resume)
    if ((await countStreams(ctx, req.user!.id, { deviceId: req.session?.deviceId, itemId: b.itemId })) >= role.maxStreams) return reply.code(429).send({ error: 'max_streams', max: role.maxStreams });
    // outside the home networks the role's remote cap applies on top; the viewer may lower the quality, never raise it above the limit
    const remote = !isHomeRequest(req, ctx.cfg.HOME_NETWORKS);
    const ceiling = remote ? remoteBitrateCap(role) : role.maxBitrate; // the quality menu's upper bound (the client's own pick is not a ceiling)
    // the server's upload is busy: a NEW remote stream starts lower (running streams keep theirs); off while UPLOAD_MBPS is unset
    const upload = remote && ctx.cfg.UPLOAD_MBPS
      ? uploadCap({ uploadMbps: ctx.cfg.UPLOAD_MBPS, remote, ceiling, deviceId: req.session?.deviceId, others: await listLive(ctx) })
      : { cap: ceiling, limited: false };
    const cap = Math.min(upload.cap, b.maxBitrate ?? role.maxBitrate);
    const capReason: CapReason = b.maxBitrate !== undefined && b.maxBitrate < upload.cap ? (b.reasonHint ?? 'network') : upload.limited ? 'uploadCap' : remote && ceiling < role.maxBitrate ? 'remoteCap' : 'roleCap';
    // PlaybackInfo and the resume-position/trickplay lookup run in parallel (one Jellyfin /Items call instead of two sequential ones)
    // HEVC conversions: a gate only while HEVC_STREAMS > 0 (probe, limit from the server's session list, failure pause: hevcenc.ts);
    // every conversion also needs a slot of the shared budget (convbudget.ts, spec §5.5): one gate for both, one session-list read
    // `swap`: only a hover / focus prefetch (prefetch.ts) replaces the device's earlier unused prefetch grant; a player's request (and the
    // next episode prepared during the countdown) writes a grant no later request of the device can replace
    const gate = filmGate(ctx, { userId: req.user!.id, deviceId: req.session?.deviceId, swap: b.prefetch === true });
    // the player left a HEVC conversion for H.264: counts against the server's HEVC state when that stream really was one
    if ((b.fellBack === 'hevc' || b.fellBack === 'both') && b.prevPs && req.session?.deviceId) {
      let prev: { video?: unknown } | null;
      try { prev = JSON.parse((await ctx.kv.get(`pbinfo:${req.user!.id}:${b.prevPs}`).catch(() => null)) ?? 'null'); } catch { prev = null; }
      if (prev?.video === 'hevc') await noteHevcFailure(ctx, req.session.deviceId);
    }
    const opts = { ...(clientCaps ? { clientCaps } : {}), remote, surround: ctx.cfg.SURROUND_AUDIO !== 'false', ...(ctx.cfg.HEVC_STREAMS > 0 ? { hevcGate: gate.hevc } : {}), maxBitrate: cap, capReason, maxHeight: role.maxHeight, startTicks: b.startTicks, audioIndex: b.audioIndex, audioLang: b.audioLang, noDirect: Boolean(role.maxHeight) || (!role.download && ctx.cfg.DIRECT_PLAY_REQUIRES_DOWNLOAD === 'true') };
    // anything that throws between the HEVC closure (it may have admitted already) and the bind gives both grants back at once, instead
    // of leaving them to count for 30 s (the 503 and 502 answers below release them themselves)
    let info: PlaybackDto;
    let label: string | undefined;
    let meta: Awaited<ReturnType<typeof ctx.jf.playMeta>>;
    try {
      [info, meta] = await Promise.all([ctx.jf.playbackInfo(req.jfUser!, b.itemId, opts), ctx.jf.playMeta(req.jfUser!, b.itemId)]);
      // optional server step before the player loads the master playlist (decision call, audio/subtitle selection); Jellyfin has none
      if (ctx.jf.preparePlayback) info = await ctx.jf.preparePlayback(req.jfUser!, info, opts);
      // the budget's label: the title from the resume lookup (a series by its series name); none when that lookup failed
      label = meta?.seriesName || meta?.name;
      // spec §5.5: a conversion the budget does not admit (full, or the session list did not answer in time) is asked for again as a copy at
      // the ceiling (the role / remote / upload cap stays). A copy (or direct play) is answered with the reason `serverBusy`; a title that
      // still needs a conversion gets 503. No stream was fetched yet, so nothing has to be stopped.
      // Owner ruling 2026-11-12: the copy carries the source's own bitrate, so it is offered only when the viewer's own cap (pick or line:
      // data saver, a lower quality, ABR on a slow line) is at or above the source; a request below the source gets 503 (copyFitsCap).
      // The 720p start of a device without a bandwidth estimate (`startRung`) is a guess, not the viewer's pick or line: for it the copy
      // up to the ceiling stays, as for a request at the source.
      // At the ceiling already (the viewer picked nothing lower), the copy request would plan the same answer: the copy decision and direct
      // play depend on the bitrate, box, caps and source, all unchanged, and `noConvert` only takes away an HEVC encode (a conversion
      // either way). So both 503s come without a second round trip.
      if (!(await gate.admit(info, label))) {
        let fb: PlaybackDto | null = null;
        if (cap < upload.cap && copyFitsCap(info, b.startRung && b.reasonHint !== 'manual' ? upload.cap : cap)) {
          const fallback = { ...opts, noConvert: true, maxBitrate: upload.cap, capReason: 'serverBusy' as const };
          fb = await ctx.jf.playbackInfo(req.jfUser!, b.itemId, fallback);
          if (ctx.jf.preparePlayback) fb = await ctx.jf.preparePlayback(req.jfUser!, fb, fallback);
        }
        if (!fb || convertsOf(fb)) {
          await gate.bind(null);
          return reply.code(503).send({ error: 'server_busy' });
        }
        info = { ...fb, transcodeReason: 'serverBusy' };
      }
      info.roleMaxBitrate = ceiling;
      let resume = b.startTicks ?? meta?.positionTicks;
      if (resume === undefined) {
        // The /Items lookup failed or came back empty: a silent 0 would let the first progress report overwrite the saved
        // Jellyfin position, so ask the single-item endpoint instead and make the player retry (502) when that fails too.
        resume = await ctx.jf.item(req.jfUser!, b.itemId).then((i) => i.positionTicks, () => undefined);
        if (resume === undefined) {
          await gate.bind(null);
          return reply.code(502).send({ error: 'jellyfin', reason: 'resume_unknown' });
        }
      }
      info.resumeTicks = resume;
      await gate.bind(info, label); // the grants live on only for a stream that converts
    } catch (e) {
      await gate.bind(null);
      throw e;
    }
    info.trickplay = meta?.trickplay(info.mediaSourceId);
    // Block 22: remember the server's transcode reason for this play session; the stream is counted on "Playing" only
    // (the web prefetches info, Block 20), so a prefetch alone never counts
    // (plus the granted cap and remote flag: the upload-aware cap counts live remote streams with them; `conv`: this answer really
    // converts (ruling 6), so the budget counts it while the server lists only another device's play session of the same profile)
    await ctx.kv.set(`pbinfo:${req.user!.id}:${info.playSessionId}`, JSON.stringify({ reason: info.transcodeReason ?? null, bitrate: info.maxBitrate, remote, ...(info.delivery ? { video: info.delivery.video, audio: info.delivery.audio } : {}), ...(convertsOf(info) ? { conv: true } : {}) }), 6 * 3600).catch(() => undefined);
    delete info.sourceBitrate; // server-side only (the fallback decision above)
    return info;
  }));

  const report = (kind: PlaybackKind) =>
    wrap(async (req: any, reply: any) => {
      const b = reportBody.parse(req.body);
      const r = await playbackReport(ctx, kind, b, { user: req.user!, jfUser: req.jfUser!, profile: req.profile, deviceId: req.session?.deviceId, via: b.via, ...(req.sid ? { streamDevice: streamDeviceOf(req.session?.deviceId, req.sid) } : {}) });
      return 'error' in r ? reply.code(429).send(r) : r;
    });
  // the next episode's transcode the web player warmed during the autoplay countdown (web/src/lib/player/prefetch.ts) and nobody took:
  // stopped on the media server; also an unused prefetch answer that converts (replaced, expired, page hidden), which only gives its
  // budget grants back. Only the caller's own play session; a session that started playing is never stopped here.
  app.post('/api/playback/warm/stop', pre, wrap(async (req) => {
    const b = z.object({ playSessionId: psId }).parse(req.body);
    // ownership: /api/playback/info wrote this record for the caller's own play session (Jellyfin kills by play session id alone)
    if (!(await ctx.kv.get(`pbinfo:${req.user!.id}:${b.playSessionId}`).catch(() => null))) return { ok: true, stopped: false };
    if (await getLive(ctx, req.user!.id, b.playSessionId)) return { ok: true, stopped: false };
    await ctx.jf.stopEncoding(req.jfUser!, b.playSessionId);
    await releaseGrants(ctx, b.playSessionId); // the stopped warm-up holds no conversion slot for the rest of its grant
    return { ok: true, stopped: true };
  }));
  app.post('/api/playback/start', pre, report('Playing'));
  app.post('/api/playback/progress', pre, report('Playing/Progress'));
  app.post('/api/playback/stop', pre, report('Playing/Stopped'));

  // Own sessions plus those of accounts that opted in via "Verlauf teilen"; only titles the viewer may see. Admins use the admin endpoints.
  app.get('/api/nowplaying', grown, async (req) => {
    const me = req.user!.id;
    const live = await listLive(ctx);
    const others = [...new Set(live.filter((l) => l.userId !== me).map((l) => l.userId))];
    const sharing = new Set(others.length
      ? (await ctx.db.query<{ id: string }>(
          `select u.id from users u join user_prefs p on p.user_id = u.id
            where u.id = any($1::uuid[]) and not u.disabled and p.data->>'shareHistory' = 'true'`, [others])).rows.map((r) => r.id)
      : []);
    const shown = live.filter((l) => l.userId === me || sharing.has(l.userId));
    if (!shown.length) return { items: [] };
    const norm = (id: string) => id.replace(/-/g, '').toLowerCase(); // the Jellyfin webhook may send dashed ids
    const visible = new Set((await itemsByIds(ctx, req.jfUser!, [...new Set(shown.map((l) => norm(l.itemId)))])).map((i) => norm(i.id)));
    return {
      items: shown.filter((l) => visible.has(norm(l.itemId))).map((l) => ({
        user: l.userName, itemId: l.itemId, title: l.title, seriesName: l.seriesName,
        positionTicks: l.positionTicks, runtimeTicks: l.runtimeTicks, isPaused: l.isPaused,
      })),
    };
  });
}

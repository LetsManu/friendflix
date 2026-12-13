// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit.js';
import { Where, likePattern, orderBy, pageQuery } from '../adminlist.js';
import type { Ctx } from '../ctx.js';
import { revokeSessions } from '../devices.js';
import { loginUi } from '../akflow.js';
import { akActions } from '../authentik.js';
import { dropPartyDenied } from '../partySockets.js';
import { adminOverview, revokeLicense } from '../downloads.js';
import { checkState, startPlaybackCheck } from '../healthcheck.js';
import { ERROR_SOURCES, listErrors } from '../errorlog.js';
import { freshSnapshot } from '../health.js';
import { claimHevcProbe, hevcBusyReason, hevcProbeRunning, hevcProbeWanted, hevcStatus, probeHevcEncoder } from '../hevcenc.js';
import { activeStreams } from '../playstats.js';
import { clipPath, libraryItems, previews, serviceUser } from '../previews.js';
import { stat } from 'node:fs/promises';
import { RoleInUse, createRole, createRoleFromTemplate, deleteRole, orderRoles, roleExists, roleLabelArgs } from '../rolecat.js';
import { ROLE_PRESET_KEYS } from '../roleTemplates.js';
import { invalidateRoles } from '../roles.js';
import { rolePatch, roleLabelInput, rolesOverview, writeRole } from '../roleWrite.js';
import { cleanDeviceName } from '../deviceName.js';
import { requireGrownUp } from '../kids.js';
import { recoIndexState } from '../reco/indexJob.js';
import { recoStats } from '../reco/engine.js';
import { requireAdmin, requireOwner } from '../session.js';
import { portainerMode, redeployViaPortainer, updateInfo } from '../updates.js';
import { updaterView } from '../updater.js';
import { MAX_FEATURED } from '../lists.js';
import { livetvInstalled } from '../livetv/detect.js';
import { stopLiveSession } from '../livetv/tokens.js';
import { accountSerial, getUserById } from '../users.js';
import { FALLBACK_LANGUAGE, LANGUAGES, instanceLanguage, isLanguage, roleLabel, setInstanceLanguage } from '../i18n.js';

const uuid = z.guid();

export function adminRoutes(app: FastifyInstance, ctx: Ctx) {
  const admin = { preHandler: requireAdmin(ctx) };

  app.get('/api/admin/status', admin, async () => {
    const { listLive } = await import('../live.js');
    const { parties } = await import('./party.js');
    const n = async (sql: string) => Number((await ctx.db.query<{ n: string }>(sql)).rows[0]?.n ?? 0);
    return {
      users: await n('select count(*) n from users where not disabled'),
      pendingDevices: await n('select count(*) n from devices where not approved'),
      openInvites: await n('select count(*) n from invites where uses < max_uses and expires_at > now()'),
      pendingPolls: await n("select count(*) n from polls where status='needs_approval'"),
      activeStreams: (await listLive(ctx)).length,
      partyRooms: parties.rooms.size,
      jellyfin: await ctx.jf.admin.ping(),
    };
  });

  // Block 22: aggregated error log (server 5xx + job failures from Redis, client + playback reports from process memory)
  const errorsQuery = z.object({ source: z.enum(ERROR_SOURCES).optional(), hours: z.coerce.number().int().min(1).max(168).default(24) });
  app.get('/api/admin/errors', admin, async (req) => {
    const q = errorsQuery.parse(req.query);
    return listErrors(ctx, { source: q.source, since: new Date(Date.now() - q.hours * 3600_000) });
  });

  // one cheap call for the admin shell (pending badges) and the overview: counts only, every source optional
  /** R4: CTR and play rate per recommendation engine, from the Prometheus counters of this process (admin card on the dashboard). */
  app.get('/api/admin/reco', admin, async () => recoStats(ctx.cfg, { locked: ctx.settings.sources().RECO_ENGINE === 'env' }));

  app.get('/api/admin/summary', admin, async () => {
    const { listLive } = await import('../live.js');
    const { parties } = await import('./party.js');
    const one = async <T>(sql: string): Promise<T> => (await ctx.db.query(sql)).rows[0] as T;
    const [users, approvals, devices, invites, polls, previews, downloads, check, seerr, jellyfin, live, livetvFailed] = await Promise.all([
      one<{ total: string; locked: string; expiring: string }>("select count(*) total, count(*) filter (where disabled) locked, count(*) filter (where access_until between now() and now() + interval '7 days') expiring from users"),
      one<{ n: string }>('select count(*) n from approval_requests where rejected_at is null'),
      one<{ n: string }>('select count(*) n from devices where not approved'),
      one<{ n: string }>('select count(*) n from invites where uses < max_uses and expires_at > now()'),
      one<{ n: string }>("select count(*) n from polls where status='needs_approval'"),
      one<{ failed: string; ok: string; bytes: string }>("select count(*) filter (where status='failed') failed, count(*) filter (where status='ok') ok, coalesce(sum(bytes) filter (where status='ok'),0)::text bytes from preview_clips"),
      one<{ bytes: string }>("select coalesce(sum(bytes),0)::text bytes from download_jobs where status='ready'"),
      ctx.db.query<{ finished_at: Date; results: Array<{ ok: boolean }> }>('select finished_at, results from playback_checks order by id desc limit 1').then((r) => r.rows[0] ?? null),
      ctx.seerr ? ctx.seerr.requestCount().catch(() => null) : null, // Seerr down or not set up: the UI shows "not reachable"
      // Block 22: a fresh health snapshot already knows whether the media server answers (saves a ping per shell load)
      freshSnapshot(ctx).then((snap) => {
        const media = snap?.services.find((x) => x.id === 'media');
        return media ? media.level === 'ok' || media.level === 'warn' : ctx.jf.admin.ping();
      }).catch(() => false),
      listLive(ctx).then((l) => l.length).catch(() => 0),
      // enabled provider lists whose last refresh failed (the own-feeds source has no list and never fails)
      one<{ n: string }>("select count(*) n from livetv_sources where kind = 'm3u' and enabled and last_error is not null"),
    ]);
    const total = Number(users.total), locked = Number(users.locked);
    return {
      users: { total, active: total - locked, locked, expiring: Number(users.expiring) },
      pending: {
        requests: seerr ? seerr.pending : null,
        devices: Number(devices.n),
        polls: Number(polls.n),
        invites: Number(invites.n),
        approvals: Number(approvals.n),
        previewsFailed: Number(previews.failed),
      },
      requests: seerr ? { pending: seerr.pending, approved: seerr.approved, processing: seerr.processing, available: seerr.available, declined: seerr.declined, total: seerr.total } : null,
      storage: {
        downloadsEnabled: ctx.cfg.DOWNLOADS_ENABLED === 'true',
        downloadsBytes: Number(downloads.bytes),
        downloadsMaxBytes: Math.round(ctx.cfg.DOWNLOAD_CACHE_MAX_GB * 1024 ** 3),
        previewBytes: Number(previews.bytes),
        previewClips: Number(previews.ok),
      },
      playbackCheck: check ? { finishedAt: check.finished_at.toISOString(), total: check.results.length, failed: check.results.filter((x) => !x.ok).length } : null,
      services: { jellyfin: Boolean(jellyfin), seerr: seerr !== null },
      live: { streams: live, partyRooms: parties.rooms.size },
      // the optional Live-TV module: detected (last check), the entry hidden by the admin, enabled provider lists whose last refresh failed
      livetv: { installed: livetvInstalled(ctx), offerHidden: ctx.cfg.LIVETV_OFFER_HIDDEN === 'true', failedSources: Number(livetvFailed.n) },
      // the people list's "without 2FA" filter needs the provider's API (adminUsers.ts ignores it otherwise)
      mfaFilter: akActions(ctx).recovery,
      // R1: size and age of the recommendation item index (counts and a timestamp only)
      recoIndex: await recoIndexState(ctx).then((x) => ({ supported: x.supported, running: x.running, items: x.items, updatedAt: x.updatedAt }), () => null),
    };
  });

  app.post('/api/admin/previews/regenerate', admin, async (req) => {
    const { itemId } = z.object({ itemId: z.string().regex(/^[0-9a-f]{32}$/) }).parse(req.body);
    await previews(ctx).regenerate(itemId);
    await audit(ctx, req.user!.id, 'preview.regenerate', itemId);
    return { ok: true };
  });

  app.post('/api/admin/previews/regenerate-failed', admin, async () => ({ ok: true, count: await previews(ctx).regenerateFailed() }));

  // The library listing is a crawl through Jellyfin: short memo so paging/filtering/polling do not repeat it.
  const libMemo = { at: 0, rows: [] as Array<{ id: string; name: string; type: string }> };
  const library = async () => {
    if (Date.now() - libMemo.at > 15_000) {
      const user = await serviceUser(ctx);
      libMemo.rows = user ? await libraryItems(ctx, user) : [];
      libMemo.at = Date.now();
    }
    return libMemo.rows;
  };
  const PREVIEW_ORDER = { failed: 0, preparing: 1, missing: 2, ok: 3 } as const;
  // Without params: every title (legacy). ?status=failed|preparing|missing|ok &q= &sort=name|status|size &dir= &limit= &offset= pages the list server-side
  // (response adds `total` = matching rows); ?ids=a,b,c answers only those titles (the page polls rows that are being prepared).
  app.get('/api/admin/previews', admin, async (req) => {
    const p = z.object({
      status: z.enum(['failed', 'preparing', 'missing', 'ok']).optional(),
      q: z.string().trim().max(100).optional(),
      sort: z.enum(['name', 'status', 'size']).optional(),
      dir: z.enum(['asc', 'desc']).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
      offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
      ids: z.string().max(4000).optional(),
    }).parse(req.query);
    const lib = await library();
    const clips = new Map((await ctx.db.query<{ item_id: string; status: string; bytes: number | null; error: string | null; audio_lang: string | null; created_at: Date }>('select * from preview_clips')).rows.map((r) => [r.item_id, r]));
    const queued = new Set(previews(ctx).queued());
    const rows = await Promise.all(lib.map(async (i) => {
      const c = clips.get(i.id);
      let status: 'ok' | 'failed' | 'missing' | 'preparing' = 'missing';
      if (queued.has(i.id)) status = 'preparing';
      else if (c?.status === 'failed') status = 'failed';
      else if (c?.status === 'ok' && (await stat(clipPath(ctx, i.id)).then((s) => s.isFile(), () => false))) status = 'ok';
      return { itemId: i.id, name: i.name, type: i.type, status, bytes: status === 'ok' ? c?.bytes ?? null : null, audioLang: status === 'ok' ? c?.audio_lang ?? null : null, error: status === 'failed' ? c?.error ?? null : null, createdAt: c?.created_at ?? null };
    }));
    const count = (s: string) => rows.filter((r) => r.status === s).length;
    const summary = { total: rows.length, ok: count('ok'), failed: count('failed'), missing: count('missing'), preparing: count('preparing'), totalBytes: rows.reduce((a, r) => a + (r.bytes ?? 0), 0) };
    const paged = p.limit !== undefined || p.ids !== undefined || p.status !== undefined || p.q !== undefined || p.sort !== undefined;
    if (!paged) return { summary, items: [...rows].sort((a, b) => PREVIEW_ORDER[a.status] - PREVIEW_ORDER[b.status] || a.name.localeCompare(b.name)) };
    let list = rows;
    if (p.ids !== undefined) { const want = new Set(p.ids.split(',').filter(Boolean)); list = list.filter((r) => want.has(r.itemId)); }
    if (p.status) list = list.filter((r) => r.status === p.status);
    if (p.q) { const q = p.q.toLocaleLowerCase(); list = list.filter((r) => r.name.toLocaleLowerCase().includes(q)); }
    const sign = p.dir === 'desc' ? -1 : 1;
    const by = {
      name: (a: (typeof rows)[number], b: (typeof rows)[number]) => sign * a.name.localeCompare(b.name),
      status: (a: (typeof rows)[number], b: (typeof rows)[number]) => sign * (PREVIEW_ORDER[a.status] - PREVIEW_ORDER[b.status]) || a.name.localeCompare(b.name),
      size: (a: (typeof rows)[number], b: (typeof rows)[number]) => sign * ((a.bytes ?? -1) - (b.bytes ?? -1)) || a.name.localeCompare(b.name),
    }[p.sort ?? 'status'];
    list = [...list].sort(by);
    return { summary, items: list.slice(p.offset, p.limit === undefined ? undefined : p.offset + p.limit), total: list.length };
  });

  // removes a clip (and its failure marker): frees the space, the warmer rebuilds it later
  app.delete('/api/admin/previews/:itemId', admin, async (req, reply) => {
    const itemId = z.string().regex(/^[0-9a-f]{32}$/).safeParse((req.params as { itemId: string }).itemId);
    if (!itemId.success) return reply.code(404).send({ error: 'not_found' });
    await previews(ctx).clear(itemId.data);
    libMemo.at = 0;
    await audit(ctx, req.user!.id, 'preview.clear', itemId.data);
    return { ok: true };
  });

  // playing right now (portal + Jellyfin sessions the portal knows about); the admin can end a stream
  app.get('/api/admin/live', admin, async () => {
    const { listLive } = await import('../live.js');
    const rows = (await listLive(ctx)).sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      sessions: rows.map((l) => ({
        userId: l.userId, userName: l.userName, profileName: l.profileName ?? null, playSessionId: l.playSessionId, itemId: l.itemId, title: l.title, seriesName: l.seriesName ?? null,
        type: l.type ?? null, positionTicks: l.positionTicks, runtimeTicks: l.runtimeTicks ?? null, isPaused: l.isPaused, updatedAt: new Date(l.updatedAt).toISOString(), source: l.source,
      })),
    };
  });
  // Block 22: active streams with play method / reason / codecs (+ other apps) and the failed playbacks of the last 24 h
  app.get('/api/admin/streams', admin, async () => activeStreams(ctx));
  app.post('/api/admin/live/stop', admin, async (req, reply) => {
    const b = z.object({ userId: uuid, playSessionId: z.string().min(1).max(200) }).parse(req.body);
    const { getLive, clearLive } = await import('../live.js');
    const live = await getLive(ctx, b.userId, b.playSessionId);
    if (!live) return reply.code(404).send({ error: 'not_found' });
    if (live.source === 'livetv') {
      // a live view (bughunt L2): its token goes (the gateway answers 410) and that device's watch of the channel is refused for a
      // few minutes, so the player's own re-watch cannot undo the stop; the player shows "vom Admin gestoppt"
      await stopLiveSession(ctx, b.userId, b.playSessionId);
    } else {
      const user = await getUserById(ctx, b.userId);
      // ends the server-side transcode, the player then fails and shows its error; a direct-play file cannot be interrupted from here
      if (user) await ctx.jf.stopEncoding(user, b.playSessionId).catch(() => undefined);
    }
    await clearLive(ctx, b.userId, b.playSessionId);
    await audit(ctx, req.user!.id, 'live.stop', b.userId, { title: live.title });
    return { ok: true };
  });

  // ---- instance default UI language (asked once on the first admin visit; profiles may override it) ----
  app.get('/api/admin/settings/language', admin, async () => {
    const l = await instanceLanguage(ctx);
    return { language: l ?? FALLBACK_LANGUAGE, set: l !== null, languages: LANGUAGES };
  });
  app.put('/api/admin/settings/language', admin, async (req) => {
    const { language } = z.object({ language: z.enum(LANGUAGES) }).parse(req.body);
    const before = await instanceLanguage(ctx);
    await setInstanceLanguage(ctx, language);
    if (before !== language) await audit(ctx, req.user!.id, 'settings.language', undefined, { from: before, to: language });
    return { language, set: true };
  });

  app.get('/api/admin/update', admin, async (req) => updateInfo(ctx, (req.query as { refresh?: string }).refresh === '1'));

  // one redeploy per 2 minutes for the whole portal (not per IP): a double click or a second admin must not restart the stack twice
  app.post('/api/admin/update', { ...admin, config: { rateLimit: { max: 1, timeWindow: '2 minutes', keyGenerator: () => 'update' } } }, async (req, reply) => {
    const mode = portainerMode(ctx);
    if (!mode) return reply.code(409).send({ error: 'not_configured' });
    // whether an updater lists the services (it then judges the redeploy's progress; else this backend's build alone)
    const v = await updaterView(ctx).catch(() => null);
    // force: "reload anyway" of the same build (older pages send no body): a restart of the backend then counts as the change
    const forced = (req.body as { force?: unknown } | null | undefined)?.force === true;
    const r = await redeployViaPortainer(ctx, req.user!.id, mode, undefined, { updater: Boolean(v && 'status' in v && v.status.services.length), forced });
    if (!r.ok && r.error === 'busy') return reply.code(409).send({ error: 'busy' });
    if (!r.ok && r.error === 'unavailable') return reply.code(503).send({ error: 'busy' }); // not recorded: nothing sent
    if (!r.ok) {
      req.log.error({ mode, step: r.step, status: r.status, error: r.error, code: r.code }, 'portainer update failed');
      return reply.code(502).send({ error: r.error, status: r.status, step: r.step, ...(r.code ? { code: r.code } : {}) });
    }
    return reply.code(202).send({ ok: true, mode });
  });

  app.post('/api/admin/playback-check', admin, async (_req, reply) => {
    if (!(await startPlaybackCheck(ctx))) return reply.code(409).send({ error: 'already_running' });
    return { ok: true };
  });
  // the timed probe of the server's HEVC conversion; never while someone watches. It takes a while (the encoder starts), so it runs in the
  // background: 202 now, the page polls GET until `running` is false
  app.post('/api/admin/hevc-check', admin, async (_req, reply) => {
    if (await hevcProbeRunning(ctx)) return reply.code(409).send({ error: 'already_running' });
    const busy = await hevcBusyReason(ctx);
    if (busy) return reply.code(409).send({ error: busy === 'unknown' ? 'sessions_unknown' : 'busy' });
    const user = await serviceUser(ctx);
    if (!user) return reply.code(409).send({ error: 'no_user' });
    // switched off in the settings or at the media server (or unreadable): nothing to measure, the state says why
    if (!(await hevcProbeWanted(ctx))) return { started: false, running: false, ...(await hevcStatus(ctx)) };
    const claimed = await claimHevcProbe(ctx);
    if (!claimed) return reply.code(409).send({ error: 'already_running' });
    void probeHevcEncoder(ctx, user, { claimed }).catch(() => undefined);
    return reply.code(202).send({ started: true });
  });
  app.get('/api/admin/hevc-check', admin, async () => ({ running: await hevcProbeRunning(ctx), ...(await hevcStatus(ctx)) }));
  app.get('/api/admin/playback-check', admin, async () => checkState(ctx));

  // legacy `roles` / `invitable` / `limits` (the old roles page, one release) plus `matrix` (spec §4.1): fields, features, roles with their
  // effective values and sources, the media server's libraries
  app.get('/api/admin/roles', admin, async () => {
    invalidateRoles(ctx);
    return rolesOverview(ctx);
  });

  // partial: only the fields in the body change (null = back to the inherited value, 'unlimited' lifts a cap); 502 policy_partial when
  // some identities did not take the new policy (the settings are stored either way)
  app.put('/api/admin/roles/:role', admin, async (req, reply) => {
    const role = (req.params as { role: string }).role;
    if (!(await roleExists(ctx, role))) return reply.code(404).send({ error: 'not_found' });
    // an unknown or unreleased group: 400 { error: 'invalid', field: 'livetvGroups' } (InvalidField, answered by the error handler)
    const { changed, reapplied } = await writeRole(ctx, req.user!.id, role, rolePatch.parse(req.body));
    if (changed.includes('party')) await dropPartyDenied(ctx); // the role's accounts that lost `party` lose their open party sockets
    if (reapplied.failed) return reply.code(502).send({ error: 'policy_partial', failed: reapplied.failed, identities: reapplied.identities });
    return { ok: true, reapplied };
  });

  // a new role (the key is derived from the label): `from` duplicates a role (a full snapshot of it, with its channel groups),
  // `template` starts from a preset (roleTemplates.ts); 400 template_unavailable for liveOnly without Live TV
  app.post('/api/admin/roles', admin, async (req, reply) => {
    const body = z.union([
      z.object({ label: roleLabelInput, from: z.string().min(1).max(64) }).strict(),
      z.object({ label: roleLabelInput, template: z.enum(ROLE_PRESET_KEYS) }).strict(),
    ]).parse(req.body);
    const key = 'from' in body
      ? await createRole(ctx, req.user!.id, body.label, body.from)
      : await createRoleFromTemplate(ctx, req.user!.id, body.label, body.template, livetvInstalled(ctx));
    return reply.code(201).send({ key });
  });

  // `order` is a reserved role key (a static route wins over `:role`)
  app.put('/api/admin/roles/order', admin, async (req) => {
    const { keys } = z.object({ keys: z.array(z.string().max(64)).max(500) }).strict().parse(req.body);
    await orderRoles(ctx, req.user!.id, keys);
    return { ok: true };
  });

  // 409 role_in_use while accounts or open invites hold the role and no `moveTo` is given
  app.delete('/api/admin/roles/:role', admin, async (req, reply) => {
    const role = (req.params as { role: string }).role;
    const { moveTo } = z.object({ moveTo: z.string().min(1).max(64).optional() }).strict().parse(req.body ?? {});
    try {
      const r = await accountSerial(() => deleteRole(ctx, req.user!.id, role, moveTo));
      return { ok: true, ...r };
    } catch (e) {
      if (e instanceof RoleInUse) return reply.code(409).send({ error: 'role_in_use', accounts: e.accounts, invites: e.invites });
      throw e;
    }
  });

  // ---- offline downloads: prepared jobs, disk usage, active licenses ----
  app.get('/api/admin/downloads', admin, async () => ({ enabled: ctx.cfg.DOWNLOADS_ENABLED === 'true', maxBytes: Math.round(ctx.cfg.DOWNLOAD_CACHE_MAX_GB * 1024 ** 3), ...(await adminOverview(ctx)) }));
  app.delete('/api/admin/downloads/:id', admin, async (req, reply) => {
    const id = uuid.parse((req.params as { id: string }).id);
    if (!(await revokeLicense(ctx, id))) return reply.code(404).send({ error: 'not_found' });
    await audit(ctx, req.user!.id, 'download.revoke', id);
    return { ok: true };
  });

  // ?q= (list or owner name) &featured=1 &limit= &offset=; without params the newest 200 lists (legacy). `total` = matching lists, `featuredCount` = lists shown on the home page.
  app.get('/api/admin/lists', admin, async (req) => {
    const p = z.object({
      q: z.string().trim().max(100).optional(),
      featured: z.enum(['1', '0']).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(200),
      offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
    }).parse(req.query);
    const params: unknown[] = [];
    const where: string[] = [];
    if (p.q) { params.push(`%${p.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`); where.push(`(l.name ilike $${params.length} or o.name ilike $${params.length})`); }
    if (p.featured) where.push(p.featured === '1' ? 'l.featured_at is not null' : 'l.featured_at is null');
    const w = where.length ? `where ${where.join(' and ')}` : '';
    const total = Number((await ctx.db.query<{ c: string }>(`select count(*) c from lists l join users o on o.id = l.owner_id ${w}`, params)).rows[0]!.c);
    const featuredCount = Number((await ctx.db.query<{ c: string }>('select count(*) c from lists where featured_at is not null')).rows[0]!.c);
    const r = await ctx.db.query<{ id: string; name: string; owner_id: string; owner_name: string; item_count: string; featured: boolean }>(
      `select l.id, l.name, l.owner_id, o.name as owner_name, (select count(*) from list_items i where i.list_id = l.id) as item_count, l.featured_at is not null as featured
         from lists l join users o on o.id = l.owner_id ${w} order by l.featured_at desc nulls last, l.created_at desc limit ${p.limit} offset ${p.offset}`, params);
    return { lists: r.rows.map((x) => ({ id: x.id, name: x.name, owner: { id: x.owner_id, name: x.owner_name }, itemCount: Number(x.item_count), featured: x.featured })), total, featuredCount, max: MAX_FEATURED };
  });

  app.put('/api/admin/lists/:id/featured', admin, async (req, reply) => {
    const id = uuid.safeParse((req.params as { id: string }).id);
    const b = z.object({ featured: z.boolean() }).parse(req.body);
    if (!id.success) return reply.code(404).send({ error: 'not_found' });
    const cur = (await ctx.db.query<{ featured: boolean }>('select featured_at is not null as featured from lists where id = $1', [id.data])).rows[0];
    if (!cur) return reply.code(404).send({ error: 'not_found' });
    if (b.featured && !cur.featured) {
      const n = Number((await ctx.db.query<{ c: string }>('select count(*) c from lists where featured_at is not null')).rows[0]!.c);
      if (n >= MAX_FEATURED) return reply.code(409).send({ error: 'too_many_featured' });
    }
    if (b.featured !== cur.featured) {
      await ctx.db.query('update lists set featured_at = case when $2::boolean then now() else null end where id = $1', [id.data, b.featured]);
      await audit(ctx, req.user!.id, b.featured ? 'list.feature' : 'list.unfeature', id.data);
    }
    return { ok: true, featured: b.featured };
  });

  // ?actor=<user id>|system &target=<user id | role key> (exact) &area=people (user, role, invite, profile, device actions) &action=<category ("user") or full action ("user.role")> &from=&to= (ISO times) &q= (actor/target/action) &dir=asc|desc &limit= (default 100) &offset=
  app.get('/api/admin/audit', admin, async (req) => {
    const p = pageQuery.extend({
      actor: z.union([uuid, z.literal('system')]).optional(),
      action: z.string().regex(/^[a-z_]+(\.[a-z_]+)?$/).optional(),
      // a role key as the backend knows it (a ROLE_TEMPLATES key need not match ROLE_KEY_RE) or a user id
      target: z.string().min(1).max(64).optional(),
      area: z.literal('people').optional(),
      from: z.coerce.date().optional(),
      to: z.coerce.date().optional(),
    }).parse(req.query);
    const w = new Where();
    if (p.target) w.add('a.target = ?', p.target);
    if (p.area) w.add(`split_part(a.action, '.', 1) in ('user','role','invite','profile','device')`);
    if (p.actor === 'system') w.add('a.actor is null');
    else if (p.actor) w.add('a.actor = ?', p.actor);
    if (p.action?.includes('.')) w.add('a.action = ?', p.action);
    else if (p.action) { const exact = w.param(p.action), prefix = w.param(`${p.action}.%`); w.add(`(a.action = ${exact} or a.action like ${prefix})`); }
    if (p.from) w.add('a.at >= ?', p.from);
    if (p.to) w.add('a.at <= ?', p.to);
    if (p.q) { const m = w.param(likePattern(p.q)); w.add(`(a.action ilike ${m} or coalesce(u.name, ad.pseudonym, '') ilike ${m} or coalesce(tu.name, tad.pseudonym, tl.name, '') ilike ${m})`); }
    // target_name: the user (or list) the target id points to, so the UI can say "… locked Anna" instead of a uuid;
    // a deleted account shows its pseudonym (account_deletions)
    const from = `from audit_log a left join users u on u.id = a.actor left join account_deletions ad on ad.user_id = a.actor
         left join users tu on tu.id::text = a.target left join account_deletions tad on tad.user_id::text = a.target
         left join lists tl on tl.id::text = a.target`;
    const total = Number((await ctx.db.query<{ c: string }>(`select count(*) c ${from} ${w.sql}`, w.params)).rows[0]!.c);
    const r = await ctx.db.query(
      `select a.id, a.at, a.action, a.target, a.meta, a.actor actor_id, coalesce(u.name, ad.pseudonym) actor, coalesce(tu.name, tad.pseudonym, tl.name) target_name ${from} ${w.sql}
        order by a.id ${p.dir === 'asc' ? 'asc' : 'desc'} limit ${p.limit ?? 100} offset ${p.offset ?? 0}`,
      w.params,
    );
    return { entries: r.rows, total };
  });

  // options of the audit filters: people who acted and the action groups that occur
  app.get('/api/admin/audit/filters', admin, async () => {
    const actors = (await ctx.db.query<{ id: string; name: string }>(
      `select distinct a.actor id, coalesce(u.name, ad.pseudonym) name from audit_log a
         left join users u on u.id = a.actor left join account_deletions ad on ad.user_id = a.actor
        where coalesce(u.name, ad.pseudonym) is not null order by 2`)).rows;
    const system = Number((await ctx.db.query<{ c: string }>('select count(*) c from (select 1 from audit_log where actor is null limit 1) x')).rows[0]!.c) > 0;
    const categories = (await ctx.db.query<{ c: string }>("select distinct split_part(action, '.', 1) c from audit_log order by 1")).rows.map((x) => x.c);
    return { actors, system, categories };
  });

  // ?q= (person/device) &status=pending|approved &sort=user|device|lastSeen|status &dir= &limit= (default 300) &offset=; `pending` = all waiting devices (badge), whatever the filter
  app.get('/api/admin/devices', admin, async (req) => {
    const p = pageQuery.extend({ status: z.enum(['pending', 'approved']).optional() }).parse(req.query);
    const w = new Where();
    if (p.q) { const m = w.param(likePattern(p.q)); w.add(`(u.name ilike ${m} or coalesce(d.name, d.label, '') ilike ${m})`); }
    if (p.status) w.add(p.status === 'pending' ? 'not d.approved' : 'd.approved');
    const order = orderBy({ user: 'lower(u.name)', device: "lower(coalesce(d.name, d.label, ''))", lastSeen: 'd.last_seen', status: 'd.approved' }, p.sort, p.dir, 'd.approved, d.last_seen desc, d.device_id');
    const from = 'from devices d join users u on u.id = d.user_id';
    const total = Number((await ctx.db.query<{ c: string }>(`select count(*) c ${from} ${w.sql}`, w.params)).rows[0]!.c);
    const pending = Number((await ctx.db.query<{ c: string }>('select count(*) c from devices where not approved')).rows[0]!.c);
    const r = await ctx.db.query(`select d.user_id, d.device_id, coalesce(d.name, d.label) as label, d.approved, d.last_seen, d.start_live as "startLive", u.name ${from} ${w.sql} ${order} limit ${p.limit ?? 300} offset ${p.offset ?? 0}`, w.params);
    // `current`: the device this admin is using right now (the page offers no revoke for it)
    return { devices: r.rows.map((d) => ({ ...d, current: d.user_id === req.user!.id && d.device_id === req.session!.deviceId })), total, pending };
  });
  /** the device this admin request comes from: unapproving/removing it would sign the admin out */
  const ownDevice = (req: FastifyRequest, b: { userId: string; deviceId: string }) => b.userId === req.user!.id && b.deviceId === req.session!.deviceId;
  app.post('/api/admin/devices/approve', admin, async (req, reply) => {
    const b = z.object({ userId: uuid, deviceId: z.string().min(10).max(80) }).parse(req.body);
    const r = await ctx.db.query('update devices set approved=true where user_id=$1 and device_id=$2', [b.userId, b.deviceId]);
    if (!r.rowCount) return reply.code(404).send({ error: 'not_found' });
    await audit(ctx, req.user!.id, 'device.approve', b.userId, { by: 'admin' });
    return { ok: true };
  });
  // inverse of approve (the Undo of the toast): the device waits for approval again
  app.post('/api/admin/devices/unapprove', admin, async (req, reply) => {
    const b = z.object({ userId: uuid, deviceId: z.string().min(10).max(80) }).parse(req.body);
    if (ownDevice(req, b)) return reply.code(400).send({ error: 'cannot_lock_yourself_out' });
    const r = await ctx.db.query('update devices set approved=false where user_id=$1 and device_id=$2', [b.userId, b.deviceId]);
    if (!r.rowCount) return reply.code(404).send({ error: 'not_found' });
    // sessions cached deviceApproved=true (refreshDevice): sign them out, the device has to wait for approval after the next login
    await revokeSessions(ctx, b.userId, b.deviceId);
    await audit(ctx, req.user!.id, 'device.unapprove', b.userId, { by: 'admin' });
    return { ok: true };
  });
  // decline a waiting device / revoke an approved one: forget the device and sign out its sessions (it can register again)
  app.post('/api/admin/devices/remove', admin, async (req, reply) => {
    const b = z.object({ userId: uuid, deviceId: z.string().min(10).max(80) }).parse(req.body);
    if (ownDevice(req, b)) return reply.code(400).send({ error: 'cannot_lock_yourself_out' });
    const r = await ctx.db.query('delete from devices where user_id=$1 and device_id=$2', [b.userId, b.deviceId]);
    if (!r.rowCount) return reply.code(404).send({ error: 'not_found' });
    await revokeSessions(ctx, b.userId, b.deviceId);
    await audit(ctx, req.user!.id, 'device.remove', b.userId, { by: 'admin' });
    return { ok: true };
  });

  // ---- own devices ----
  app.post('/api/sessions/revoke-others', { preHandler: requireOwner(ctx) }, async (req) => {
    const n = await revokeSessions(ctx, req.user!.id, undefined, req.sid);
    await audit(ctx, req.user!.id, 'session.revoke_others', req.user!.id, { sessions: n });
    return { revoked: n };
  });
  app.get('/api/devices', { preHandler: requireGrownUp(ctx, { allowPendingDevice: true, allowNoProfile: true }) }, async (req) => {
    const r = await ctx.db.query('select device_id, label, name, client, approved, ha, created_at, last_seen from devices where user_id=$1 order by created_at', [req.user!.id]);
    return { haEnabled: ctx.cfg.HA_ENABLED === 'true', devices: r.rows.map(({ client, ...d }) => ({ ...d, kind: client ?? null, id: d.device_id, current: d.device_id === req.session!.deviceId })) };
  });
  // the user's own name for one of their devices (null or blank = back to the automatic name); never in the audit meta
  app.patch('/api/devices/:id', { preHandler: requireGrownUp(ctx), config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const id = z.string().min(10).max(80).parse((req.params as { id: string }).id);
    const b = z.object({ name: z.string().nullable() }).safeParse(req.body);
    const n = cleanDeviceName(b.success ? b.data.name : undefined);
    if (!n.ok) return reply.code(400).send({ error: 'invalid_name' });
    const r = await ctx.db.query('update devices set name=$3 where user_id=$1 and device_id=$2', [req.user!.id, id, n.name]);
    if (!r.rowCount) return reply.code(404).send({ error: 'not_found' });
    await audit(ctx, req.user!.id, 'device.rename', req.user!.id);
    return { ok: true, name: n.name };
  });
  // Home Assistant opt-in of one own device (the MQTT publisher only publishes opted-in devices)
  app.put('/api/devices/:id/ha', { preHandler: requireGrownUp(ctx), config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const id = z.string().min(10).max(80).parse((req.params as { id: string }).id);
    const b = z.object({ on: z.boolean() }).parse(req.body);
    if (b.on && ctx.cfg.HA_ENABLED !== 'true') return reply.code(409).send({ error: 'ha_off' });
    const r = await ctx.db.query('update devices set ha=$3 where user_id=$1 and device_id=$2', [req.user!.id, id, b.on]);
    if (!r.rowCount) return reply.code(404).send({ error: 'not_found' });
    await audit(ctx, req.user!.id, 'device.ha', req.user!.id, { on: b.on });
    return { ok: true, ha: b.on };
  });
  app.post('/api/devices/:id/approve', { preHandler: requireOwner(ctx) }, async (req, reply) => {
    const id = z.string().min(10).max(80).parse((req.params as { id: string }).id);
    const r = await ctx.db.query('update devices set approved=true where user_id=$1 and device_id=$2', [req.user!.id, id]);
    if (!r.rowCount) return reply.code(404).send({ error: 'not_found' });
    await audit(ctx, req.user!.id, 'device.approve', req.user!.id, { by: 'self' });
    return { ok: true };
  });
  // sign out one own device: its sessions go (with its offline licences, push subscriptions and cast tokens), the approval stays
  app.post('/api/devices/:id/sign-out', { preHandler: requireOwner(ctx) }, async (req, reply) => {
    const id = z.string().min(10).max(80).parse((req.params as { id: string }).id);
    if (id === req.session!.deviceId) return reply.code(409).send({ error: 'current_device' });
    const own = await ctx.db.query('select 1 from devices where user_id=$1 and device_id=$2', [req.user!.id, id]);
    if (!own.rowCount) return reply.code(404).send({ error: 'not_found' });
    const n = await revokeSessions(ctx, req.user!.id, id);
    await audit(ctx, req.user!.id, 'session.revoke_device', req.user!.id, { sessions: n });
    return { revoked: n };
  });
  app.delete('/api/devices/:id', { preHandler: requireOwner(ctx) }, async (req, reply) => {
    const id = z.string().min(10).max(80).parse((req.params as { id: string }).id);
    if (id === req.session!.deviceId) return reply.code(400).send({ error: 'current_device' });
    await ctx.db.query('delete from devices where user_id=$1 and device_id=$2', [req.user!.id, id]);
    await revokeSessions(ctx, req.user!.id, id);
    await audit(ctx, req.user!.id, 'device.remove', req.user!.id);
    return { ok: true };
  });
}

/** Anonymous but token-protected: lets the invite landing page show what will be created. */
export function inviteRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get('/api/invite/:token', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { lookupInvite } = await import('../invites.js');
    const token = (req.params as { token: string }).token;
    const inv = await lookupInvite(ctx, token);
    if (!inv) return reply.code(404).send({ error: 'invalid_or_expired' });
    // Relative portal URL: in app mode the in-app sign-up (/login, preflight T8-a), else /auth/enroll, which starts the OIDC login and
    // hands over to the Authentik enrollment flow.
    const enroll = Boolean(inv.authentik_invite && ctx.cfg.AUTHENTIK_URL && ctx.cfg.AUTHENTIK_ENROLL_FLOW);
    // anonymous page: the language the page shows (?lang=, from the browser's stored UI language) → instance default → German
    const q = (req.query as { lang?: unknown } | undefined)?.lang;
    const defaultLanguage = (await instanceLanguage(ctx)) ?? FALLBACK_LANGUAGE;
    const lang = isLanguage(q) ? q : defaultLanguage;
    // defaultLanguage: a new invitee without a stored UI language sees the page in the instance language (or the browser's)
    return { defaultLanguage, role: inv.role, roleLabel: roleLabel(lang, ...(await roleLabelArgs(ctx, inv.role))), expiresAt: inv.expires_at, enrollUrl: enroll ? (loginUi(ctx.cfg) === 'app' ? `/login?invite=${encodeURIComponent(token)}&enroll=1` : `/auth/enroll?invite=${encodeURIComponent(token)}`) : undefined };
  });
}

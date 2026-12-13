// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bus, type BusEvents } from '../src/bus.js';
import { portalStatus, SeerrClient, upstreamLanguage } from '../src/seerr/client.js';
import { LANGUAGES } from '../src/i18n.js';
import { cfg, makeEnv, type TestEnv } from './helpers.js';

let env: TestEnv;
let admin: { cookies: Record<string, string>; csrf: string };
const sent: Array<{ url: string; body: string }> = [];
let movieStatus = 1;
let imported: string | null = null;
let videos: any[] = [];

beforeAll(async () => {
  env = await makeEnv({}, {
    ctxPatch: (c) => {
      c.cfg = { ...cfg, NTFY_URL: 'https://ntfy.example.com/ff', DISCORD_WEBHOOK_URL: 'https://discord.example.com/hook' };
      c.fetchImpl = (async (u: string, init: RequestInit) => { sent.push({ url: String(u), body: String(init.body) }); return new Response('ok'); }) as unknown as typeof fetch;
    },
    seerr: {
      'GET /api/v1/search': (u) => ({ json: { totalPages: 1, results: [
        { id: 603, mediaType: 'movie', title: 'The Lattice', releaseDate: '1999-03-30', posterPath: '/abc123.jpg', mediaInfo: { status: 5 } },
        { id: 1, mediaType: 'person', name: 'Someone' },
        { id: 1396, mediaType: 'tv', name: 'Bright Valley', firstAirDate: '2008-01-20' },
      ], q: u.search } }),
      'GET /api/v1/user': () => ({ json: { results: [{ id: 7, jellyfinUserId: 'x' }, ...(imported ? [{ id: 9, jellyfinUserId: imported.toUpperCase() }] : [])] } }),
      'POST /api/v1/user/import-from-jellyfin': (_u, _i, b) => { imported = b.jellyfinUserIds[0]; return { json: [{ id: 9 }] }; },
      'GET /api/v1/movie/\\d+': () => ({ json: { title: 'Dunmoor', posterPath: '/dune.jpg', relatedVideos: videos, mediaInfo: movieStatus === 1 ? undefined : { status: movieStatus } } }),
      'GET /api/v1/tv/\\d+': () => ({ json: { name: 'Show', relatedVideos: videos } }),
      'POST /api/v1/request': (_u, _i, b) => ({ json: { id: 42, status: 1, media: { status: 2 }, echo: b } }),
      'GET /api/v1/request/42': () => ({ json: { id: 42, status: 2, media: { status: 3 } } }),
      'GET /api/v1/request': () => ({ json: { results: [{ id: 42, type: 'movie', status: 1, media: { status: 2, tmdbId: 900001, mediaType: 'movie' }, requestedBy: { displayName: 'x' }, createdAt: '2026-01-01' }], pageInfo: {} } }),
      'POST /api/v1/request/42/approve': () => ({ json: {} }),
    },
  });
  admin = await env.login();
});
afterAll(() => env.close());

const call = (method: string, url: string, body?: unknown) => env.app.inject({ method: method as 'GET', url, cookies: admin.cookies, headers: { 'x-csrf-token': admin.csrf }, payload: body as object });

describe('status mapping', () => {
  it('maps seerr codes', () => {
    expect(portalStatus(5)).toBe('verfuegbar');
    expect(portalStatus(3)).toBe('in_arbeit');
    expect(portalStatus(2, 1)).toBe('angefragt');
    expect(portalStatus(1, 3)).toBe('abgelehnt');
    expect(portalStatus(undefined)).toBe('nicht_angefragt');
  });
});

describe('request service language', () => {
  it('allowlist: the seven UI languages pass, anything else is German', () => {
    for (const l of LANGUAGES) expect(upstreamLanguage(l)).toBe(l);
    for (const bad of ['xx', 'en&x=1', '', 'DE', null, undefined, 5, '../de']) expect(upstreamLanguage(bad)).toBe('de');
  });
  it('every text call carries the language; junk never reaches the URL; default is German', async () => {
    const seen: string[] = [];
    const f = (async (u: string) => { seen.push(String(u)); return new Response('{"results":[],"totalPages":1}', { status: 200 }); }) as unknown as typeof fetch;
    const c = new SeerrClient('http://requests.example.com', 'k', f);
    await c.search('lantern', 1, 'fr'); await c.upcoming('movie', 1, 'es'); await c.recommendations('tv', 5, 'pl'); await c.details('movie', 6, 'tr');
    await c.details('movie', 7); await c.details('movie', 8, 'en&evil=1' as never);
    expect(seen.map((u) => new URL(u).searchParams.get('language'))).toEqual(['fr', 'es', 'pl', 'tr', 'de', 'de']);
    expect(seen.some((u) => u.includes('evil'))).toBe(false);
  });
});

describe('seerr integration', () => {
  it('search hides persons, proxies posters, encodes spaces as %20', async () => {
    const r = (await call('GET', '/api/seerr/search?q=the%20matrix')).json();
    expect(r.results).toHaveLength(2);
    expect(r.results[0]).toMatchObject({ title: 'The Lattice', status: 'verfuegbar', poster: '/api/seerr/image/abc123.jpg' });
    expect(env.seerrCalls.at(-1)!.search).toContain('query=the%20matrix');
    expect(env.seerrCalls.at(-1)!.auth).toBeUndefined(); // api key is a header, never in url/body
  });
  it('search and the trailer cache follow the profile language', async () => {
    await env.pool.query(`insert into profile_prefs(profile_id, data) select id, '{"language":"it"}' from users on conflict (profile_id) do update set data = profile_prefs.data || excluded.data`);
    await call('GET', '/api/seerr/search?q=lantern%20row');
    expect(new URLSearchParams(env.seerrCalls.at(-1)!.search).get('language')).toBe('it');
    await env.pool.query(`update profile_prefs set data = data - 'language'`);
    await call('GET', '/api/seerr/search?q=lantern%20row');
    expect(new URLSearchParams(env.seerrCalls.at(-1)!.search).get('language')).toBe('de');
  });
  it('rejects bad poster paths (SSRF guard)', async () => {
    expect((await call('GET', '/api/seerr/image/..%2F..%2Fx.jpg')).statusCode).toBe(400);
    expect((await call('GET', '/api/seerr/image/evil/path.jpg')).statusCode).toBe(400);
  });
  it('creates the request in the name of the mapped seerr user and stores the mapping', async () => {
    const r = await call('POST', '/api/requests', { mediaType: 'movie', tmdbId: 900001 });
    expect(r.statusCode).toBe(200);
    const post = env.seerrCalls.find((c) => c.method === 'POST' && c.path === '/api/v1/request')!;
    expect(post.body).toMatchObject({ mediaType: 'movie', mediaId: 900001, userId: 9 });
    expect((await env.pool.query('select seerr_user_id from users')).rows[0].seerr_user_id).toBe(9);
    expect((await env.pool.query('select title from seerr_requests')).rows[0].title).toBe('Dunmoor');
    const mine = (await call('GET', '/api/requests/mine')).json().requests;
    expect(mine[0]).toMatchObject({ id: 42, status: 'in_arbeit', title: 'Dunmoor' });
  });
  it('does not create duplicates', async () => {
    movieStatus = 3;
    expect((await call('POST', '/api/requests', { mediaType: 'movie', tmdbId: 900001 })).statusCode).toBe(409);
    movieStatus = 1;
  });
  it('admin lists and approves requests; requester is notified', async () => {
    const l = (await call('GET', '/api/admin/requests?filter=pending')).json().requests;
    expect(l[0]).toMatchObject({ id: 42, requestedBy: 'Admin', status: 'angefragt' });
    expect((await call('POST', '/api/admin/requests/42/approve')).statusCode).toBe(200);
    const n = (await call('GET', '/api/notifications')).json().notifications;
    expect(n.map((x: any) => x.kind)).toContain('request_approve');
  });
  it('seerr webhook: secret required, MEDIA_AVAILABLE notifies requester and pushes ntfy/discord once', async () => {
    const payload = { notification_type: 'MEDIA_AVAILABLE', subject: 'Dunmoor (2021)', media: { media_type: 'movie', tmdbId: '900001' }, request: { request_id: '42' } };
    expect((await env.app.inject({ method: 'POST', url: '/internal/webhook/seerr', payload })).statusCode).toBe(403);
    sent.length = 0;
    const ha: BusEvents['ha.event'][0][] = [];
    const onHa = (e: BusEvents['ha.event'][0]) => { ha.push(e); };
    bus.onT('ha.event', onHa);
    const ok = await env.app.inject({ method: 'POST', url: '/internal/webhook/seerr', headers: { authorization: cfg.WEBHOOK_SECRET }, payload });
    bus.off('ha.event', onHa as (...a: unknown[]) => void);
    expect(ok.statusCode).toBe(200);
    expect(ha).toEqual([{ type: 'request_available', title: 'Dunmoor (2021)', mediaType: 'movie' }]); // once, title only, no user
    expect(sent.map((s) => s.url).sort()).toEqual(['https://discord.example.com/hook', 'https://ntfy.example.com/ff']);
    // the documented path /internal/webhook/requests runs the same handler (old path above keeps working)
    expect((await env.app.inject({ method: 'POST', url: '/internal/webhook/requests', payload })).statusCode).toBe(403);
    expect((await env.app.inject({ method: 'POST', url: '/internal/webhook/requests', headers: { 'x-webhook-secret': cfg.WEBHOOK_SECRET }, payload })).statusCode).toBe(200);
    expect(sent).toHaveLength(2); // dedupe: no duplicate external pushes
    const n = (await call('GET', '/api/notifications')).json().notifications;
    expect(n.some((x: any) => x.kind === 'available' && x.title.includes('Dunmoor'))).toBe(true);
    await call('POST', '/api/notifications/read');
    expect((await call('GET', '/api/notifications')).json().notifications.filter((x: any) => x.kind === 'available')[0].read).toBe(true);
  });
  it('an available webhook that names no title sends the Home Assistant event with the fallback title, never an empty one', async () => {
    const ha: BusEvents['ha.event'][0][] = [];
    const onHa = (e: BusEvents['ha.event'][0]) => { ha.push(e); };
    bus.onT('ha.event', onHa);
    try {
      const payload = { notification_type: 'MEDIA_AVAILABLE', media: { media_type: 'tv', tmdbId: '900077' }, request: { request_id: '977' } };
      expect((await env.app.inject({ method: 'POST', url: '/internal/webhook/requests', headers: { 'x-webhook-secret': cfg.WEBHOOK_SECRET }, payload })).statusCode).toBe(200);
    } finally { bus.off('ha.event', onHa as (...a: unknown[]) => void); }
    expect(ha).toEqual([{ type: 'request_available', title: 'Titel', mediaType: 'tv' }]);
  });
  // Mail stage B, Task 3: the requester's own "available" notice is also a mail (type `available`); the broadcast is not.
  it('available webhook mails the requester once', async () => {
    const requester = (await env.pool.query<{ id: string }>("select id from users where authentik_sub = 'sub-admin'")).rows[0]!.id;
    await env.pool.query("insert into seerr_requests(seerr_request_id, user_id, media_type, tmdb_id, title) values (43, $1, 'movie', 900002, 'Nordlicht')", [requester]);
    await env.pool.query('delete from mail_outbox');
    env.ctx.cfg = { ...env.ctx.cfg, MAIL_SMTP_HOST: 'mail.example.com', MAIL_FROM: 'kino@friend.example.com' };
    try {
      const payload = { notification_type: 'MEDIA_AVAILABLE', subject: 'Nordlicht (2024)', media: { media_type: 'movie', tmdbId: '900002' }, request: { request_id: '43' } };
      for (let i = 0; i < 2; i++) {
        expect((await env.app.inject({ method: 'POST', url: '/internal/webhook/requests', headers: { 'x-webhook-secret': cfg.WEBHOOK_SECRET }, payload })).statusCode).toBe(200);
      }
      expect((await env.pool.query('select kind, user_id, dedupe from mail_outbox')).rows).toEqual([{ kind: 'available', user_id: requester, dedupe: 'n:avail-43' }]);
      expect((await env.pool.query("select 1 from notifications where kind = 'available_all' and dedupe = 'availall-movie-900002'")).rowCount).toBe(1);
    } finally {
      env.ctx.cfg = { ...env.ctx.cfg, MAIL_SMTP_HOST: undefined, MAIL_FROM: undefined };
    }
  });
});

describe('trailer', () => {
  let tmdb = 1000;
  const vid = (site: string, type: string, key: string) => ({ site, type, key, name: 'x', url: `https://x/${key}` });
  async function withVideos(v: any[], t = 'movie') {
    videos = v; tmdb++;
    return call('GET', `/api/seerr/${t}/${tmdb}/trailer`);
  }
  it('prefers Trailer over Teaser and ignores non-YouTube', async () => {
    const r = await withVideos([vid('Vimeo', 'Trailer', 'vimeo123456'), vid('YouTube', 'Teaser', 'teaser_1234'), vid('YouTube', 'Trailer', 'trailer-5678')]);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ key: 'trailer-5678' });
    expect((await withVideos([vid('YouTube', 'Teaser', 'teaser_1234')], 'tv')).json()).toEqual({ key: 'teaser_1234' });
  });
  it('404s without usable videos and rejects malformed keys', async () => {
    expect((await withVideos([])).statusCode).toBe(404);
    expect((await withVideos([vid('Vimeo', 'Trailer', 'abcdefgh')])).json()).toEqual({ error: 'no_trailer' });
    expect((await withVideos([vid('YouTube', 'Trailer', '"><script>')])).statusCode).toBe(404);
    expect((await call('GET', '/api/seerr/book/5/trailer')).statusCode).toBe(400);
  });
  it('caches for repeated calls and requires login', async () => {
    videos = [vid('YouTube', 'Trailer', 'cached_key1')]; tmdb++;
    const url = `/api/seerr/movie/${tmdb}/trailer`;
    await call('GET', url);
    const n = env.seerrCalls.length;
    expect((await call('GET', url)).json()).toEqual({ key: 'cached_key1' });
    expect(env.seerrCalls.length).toBe(n);
    expect((await env.app.inject({ method: 'GET', url })).statusCode).toBe(401);
  });
});

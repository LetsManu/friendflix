// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { parseLivetvGpu, parseStatus } from '../src/updater.js';
import { ADMIN, cfg as testCfg, makeEnv, type TestEnv } from './helpers.js';

// The graphics unit of Live TV as a switch (Admin → Live-TV → Einstellungen): the backend's two routes and what it reads from the updater.
const SECRET = testCfg.INTERNAL_SECRET;
const JOB_ID = '0fedcba987654321';
const GPU = { mode: 'off', chosen: false, applied: null, manual: null, error: null };
const fake = {
  stack: 'own' as 'own' | 'foreign',
  /** livetv.gpu in the updater's status; undefined = an updater from before the switch */
  gpu: GPU as unknown,
  /** the updater's answer to {op: 'gpu'}: stored (200), a job (202), or a refusal */
  answer: 'stored' as 'stored' | 'job' | 'manual' | 'busy' | 'garbage',
  /** the `gpu` helper's answer */
  dri: [{ node: 'renderD128', gid: 993, vendor: 'intel' }] as unknown[],
  nvidia: false,
  calls: [] as Array<{ method: string; path: string; body: string; sigOk: boolean }>,
  reset() { Object.assign(this, { stack: 'own', gpu: GPU, answer: 'stored', dri: [{ node: 'renderD128', gid: 993, vendor: 'intel' }], nvidia: false, calls: [] }); },
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const job = { id: JOB_ID, action: 'livetv-gpu', state: 'running', step: 'pull', from: null, to: 'latest', steps: { pull: 'running', verify: 'pending', restart: 'pending', health: 'pending', rollback: 'skipped' },
  startedAt: '2026-12-03T04:00:00.000Z', finishedAt: null, error: null };
const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const u = new URL(String(input));
  if (u.host !== 'updater:7070') throw new TypeError('fetch failed');
  const body = typeof init?.body === 'string' ? init.body : '';
  const method = init?.method ?? 'GET';
  const h = (init?.headers ?? {}) as Record<string, string>;
  const k = createHmac('sha256', SECRET).update('friendflix-updater/v1').digest();
  const canon = [method, u.pathname, h['x-ff-updater-ts'], h['x-ff-updater-nonce'], createHash('sha256').update(body).digest('hex')].join('\n');
  fake.calls.push({ method, path: u.pathname, body, sigOk: h['x-ff-updater-signature'] === `v1=${createHmac('sha256', k).update(canon).digest('hex')}` });
  if (u.pathname === '/v1/status') {
    return json({ updater: { version: '3.4.0', sha: null }, channel: 'stable', version: null, targetTag: 'latest', current: 'latest', previous: null, busy: false, job: null, log: [], services: [],
      stack: fake.stack, livetv: { state: 'enabled', container: 'running', error: null, ...(fake.gpu === undefined ? {} : { gpu: fake.gpu }) } });
  }
  if (u.pathname === '/v1/mediaserver') return json({ dri: fake.dri, nvidia: fake.nvidia });
  if (u.pathname === '/v1/livetv') {
    const mode = (JSON.parse(body) as { mode: string }).mode;
    const gpu = { mode, chosen: true, applied: null, manual: null, error: null };
    if (fake.answer === 'job') return json({ job, gpu }, 202);
    if (fake.answer === 'manual') return json({ error: 'gpu_manual' }, 409);
    if (fake.answer === 'busy') return json({ error: 'busy' }, 409);
    if (fake.answer === 'garbage') return json({ gpu: { mode: 'quantum' } }, 200);
    return json({ gpu });
  }
  return json({ error: 'not_found' }, 404);
};

let env: TestEnv;
let s: { cookies: Record<string, string>; csrf: string };
const setCfg = (patch: Record<string, unknown>) => { env.ctx.cfg = { ...env.ctx.cfg, ...patch } as typeof env.ctx.cfg; };
const audits = async (action: string) => (await env.pool.query<{ meta: Record<string, unknown> }>('select meta from audit_log where action=$1 order by id', [action])).rows.map((r) => r.meta);
type Call = (method: 'GET' | 'POST', url: string, body?: unknown, o?: { cookies?: Record<string, string>; csrf?: boolean }) => Promise<Awaited<ReturnType<TestEnv['app']['inject']>>>;
/** a fresh app on the same context: its own rate-limit counters */
async function withApp<T>(fn: (call: Call) => Promise<T>): Promise<T> {
  const app = await buildApp(env.ctx);
  try {
    return await fn((method, url, body, o = {}) => app.inject({ method, url, cookies: o.cookies ?? s.cookies, headers: o.csrf === false ? {} : { 'x-csrf-token': s.csrf },
      ...(body === undefined ? {} : { payload: body as object }) }));
  } finally { await app.close(); }
}
const posts = () => fake.calls.filter((c) => c.method === 'POST');

beforeAll(async () => {
  env = await makeEnv({}, { ctxPatch: (c) => { c.fetchImpl = fakeFetch as typeof fetch; c.cfg = { ...c.cfg, UPDATER_URL: 'http://updater:7070', INTERNAL_SECRET: SECRET }; } });
  s = await env.login(ADMIN);
});
afterAll(() => env.close());
beforeEach(async () => {
  fake.reset();
  setCfg({ UPDATER_URL: 'http://updater:7070' });
  await env.pool.query("delete from audit_log where action in ('livetv.gpu', 'system.updater_start')");
});

describe('POST /api/admin/livetv/gpu', () => {
  it('livetv not running: the choice goes to the updater as exactly {op, mode}, signed; 200 with what it stored; audited', async () => {
    await withApp(async (call) => {
      const r = await call('POST', '/api/admin/livetv/gpu', { mode: 'dri' });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ gpu: { mode: 'dri', chosen: true, applied: null, manual: null, error: null }, job: null });
    });
    expect(posts()).toEqual([{ method: 'POST', path: '/v1/livetv', body: '{"op":"gpu","mode":"dri"}', sigOk: true }]);
    expect(await audits('livetv.gpu')).toEqual([{ mode: 'dri', outcome: 'stored' }]);
  });

  it('livetv running: 202 with the livetv-gpu job; the start is audited like the other livetv jobs', async () => {
    fake.answer = 'job';
    await withApp(async (call) => {
      const r = await call('POST', '/api/admin/livetv/gpu', { mode: 'nvidia' });
      expect(r.statusCode).toBe(202);
      expect(r.json()).toMatchObject({ job: { id: JOB_ID, action: 'livetv-gpu', state: 'running' }, gpu: { mode: 'nvidia' } });
    });
    expect(await audits('livetv.gpu')).toEqual([{ mode: 'nvidia', outcome: 'started' }]);
    expect(await audits('system.updater_start')).toEqual([{ action: 'livetv-gpu', mode: 'nvidia', from: null, to: 'latest' }]);
    expect(JSON.parse((await env.kv.get(`updater:pending:${JOB_ID}`))!)).toMatchObject({ action: 'livetv', op: 'gpu' });
  });

  it('refusals are fixed codes: manual overlay, busy, garbage, foreign stack, an updater from before the switch, no updater', async () => {
    const cases: Array<[() => void, number, string]> = [
      [() => { fake.answer = 'manual'; }, 409, 'gpu_manual'],
      [() => { fake.answer = 'busy'; }, 409, 'busy'],
      [() => { fake.answer = 'garbage'; }, 502, 'updater_error'],
      [() => { fake.stack = 'foreign'; }, 409, 'foreign_stack'],
      [() => { fake.gpu = undefined; }, 409, 'updater_outdated'],
      [() => { setCfg({ UPDATER_URL: undefined }); }, 409, 'no_updater'],
    ];
    for (const [arrange, status, error] of cases) {
      fake.reset();
      setCfg({ UPDATER_URL: 'http://updater:7070' });
      arrange();
      await withApp(async (call) => {
        const r = await call('POST', '/api/admin/livetv/gpu', { mode: 'dri' });
        expect([r.statusCode, r.json()], error).toEqual([status, { error }]);
      });
      // nothing is sent where the backend refuses up front
      if (['foreign_stack', 'updater_outdated', 'no_updater'].includes(error)) expect(posts(), error).toEqual([]);
    }
    expect((await audits('livetv.gpu')).map((m) => m.outcome)).toEqual(['gpu_manual', 'busy', 'updater_error', 'foreign_stack', 'updater_outdated', 'no_updater']);
  });

  it('a strict body: one of three modes and nothing else', async () => {
    // five a window (the limiter counts refusals too): one app per body
    for (const b of [{}, { mode: 'amd' }, { mode: 'dri', gid: 0 }, { mode: '/dev/dri' }, { mode: ['dri'] }, { mode: null }]) {
      await withApp(async (call) => {
        const r = await call('POST', '/api/admin/livetv/gpu', b);
        expect([r.statusCode, r.json().error], JSON.stringify(b)).toEqual([400, 'invalid']);
      });
    }
    expect(fake.calls).toEqual([]);
  });

  it('admin only, with the CSRF token; rate limited', async () => {
    // a friend, invited and signed in
    const inv = await env.app.inject({ method: 'POST', url: '/api/admin/invites', cookies: s.cookies, headers: { 'x-csrf-token': s.csrf }, payload: { role: 'friend', ttlHours: 1 } });
    env.claims.current = { sub: 'sub-gpu-friend', email: 'gpu-friend@example.com', name: 'Fr', groups: [] };
    const l = await env.app.inject(`/auth/login?invite=${inv.json().link.split('/').pop()}`);
    const st = l.cookies.find((x) => x.name === 'ff_oidc')!.value;
    const cb = await env.app.inject({ url: `/auth/callback?state=${st}&code=c`, cookies: { ff_oidc: st } });
    const friend = { ff_sid: cb.cookies.find((x) => x.name === 'ff_sid')!.value };
    env.claims.current = ADMIN;
    await withApp(async (call) => {
      expect((await call('POST', '/api/admin/livetv/gpu', { mode: 'dri' }, { csrf: false })).statusCode).toBe(403);
      expect((await call('POST', '/api/admin/livetv/gpu', { mode: 'dri' }, { cookies: friend })).statusCode).toBe(403);
      expect((await call('GET', '/api/admin/livetv/gpu', undefined, { cookies: friend })).statusCode).toBe(403);
      expect((await call('POST', '/api/admin/livetv/gpu', { mode: 'dri' }, { cookies: {} })).statusCode).toBe(401);
      expect(fake.calls).toEqual([]);
      for (let i = 0; i < 5; i++) expect((await call('POST', '/api/admin/livetv/gpu', { mode: 'off' })).statusCode).toBe(200);
      expect((await call('POST', '/api/admin/livetv/gpu', { mode: 'off' })).statusCode).toBe(429);
    });
  });
});

describe('GET /api/admin/livetv/gpu (what the host has, for the preselection)', () => {
  it('a render node (its vendor) and the NVIDIA runtime from the updater\'s gpu helper; never a group id or a path', async () => {
    await withApp(async (call) => {
      const r = await call('GET', '/api/admin/livetv/gpu');
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ dri: { found: true, vendor: 'intel' }, nvidia: false });
      expect(r.headers['cache-control']).toBe('no-store');
      expect(posts()).toEqual([{ method: 'POST', path: '/v1/mediaserver', body: '{"op":"gpu"}', sigOk: true }]);
      fake.dri = [{ node: 'renderD129', gid: 44, vendor: 'other' }, { node: 'renderD128', gid: 44, vendor: 'amd' }, { node: '../card0', gid: 0, vendor: 'intel' }];
      fake.nvidia = true;
      expect((await call('GET', '/api/admin/livetv/gpu')).json()).toEqual({ dri: { found: true, vendor: 'amd' }, nvidia: true });
      fake.dri = [{ node: 'renderD128', gid: 44, vendor: 'other' }];
      expect((await call('GET', '/api/admin/livetv/gpu')).json()).toEqual({ dri: { found: true, vendor: 'other' }, nvidia: true });
      fake.dri = 'x' as never;
      expect((await call('GET', '/api/admin/livetv/gpu')).json()).toEqual({ dri: { found: false, vendor: null }, nvidia: true });
      setCfg({ UPDATER_URL: undefined });
      const none = await call('GET', '/api/admin/livetv/gpu');
      expect([none.statusCode, none.json()]).toEqual([409, { error: 'no_updater' }]);
    });
  });
});

describe('what the backend reads from the updater', () => {
  it('GET /api/admin/livetv/state carries the switch (null for an updater from before it)', async () => {
    fake.gpu = { mode: 'dri', chosen: true, applied: null, manual: null, error: 'gpu_missing' };
    await withApp(async (call) => {
      expect((await call('GET', '/api/admin/livetv/state')).json().updater.gpu).toEqual({ mode: 'dri', chosen: true, applied: null, manual: null, error: 'gpu_missing' });
      fake.gpu = undefined;
      expect((await call('GET', '/api/admin/livetv/state')).json().updater.gpu).toBeNull();
    });
  });

  it('parseLivetvGpu keeps known values only', () => {
    expect(parseLivetvGpu({ mode: 'nvidia', chosen: true, applied: 'nvidia', manual: 'dri', error: 'nvidia_missing', extra: 1 }))
      .toEqual({ mode: 'nvidia', chosen: true, applied: 'nvidia', manual: 'dri', error: 'nvidia_missing' });
    expect(parseLivetvGpu({ mode: 'dri', chosen: 'yes', applied: 'vaapi', manual: '/dev/dri', error: 'Error: device' })).toEqual({ mode: 'dri', chosen: false, applied: null, manual: null, error: null });
    for (const bad of [null, [], 'dri', { mode: 'amd' }]) expect(parseLivetvGpu(bad)).toBeNull();
    const st = parseStatus({ channel: 'stable', livetv: { state: 'enabled', container: 'running', error: null, gpu: { mode: 'off' } }, job: { ...job, action: 'livetv-gpu' } });
    expect(st?.livetv?.gpu).toEqual({ mode: 'off', chosen: false, applied: null, manual: null, error: null });
    expect(st?.job?.action).toBe('livetv-gpu');
  });
});

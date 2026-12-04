// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { gpuLines, gpuVars, portainerGpu, renderGid } from '../src/livetv/gpu.js';
import { REDEPLOY_KEY, REDEPLOY_LOCK, lastRedeployFailed } from '../src/redeploy.js';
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
/** Portainer (API mode): the stack it answers, what it answers the stack read and the redeploy with, every call it got */
const P_KEY = testCfg.WEBHOOK_SECRET;
const P_SECRET = testCfg.INTERNAL_SECRET; // a stack variable that must go back as it is, and never reach the page
const HOOK = `https://portainer.example.com/api/stacks/webhooks/${testCfg.APP_ENC_KEY.slice(0, 12)}`;
const API = { PORTAINER_URL: 'https://portainer.example.com/', PORTAINER_API_KEY: P_KEY, PORTAINER_STACK_ID: '7', PORTAINER_WEBHOOK_URL: undefined };
const ENV0 = [{ name: 'BIND_ADDR', value: '192.0.2.10' }, { name: 'FF_TAG', value: '4.0.0' }, { name: 'LIVETV_RENDER_GID', value: '44' }, { name: 'DB_PASSWORD', value: P_SECRET }];
const GPU_FILE = 'services:\n  livetv:\n    devices: ["${LIVETV_GPU_DEVICE:-/dev/null:/dev/ff-no-gpu}"]\n    group_add: ["10001", "${LIVETV_RENDER_GID:-65534}"]\n';
const portainer = {
  stack: { Id: 7, EndpointId: 2, Env: ENV0, GitConfig: { ReferenceName: 'refs/heads/main' } } as Record<string, unknown>,
  /** putStack: the stack status the redeploy answers with (1 active, 3 deploying as Portainer 2.36+ answers, 4 error) */
  readStatus: 200, putStatus: 200, putStack: 1,
  /** a web-editor stack's compose file (GET /api/stacks/{id}/file): compose.prod.yaml's two GPU lines on livetv by default */
  file: GPU_FILE,
  calls: [] as Array<{ method: string; url: string; key: string | undefined; redirect: RequestRedirect | undefined; body: any }>,
  reset() { Object.assign(this, { stack: { Id: 7, EndpointId: 2, Env: ENV0, GitConfig: { ReferenceName: 'refs/heads/main' } }, readStatus: 200, putStatus: 200, putStack: 1, file: GPU_FILE, calls: [] }); },
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const job = { id: JOB_ID, action: 'livetv-gpu', state: 'running', step: 'pull', from: null, to: 'latest', steps: { pull: 'running', verify: 'pending', restart: 'pending', health: 'pending', rollback: 'skipped' },
  startedAt: '2026-12-03T04:00:00.000Z', finishedAt: null, error: null };
const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const u = new URL(String(input));
  if (u.host === 'portainer.example.com') {
    const method = init?.method ?? 'GET';
    portainer.calls.push({ method, url: String(input), key: ((init?.headers ?? {}) as Record<string, string>)['x-api-key'], redirect: init?.redirect, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    if (method === 'GET' && u.pathname === '/api/stacks/7/file') return json({ StackFileContent: portainer.file });
    if (method === 'GET' && u.pathname === '/api/stacks/7') return portainer.readStatus === 200 ? json(portainer.stack) : json({ message: 'Unauthorized' }, portainer.readStatus);
    if (method === 'PUT') return portainer.putStatus === 200 ? json({ ...portainer.stack, Status: portainer.putStack }) : json({ message: 'boom' }, portainer.putStatus);
    return json({}, 404);
  }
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
  portainer.reset();
  setCfg({ UPDATER_URL: 'http://updater:7070', PORTAINER_URL: undefined, PORTAINER_API_KEY: undefined, PORTAINER_STACK_ID: undefined, PORTAINER_WEBHOOK_URL: undefined });
  await env.kv.del(REDEPLOY_KEY);
  await env.kv.del(REDEPLOY_LOCK);
  await env.pool.query("delete from audit_log where action in ('livetv.gpu', 'system.updater_start', 'system.update', 'system.update_result')");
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

describe('the switch in a Portainer stack (two stack variables instead of the updater\'s overlay)', () => {
  const portainerStack = (cfg: Record<string, unknown>) => { fake.stack = 'foreign'; setCfg(cfg); };
  const puts = () => portainer.calls.filter((c) => c.method === 'PUT');

  it('API, Git stack, dri: the full stack env goes back with exactly the two names changed (FF_TAG and the rest as they were), no pull; 202', async () => {
    portainerStack(API);
    await withApp(async (call) => {
      const r = await call('POST', '/api/admin/livetv/gpu', { mode: 'dri' });
      expect([r.statusCode, r.json()]).toEqual([202, { gpu: { mode: 'dri', chosen: true, applied: null, manual: null, error: null }, redeploy: true }]);
      expect(r.body).not.toContain(P_SECRET);
      expect(r.body).not.toContain('993');
    });
    // the render group came from the updater's gpu helper, before anything went to Portainer
    expect(posts().map((c) => c.path)).toEqual(['/v1/mediaserver']);
    expect(portainer.calls.map((c) => [c.method, c.url, c.key, c.redirect])).toEqual([
      ['GET', 'https://portainer.example.com/api/stacks/7', P_KEY, 'manual'],
      ['PUT', 'https://portainer.example.com/api/stacks/7/git/redeploy?endpointId=2', P_KEY, 'manual'],
    ]);
    expect(puts()[0]!.body).toEqual({
      repositoryReferenceName: 'refs/heads/main', prune: false, pullImage: false, repullImageAndRedeploy: false,
      env: [{ name: 'BIND_ADDR', value: '192.0.2.10' }, { name: 'FF_TAG', value: '4.0.0' }, { name: 'LIVETV_RENDER_GID', value: '993' }, { name: 'DB_PASSWORD', value: P_SECRET },
        { name: 'LIVETV_GPU_DEVICE', value: '/dev/dri:/dev/dri' }],
    });
    // audited as the switch with the mode and the outcome only (not as an update); no update record, the slot free again on the answer
    expect(await audits('livetv.gpu')).toEqual([{ mode: 'dri', outcome: 'started' }]);
    expect([...await audits('system.update'), ...await audits('system.update_result')]).toEqual([]);
    expect([await env.kv.get(REDEPLOY_KEY), await env.kv.get(REDEPLOY_LOCK)]).toEqual([null, null]);
  });

  it('the slot is held only until Portainer answers, whatever the stack status: a "deploying" answer (2.36+) and a second switch right away', async () => {
    portainerStack(API);
    portainer.putStack = 3;
    await withApp(async (call) => {
      expect((await call('POST', '/api/admin/livetv/gpu', { mode: 'dri' })).statusCode).toBe(202);
      expect(await env.kv.get(REDEPLOY_LOCK)).toBeNull();
      const again = await call('POST', '/api/admin/livetv/gpu', { mode: 'off' });
      expect([again.statusCode, again.json().redeploy]).toEqual([202, true]);
    });
    expect(puts().length).toBe(2);
    expect(await env.kv.get(REDEPLOY_KEY)).toBeNull();
    // Admin -> Update has nothing to follow
    await withApp(async (call) => expect((await call('GET', '/api/admin/updater')).json().redeploy).toBeNull());
  });

  it('a refused GPU redeploy (a 4xx, or a stack in error) is no failed update: no record, lastRedeployFailed stays false, the slot free', async () => {
    portainerStack(API);
    portainer.putStatus = 409;
    await withApp(async (call) => expect((await call('POST', '/api/admin/livetv/gpu', { mode: 'dri' })).json()).toEqual({ error: 'portainer', status: 409, step: 'redeploy' }));
    portainer.putStatus = 200; portainer.putStack = 4;
    await withApp(async (call) => expect((await call('POST', '/api/admin/livetv/gpu', { mode: 'dri' })).json()).toEqual({ error: 'portainer', status: null, step: 'deploy' }));
    expect(await lastRedeployFailed(env.ctx)).toBe(false);
    expect([await env.kv.get(REDEPLOY_KEY), await env.kv.get(REDEPLOY_LOCK)]).toEqual([null, null]);
    expect(await audits('livetv.gpu')).toEqual([{ mode: 'dri', outcome: 'portainer' }, { mode: 'dri', outcome: 'portainer' }]);
  });

  it('API, web editor stack, off: both names removed, a stack without FF_TAG gets none; PUT /api/stacks/{id} with the stack file', async () => {
    portainerStack(API);
    portainer.stack = { Id: 7, EndpointId: 2, Env: [{ name: 'LIVETV_GPU_DEVICE', value: '/dev/dri:/dev/dri' }, { name: 'BIND_ADDR', value: '192.0.2.10' }, { name: 'LIVETV_RENDER_GID', value: '44' }], GitConfig: null };
    await withApp(async (call) => {
      const r = await call('POST', '/api/admin/livetv/gpu', { mode: 'off' });
      expect([r.statusCode, r.json()]).toEqual([202, { gpu: { mode: 'off', chosen: false, applied: null, manual: null, error: null }, redeploy: true }]);
    });
    // off asks the updater nothing
    expect(posts()).toEqual([]);
    expect(portainer.calls.map((c) => [c.method, c.url])).toEqual([
      ['GET', 'https://portainer.example.com/api/stacks/7'], ['GET', 'https://portainer.example.com/api/stacks/7/file'], ['PUT', 'https://portainer.example.com/api/stacks/7?endpointId=2'],
    ]);
    expect(puts()[0]!.body).toEqual({ stackFileContent: GPU_FILE, env: [{ name: 'BIND_ADDR', value: '192.0.2.10' }], prune: false, pullImage: false, repullImageAndRedeploy: false });
    expect(await audits('livetv.gpu')).toEqual([{ mode: 'off', outcome: 'started' }]);
  });

  it('a web-editor stack whose compose file lacks the two GPU lines: 409 gpu_compose_lines, no PUT (it would change nothing), the slot free', async () => {
    portainerStack(API);
    portainer.stack = { Id: 7, EndpointId: 2, Env: [{ name: 'BIND_ADDR', value: '192.0.2.10' }], GitConfig: null };
    portainer.file = 'services:\n  livetv:\n    image: ghcr.io/example/livetv\n';
    await withApp(async (call) => {
      for (const mode of ['dri', 'off']) {
        const r = await call('POST', '/api/admin/livetv/gpu', { mode });
        expect([r.statusCode, r.json()], mode).toEqual([409, { error: 'gpu_compose_lines' }]);
        expect(r.body).not.toContain('livetv:');
      }
    });
    expect(portainer.calls.map((c) => [c.method, c.url])).toEqual([
      ['GET', 'https://portainer.example.com/api/stacks/7'], ['GET', 'https://portainer.example.com/api/stacks/7/file'],
      ['GET', 'https://portainer.example.com/api/stacks/7'], ['GET', 'https://portainer.example.com/api/stacks/7/file'],
    ]);
    expect([await env.kv.get(REDEPLOY_KEY), await env.kv.get(REDEPLOY_LOCK)]).toEqual([null, null]);
    expect(await audits('livetv.gpu')).toEqual([{ mode: 'dri', outcome: 'gpu_compose_lines' }, { mode: 'off', outcome: 'gpu_compose_lines' }]);
    // the plain `${LIVETV_GPU_DEVICE}` form counts as the lines too
    portainer.calls = [];
    portainer.file = 'services:\n  livetv:\n    devices: ["${LIVETV_GPU_DEVICE}"]\n';
    await withApp(async (call) => expect((await call('POST', '/api/admin/livetv/gpu', { mode: 'dri' })).statusCode).toBe(202));
    expect(puts().length).toBe(1);
  });

  it('a LIVETV_GPU_DEVICE set by hand in the stack env is never overwritten: 409 gpu_manual before the PUT; empty counts as unset', async () => {
    portainerStack(API);
    for (const mode of ['dri', 'off']) {
      portainer.reset();
      portainer.stack = { ...portainer.stack, Env: [...ENV0, { name: 'LIVETV_GPU_DEVICE', value: '/dev/dri/renderD129:/dev/dri/renderD129' }] };
      await withApp(async (call) => {
        const r = await call('POST', '/api/admin/livetv/gpu', { mode });
        expect([r.statusCode, r.json()], mode).toEqual([409, { error: 'gpu_manual' }]);
        expect(r.body).not.toContain('renderD129');
      });
      expect(portainer.calls.map((c) => c.method), mode).toEqual(['GET']);
      expect([await env.kv.get(REDEPLOY_KEY), await env.kv.get(REDEPLOY_LOCK)], mode).toEqual([null, null]);
    }
    expect(await audits('livetv.gpu')).toEqual([{ mode: 'dri', outcome: 'gpu_manual' }, { mode: 'off', outcome: 'gpu_manual' }]);
    // the switch's own value and an empty one (compose's `:-` reads it as unset) are the switch's to change
    for (const value of ['/dev/dri:/dev/dri', '']) {
      portainer.reset();
      portainer.stack = { ...portainer.stack, Env: [{ name: 'LIVETV_GPU_DEVICE', value }, { name: 'FF_TAG', value: '4.0.0' }] };
      await withApp(async (call) => expect((await call('POST', '/api/admin/livetv/gpu', { mode: 'dri' })).statusCode, value).toBe(202));
      expect(puts()[0]!.body.env, value).toEqual([{ name: 'LIVETV_GPU_DEVICE', value: '/dev/dri:/dev/dri' }, { name: 'FF_TAG', value: '4.0.0' }, { name: 'LIVETV_RENDER_GID', value: '993' }]);
    }
  });

  it('a render group compose.prod.yaml already gives livetv (10001, 65534) is never written: LIVETV_RENDER_GID left unset', async () => {
    portainerStack(API);
    for (const gid of [10001, 65534]) {
      portainer.reset();
      await env.kv.del(REDEPLOY_KEY); await env.kv.del(REDEPLOY_LOCK);
      fake.dri = [{ node: 'renderD128', gid, vendor: 'intel' }];
      await withApp(async (call) => expect((await call('POST', '/api/admin/livetv/gpu', { mode: 'dri' })).statusCode).toBe(202));
      expect(puts()[0]!.body.env, String(gid)).toEqual([{ name: 'BIND_ADDR', value: '192.0.2.10' }, { name: 'FF_TAG', value: '4.0.0' }, { name: 'DB_PASSWORD', value: P_SECRET },
        { name: 'LIVETV_GPU_DEVICE', value: '/dev/dri:/dev/dri' }]);
    }
  });

  it('webhook only: 409 gpu_env_needed with the lines to add; Portainer is never called and the redeploy slot stays free', async () => {
    portainerStack({ PORTAINER_WEBHOOK_URL: HOOK });
    await withApp(async (call) => {
      const on = await call('POST', '/api/admin/livetv/gpu', { mode: 'dri' });
      expect([on.statusCode, on.json()]).toEqual([409, { error: 'gpu_env_needed', lines: ['LIVETV_GPU_DEVICE=/dev/dri:/dev/dri', 'LIVETV_RENDER_GID=993'] }]);
      const off = await call('POST', '/api/admin/livetv/gpu', { mode: 'off' });
      expect([off.statusCode, off.json()]).toEqual([409, { error: 'gpu_env_needed', lines: [] }]);
      expect(on.body + off.body).not.toContain('webhooks');
    });
    expect(portainer.calls).toEqual([]);
    expect([await env.kv.get(REDEPLOY_LOCK), await env.kv.get(REDEPLOY_KEY)]).toEqual([null, null]);
    expect(await audits('livetv.gpu')).toEqual([{ mode: 'dri', outcome: 'gpu_env_needed' }, { mode: 'off', outcome: 'gpu_env_needed' }]);
  });

  it('refused before any Portainer call: no render node, group 0 only, NVIDIA (by hand in Portainer), the redeploy slot taken, neither way set up', async () => {
    const cases: Array<[() => Promise<void> | void, number, string]> = [
      [() => { fake.dri = []; }, 409, 'gpu_missing'],
      [() => { fake.dri = [{ node: 'card0', gid: 44, vendor: 'intel' }]; }, 409, 'gpu_missing'],
      [() => { fake.dri = [{ node: 'renderD128', gid: 0, vendor: 'intel' }]; }, 409, 'gpu_group'],
      [() => { fake.nvidia = true; }, 409, 'gpu_manual_portainer'],
      [async () => { await env.kv.setnx(REDEPLOY_LOCK, 'f'.repeat(16), 60); }, 409, 'busy'],
      [() => { setCfg({ PORTAINER_URL: undefined, PORTAINER_API_KEY: undefined, PORTAINER_STACK_ID: undefined }); }, 409, 'foreign_stack'],
    ];
    for (const [arrange, status, error] of cases) {
      fake.reset(); portainer.reset();
      await env.kv.del(REDEPLOY_LOCK);
      portainerStack(API);
      await arrange();
      const mode = error === 'gpu_manual_portainer' ? 'nvidia' : 'dri';
      await withApp(async (call) => {
        const r = await call('POST', '/api/admin/livetv/gpu', { mode });
        expect([r.statusCode, r.json()], error).toEqual([status, { error }]);
      });
      expect(portainer.calls, error).toEqual([]);
      // the updater's own switch is never asked for a Portainer stack
      expect(posts().filter((c) => c.path === '/v1/livetv'), error).toEqual([]);
    }
    expect((await audits('livetv.gpu')).map((m) => m.outcome)).toEqual(['gpu_missing', 'gpu_missing', 'gpu_group', 'gpu_manual_portainer', 'busy', 'foreign_stack']);
  });

  it('Portainer refuses: 502 with the code, status and step as Admin -> Update shows them (never its text); the slot is free again', async () => {
    portainerStack(API);
    portainer.putStatus = 500;
    await withApp(async (call) => {
      const r = await call('POST', '/api/admin/livetv/gpu', { mode: 'dri' });
      expect([r.statusCode, r.json()]).toEqual([502, { error: 'portainer', status: 500, step: 'redeploy' }]);
      expect(r.body).not.toContain('boom');
      portainer.reset(); portainer.readStatus = 401;
      const g = await call('POST', '/api/admin/livetv/gpu', { mode: 'off' });
      expect([g.statusCode, g.json()]).toEqual([502, { error: 'portainer', status: 401, step: 'stack' }]);
    });
    expect(await env.kv.get(REDEPLOY_LOCK)).toBeNull();
    expect((await audits('livetv.gpu')).map((m) => m.outcome)).toEqual(['portainer', 'portainer']);
  });

  it('a stack env that is not a list is never replaced by the two names alone', async () => {
    portainerStack(API);
    portainer.stack = { Id: 7, EndpointId: 2, Env: { BIND_ADDR: '192.0.2.10' }, GitConfig: null };
    await withApp(async (call) => {
      const r = await call('POST', '/api/admin/livetv/gpu', { mode: 'off' });
      expect([r.statusCode, r.json()]).toEqual([502, { error: 'portainer', status: null, step: 'stack' }]);
    });
    expect(puts()).toEqual([]);
  });

  it('GET state: the choice from the stack env (only the two names), which way applies; never a value, a gid or Portainer data', async () => {
    portainerStack(API);
    portainer.stack = { ...portainer.stack, Env: [...ENV0, { name: 'LIVETV_GPU_DEVICE', value: '/dev/dri:/dev/dri' }] };
    await withApp(async (call) => {
      const r = await call('GET', '/api/admin/livetv/state');
      expect(r.json().updater).toMatchObject({ stack: 'foreign', portainer: 'api', gpu: { mode: 'dri', chosen: true, applied: null, manual: null, error: null } });
      for (const leak of [P_SECRET, P_KEY, '192.0.2.10', '4.0.0', '/dev/dri', 'portainer.example.com']) expect(r.body, leak).not.toContain(leak);
      // read at most every 10 s (the page polls)
      expect(portainer.calls.length).toBe(1);
      await call('GET', '/api/admin/livetv/state');
      expect(portainer.calls.length).toBe(1);
    });
    await withApp(async (call) => {
      portainer.readStatus = 500;
      expect((await call('GET', '/api/admin/livetv/state')).json().updater).toMatchObject({ portainer: 'api', gpu: { mode: 'off', chosen: false, error: 'portainer' } });
    });
    portainerStack({ ...API, PORTAINER_URL: undefined, PORTAINER_WEBHOOK_URL: HOOK });
    portainer.reset();
    await withApp(async (call) => {
      const r = await call('GET', '/api/admin/livetv/state');
      expect(r.json().updater).toMatchObject({ portainer: 'webhook', gpu: { mode: 'off', chosen: false, applied: null, manual: null, error: null } });
      expect(r.body).not.toContain('webhooks');
    });
    expect(portainer.calls).toEqual([]);
    // the own stack: the updater's switch, no Portainer way
    fake.stack = 'own';
    await withApp(async (call) => expect((await call('GET', '/api/admin/livetv/state')).json().updater).toMatchObject({ portainer: null, gpu: GPU }));
  });

  it('portainerGpu, renderGid, gpuVars, gpuLines', () => {
    const sys = (devices: string[], nvidia = false) => ({ gpu: { devices, nvidia } });
    expect(portainerGpu({ LIVETV_GPU_DEVICE: '/dev/dri:/dev/dri', LIVETV_RENDER_GID: '44' }, sys(['/dev/dri/renderD128']))).toEqual({ mode: 'dri', chosen: true, applied: 'dri', manual: null, error: null });
    expect(portainerGpu({ LIVETV_GPU_DEVICE: '/dev/dri/renderD129:/dev/dri/renderD129' }, sys(['/dev/dri/renderD129']))).toEqual({ mode: 'dri', chosen: true, applied: null, manual: 'dri', error: null });
    expect(portainerGpu({}, sys([]))).toEqual({ mode: 'off', chosen: false, applied: null, manual: null, error: null });
    // an empty value is unset (compose's `:-`): off, not a hand edit
    expect(portainerGpu({ LIVETV_GPU_DEVICE: '', LIVETV_RENDER_GID: '' }, sys([]))).toEqual({ mode: 'off', chosen: false, applied: null, manual: null, error: null });
    expect(portainerGpu({ LIVETV_GPU_DEVICE: '' }, sys(['/dev/dri/renderD128']))).toEqual({ mode: 'off', chosen: false, applied: 'dri', manual: null, error: null });
    expect(portainerGpu({ LIVETV_RENDER_GID: '44' }, null)).toEqual({ mode: 'off', chosen: true, applied: null, manual: null, error: null });
    expect(portainerGpu({}, sys([], true))).toEqual({ mode: 'off', chosen: false, applied: null, manual: 'nvidia', error: null });
    expect(portainerGpu(undefined, sys(['/dev/dri/renderD128']))).toEqual({ mode: 'dri', chosen: false, applied: 'dri', manual: null, error: null });
    expect(portainerGpu(null, sys([]))).toEqual({ mode: 'off', chosen: false, applied: null, manual: null, error: 'portainer' });
    expect(renderGid([{ node: 'renderD128', gid: 0 }, { node: 'renderD129', gid: 993 }])).toBe(993);
    expect(renderGid([{ node: 'renderD128', gid: 0 }])).toBe('gpu_group');
    expect(renderGid([{ node: 'renderD128', gid: 70000 }, { node: 'renderD129', gid: '44' }])).toBe('gpu_group');
    for (const bad of [[], 'x', null, [{ node: '../renderD128', gid: 44 }], [{ gid: 44 }]]) expect(renderGid(bad), JSON.stringify(bad)).toBe('gpu_missing');
    expect(gpuVars('dri', 993)).toEqual({ LIVETV_GPU_DEVICE: '/dev/dri:/dev/dri', LIVETV_RENDER_GID: '993' });
    expect(gpuVars('dri', 65534)).toEqual({ LIVETV_GPU_DEVICE: '/dev/dri:/dev/dri', LIVETV_RENDER_GID: null });
    expect(gpuVars('off')).toEqual({ LIVETV_GPU_DEVICE: null, LIVETV_RENDER_GID: null });
    expect(gpuLines(gpuVars('dri', 10001))).toEqual(['LIVETV_GPU_DEVICE=/dev/dri:/dev/dri']);
    expect(gpuLines(gpuVars('off'))).toEqual([]);
  });
});

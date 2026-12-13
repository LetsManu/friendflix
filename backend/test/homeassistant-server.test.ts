// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bus } from '../src/bus.js';
import { encrypt } from '../src/crypto.js';
import type { Config } from '../src/config.js';
import type { Ctx } from '../src/ctx.js';
import type { ConnectFn, MqttLike } from '../src/homeassistant/connect.js';
import { createPublisher } from '../src/homeassistant/publisher.js';
import { serverValues } from '../src/homeassistant/server.js';
import type { HealthSnapshot } from '../src/health.js';
import { cfg as baseCfg, ADMIN, makeEnv, type TestEnv } from './helpers.js';

const h = vi.hoisted(() => ({
  snap: null as unknown,
  snapFails: false,
  update: { updateAvailable: false, release: null, latest: null } as Record<string, unknown>,
  updateCalls: [] as unknown[][],
  lives: [] as unknown[],
  hang: false,
}));
vi.mock('../src/health.js', async (orig) => ({
  ...(await orig<typeof import('../src/health.js')>()),
  getSnapshot: async () => { if (h.hang) await new Promise(() => undefined); if (h.snapFails) throw new Error('down'); return h.snap; },
}));
vi.mock('../src/updates.js', async (orig) => ({
  ...(await orig<typeof import('../src/updates.js')>()),
  updateInfo: async (...a: unknown[]) => { h.updateCalls.push(a); return h.update; },
}));
vi.mock('../src/live.js', async (orig) => ({ ...(await orig<typeof import('../src/live.js')>()), listLive: async () => h.lives }));

const snap = (worst: HealthSnapshot['worst'], ids: string[] = []): HealthSnapshot => ({
  at: new Date().toISOString(), services: [], disks: [], errors: { level: 'ok', server15: 0, client15: 0, playback60: 0 }, worst,
  issues: ids.map((id) => ({ id, level: 'warn', reason: 'slow', fp: 'aaaaaaaaaaaa' })),
});

let env: TestEnv;
beforeAll(async () => { env = await makeEnv(); });
afterAll(() => env.close());
beforeEach(() => {
  h.snap = snap('ok'); h.snapFails = false; h.hang = false; h.update = { updateAvailable: false, release: null, latest: null }; h.updateCalls = []; h.lives = [];
});

describe('serverValues', () => {
  it('maps the snapshot, the update info and the counts', async () => {
    h.snap = snap('warn', ['svc:media', 'disk:downloads']);
    h.update = { updateAvailable: true, release: { version: '2.1.0' }, latest: null };
    h.lives = [{}, {}, {}];
    await env.pool.query('delete from livetv_recordings');
    expect(await serverValues(env.ctx)).toEqual({ streams: 3, systemcheck: 'warning', failing: ['svc:media', 'disk:downloads'], update: true, version: '2.1.0', recordings: 0 });
    expect(h.updateCalls).toEqual([[env.ctx]]); // the cached path: no refresh
    h.snap = snap('err', ['svc:postgres']);
    expect((await serverValues(env.ctx)).systemcheck).toBe('error');
    h.snap = snap('off');
    expect((await serverValues(env.ctx)).systemcheck).toBe('ok');
  });

  it('a failing source falls back to neutral values', async () => {
    h.snapFails = true;
    expect(await serverValues(Object.create(env.ctx) as Ctx)).toEqual({ streams: 0, systemcheck: 'ok', failing: [], update: false, version: null, recordings: 0 });
  });
});

describe('status route', () => {
  it('is off for a fresh instance, admin only', async () => {
    const admin = await env.login(ADMIN);
    await env.pool.query("insert into users(id, authentik_sub, email, name, role, jellyfin_user_id, jellyfin_username, jellyfin_pw_enc) values (gen_random_uuid(),'sub-fritz','fritz@example.com','Fritz','friend','jffritz','Fritz',$1) on conflict do nothing", [encrypt(env.ctx.encKey, 'pw')]);
    const fritz = await env.login({ sub: 'sub-fritz', email: 'fritz@example.com', name: 'Fritz', groups: [] });
    const as = (s: typeof admin) => env.app.inject({ method: 'GET', url: '/api/admin/homeassistant/status', cookies: s.cookies });
    const ok = await as(admin);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ state: 'off', since: expect.any(String) });
    await env.kv.set('ha:status', JSON.stringify({ state: 'error', error: 'unreachable', since: '2026-12-13T10:00:00.000Z' }), 60);
    expect((await as(admin)).json()).toEqual({ state: 'error', error: 'unreachable', since: '2026-12-13T10:00:00.000Z' });
    await env.kv.del('ha:status');
    expect((await as(fritz)).statusCode).toBe(403);
    expect((await env.app.inject({ method: 'GET', url: '/api/admin/homeassistant/status' })).statusCode).toBe(401);
  });
});

describe('publisher server sensors and events', () => {
  interface Pub { topic: string; payload: string; qos: number; retain: boolean }
  let pubs: Pub[];
  let client: MqttLike & { emit(ev: string): void };
  let clock = 5_000_000;
  let inflight = 0;
  let ctx: Ctx;
  const conf: Config = { ...baseCfg, HA_ENABLED: 'true', HA_MQTT_HOST: '192.0.2.10' } as Config;
  const connect: ConnectFn = () => {
    const hs = new Map<string, ((...a: unknown[]) => void)[]>();
    const c: MqttLike & { emit(ev: string): void } = {
      connected: false,
      publish: (topic, payload, o, cb) => { pubs.push({ topic, payload: String(payload), qos: o.qos ?? 0, retain: !!o.retain }); cb?.(); },
      subscribe: (_t, cb) => { cb?.(null); },
      unsubscribe: () => undefined,
      on: (ev, f) => { hs.set(ev, [...(hs.get(ev) ?? []), f as (...a: unknown[]) => void]); },
      end: (_f, cb) => { cb?.(); },
      emit: (ev) => { for (const f of hs.get(ev) ?? []) f(); },
    };
    client = c;
    return c;
  };
  const settle = async () => {
    for (let quiet = 0; quiet < 25;) {
      await new Promise((r) => setImmediate(r));
      quiet = inflight > 0 ? 0 : quiet + 1;
    }
  };
  const step = async (ms: number) => {
    for (let left = ms; left > 0; left -= 1000) {
      clock += 1000;
      await vi.advanceTimersByTimeAsync(1000);
      await settle();
    }
  };
  const on = (t: string) => pubs.filter((p) => p.topic === t);

  beforeEach(() => {
    pubs = [];
    const db = { query: (...a: unknown[]) => { inflight++; return (env.pool.query as (...x: unknown[]) => Promise<unknown>)(...a).finally(() => { inflight--; }); } };
    ctx = { get cfg() { return conf; }, kv: env.kv, db } as unknown as Ctx;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('publishes the values on connect, again only on change or after 5 min', async () => {
    h.snap = snap('warn', ['svc:media']);
    h.update = { updateAvailable: true, release: { version: '2.1.0' }, latest: null };
    h.lives = [{}, {}];
    const p = createPublisher(ctx, { connect, now: () => clock });
    await p.start();
    client.emit('connect');
    await step(2000);
    expect(on('friendflix/server/streams')).toEqual([{ topic: 'friendflix/server/streams', payload: '2', qos: 1, retain: true }]);
    expect(on('friendflix/server/systemcheck').map((x) => x.payload)).toEqual(['warning']);
    expect(JSON.parse(on('friendflix/server/systemcheck/attributes')[0]!.payload)).toEqual({ failing: ['svc:media'] });
    expect(on('friendflix/server/update').map((x) => x.payload)).toEqual(['ON']);
    expect(JSON.parse(on('friendflix/server/update/attributes')[0]!.payload)).toEqual({ latest_version: '2.1.0' });
    expect(on('friendflix/server/recordings').map((x) => x.payload)).toEqual(['0']);
    await step(120_000); // two checks, nothing changed
    expect(on('friendflix/server/streams')).toHaveLength(1);
    h.lives = [{}];
    await step(60_000);
    expect(on('friendflix/server/streams').map((x) => x.payload)).toEqual(['2', '1']);
    expect(on('friendflix/server/systemcheck')).toHaveLength(1);
    h.snapFails = true; // a failing source keeps its last value: nothing published for it, nothing thrown
    h.lives = [];
    await step(60_000);
    expect(on('friendflix/server/systemcheck')).toHaveLength(1);
    expect(on('friendflix/server/streams').map((x) => x.payload)).toEqual(['2', '1', '0']);
    await step(120_000); // 5 min since the first publish: everything again
    expect(on('friendflix/server/update')).toHaveLength(2);
    await p.stop();
  });

  it('a failing update source is asked once per 10 min, not every tick', async () => {
    h.update = { updateAvailable: null, release: null, latest: null, error: 'github_unreachable' };
    const p = createPublisher(ctx, { connect, now: () => clock });
    await p.start();
    client.emit('connect');
    await step(2000);
    await step(60_000);
    await step(60_000);
    expect(h.updateCalls).toHaveLength(1);
    expect(on('friendflix/server/update')).toEqual([]);
    await step(600_000);
    expect(h.updateCalls).toHaveLength(2);
    await p.stop();
  });

  it('a server source that never resolves does not hold the playback tick', async () => {
    h.hang = true;
    const u = await env.pool.query<{ id: string }>("insert into users(id, authentik_sub, email, name, role, jellyfin_user_id, jellyfin_username, jellyfin_pw_enc) values (gen_random_uuid(),'sub-hang',null,'Anna Beispiel','friend','jfhang','anna','x') returning id");
    await env.pool.query("insert into devices(user_id, device_id, label, name, client, ha, approved) values ($1, 'device-raw-id-hang-0000000000', 'Browser', 'Wohnzimmer TV', 'tizen', true, true)", [u.rows[0]!.id]);
    const p = createPublisher(ctx, { connect, now: () => clock });
    await p.start();
    client.emit('connect');
    await step(4000);
    expect(pubs.filter((x) => /^friendflix\/device\/[0-9a-f]+\/playback$/.test(x.topic)).map((x) => x.payload)).toEqual(['idle']);
    expect(on('friendflix/server/streams')).toEqual([]);
    h.hang = false;
    await p.stop();
    await env.pool.query("delete from users where authentik_sub = 'sub-hang'");
  });

  it('a request or a finished recording becomes a server event without a user field', async () => {
    const p = createPublisher(ctx, { connect, now: () => clock });
    await p.start();
    client.emit('connect');
    await step(2000);
    bus.emitT('ha.event', { type: 'request_available', title: 'Dunmoor (2021)', mediaType: 'movie' });
    bus.emitT('ha.event', { type: 'recording_finished', title: 'Sternstunde Physik', channel: 'Nordlicht' });
    const ev = on('friendflix/server/event');
    expect(ev.map((e) => [e.qos, e.retain])).toEqual([[0, false], [0, false]]);
    expect(JSON.parse(ev[0]!.payload)).toEqual({ event_type: 'request_available', title: 'Dunmoor (2021)', type: 'movie' });
    expect(JSON.parse(ev[1]!.payload)).toEqual({ event_type: 'recording_finished', title: 'Sternstunde Physik', channel: 'Nordlicht' });
    await p.stop();
    bus.emitT('ha.event', { type: 'request_available', title: 'Nach dem Stopp' });
    expect(on('friendflix/server/event')).toHaveLength(2);
  });

  it('a kids profile\'s finished recording publishes only while kids profiles are reported', async () => {
    const p = createPublisher(ctx, { connect, now: () => clock });
    await p.start();
    client.emit('connect');
    await step(2000);
    try {
      bus.emitT('ha.event', { type: 'recording_finished', title: 'Die Sendung mit dem Biber', channel: 'Kinderkanal', kids: true });
      expect(on('friendflix/server/event')).toEqual([]);
      conf.HA_KIDS = 'true';
      bus.emitT('ha.event', { type: 'recording_finished', title: 'Die Sendung mit dem Biber', channel: 'Kinderkanal', kids: true });
      const ev = on('friendflix/server/event');
      expect(ev).toHaveLength(1);
      // no kids marker in the payload, the same shape as any other recording
      expect(JSON.parse(ev[0]!.payload)).toEqual({ event_type: 'recording_finished', title: 'Die Sendung mit dem Biber', channel: 'Kinderkanal' });
    } finally {
      conf.HA_KIDS = baseCfg.HA_KIDS;
      await p.stop();
    }
  });
});

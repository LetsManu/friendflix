// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import type { Ctx } from '../src/ctx.js';
import type { ConnectFn, HaConn, MqttLike } from '../src/homeassistant/connect.js';
import { AVAIL, deviceKey, deviceTopics, discovery, serverDiscovery } from '../src/homeassistant/model.js';
import { createPublisher, readStatus } from '../src/homeassistant/publisher.js';
import { MemoryKV } from '../src/kv.js';
import { setLive, type Live } from '../src/live.js';
import { cfg as baseCfg, resetDb } from './helpers.js';

const PASSWORD = 'geheim-passwort-4711';
const PREFIX = 'homeassistant';
const on = (o: Partial<Config> = {}): Config =>
  ({ ...baseCfg, HA_ENABLED: 'true', HA_MQTT_HOST: '192.0.2.10', HA_MQTT_USER: 'friendflix', HA_MQTT_PASSWORD: PASSWORD, ...o });

interface Op { kind: 'pub' | 'sub' | 'unsub' | 'end'; topic?: string; payload?: string; qos?: 0 | 1; retain?: boolean; force?: boolean; client: number }
type Handler = (...a: unknown[]) => void;
interface FakeClient extends MqttLike { n: number; conn: HaConn; will?: { topic: string; payload: string }; emit(ev: string, ...a: unknown[]): void }

/** a fake broker connection per connect() call; every call of every client lands in `ops`, in order */
function broker() {
  const ops: Op[] = [];
  const clients: FakeClient[] = [];
  const connect: ConnectFn = (conn, will) => {
    const h = new Map<string, Handler[]>();
    const n = clients.length;
    const c: FakeClient = {
      n, conn, ...(will ? { will } : {}), connected: false,
      publish: (topic, payload, o, cb) => { ops.push({ kind: 'pub', topic, payload, qos: o.qos, retain: o.retain, client: n }); cb?.(); },
      subscribe: (topic, cb) => { ops.push({ kind: 'sub', topic, client: n }); cb?.(null); },
      unsubscribe: (topic) => { ops.push({ kind: 'unsub', topic, client: n }); },
      on: (ev, f) => { h.set(ev, [...(h.get(ev) ?? []), f]); },
      end: (force, cb) => { ops.push({ kind: 'end', force: !!force, client: n }); c.connected = false; cb?.(); },
      emit: (ev, ...a) => {
        if (ev === 'connect') c.connected = true;
        if (ev === 'close') c.connected = false;
        for (const f of h.get(ev) ?? []) f(...a);
      },
    };
    clients.push(c);
    return c;
  };
  const pubs = (from = 0) => ops.slice(from).filter((o) => o.kind === 'pub');
  return { connect, ops, clients, last: () => clients.at(-1)!, pubs };
}

let pool: pg.Pool;
let inflight = 0;
let conf: Config;
let kv: MemoryKV;
let ctx: Ctx;
let clock = 1_000_000;
const now = () => clock;
const logs: { o: object; m: string }[] = [];
const log = { warn: (o: object, m: string) => { logs.push({ o, m }); } };

/** lets the real Postgres I/O finish (setImmediate is not faked): 25 quiet turns with no query in flight */
async function settle(): Promise<void> {
  for (let quiet = 0; quiet < 25;) {
    await new Promise((r) => setImmediate(r));
    quiet = inflight > 0 ? 0 : quiet + 1;
  }
}
/** advances the fake clock (and `now`) in 1-s steps, settling the real I/O after each */
async function step(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1000) {
    const d = Math.min(1000, left);
    clock += d;
    await vi.advanceTimersByTimeAsync(d);
    await settle();
  }
}

beforeAll(async () => { pool = await resetDb(); });
afterAll(async () => { await pool.end(); });
beforeEach(async () => {
  await pool.query('delete from users');
  await pool.query("delete from app_settings where key = 'homeassistant.salt'");
  conf = on();
  kv = new MemoryKV();
  logs.length = 0;
  const db = { query: (...a: unknown[]) => { inflight++; return (pool.query as (...x: unknown[]) => Promise<unknown>)(...a).finally(() => { inflight--; }); } };
  ctx = { get cfg() { return conf; }, kv, db } as unknown as Ctx;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});
afterEach(() => { vi.useRealTimers(); });

let users = 0;
async function addDevice(name: string | null, o: { label?: string; client?: string; ha?: boolean } = {}): Promise<{ userId: string; deviceId: string }> {
  users++;
  const u = await pool.query<{ id: string }>(
    `insert into users(id, authentik_sub, email, name, role, jellyfin_user_id, jellyfin_username, jellyfin_pw_enc)
     values (gen_random_uuid(), $1, null, 'Anna Beispiel', 'friend', $1, 'anna', 'x') returning id`, [`sub-${users}`]);
  const deviceId = `device-raw-id-${users}-0000000000`;
  await pool.query('insert into devices(user_id, device_id, label, name, client, ha, approved) values ($1, $2, $3, $4, $5, $6, true)',
    [u.rows[0]!.id, deviceId, o.label ?? 'Browser', name, o.client ?? 'tizen', o.ha ?? true]);
  return { userId: u.rows[0]!.id, deviceId };
}
const salt = async () => (await pool.query<{ s: string }>("select value #>> '{}' as s from app_settings where key = 'homeassistant.salt'")).rows[0]!.s;
const keyOf = async (d: { userId: string; deviceId: string }) => deviceKey(await salt(), d.userId, d.deviceId);
const movie = (d: { userId: string; deviceId: string }, o: Partial<Live> = {}): Live => ({
  userId: d.userId, userName: 'Anna Beispiel', profileName: 'Anna Beispiel', itemId: 'item1', title: 'Der lange Film', type: 'Movie',
  positionTicks: 0, runtimeTicks: 72_000_000_000, isPaused: false, playSessionId: 'ps-1', updatedAt: 1, source: 'portal', deviceId: d.deviceId, ...o,
});
const playback = (key: string) => `friendflix/device/${key}/playback`;
const attributes = (key: string) => `friendflix/device/${key}/attributes`;
const event = (key: string) => `friendflix/device/${key}/event`;

/** a publisher started and connected; its first (baseline) tick ran */
async function running(b = broker()) {
  const p = createPublisher(ctx, { connect: b.connect, now, log });
  await p.start();
  b.last().emit('connect');
  await step(2000);
  return { p, b };
}

describe('Home Assistant publisher', () => {
  it('connect publishes online and discovery for an opted-in device', async () => {
    const d = await addDevice('Wohnzimmer TV', { client: 'tizen' });
    await addDevice('Küche', { ha: false });
    const b = broker();
    const p = createPublisher(ctx, { connect: b.connect, now, log });
    await p.start();
    expect(b.clients).toHaveLength(1);
    expect(b.last().will).toEqual({ topic: AVAIL, payload: 'offline' });
    expect(b.last().conn).toMatchObject({ host: '192.0.2.10', prefix: PREFIX });
    expect(await readStatus(ctx)).toMatchObject({ state: 'connecting' });
    b.last().emit('connect');
    const key = await keyOf(d);
    expect(b.ops[0]).toMatchObject({ kind: 'pub', topic: AVAIL, payload: 'online', qos: 1, retain: true });
    expect(b.ops.filter((o) => o.kind === 'sub').map((o) => o.topic)).toEqual([`${PREFIX}/status`, `${PREFIX}/+/friendflix/+/config`]);
    const want = [...discovery(PREFIX, 'de', { key, userId: d.userId, deviceId: d.deviceId, name: 'Wohnzimmer TV', client: 'tizen' }), ...serverDiscovery(PREFIX, 'de')];
    const configs = b.pubs().filter((o) => o.topic!.endsWith('/config'));
    expect(configs.map((o) => [o.topic, o.payload]).sort()).toEqual(want.map((w) => [w.topic, w.payload]).sort());
    expect(configs.every((o) => o.qos === 1 && o.retain)).toBe(true);
    expect(await readStatus(ctx)).toMatchObject({ state: 'connected' });
    await step(2000); // the first tick publishes the idle state
    expect(b.pubs().filter((o) => o.topic === playback(key)).map((o) => o.payload)).toEqual(['idle']);
    await p.stop();
  });

  it('starts a movie: retained playing and one started event', async () => {
    const d = await addDevice('Wohnzimmer TV');
    const { p, b } = await running();
    const key = await keyOf(d);
    const from = b.ops.length;
    await setLive(ctx, movie(d));
    await step(2000);
    const st = b.pubs(from).filter((o) => o.topic === playback(key));
    expect(st).toEqual([expect.objectContaining({ payload: 'playing', qos: 1, retain: true })]);
    const at = b.pubs(from).find((o) => o.topic === attributes(key))!;
    expect(at).toMatchObject({ qos: 1, retain: true });
    expect(JSON.parse(at.payload!)).toMatchObject({ type: 'movie', title: 'Der lange Film', device: 'Wohnzimmer TV', device_key: key });
    const ev = b.pubs(from).filter((o) => o.topic === event(key));
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ qos: 0, retain: false });
    expect(JSON.parse(ev[0]!.payload!)).toMatchObject({ event_type: 'started', type: 'movie', title: 'Der lange Film' });
    await step(2000); // nothing changed: nothing published
    expect(b.pubs(from).filter((o) => o.topic === event(key))).toHaveLength(1);
    await p.stop();
  });

  it('a session already playing at start publishes its state without a started event', async () => {
    const d = await addDevice('Wohnzimmer TV');
    await setLive(ctx, movie(d));
    const { p, b } = await running();
    const key = await keyOf(d);
    expect(b.pubs().filter((o) => o.topic === playback(key)).map((o) => o.payload)).toEqual(['playing']);
    expect(b.pubs().filter((o) => o.topic === event(key))).toEqual([]);
    await p.stop();
  });

  it('backs off and keeps the latest state only', async () => {
    const d = await addDevice('Wohnzimmer TV');
    const { p, b } = await running();
    const key = await keyOf(d);
    b.last().emit('error', Object.assign(new Error(`connect ECONNREFUSED ${PASSWORD}`), { code: 'ECONNREFUSED' }));
    b.last().emit('close');
    expect(await readStatus(ctx)).toMatchObject({ state: 'error', error: 'unreachable' });
    // while down: two state changes, the last one wins; the events of the outage are dropped
    await setLive(ctx, movie(d));
    const waits: number[] = [];
    for (const wait of [2, 4, 8, 16, 32, 60, 60]) {
      const n = b.clients.length;
      await step(wait * 1000 - 1000);
      expect(b.clients.length, `no retry before ${wait} s`).toBe(n);
      if (wait === 8) await setLive(ctx, movie(d, { isPaused: true, updatedAt: 2 }));
      await step(1000);
      expect(b.clients.length, `retry after ${wait} s`).toBe(n + 1);
      waits.push(wait);
      b.last().emit('close');
    }
    expect(waits).toEqual([2, 4, 8, 16, 32, 60, 60]);
    expect(await readStatus(ctx)).toMatchObject({ state: 'error', error: 'unreachable' }); // the last error stays until a connect
    await step(60_000);
    const from = b.ops.length;
    b.last().emit('connect');
    expect(await readStatus(ctx)).toMatchObject({ state: 'connected' });
    expect(b.pubs(from).filter((o) => o.topic === playback(key)).map((o) => o.payload)).toEqual(['paused']);
    expect(JSON.parse(b.pubs(from).find((o) => o.topic === attributes(key))!.payload!)).toMatchObject({ title: 'Der lange Film' });
    expect(b.pubs().filter((o) => o.topic === event(key))).toEqual([]); // no queued events
    // after a connect the backoff starts at 2 s again
    b.last().emit('close');
    expect(await readStatus(ctx)).toMatchObject({ state: 'connecting' });
    const n = b.clients.length;
    await step(2000);
    expect(b.clients.length).toBe(n + 1);
    await p.stop();
  });

  it('switching off clears retained topics first', async () => {
    const d = await addDevice('Wohnzimmer TV');
    await setLive(ctx, movie(d));
    const { p, b } = await running();
    const sent = new Set(b.pubs().filter((o) => o.retain && o.payload !== '' && o.topic !== AVAIL).map((o) => o.topic!));
    const values = [...sent].filter((t) => t.startsWith('friendflix/server/'));
    expect(values).toContain('friendflix/server/streams');
    expect(sent.size).toBe(2 + 5 + 2 + values.length); // device configs, server configs, device state + attributes, the server values the loop published
    const from = b.ops.length;
    conf = on({ HA_ENABLED: 'false' });
    await p.apply();
    const after = b.ops.slice(from);
    const clears = after.slice(0, sent.size);
    expect(clears.every((o) => o.kind === 'pub' && o.payload === '' && o.retain && o.qos === 1)).toBe(true);
    expect(new Set(clears.map((o) => o.topic))).toEqual(sent);
    expect(after[sent.size]).toMatchObject({ kind: 'pub', topic: AVAIL, payload: 'offline', retain: true });
    expect(after[sent.size + 1]).toMatchObject({ kind: 'end', force: false });
    expect(after).toHaveLength(sent.size + 2);
    expect(await readStatus(ctx)).toMatchObject({ state: 'off' });
    await step(10_000); // nothing runs while off
    expect(b.ops).toHaveLength(from + sent.size + 2);
    expect(b.clients).toHaveLength(1);
  });

  it('HA_KIDS alone keeps the connection', async () => {
    await addDevice('Wohnzimmer TV');
    const { p, b } = await running();
    const from = b.ops.length;
    conf = on({ HA_KIDS: 'true' });
    await p.apply();
    expect(b.clients).toHaveLength(1);
    expect(b.ops.slice(from)).toEqual([]);
    await p.stop();
  });

  for (const [what, change, prefix] of [
    ['another broker host', { HA_MQTT_HOST: 'mqtt.example.com' }, PREFIX],
    ['another discovery prefix', { HA_DISCOVERY_PREFIX: 'ha2' }, 'ha2'],
  ] as const) {
    it(`${what} clears on the old connection before the new one starts`, async () => {
      const d = await addDevice('Wohnzimmer TV');
      await setLive(ctx, movie(d));
      const { p, b } = await running();
      const key = await keyOf(d);
      const sent = new Set(b.pubs().filter((o) => o.retain && o.payload !== '' && o.topic !== AVAIL).map((o) => o.topic!));
      const from = b.ops.length;
      conf = on(change);
      await p.apply();
      const old = b.ops.slice(from).filter((o) => o.client === 0);
      expect(new Set(old.slice(0, sent.size).filter((o) => o.payload === '' && o.retain).map((o) => o.topic))).toEqual(sent);
      expect(old.slice(sent.size)).toEqual([
        expect.objectContaining({ kind: 'pub', topic: AVAIL, payload: 'offline', retain: true }),
        expect.objectContaining({ kind: 'end', force: false }),
      ]);
      expect(b.clients).toHaveLength(2);
      expect(b.last().conn).toMatchObject({ host: change.HA_MQTT_HOST ?? '192.0.2.10', prefix });
      expect(b.ops.slice(from).findIndex((o) => o.client === 1)).toBe(-1); // nothing on the new one before its connect
      b.last().emit('connect');
      const fresh = b.pubs(from).filter((o) => o.client === 1);
      expect(fresh.some((o) => o.topic === `${prefix}/sensor/friendflix/server_streams/config`)).toBe(true);
      expect(fresh.some((o) => o.topic === `${prefix}/sensor/friendflix/${key}_playback/config`)).toBe(true);
      if (prefix !== PREFIX) expect(fresh.some((o) => o.topic!.startsWith(`${PREFIX}/`))).toBe(false);
      await p.stop();
    });
  }

  for (const [what, change] of [
    ['the password', { HA_MQTT_PASSWORD: 'neues-passwort-0815' }],
    ['the user', { HA_MQTT_USER: 'ha-user' }],
    ['the port', { HA_MQTT_PORT: 1884 }],
    ['TLS', { HA_MQTT_TLS: 'true' }],
  ] as const) {
    it(`a change of ${what} reconnects without clearing and republishes`, async () => {
      const d = await addDevice('Wohnzimmer TV');
      await setLive(ctx, movie(d));
      const { p, b } = await running();
      const key = await keyOf(d);
      const from = b.ops.length;
      conf = on(change);
      await p.apply();
      expect(b.ops.slice(from).some((o) => o.kind === 'pub' && o.payload === '')).toBe(false); // no entity deleted in Home Assistant
      expect(b.ops.slice(from).filter((o) => o.client === 0)).toEqual([
        expect.objectContaining({ kind: 'pub', topic: AVAIL, payload: 'offline', retain: true }),
        expect.objectContaining({ kind: 'end', force: false }),
      ]);
      expect(b.clients).toHaveLength(2);
      expect(b.last().conn).toMatchObject({ host: '192.0.2.10', prefix: PREFIX, ...('HA_MQTT_PORT' in change ? { port: 1884 } : {}), ...('HA_MQTT_TLS' in change ? { tls: true } : {}) });
      b.last().emit('connect');
      const fresh = b.pubs(from).filter((o) => o.client === 1);
      expect(fresh[0]).toMatchObject({ topic: AVAIL, payload: 'online' });
      const want = [...discovery(PREFIX, 'de', { key, userId: d.userId, deviceId: d.deviceId, name: 'Wohnzimmer TV', client: 'tizen' }), ...serverDiscovery(PREFIX, 'de')];
      expect(fresh.filter((o) => o.topic!.endsWith('/config')).map((o) => o.topic).sort()).toEqual(want.map((w) => w.topic).sort());
      expect(fresh.find((o) => o.topic === playback(key))).toMatchObject({ payload: 'playing', retain: true });
      expect(fresh.some((o) => o.payload === '')).toBe(false);
      await step(2000); // the playback state carries over: no new started event
      expect(b.pubs(from).filter((o) => o.topic === event(key))).toEqual([]);
      await p.stop();
    });
  }

  it('removed device is cleared; a renamed one gets a new config', async () => {
    const gone = await addDevice('Wohnzimmer TV');
    const kept = await addDevice('Büro', { client: 'web' });
    const { p, b } = await running();
    const [goneKey, keptKey] = [await keyOf(gone), await keyOf(kept)];
    const from = b.ops.length;
    await pool.query('delete from devices where device_id = $1', [gone.deviceId]);
    await pool.query("update devices set name = 'Arbeitszimmer' where device_id = $1", [kept.deviceId]);
    await step(30_000);
    const after = b.pubs(from);
    const cleared = after.filter((o) => o.payload === '').map((o) => o.topic);
    expect(new Set(cleared)).toEqual(new Set(deviceTopics(PREFIX, goneKey)));
    expect(after.filter((o) => o.payload === '').every((o) => o.retain && o.qos === 1)).toBe(true);
    const renamed = after.filter((o) => o.topic === `${PREFIX}/sensor/friendflix/${keptKey}_playback/config`);
    expect(renamed).toHaveLength(1);
    expect(JSON.parse(renamed[0]!.payload!).device.name).toBe('Arbeitszimmer');
    expect(JSON.parse(after.find((o) => o.topic === attributes(keptKey))!.payload!).device).toBe('Arbeitszimmer');
    expect(after.some((o) => o.topic === playback(goneKey) && o.payload !== '')).toBe(false);
    await p.stop();
  });

  it('a device removed during an outage is cleared on reconnect', async () => {
    const gone = await addDevice('Wohnzimmer TV');
    const { p, b } = await running();
    const key = await keyOf(gone);
    b.last().emit('close');
    await pool.query('delete from devices where device_id = $1', [gone.deviceId]);
    await step(30_000);
    const from = b.ops.length;
    b.last().emit('connect');
    expect(new Set(b.pubs(from).filter((o) => o.payload === '').map((o) => o.topic))).toEqual(new Set(deviceTopics(PREFIX, key)));
    await p.stop();
  });

  it('stale retained config cleanup', async () => {
    const d = await addDevice('Wohnzimmer TV');
    const b = broker();
    const p = createPublisher(ctx, { connect: b.connect, now, log });
    await p.start();
    b.last().emit('connect');
    const key = await keyOf(d);
    const stale = `${PREFIX}/sensor/friendflix/abcdef123456_playback/config`;
    const ours = `${PREFIX}/sensor/friendflix/${key}_playback/config`;
    b.last().emit('message', stale, Buffer.from('{"name":"alt"}'), { retain: true });
    b.last().emit('message', ours, Buffer.from('{"name":"alt"}'), { retain: true });
    b.last().emit('message', `${PREFIX}/event/friendflix/fedcba654321_event/config`, Buffer.from(''), { retain: true }); // already empty
    const from = b.ops.length;
    await step(1000);
    expect(b.ops.slice(from).some((o) => o.kind === 'unsub' || o.payload === '')).toBe(false);
    await step(1000);
    const after = b.ops.slice(from);
    expect(after.find((o) => o.kind === 'unsub')).toMatchObject({ topic: `${PREFIX}/+/friendflix/+/config` });
    expect(after.filter((o) => o.payload === '').map((o) => o.topic)).toEqual([stale]);
    expect(after.find((o) => o.payload === '')).toMatchObject({ retain: true, qos: 1 });
    // a config message after the window is not cleaned up
    b.last().emit('message', `${PREFIX}/sensor/friendflix/111111111111_playback/config`, Buffer.from('{}'), { retain: true });
    await step(4000);
    expect(b.ops.filter((o) => o.payload === '').map((o) => o.topic)).toEqual([stale]);
    await p.stop();
  });

  it('HA birth message republishes configs and states', async () => {
    const d = await addDevice('Wohnzimmer TV');
    const { p, b } = await running();
    const key = await keyOf(d);
    const from = b.ops.length;
    b.last().emit('message', `${PREFIX}/status`, Buffer.from('offline'), { retain: false });
    expect(b.ops.length).toBe(from);
    b.last().emit('message', `${PREFIX}/status`, Buffer.from('online'), { retain: false });
    const again = b.pubs(from).map((o) => o.topic);
    expect(again).toEqual(expect.arrayContaining([...deviceTopics(PREFIX, key), ...serverDiscovery(PREFIX, 'de').map((c) => c.topic)]));
    expect(b.pubs(from).every((o) => o.retain && o.qos === 1)).toBe(true);
    await p.stop();
  });

  it('a failed Live read skips the tick (no false stopped)', async () => {
    const d = await addDevice('Wohnzimmer TV');
    await setLive(ctx, movie(d));
    const { p, b } = await running();
    const key = await keyOf(d);
    const keys = kv.keys.bind(kv);
    const spy = vi.spyOn(kv, 'keys').mockRejectedValue(new Error('redis down'));
    const from = b.ops.length;
    await step(4000);
    expect(b.pubs(from).filter((o) => o.topic!.startsWith('friendflix/device/'))).toEqual([]);
    spy.mockImplementation(keys);
    await step(2000);
    expect(b.pubs(from).filter((o) => o.topic === event(key))).toEqual([]);
    await p.stop();
  });

  it('server values: retained ones are kept for the next connect, events go out only while connected', async () => {
    const { p, b } = await running();
    p.publishServer('friendflix/server/streams', '2', true);
    p.serverEvent('request_available', { title: 'Der lange Film', type: 'movie' });
    const ev = b.pubs().find((o) => o.topic === 'friendflix/server/event')!;
    expect(ev).toMatchObject({ qos: 0, retain: false });
    expect(JSON.parse(ev.payload!)).toEqual({ event_type: 'request_available', title: 'Der lange Film', type: 'movie' });
    b.last().emit('close');
    p.publishServer('friendflix/server/streams', '3', true);
    p.serverEvent('recording_finished', { title: 'Nachrichten', channel: 'Kanal 1' });
    await step(2000);
    const from = b.ops.length;
    b.last().emit('connect');
    expect(b.pubs(from).filter((o) => o.topic === 'friendflix/server/streams').map((o) => o.payload)).toEqual(['3']);
    expect(b.pubs().filter((o) => o.topic === 'friendflix/server/event')).toHaveLength(1);
    await p.stop();
  });

  it('stop while on publishes offline and ends without clearing', async () => {
    await addDevice('Wohnzimmer TV');
    const { p, b } = await running();
    const from = b.ops.length;
    await p.stop();
    expect(b.ops.slice(from)).toEqual([
      expect.objectContaining({ kind: 'pub', topic: AVAIL, payload: 'offline', retain: true }),
      expect.objectContaining({ kind: 'end', force: false }),
    ]);
    expect(await readStatus(ctx)).toMatchObject({ state: 'off' });
    await step(10_000);
    expect(b.ops).toHaveLength(from + 2);
  });

  it('starts off, comes on with apply; the salt is created once', async () => {
    conf = on({ HA_ENABLED: 'false' });
    const b = broker();
    const p = createPublisher(ctx, { connect: b.connect, now, log });
    await p.start();
    expect(b.clients).toHaveLength(0);
    expect(await readStatus(ctx)).toMatchObject({ state: 'off' });
    conf = on();
    await p.apply();
    expect(b.clients).toHaveLength(1);
    const s = await salt();
    expect(s).toMatch(/^[0-9a-f]{32}$/);
    await p.stop();
    const p2 = createPublisher(ctx, { connect: b.connect, now, log });
    await p2.start();
    expect(await salt()).toBe(s);
    expect((await pool.query("select count(*)::int as n from app_settings where key = 'homeassistant.salt'")).rows[0].n).toBe(1);
    await p2.stop();
  });

  it('readStatus returns off without a kv entry', async () => {
    const s = await readStatus({ kv: new MemoryKV() } as unknown as Ctx);
    expect(s.state).toBe('off');
    expect(s.error).toBeUndefined();
    expect(Number.isNaN(Date.parse(s.since))).toBe(false);
  });

  it('no published payload or log line contains the password or a raw device id', async () => {
    const d = await addDevice('Wohnzimmer TV');
    const { p, b } = await running();
    await setLive(ctx, movie(d));
    await step(2000);
    await setLive(ctx, movie(d, { isPaused: true, updatedAt: 2 }));
    await step(2000);
    b.last().emit('error', Object.assign(new Error(`Connection refused: ${PASSWORD} ${d.deviceId}`), { code: 5 }));
    b.last().emit('close');
    expect(await readStatus(ctx)).toMatchObject({ state: 'error', error: 'unauthorized' });
    await step(2000);
    b.last().emit('connect');
    conf = on({ HA_ENABLED: 'false' });
    await p.apply();
    expect(logs.length).toBeGreaterThan(0);
    const text = JSON.stringify([b.ops, logs, await kv.get('ha:status')]);
    for (const secret of [PASSWORD, d.deviceId, d.userId]) expect(text).not.toContain(secret);
  });
});

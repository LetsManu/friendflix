// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import {
  AVAIL, BASE, deviceKey, deviceTopics, diffPlayback, discovery, mediaType, serverDiscovery,
  type DeviceTrack, type HaDevice,
} from '../src/homeassistant/model.js';
import type { Live } from '../src/live.js';

const SALT = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const USER = 'u-0001';
const DEV = 'dev-raw-4f1c9a7e2b';
const KEY = deviceKey(SALT, USER, DEV);
const TV: HaDevice = { key: KEY, userId: USER, deviceId: DEV, name: 'Wohnzimmer TV', client: 'tizen' };
const T0 = Date.parse('2026-12-13T20:00:00Z');
const TICKS = 10_000_000;

const live = (o: Partial<Live> = {}): Live => ({
  userId: USER, userName: 'Anna Beispiel', profileName: 'Anna Beispiel', itemId: 'item-1', title: 'Der lange Weg', type: 'Movie',
  positionTicks: 0, runtimeTicks: 5400 * TICKS, isPaused: false, playSessionId: 'ps-1', updatedAt: T0, source: 'portal', deviceId: DEV,
  ...o,
});

/** runs diffs one after the other, carrying `next` */
function run() {
  let prev: ReadonlyMap<string, DeviceTrack> = new Map();
  return (lives: Live[], now: number, opts: { kids?: boolean; devices?: HaDevice[] } = {}) => {
    const r = diffPlayback(prev, lives, opts.devices ?? [TV], { kids: opts.kids ?? false, now });
    prev = r.next;
    return r;
  };
}

describe('deviceKey', () => {
  it('stable, 12 hex, differs per salt, never contains the device id', () => {
    expect(KEY).toMatch(/^[0-9a-f]{12}$/);
    expect(deviceKey(SALT, USER, DEV)).toBe(KEY);
    expect(deviceKey('ffffffffffffffffffffffffffffffff', USER, DEV)).not.toBe(KEY);
    expect(deviceKey(SALT, 'u-0002', DEV)).not.toBe(KEY);
    expect(KEY).not.toContain(DEV);
    expect(BASE).toBe('friendflix');
    expect(AVAIL).toBe('friendflix/status');
  });
});

describe('mediaType', () => {
  it('maps Movie, Episode, live TV and the rest', () => {
    expect(mediaType(live({ type: 'Movie' }))).toBe('movie');
    expect(mediaType(live({ type: 'Episode' }))).toBe('episode');
    expect(mediaType(live({ type: undefined, source: 'livetv', itemId: 'ch:ard' }))).toBe('live');
    expect(mediaType(live({ type: 'MusicVideo' }))).toBe('other');
    expect(mediaType(live({ type: undefined }))).toBe('other');
  });
});

describe('diffPlayback', () => {
  it('first diff publishes idle for an opted-in device without playback, with no event', () => {
    const r = run()([], T0);
    expect(r.events).toEqual([]);
    expect(r.states).toHaveLength(1);
    expect(r.states[0]!.state).toBe('idle');
    expect(r.states[0]!.attrs).toMatchObject({ type: null, title: null, position_s: null, started_at: null, device: 'Wohnzimmer TV', device_key: KEY });
    expect(r.next.get(KEY)?.state).toBe('idle');
  });

  it('starts, pauses, resumes, stops', () => {
    const d = run();
    d([], T0);
    let r = d([live()], T0 + 2000);
    expect(r.states.map((s) => s.state)).toEqual(['playing']);
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ key: KEY, event: 'started' });
    expect(r.events[0]!.attrs).toMatchObject({
      type: 'movie', title: 'Der lange Weg', series: null, season: null, episode: null, channel: null, profile: 'Anna Beispiel',
      runtime_s: 5400, position_s: 0, started_at: new Date(T0 + 2000).toISOString(), via: null, device: 'Wohnzimmer TV', device_key: KEY,
    });

    r = d([live({ isPaused: true, positionTicks: 5 * TICKS })], T0 + 4000);
    expect(r.states.map((s) => s.state)).toEqual(['paused']);
    expect(r.events.map((e) => e.event)).toEqual(['paused']);
    expect(r.events[0]!.attrs.position_s).toBe(5);

    r = d([live({ isPaused: false, positionTicks: 5 * TICKS })], T0 + 6000);
    expect(r.states.map((s) => s.state)).toEqual(['playing']);
    expect(r.events.map((e) => e.event)).toEqual(['resumed']);

    r = d([], T0 + 8000);
    expect(r.states.map((s) => s.state)).toEqual(['idle']);
    expect(r.states[0]!.attrs).toMatchObject({ type: null, title: null, profile: null, runtime_s: null, position_s: null, started_at: null, device: 'Wohnzimmer TV' });
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ event: 'stopped', attrs: { title: 'Der lange Weg', type: 'movie' } });
  });

  it('unchanged playback publishes nothing', () => {
    const d = run();
    d([live()], T0);
    const r = d([live({ updatedAt: T0 + 2000 })], T0 + 2000);
    expect(r.states).toEqual([]);
    expect(r.events).toEqual([]);
  });

  it('expired session stops once', () => {
    const d = run();
    d([live()], T0);
    const a = d([], T0 + 46_000);
    const b = d([], T0 + 48_000);
    expect(a.events.map((e) => e.event)).toEqual(['stopped']);
    expect(a.states.map((s) => s.state)).toEqual(['idle']);
    expect(b.events).toEqual([]);
    expect(b.states).toEqual([]);
  });

  it('switch session on one device: stopped (old title) then started (new title)', () => {
    const d = run();
    d([live()], T0);
    const r = d([live({ playSessionId: 'ps-2', itemId: 'item-2', title: 'Zweiter Film' })], T0 + 2000);
    expect(r.events.map((e) => [e.event, e.attrs.title])).toEqual([['stopped', 'Der lange Weg'], ['started', 'Zweiter Film']]);
    expect(r.states).toHaveLength(1);
    expect(r.states[0]).toMatchObject({ state: 'playing', attrs: { title: 'Zweiter Film' } });
  });

  it('switch while the old record still lingers: same order, and its expiry later adds nothing', () => {
    const d = run();
    d([live()], T0);
    const old = live({ updatedAt: T0 });
    const r = d([old, live({ playSessionId: 'ps-2', title: 'Zweiter Film', updatedAt: T0 + 2000 })], T0 + 2000);
    expect(r.events.map((e) => [e.event, e.attrs.title])).toEqual([['stopped', 'Der lange Weg'], ['started', 'Zweiter Film']]);
    const s = d([live({ playSessionId: 'ps-2', title: 'Zweiter Film', updatedAt: T0 + 4000 })], T0 + 46_000);
    expect(s.events).toEqual([]);
    expect(s.states).toEqual([]);
  });

  it('kids session never publishes', () => {
    const kidsLive = live({ playSessionId: 'ps-k', profileName: 'Kinder', kids: true, title: 'Der kleine Drache' });
    const d = run();
    d([], T0);
    let r = d([kidsLive], T0 + 2000);
    expect(r.states).toEqual([]);
    expect(r.events).toEqual([]);
    expect(r.next.get(KEY)?.state).toBe('idle');

    const k = run();
    k([], T0, { kids: true });
    r = k([kidsLive], T0 + 2000, { kids: true });
    expect(r.events).toMatchObject([{ event: 'started', attrs: { title: 'Der kleine Drache', profile: 'Kinder' } }]);
    expect(r.states).toMatchObject([{ state: 'playing' }]);
  });

  it('kids session never publishes: a grown-up session ends and a kids session starts on the device', () => {
    const d = run();
    d([live()], T0);
    const kidsLive = live({ playSessionId: 'ps-k', profileName: 'Kinder', kids: true, title: 'Der kleine Drache', itemId: 'item-k' });
    const r = d([kidsLive], T0 + 2000);
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ event: 'stopped', attrs: { title: 'Der lange Weg', profile: 'Anna Beispiel' } });
    expect(r.states).toMatchObject([{ state: 'idle' }]);
    const later = d([{ ...kidsLive, isPaused: true }], T0 + 4000);
    const out = JSON.stringify([r.states, r.events, later.states, later.events, [...later.next.values()]]);
    expect(out).not.toContain('Der kleine Drache');
    expect(out).not.toContain('Kinder');
    expect(later.states).toEqual([]);
    expect(later.events).toEqual([]);
  });

  it('kids session never publishes: the same play session switching to a kids profile stops with the grown-up title only', () => {
    const d = run();
    d([live()], T0);
    const r = d([live({ kids: true, profileName: 'Kinder', title: 'Der kleine Drache' })], T0 + 2000);
    expect(r.events).toMatchObject([{ event: 'stopped', attrs: { title: 'Der lange Weg' } }]);
    expect(JSON.stringify([r.states, r.events, [...r.next.values()]])).not.toContain('Drache');
  });

  it('kids session never publishes: kids reporting switched off mid-session stops it with no media attrs', () => {
    const kidsLive = live({ playSessionId: 'ps-k', profileName: 'Kinder', kids: true, title: 'Der kleine Drache', itemId: 'item-k' });
    const d = run();
    d([kidsLive], T0, { kids: true });
    const r = d([{ ...kidsLive, positionTicks: 40 * TICKS }], T0 + 40_000, { kids: false });
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toEqual({
      key: KEY, event: 'stopped',
      attrs: {
        type: null, title: null, series: null, season: null, episode: null, channel: null, profile: null, runtime_s: null, position_s: null,
        started_at: null, via: null, device: 'Wohnzimmer TV', device_key: KEY,
      },
    });
    expect(r.states).toMatchObject([{ state: 'idle', attrs: { title: null } }]);
    const out = JSON.stringify([r.states, r.events, [...r.next.values()]]);
    expect(out).not.toContain('Drache');
    expect(out).not.toContain('Kinder');
  });

  it('probe plays never publish', () => {
    const d = run();
    d([], T0);
    const probe = live({ playSessionId: 'ps-probe', probe: true });
    let r = d([probe], T0 + 2000);
    expect(r.states).toEqual([]);
    expect(r.events).toEqual([]);
    expect(r.next.get(KEY)).toMatchObject({ ps: null, state: 'idle' });
    // a real play beside a probe shows alone, and the probe's end adds nothing
    r = d([probe, live()], T0 + 4000);
    expect(r.events.map((e) => [e.event, e.attrs.title])).toEqual([['started', 'Der lange Weg']]);
    r = d([live()], T0 + 6000);
    expect(r.states).toEqual([]);
    expect(r.events).toEqual([]);
  });

  it('two sessions on one device: the newer shows; when it ends the older shows with no started event', () => {
    const d = run();
    const a = live({ playSessionId: 'ps-a', title: 'Film A' });
    const b = live({ playSessionId: 'ps-b', title: 'Film B' });
    d([a], T0);
    let r = d([a, b], T0 + 2000);
    expect(r.states).toMatchObject([{ state: 'playing', attrs: { title: 'Film B', started_at: new Date(T0 + 2000).toISOString() } }]);
    expect(r.events.map((e) => e.event)).toEqual(['stopped', 'started']);
    // the older one stays hidden while both run, whatever order the records come in
    r = d([b, a], T0 + 4000);
    expect(r.states).toEqual([]);
    expect(r.events).toEqual([]);
    r = d([a], T0 + 6000);
    expect(r.events.map((e) => [e.event, e.attrs.title])).toEqual([['stopped', 'Film B']]);
    expect(r.events.map((e) => e.event)).not.toContain('started');
    expect(r.states).toMatchObject([{ state: 'playing', attrs: { title: 'Film A', started_at: new Date(T0).toISOString() } }]);
    r = d([], T0 + 8000);
    expect(r.events.map((e) => [e.event, e.attrs.title])).toEqual([['stopped', 'Film A']]);
  });

  it('position throttled', () => {
    const d = run();
    d([live({ positionTicks: 100 * TICKS })], T0);
    let r = d([live({ positionTicks: 110 * TICKS })], T0 + 10_000);
    expect(r.states).toEqual([]);
    r = d([live({ positionTicks: 131 * TICKS })], T0 + 31_000);
    expect(r.states).toHaveLength(1);
    expect(r.states[0]!.attrs.position_s).toBe(131);
    expect(r.events).toEqual([]);
    r = d([live({ positionTicks: 133 * TICKS })], T0 + 33_000);
    expect(r.states).toEqual([]);
  });

  it('a stopped event carries the attrs the session last had', () => {
    const d = run();
    d([live({ positionTicks: 100 * TICKS })], T0);
    d([live({ positionTicks: 140 * TICKS })], T0 + 40_000);
    const r = d([], T0 + 42_000);
    expect(r.events[0]).toMatchObject({ event: 'stopped', attrs: { title: 'Der lange Weg', position_s: 140 } });
  });

  it('live TV: type live, channel = title, no position', () => {
    const d = run();
    const r = d([live({ source: 'livetv', itemId: 'ch:42', type: undefined, title: 'Das Erste HD', runtimeTicks: undefined, playSessionId: 'ltv-0123456789abcdef01234567' })], T0);
    expect(r.events[0]!.attrs).toMatchObject({ type: 'live', title: 'Das Erste HD', channel: 'Das Erste HD', series: null, runtime_s: null, position_s: null });
  });

  it('episodes carry their series, season and episode number; unknown numbers stay null', () => {
    const r = run()([live({ type: 'Episode', title: 'Pilot', seriesName: 'Die Nachbarn', season: 2, episode: 7 })], T0);
    expect(r.events[0]!.attrs).toMatchObject({ type: 'episode', title: 'Pilot', series: 'Die Nachbarn', season: 2, episode: 7, via: null });
    const none = run()([live({ type: 'Episode', title: 'Pilot', seriesName: 'Die Nachbarn' })], T0);
    expect(none.events[0]!.attrs).toMatchObject({ type: 'episode', season: null, episode: null });
    // season 0 (specials) is a real season; numbers on anything but an episode never show
    expect(run()([live({ type: 'Episode', season: 0, episode: 1 })], T0).events[0]!.attrs).toMatchObject({ season: 0, episode: 1 });
    expect(run()([live({ type: 'Movie', season: 2, episode: 7 })], T0).events[0]!.attrs).toMatchObject({ type: 'movie', season: null, episode: null });
  });

  it('via: the cast hand-off of the session, null for a play on the device itself', () => {
    expect(run()([live({ via: 'chromecast' })], T0).events[0]!.attrs.via).toBe('chromecast');
    expect(run()([live({ via: 'airplay' })], T0).events[0]!.attrs.via).toBe('airplay');
    expect(run()([live()], T0).events[0]!.attrs.via).toBeNull();
    // a hand-off that starts mid-session republishes the attributes at once (not a position-only change)
    const d = run();
    d([live()], T0);
    const r = d([live({ via: 'airplay', updatedAt: T0 + 2000 })], T0 + 2000);
    expect(r.states.map((s) => s.attrs.via)).toEqual(['airplay']);
    expect(r.events).toEqual([]);
  });

  it('ignores lives without a device, of the media server, or of devices not opted in', () => {
    const d = run();
    d([], T0);
    const r = d([
      live({ deviceId: undefined, playSessionId: 'cast-1' }),
      live({ source: 'jellyfin', playSessionId: 'jf-1' }),
      live({ deviceId: 'other-device', playSessionId: 'ps-x' }),
      live({ userId: 'u-0002', playSessionId: 'ps-y' }),
    ], T0 + 2000);
    expect(r.states).toEqual([]);
    expect(r.events).toEqual([]);
  });

  it('a renamed device republishes its state; a device no longer listed is dropped from the tracks', () => {
    const d = run();
    d([], T0);
    let r = d([], T0 + 2000, { devices: [{ ...TV, name: 'Küche' }] });
    expect(r.states).toMatchObject([{ state: 'idle', attrs: { device: 'Küche' } }]);
    r = d([], T0 + 4000, { devices: [] });
    expect(r.next.size).toBe(0);
    expect(r.states).toEqual([]);
  });

  it('no state, event or track carries the raw device id', () => {
    const d = run();
    const out: unknown[] = [];
    for (const [lives, at] of [[[live()], T0], [[live({ isPaused: true })], T0 + 2000], [[], T0 + 4000]] as const) {
      const r = d([...lives], at);
      out.push(r.states, r.events, [...r.next.values()]);
    }
    expect(JSON.stringify(out)).not.toContain(DEV);
  });
});

describe('discovery', () => {
  it('device sensor and event: topics, unique ids, device block, no raw device id', () => {
    const cfgs = discovery('homeassistant', 'de', TV);
    expect(cfgs.map((c) => c.topic)).toEqual([
      `homeassistant/sensor/friendflix/${KEY}_playback/config`,
      `homeassistant/event/friendflix/${KEY}_event/config`,
    ]);
    const [sensor, event] = cfgs.map((c) => JSON.parse(c.payload) as Record<string, any>);
    expect(sensor).toMatchObject({
      name: 'Wiedergabe', unique_id: `friendflix_${KEY}_playback`, state_topic: `friendflix/device/${KEY}/playback`,
      json_attributes_topic: `friendflix/device/${KEY}/attributes`, availability_topic: AVAIL,
      device: { identifiers: [`friendflix_${KEY}`], name: 'Wohnzimmer TV', manufacturer: 'FriendFlix', model: 'tizen', via_device: 'friendflix_server' },
    });
    expect(event).toMatchObject({
      name: 'Wiedergabe-Ereignis', unique_id: `friendflix_${KEY}_event`, state_topic: `friendflix/device/${KEY}/event`,
      availability_topic: AVAIL, event_types: ['started', 'paused', 'resumed', 'stopped'],
      device: { identifiers: [`friendflix_${KEY}`], via_device: 'friendflix_server' },
    });
    for (const c of cfgs) {
      expect(c.payload).not.toContain(DEV);
      expect(c.payload).not.toContain(USER);
    }
    expect(JSON.parse(discovery('homeassistant', 'en', { ...TV, client: null })[0]!.payload)).toMatchObject({ name: 'Playback', device: { model: 'FriendFlix' } });
  });

  it('server entities', () => {
    const cfgs = serverDiscovery('ha', 'de');
    expect(cfgs.map((c) => c.topic)).toEqual([
      'ha/sensor/friendflix/server_streams/config',
      'ha/sensor/friendflix/server_systemcheck/config',
      'ha/binary_sensor/friendflix/server_update/config',
      'ha/sensor/friendflix/server_recordings/config',
      'ha/event/friendflix/server_event/config',
    ]);
    const p = cfgs.map((c) => JSON.parse(c.payload) as Record<string, any>);
    expect(p.map((x) => x.unique_id)).toEqual(['friendflix_server_streams', 'friendflix_server_systemcheck', 'friendflix_server_update', 'friendflix_server_recordings', 'friendflix_server_event']);
    expect(p.map((x) => x.name)).toEqual(['Aktive Streams', 'Systemcheck', 'Update verfügbar', 'Laufende Aufnahmen', 'FriendFlix-Ereignis']);
    expect(p.map((x) => x.state_topic)).toEqual(['friendflix/server/streams', 'friendflix/server/systemcheck', 'friendflix/server/update', 'friendflix/server/recordings', 'friendflix/server/event']);
    expect(p[1]!.json_attributes_topic).toBe('friendflix/server/systemcheck/attributes');
    expect(p[2]).toMatchObject({ payload_on: 'ON', payload_off: 'OFF', json_attributes_topic: 'friendflix/server/update/attributes' });
    expect(p[4]!.event_types).toEqual(['request_available', 'recording_finished']);
    for (const x of p) {
      expect(x.availability_topic).toBe(AVAIL);
      expect(x.device).toEqual({ identifiers: ['friendflix_server'], name: 'FriendFlix', manufacturer: 'FriendFlix', model: 'FriendFlix' });
    }
  });

  it('deviceTopics lists every retained topic of a device', () => {
    expect(deviceTopics('homeassistant', KEY)).toEqual([
      `homeassistant/sensor/friendflix/${KEY}_playback/config`,
      `homeassistant/event/friendflix/${KEY}_event/config`,
      `friendflix/device/${KEY}/playback`,
      `friendflix/device/${KEY}/attributes`,
    ]);
  });
});

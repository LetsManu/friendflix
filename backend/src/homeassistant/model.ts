// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Home Assistant (MQTT discovery), the pure part: device keys, topics, discovery configs and the playback diff that turns
 * the `Live` records into per-device states and events. No I/O; the publisher (publisher.ts) owns the connection.
 * Nothing here ever puts a raw device id, a user id or a token into a topic or payload.
 */
import { createHmac } from 'node:crypto';
import { msg, type Language } from '../i18n.js';
import type { Live } from '../live.js';

export const BASE = 'friendflix';
export const AVAIL = 'friendflix/status';

const TICKS_PER_S = 10_000_000;
/** `position_s` alone republishes at most this often per device */
const POSITION_EVERY_MS = 30_000;

/** first 12 hex chars of HMAC-SHA256(salt, userId:deviceId): stable per salt, not reversible */
export function deviceKey(salt: string, userId: string, deviceId: string): string {
  return createHmac('sha256', salt).update(`${userId}:${deviceId}`).digest('hex').slice(0, 12);
}

/** an opted-in device (`devices.ha`); name = `devices.name ?? devices.label` */
export interface HaDevice { key: string; userId: string; deviceId: string; name: string; client: string | null }

export type MediaType = 'movie' | 'episode' | 'live' | 'other';
export function mediaType(l: Live): MediaType {
  if (l.type === 'Movie') return 'movie';
  if (l.type === 'Episode') return 'episode';
  if (l.source === 'livetv') return 'live';
  return 'other';
}

export interface PlaybackAttrs {
  type: MediaType | null; title: string | null; series: string | null; season: number | null; episode: number | null; channel: string | null;
  profile: string | null; runtime_s: number | null; position_s: number | null; started_at: string | null; via: 'chromecast' | 'airplay' | null;
  device: string; device_key: string;
}
export type PlayState = 'playing' | 'paused' | 'idle';
export type PlayEvent = 'started' | 'paused' | 'resumed' | 'stopped';
/**
 * What the publisher last published for a device. `attrs` are the published ones (a throttled position stays behind).
 * `seen`: first-seen time per play session currently on the device (the shown one and any older one it hides), so the
 * newest by start shows and an older one shows again without a `started` event. `kids`: the shown session is a kids
 * profile's (published while `opts.kids` was on); its `stopped` after the switch went off carries no media attrs.
 * Only diffPlayback builds tracks; the publisher passes `next` back unchanged.
 */
export interface DeviceTrack {
  ps: string | null; state: PlayState; attrs: PlaybackAttrs; startedAt: number | null; lastPositionAt: number; seen: Record<string, number>; kids: boolean;
}

// ---- topics ----

const devTopic = (key: string, leaf: 'playback' | 'attributes' | 'event') => `${BASE}/device/${key}/${leaf}`;
const cfgTopic = (prefix: string, component: 'sensor' | 'binary_sensor' | 'event', object: string) => `${prefix}/${component}/${BASE}/${object}/config`;
const SERVER = {
  streams: `${BASE}/server/streams`,
  systemcheck: `${BASE}/server/systemcheck`,
  update: `${BASE}/server/update`,
  recordings: `${BASE}/server/recordings`,
  event: `${BASE}/server/event`,
} as const;

/** every retained topic of a device (discovery configs, state, attributes), for clearing */
export function deviceTopics(prefix: string, key: string): string[] {
  return [cfgTopic(prefix, 'sensor', `${key}_playback`), cfgTopic(prefix, 'event', `${key}_event`), devTopic(key, 'playback'), devTopic(key, 'attributes')];
}

// ---- discovery ----

const SERVER_ID = 'friendflix_server';
const serverDevice = { identifiers: [SERVER_ID], name: 'FriendFlix', manufacturer: 'FriendFlix', model: 'FriendFlix' };
const cfg = (topic: string, payload: Record<string, unknown>) => ({ topic, payload: JSON.stringify({ ...payload, availability_topic: AVAIL }) });

/** the device's playback sensor and event entity */
export function discovery(prefix: string, lang: Language, d: HaDevice): { topic: string; payload: string }[] {
  const device = { identifiers: [`${BASE}_${d.key}`], name: d.name, manufacturer: 'FriendFlix', model: d.client ?? 'FriendFlix', via_device: SERVER_ID };
  return [
    cfg(cfgTopic(prefix, 'sensor', `${d.key}_playback`), {
      name: msg(lang, 'ha.playback'), unique_id: `${BASE}_${d.key}_playback`, state_topic: devTopic(d.key, 'playback'),
      json_attributes_topic: devTopic(d.key, 'attributes'), device_class: 'enum', options: ['playing', 'paused', 'idle'], icon: 'mdi:television-play', device,
    }),
    cfg(cfgTopic(prefix, 'event', `${d.key}_event`), {
      name: msg(lang, 'ha.playbackEvent'), unique_id: `${BASE}_${d.key}_event`, state_topic: devTopic(d.key, 'event'),
      event_types: ['started', 'paused', 'resumed', 'stopped'], icon: 'mdi:play-pause', device,
    }),
  ];
}

/** the server device "FriendFlix": streams, Systemcheck, update, recordings, server events */
export function serverDiscovery(prefix: string, lang: Language): { topic: string; payload: string }[] {
  const device = serverDevice;
  return [
    cfg(cfgTopic(prefix, 'sensor', 'server_streams'), {
      name: msg(lang, 'ha.streams'), unique_id: `${BASE}_server_streams`, state_topic: SERVER.streams, state_class: 'measurement', icon: 'mdi:play-network', device,
    }),
    cfg(cfgTopic(prefix, 'sensor', 'server_systemcheck'), {
      name: msg(lang, 'ha.systemcheck'), unique_id: `${BASE}_server_systemcheck`, state_topic: SERVER.systemcheck,
      json_attributes_topic: `${SERVER.systemcheck}/attributes`, device_class: 'enum', options: ['ok', 'warning', 'error'], icon: 'mdi:heart-pulse', device,
    }),
    cfg(cfgTopic(prefix, 'binary_sensor', 'server_update'), {
      name: msg(lang, 'ha.update'), unique_id: `${BASE}_server_update`, state_topic: SERVER.update, payload_on: 'ON', payload_off: 'OFF',
      json_attributes_topic: `${SERVER.update}/attributes`, device_class: 'update', device,
    }),
    cfg(cfgTopic(prefix, 'sensor', 'server_recordings'), {
      name: msg(lang, 'ha.recordings'), unique_id: `${BASE}_server_recordings`, state_topic: SERVER.recordings, state_class: 'measurement', icon: 'mdi:record-rec', device,
    }),
    cfg(cfgTopic(prefix, 'event', 'server_event'), {
      name: msg(lang, 'ha.events'), unique_id: `${BASE}_server_event`, state_topic: SERVER.event, event_types: ['request_available', 'recording_finished'], device,
    }),
  ];
}

// ---- playback diff ----

const idleAttrs = (d: Pick<HaDevice, 'name' | 'key'>): PlaybackAttrs => ({
  type: null, title: null, series: null, season: null, episode: null, channel: null, profile: null, runtime_s: null, position_s: null,
  started_at: null, via: null, device: d.name, device_key: d.key,
});

const num = (n: unknown): number | null => (typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : null);

/** season and episode only for an episode; `via` is the cast hand-off ('chromecast' | 'airplay'), null for a play on the device itself */
function attrsOf(l: Live, d: HaDevice, startedAt: number): PlaybackAttrs {
  const type = mediaType(l);
  const live = type === 'live';
  const secs = (ticks: number | undefined) => (typeof ticks === 'number' && Number.isFinite(ticks) && ticks > 0 ? Math.floor(ticks / TICKS_PER_S) : 0);
  return {
    type,
    title: l.title || null,
    series: type === 'episode' ? l.seriesName || null : null,
    season: type === 'episode' ? num(l.season) : null,
    episode: type === 'episode' ? num(l.episode) : null,
    channel: live ? l.title || null : null,
    profile: l.profileName || null,
    runtime_s: live || !secs(l.runtimeTicks) ? null : secs(l.runtimeTicks),
    position_s: live ? null : secs(l.positionTicks),
    started_at: new Date(startedAt).toISOString(),
    via: l.via === 'chromecast' || l.via === 'airplay' ? l.via : null,
    device: d.name,
    device_key: d.key,
  };
}

const sameButPosition = (a: PlaybackAttrs, b: PlaybackAttrs) =>
  (Object.keys(a) as (keyof PlaybackAttrs)[]).every((k) => k === 'position_s' || a[k] === b[k]);

const has = (o: Record<string, number> | undefined, k: string): o is Record<string, number> => !!o && Object.hasOwn(o, k);

/**
 * One diff of the Live records against the last published tracks. `states` lists only devices whose state or attrs changed
 * (`position_s` alone at most every 30 s); `events` follow the spec "When playback events fire". Events are about the
 * session the device shows: a new one = `started` (after `stopped` for the one it replaces); the shown one gone = `stopped`
 * with its last attrs; an older session showing again after the newer ended gets no `started`. Kids lives are dropped
 * before anything else while `opts.kids` is off, so none of their data reaches a state, event or track; so are probe plays.
 */
export function diffPlayback(
  prev: ReadonlyMap<string, DeviceTrack>, lives: readonly Live[], devices: readonly HaDevice[], opts: { kids: boolean; now: number },
): { next: Map<string, DeviceTrack>; states: { key: string; state: PlayState; attrs: PlaybackAttrs }[]; events: { key: string; event: PlayEvent; attrs: PlaybackAttrs }[] } {
  const byDevice = new Map(devices.map((d) => [`${d.userId}\n${d.deviceId}`, d]));
  const onDevice = new Map<string, Map<string, Live>>();
  for (const l of lives) {
    if (!l.deviceId || l.source === 'jellyfin' || l.probe || (l.kids && !opts.kids)) continue;
    const d = byDevice.get(`${l.userId}\n${l.deviceId}`);
    if (!d) continue;
    const m = onDevice.get(d.key) ?? new Map<string, Live>();
    const had = m.get(l.playSessionId);
    if (!had || l.updatedAt > had.updatedAt) m.set(l.playSessionId, l);
    onDevice.set(d.key, m);
  }

  const next = new Map<string, DeviceTrack>();
  const states: { key: string; state: PlayState; attrs: PlaybackAttrs }[] = [];
  const events: { key: string; event: PlayEvent; attrs: PlaybackAttrs }[] = [];
  for (const d of devices) {
    const p = prev.get(d.key);
    const prevPs = p?.ps ?? null;
    const present = [...(onDevice.get(d.key)?.values() ?? [])];
    const seen: Record<string, number> = {};
    for (const l of present) {
      const ps = l.playSessionId;
      seen[ps] = has(p?.seen, ps) ? p.seen[ps]! : ps === prevPs && p?.startedAt != null ? p.startedAt : opts.now;
    }
    // the newest by first sight shows; a tie keeps the one shown before, then the latest report, then the play session id
    let shown: Live | null = null;
    for (const l of present) {
      if (!shown) { shown = l; continue; }
      const a = seen[l.playSessionId]!, b = seen[shown.playSessionId]!;
      if (a !== b) { if (a > b) shown = l; continue; }
      if (shown.playSessionId === prevPs) continue;
      if (l.playSessionId === prevPs || l.updatedAt > shown.updatedAt || (l.updatedAt === shown.updatedAt && l.playSessionId > shown.playSessionId)) shown = l;
    }

    const ps = shown?.playSessionId ?? null;
    const startedAt = shown ? seen[shown.playSessionId]! : null;
    const state: PlayState = !shown ? 'idle' : shown.isPaused && shown.source !== 'livetv' ? 'paused' : 'playing';
    const attrs = shown ? attrsOf(shown, d, startedAt!) : idleAttrs(d);

    // a kids session published while kids reporting was on stops without its media once the switch is off
    if (p && prevPs !== null && prevPs !== ps) {
      events.push({ key: d.key, event: 'stopped', attrs: p.kids && !opts.kids ? idleAttrs({ name: p.attrs.device, key: p.attrs.device_key }) : p.attrs });
    }
    if (ps !== null && ps !== prevPs && (prevPs === null || !has(p?.seen, ps))) events.push({ key: d.key, event: 'started', attrs });
    else if (p && ps !== null && ps === prevPs && state !== p.state) events.push({ key: d.key, event: state === 'paused' ? 'paused' : 'resumed', attrs });

    const changed = !p || p.state !== state || !sameButPosition(p.attrs, attrs);
    const publish = changed || (p.attrs.position_s !== attrs.position_s && opts.now - p.lastPositionAt >= POSITION_EVERY_MS);
    if (publish) states.push({ key: d.key, state, attrs });
    const kids = shown?.kids === true;
    next.set(d.key, publish
      ? { ps, state, attrs, startedAt, lastPositionAt: opts.now, seen, kids }
      : { ps, state, attrs: p!.attrs, startedAt, lastPositionAt: p!.lastPositionAt, seen, kids });
  }
  return { next, states, events };
}

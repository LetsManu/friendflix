// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Home Assistant (MQTT discovery), the connection: one MQTT client in the backend with `BACKGROUND_JOBS=true` (server.ts). It
 * reads the opted-in devices every 30 s and the `Live` records every 2 s, diffs them (model.ts diffPlayback) and publishes
 * discovery configs and states (retained, QoS 1) and events (QoS 0). It owns the reconnect (2 s doubling to 60 s): while down,
 * only the latest state per entity is kept and published on the next connect; events of the outage are dropped.
 * Read-only: the only subscriptions are `<prefix>/status` (HA birth) and the 2-s retained discovery cleanup after a connect.
 * Nothing here runs on the HTTP path or throws into a caller; errors log a short code, never a payload or a password.
 */
import { randomBytes } from 'node:crypto';
import { bus, type BusEvents } from '../bus.js';
import type { Ctx } from '../ctx.js';
import { broadcastLanguage, FALLBACK_LANGUAGE, type Language } from '../i18n.js';
import { listLive } from '../live.js';
import { connectMqtt, haConn, mqttErrorCode, type ConnectFn, type HaConn, type MqttLike } from './connect.js';
import { serverParts } from './server.js';
import { AVAIL, BASE, deviceKey, deviceTopics, diffPlayback, discovery, serverDiscovery, type DeviceTrack, type HaDevice, type PlaybackAttrs } from './model.js';

export interface HaStatus { state: 'off' | 'connecting' | 'connected' | 'error'; error?: 'unreachable' | 'unauthorized' | 'invalid' | 'timeout' | 'unexpected'; since: string }

export interface Publisher {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** settings changed: HA off, another host or another prefix clears the retained topics on the old connection first; any other change of the connection reconnects without clearing */
  apply(): Promise<void>;
  /** a server value (Task 5): a retained one is kept and published again on every connect; a non-retained one only while connected */
  publishServer(topic: string, payload: string, retain: boolean): void;
  /** a server event (QoS 0, not retained); dropped while not connected */
  serverEvent(type: 'request_available' | 'recording_finished', attrs: Record<string, unknown>): void;
}

const STATUS_KEY = 'ha:status';
const STATUS_TTL = 120;
const SALT_KEY = 'homeassistant.salt';
const TICK_MS = 2_000;
const REFRESH_MS = 30_000;
const CLEANUP_MS = 2_000;
const BACKOFF_MIN_MS = 2_000;
const BACKOFF_MAX_MS = 60_000;
const END_MS = 3_000;
const SERVER_EVENT = `${BASE}/server/event`;
const SERVER_STREAMS = `${BASE}/server/streams`;
const SERVER_SYSTEMCHECK = `${BASE}/server/systemcheck`;
const SERVER_UPDATE = `${BASE}/server/update`;
const SERVER_RECORDINGS = `${BASE}/server/recordings`;
const SERVER_TICK_MS = 60_000;
const SERVER_FORCE_MS = 300_000;

type Log = { warn(o: object, m: string): void };
type ErrorCode = NonNullable<HaStatus['error']>;

/** the status the publisher of the background instance last wrote (any replica reads it); `off` when there is none */
export async function readStatus(ctx: Ctx): Promise<HaStatus> {
  try {
    const raw = await ctx.kv.get(STATUS_KEY);
    const s = raw ? (JSON.parse(raw) as HaStatus) : null;
    if (s && typeof s.state === 'string' && typeof s.since === 'string') return s;
  } catch { /* unreadable: off */ }
  return { state: 'off', since: new Date().toISOString() };
}

/** the salt of the device keys: created once (16 random bytes, hex) and kept in app_settings */
async function loadSalt(ctx: Pick<Ctx, 'db'>): Promise<string> {
  const read = async () =>
    (await ctx.db.query<{ s: string | null }>("select value #>> '{}' as s from app_settings where key = $1", [SALT_KEY])).rows[0]?.s ?? null;
  const had = await read();
  if (had) return had;
  await ctx.db.query('insert into app_settings(key, value) values ($1, to_jsonb($2::text)) on conflict (key) do nothing', [SALT_KEY, randomBytes(16).toString('hex')]);
  const s = await read();
  if (!s) throw new Error('salt missing');
  return s;
}

const playbackTopic = (key: string) => `${BASE}/device/${key}/playback`;
const attributesTopic = (key: string) => `${BASE}/device/${key}/attributes`;
const eventTopic = (key: string) => `${BASE}/device/${key}/event`;
const sameConn = (a: HaConn | null, b: HaConn | null) => JSON.stringify(a) === JSON.stringify(b);

/** one connection attempt; its handlers do nothing once it is no longer the current one */
interface Session {
  client: MqttLike;
  conn: HaConn;
  connected: boolean;
  done: boolean;
  /** retained topics published with a payload on this connection (cleared when HA is switched off) */
  sent: Set<string>;
  /** discovery configs published on this connection: topic → payload */
  configs: Map<string, string>;
  /** retained config topics seen during the cleanup window; null outside it */
  collecting: Set<string> | null;
  cleanup?: ReturnType<typeof setTimeout>;
}

export function createPublisher(ctx: Ctx, deps: { connect?: ConnectFn; now?: () => number; log?: Log } = {}): Publisher {
  const connect = deps.connect ?? connectMqtt;
  const now = deps.now ?? Date.now;
  const log: Log = deps.log ?? { warn: () => undefined };

  let conn: HaConn | null = null;
  let running = false;
  let session: Session | null = null;
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let serverTimer: ReturnType<typeof setInterval> | undefined;
  /** the server values last handed to publishServer (per topic) and when everything was last published */
  const serverLast = new Map<string, string>();
  let serverForcedAt = 0;
  let offEvents: (() => void) | undefined;
  let backoff = BACKOFF_MIN_MS;
  /** the last connect error; stays in the status until a connect succeeds */
  let lastError: ErrorCode | undefined;
  let status: HaStatus = { state: 'off', since: new Date(now()).toISOString() };

  let salt: string | null = null;
  /** the opted-in devices; null until the first successful read (a failed read never counts as "no devices") */
  let devices: HaDevice[] | null = null;
  let lang: Language = FALLBACK_LANGUAGE;
  let tracks = new Map<string, DeviceTrack>();
  /** the first diff after a start only sets the baseline: a session already playing then is not `started` */
  let baseline = true;
  /** the latest retained device states (playback + attributes) and server values: topic → payload */
  const devStates = new Map<string, string>();
  const serverStates = new Map<string, string>();
  /** retained topics of devices removed while disconnected: cleared on the next connect */
  const clearLater = new Set<string>();

  let chain: Promise<void> = Promise.resolve();
  const serial = (fn: () => Promise<void>): Promise<void> => {
    const run = chain.then(fn).catch(() => log.warn({ code: 'unexpected' }, 'Home Assistant publisher step failed'));
    chain = run;
    return run;
  };

  // ---- status ----

  const writeStatus = async () => {
    try {
      if (status.state === 'off') await ctx.kv.del(STATUS_KEY);
      else await ctx.kv.set(STATUS_KEY, JSON.stringify(status), STATUS_TTL);
    } catch { /* the next tick writes it again */ }
  };
  const setStatus = (state: HaStatus['state'], error?: ErrorCode) => {
    if (status.state !== state || status.error !== error) status = { state, ...(error ? { error } : {}), since: new Date(now()).toISOString() };
    void writeStatus();
  };

  // ---- publishing ----

  const publish = (s: Session, topic: string, payload: string, retain: boolean) => {
    try {
      s.client.publish(topic, payload, { qos: retain ? 1 : 0, retain }, (e) => {
        if (e) log.warn({ code: mqttErrorCode(e) }, 'Home Assistant publish failed');
      });
    } catch (e) {
      log.warn({ code: mqttErrorCode(e) }, 'Home Assistant publish failed');
      return;
    }
    if (retain && topic !== AVAIL) {
      if (payload === '') s.sent.delete(topic);
      else s.sent.add(topic);
    }
  };
  const live = (): Session | null => (session?.connected ? session : null);

  const expectedConfigs = (prefix: string): Map<string, string> => {
    const out = new Map<string, string>();
    for (const d of devices ?? []) for (const c of discovery(prefix, lang, d)) out.set(c.topic, c.payload);
    for (const c of serverDiscovery(prefix, lang)) out.set(c.topic, c.payload);
    return out;
  };

  /** publishes the configs that changed and clears the ones no longer expected (`all`: every expected one again) */
  const syncConfigs = (s: Session, all = false) => {
    const want = expectedConfigs(s.conn.prefix);
    for (const [topic, payload] of want) {
      if (!all && s.configs.get(topic) === payload) continue;
      publish(s, topic, payload, true);
      s.configs.set(topic, payload);
    }
    if (devices === null) return; // configs of devices not read yet are not "gone"
    for (const topic of [...s.configs.keys()]) {
      if (want.has(topic)) continue;
      publish(s, topic, '', true);
      s.configs.delete(topic);
    }
  };

  const publishStates = (s: Session) => {
    for (const [topic, payload] of devStates) publish(s, topic, payload, true);
    for (const [topic, payload] of serverStates) publish(s, topic, payload, true);
  };

  // ---- connection ----

  const onConnect = (s: Session) => {
    s.connected = true;
    backoff = BACKOFF_MIN_MS;
    lastError = undefined;
    setStatus('connected');
    const prefix = s.conn.prefix;
    publish(s, AVAIL, 'online', true);
    try {
      s.client.subscribe(`${prefix}/status`);
      if (devices !== null) {
        s.collecting = new Set();
        s.client.subscribe(`${prefix}/+/${BASE}/+/config`);
        s.cleanup = setTimeout(() => finishCleanup(s), CLEANUP_MS);
      }
    } catch (e) {
      log.warn({ code: mqttErrorCode(e) }, 'Home Assistant subscribe failed');
    }
    for (const topic of clearLater) publish(s, topic, '', true);
    clearLater.clear();
    syncConfigs(s);
    publishStates(s);
  };

  /** the end of the cleanup window: retained configs of this integration that are not expected get an empty retained message */
  const finishCleanup = (s: Session) => {
    const seen = s.collecting;
    s.collecting = null;
    if (session !== s || !s.connected || !seen) return;
    try { s.client.unsubscribe(`${s.conn.prefix}/+/${BASE}/+/config`); } catch { /* the window closes anyway */ }
    if (devices === null) return;
    const want = expectedConfigs(s.conn.prefix);
    for (const topic of seen) if (!want.has(topic)) publish(s, topic, '', true);
  };

  const onMessage = (s: Session, topic: string, payload: unknown, packet: unknown) => {
    const text = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload ?? '');
    if (topic === `${s.conn.prefix}/status`) {
      if (text === 'online') {
        syncConfigs(s, true);
        publishStates(s);
      }
      return;
    }
    if (!s.collecting || text === '' || !topic.endsWith('/config')) return;
    if ((packet as { retain?: boolean } | undefined)?.retain === false) return; // a live message, not a stored config
    s.collecting.add(topic);
  };

  /** status `error` (the last error) or `connecting`, and the next attempt after the backoff (2 s doubling to 60 s) */
  const retry = () => {
    if (!running) return;
    setStatus(lastError ? 'error' : 'connecting', lastError);
    const wait = backoff;
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { retryTimer = undefined; if (running && !session) open(); }, wait);
  };

  const lost = (s: Session, error?: ErrorCode) => {
    if (s.done) return;
    s.done = true;
    s.connected = false;
    s.collecting = null;
    clearTimeout(s.cleanup);
    try { s.client.end(true); } catch { /* already closed */ }
    if (session !== s) return;
    session = null;
    if (error) lastError = error;
    retry();
  };

  const open = () => {
    const c = conn;
    if (!c || !running) return;
    let client: MqttLike;
    try {
      client = connect(c, { topic: AVAIL, payload: 'offline' });
    } catch {
      log.warn({ code: 'unexpected' }, 'Home Assistant MQTT connect failed');
      lastError = 'unexpected';
      retry();
      return;
    }
    const s: Session = { client, conn: c, connected: false, done: false, sent: new Set(), configs: new Map(), collecting: null };
    session = s;
    if (status.state !== 'error') setStatus('connecting');
    client.on('connect', () => { if (session === s && !s.done) onConnect(s); });
    client.on('message', (topic: string, payload: unknown, packet: unknown) => { if (session === s && s.connected) onMessage(s, topic, payload, packet); });
    client.on('error', (e: unknown) => {
      if (session !== s) return;
      const code = mqttErrorCode(e);
      log.warn({ code }, 'Home Assistant MQTT error');
      lost(s, code);
    });
    client.on('close', () => { if (session === s) lost(s); });
  };

  /** ends a session: `clear` empties every retained topic it published first; then `offline` (retained) and a graceful end */
  const close = async (s: Session, clear: boolean) => {
    s.done = true;
    s.collecting = null;
    clearTimeout(s.cleanup);
    if (session === s) session = null;
    if (!s.connected) {
      try { s.client.end(true); } catch { /* not connected */ }
      return;
    }
    s.connected = false;
    if (clear) for (const topic of [...s.sent]) publish(s, topic, '', true);
    publish(s, AVAIL, 'offline', true);
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { try { s.client.end(true); } catch { /* gone */ } resolve(); }, END_MS);
      try {
        s.client.end(false, () => { clearTimeout(t); resolve(); });
      } catch {
        clearTimeout(t);
        resolve();
      }
    });
  };

  // ---- the jobs ----

  const refresh = async () => {
    let rows: { user_id: string; device_id: string; name: string | null; label: string; client: string | null }[];
    try {
      salt ??= await loadSalt(ctx);
      rows = (await ctx.db.query<{ user_id: string; device_id: string; name: string | null; label: string; client: string | null }>(
        'select user_id, device_id, name, label, client from devices where ha')).rows;
      lang = await broadcastLanguage(ctx);
    } catch {
      log.warn({ code: 'devices_read' }, 'Home Assistant device refresh failed');
      return;
    }
    const s = salt;
    const next: HaDevice[] = rows.map((r) => ({ key: deviceKey(s, r.user_id, r.device_id), userId: r.user_id, deviceId: r.device_id, name: r.name ?? r.label, client: r.client }));
    const keys = new Set(next.map((d) => d.key));
    const gone = (devices ?? []).filter((d) => !keys.has(d.key));
    devices = next;
    const on = live();
    for (const d of gone) {
      tracks.delete(d.key);
      for (const topic of deviceTopics(on?.conn.prefix ?? conn?.prefix ?? '', d.key)) {
        devStates.delete(topic);
        if (on) {
          publish(on, topic, '', true);
          on.configs.delete(topic);
        } else if (conn) clearLater.add(topic);
      }
    }
    if (on) syncConfigs(on);
  };

  const setState = (key: string, state: string, attrs: PlaybackAttrs) => {
    const s = live();
    const entries: [string, string][] = [[playbackTopic(key), state], [attributesTopic(key), JSON.stringify(attrs)]];
    for (const [topic, payload] of entries) {
      devStates.set(topic, payload);
      if (s) publish(s, topic, payload, true);
    }
  };

  const tick = async () => {
    if (!running || devices === null) return;
    let lives;
    try {
      lives = await listLive(ctx);
    } catch {
      log.warn({ code: 'live_read' }, 'Home Assistant playback read failed'); // skipped: an empty list would mean false `stopped` events
      return;
    }
    if (!running || devices === null) return;
    const r = diffPlayback(tracks, lives, devices, { kids: ctx.cfg.HA_KIDS === 'true', now: now() });
    tracks = r.next;
    for (const st of r.states) setState(st.key, st.state, st.attrs);
    const s = live();
    if (!baseline && s) for (const ev of r.events) publish(s, eventTopic(ev.key), JSON.stringify({ event_type: ev.event, ...ev.attrs }), false);
    baseline = false;
  };

  /** every server value of a source that answered; a failing source keeps its last value (nothing is published for it) */
  let serverBusy = false;
  let runId = 0;
  const serverTick = async () => {
    if (!running || serverBusy) return;
    serverBusy = true;
    try { await serverTickBody(); } catch { log.warn({ code: 'server_read' }, 'Home Assistant server values failed'); } finally { serverBusy = false; }
  };
  const serverTickBody = async () => {
    const run = runId;
    const p = await serverParts(ctx, now);
    if (!running || run !== runId) return;
    const force = now() - serverForcedAt >= SERVER_FORCE_MS;
    const out: [string, string][] = [];
    if (p.streams !== undefined) out.push([SERVER_STREAMS, String(p.streams)]);
    if (p.systemcheck) {
      out.push([SERVER_SYSTEMCHECK, p.systemcheck.level], [`${SERVER_SYSTEMCHECK}/attributes`, JSON.stringify({ failing: p.systemcheck.failing })]);
    }
    if (p.update) out.push([SERVER_UPDATE, p.update.on ? 'ON' : 'OFF'], [`${SERVER_UPDATE}/attributes`, JSON.stringify({ latest_version: p.update.version })]);
    if (p.recordings !== undefined) out.push([SERVER_RECORDINGS, String(p.recordings)]);
    for (const [topic, payload] of out) {
      if (!force && serverLast.get(topic) === payload) continue;
      serverLast.set(topic, payload);
      api.publishServer(topic, payload, true);
    }
    if (force) serverForcedAt = now();
  };

  const onHaEvent = (e: BusEvents['ha.event'][0]) => {
    if (e.kids && ctx.cfg.HA_KIDS !== 'true') return; // a kids profile's recording, like its playback, only with Kinderprofile melden
    api.serverEvent(e.type, { title: e.title, ...(e.mediaType ? { type: e.mediaType } : {}), ...(e.channel ? { channel: e.channel } : {}) });
  };

  let tickQueued = false;
  let refreshQueued = false;

  /** starts with the current settings (nothing while HA is off) */
  const begin = async () => {
    conn = haConn(ctx.cfg);
    if (!conn) {
      setStatus('off');
      return;
    }
    running = true;
    runId++;
    serverBusy = false;
    backoff = BACKOFF_MIN_MS;
    lastError = undefined;
    setStatus('connecting');
    await refresh();
    refreshTimer = setInterval(() => {
      if (refreshQueued) return;
      refreshQueued = true;
      void serial(async () => { refreshQueued = false; await refresh(); });
    }, REFRESH_MS);
    tickTimer = setInterval(() => {
      void writeStatus(); // keeps the status alive (TTL) also while a step waits
      if (tickQueued) return;
      tickQueued = true;
      void serial(async () => { tickQueued = false; await tick(); });
    }, TICK_MS);
    serverForcedAt = 0;
    serverTimer = setInterval(() => { void serverTick(); }, SERVER_TICK_MS);
    void serverTick(); // not in the serial chain: a slow source never holds the playback tick
    bus.onT('ha.event', onHaEvent);
    offEvents = () => { bus.off('ha.event', onHaEvent as (...a: unknown[]) => void); };
    open();
  };

  /** stops the timers and the connection; `clear` (HA off, another host or prefix): its retained topics go and the playback state starts over */
  const end = async (clear: boolean) => {
    running = false;
    clearInterval(tickTimer);
    clearInterval(refreshTimer);
    clearInterval(serverTimer);
    clearTimeout(retryTimer);
    tickTimer = refreshTimer = serverTimer = retryTimer = undefined;
    offEvents?.();
    offEvents = undefined;
    const s = session;
    if (s) await close(s, clear);
    session = null;
    clearLater.clear();
    if (clear) {
      tracks = new Map();
      devStates.clear();
      serverStates.clear();
      serverLast.clear();
      devices = null;
      baseline = true;
    }
  };

  const api: Publisher = {
    start: () => serial(async () => {
      if (running) return;
      await begin();
    }),

    stop: () => serial(async () => {
      await end(haConn(ctx.cfg) === null);
      conn = null;
      setStatus('off');
    }),

    apply: () => serial(async () => {
      const next = haConn(ctx.cfg);
      if (running && next && sameConn(next, conn)) return; // e.g. HA_KIDS alone: the next tick reads it
      // the retained topics go only with HA off, another broker host or another discovery prefix: an empty config deletes the entity in
      // Home Assistant (areas, renamed entity ids, automations). Port, TLS, user or password: the same broker, reconnect without clearing.
      if (running) await end(!next || !conn || next.host !== conn.host || next.prefix !== conn.prefix);
      conn = null;
      await begin();
    }),

    publishServer(topic, payload, retain) {
      try {
        if (retain) {
          if (payload === '') serverStates.delete(topic);
          else serverStates.set(topic, payload);
        }
        const s = live();
        if (s) publish(s, topic, payload, retain);
      } catch {
        log.warn({ code: 'unexpected' }, 'Home Assistant server value failed');
      }
    },

    serverEvent(type, attrs) {
      try {
        const s = live();
        if (s) publish(s, SERVER_EVENT, JSON.stringify({ ...attrs, event_type: type }), false);
      } catch {
        log.warn({ code: 'unexpected' }, 'Home Assistant server event failed');
      }
    },
  };
  return api;
}

# Home Assistant (MQTT) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** FriendFlix publishes playback per opted-in device and a few server facts to Home Assistant over MQTT with auto-discovery, read-only.

**Architecture:** Settings live in the existing settings store (new group `homeassistant`, password as a `secret`, a probe for
"Test"). A publisher in the backend instance with `BACKGROUND_JOBS=true` holds one MQTT connection, reads the `Live` records
(`listLive`) every 2 s, diffs them per device into states and events, and publishes discovery configs, retained states and events.
Pure functions (keys, topics, discovery payloads, the diff) sit apart from the connection code so both test without a broker.

**Tech Stack:** Node/TypeScript backend (Fastify, Postgres, kv), `mqtt` (MQTT.js v5) new backend dependency, Svelte web, vitest.

**Spec:** `docs/superpowers/specs/2026-12-13-homeassistant-design.md`

## Global Constraints

- Never write "Netflix" or "Seerr" in user-facing text; fictional names and placeholder hosts only in docs, tests and examples
  (broker `192.0.2.10`, `mqtt.example.com`, device "Wohnzimmer TV", profile "Anna Beispiel").
- No new container, no compose change, Docker socket untouched.
- Base topic fixed `friendflix`; discovery prefix default `homeassistant`; availability `friendflix/status` with `online`/`offline`
  retained, last will `offline`.
- Device key = first 12 hex chars of `HMAC-SHA256(salt, userId + ":" + deviceId)`; salt = 16 random bytes (hex) stored in
  `app_settings` key `homeassistant.salt`, created on first use. The raw device id, the `ff_dev` cookie value, tokens and the broker
  password never appear in a topic, payload or log line.
- Read-only: the only subscriptions are `homeassistant/status` (HA birth, under the configured prefix) and the one-shot retained
  discovery cleanup (Task 4). No command topics.
- Publishing never runs on the HTTP request path and never throws into it.
- Kids-profile playback publishes nothing unless `HA_KIDS` is on; the device then shows `idle`.
- 7 locales (de, en, es, fr, it, pl, tr) with identical key order; "…" not "..."; German uses "du".
- UI: 44 px targets, animate only transform/opacity, nothing jumps. Web statements coverage stays ≥ 94 %.
- Agents run only typecheck, the specific tests they touch, build and lint; CI runs the rest. No `git stash`, no rebase, no force push.
- Every commit ends with:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
  `Claude-Session: https://claude.ai/code/session_016uMXgkH3UD9V4XN9PEeaKN`

## Review Focus

1. Broker unreachable or wrong password at start: backend starts normally, playback works, status shows the error, reconnect backs
   off 2 s → 60 s (Task 4 test "backs off and keeps the latest state only").
2. A play session that vanishes without a stop report (app killed): device goes `idle` with one `stopped` event once its Live record
   expires (Task 3 test "expired session stops once").
3. Settings change while connected (new broker or integration off): old retained topics cleared on the old connection before the
   new one starts (Task 4 test "switching off clears retained topics first").
4. A device renamed, opted out, deleted, or its user deleted: discovery config updated or cleared within one device refresh (30 s)
   (Task 4 test "removed device is cleared").
5. Kids profile on an opted-in device with `HA_KIDS` off: no title ever leaves, also not in the `stopped` event of a session that
   switched profile (Task 3 test "kids session never publishes").

---

### Task 1: Settings, probe and MQTT connect helper

**Files:**
- Modify: `backend/package.json` (+ lockfile via `npm install mqtt@^5 -w backend` or the repo's workspace command), `backend/src/config.ts`,
  `backend/src/settings/registry.ts`, `backend/src/settings/probes.ts`, `backend/src/routes/adminSettings.ts` (group list),
  `web/src/lib/admin/settings/api.ts` (`SettingGroup`, `PROBE_GROUPS`), `web/src/lib/admin/settings/tabs.ts` (`notifications` tab:
  `['notifications', 'push', 'mail', 'homeassistant']`), `web/src/lib/i18n/locales/*/settings.ts` (group name, key labels/help, probe
  wording if probe codes need new text)
- Create: `backend/src/homeassistant/connect.ts`
- Test: `backend/test/homeassistant-connect.test.ts`, extend the existing registry/tabs tests where they enumerate groups

**Interfaces:**
- Produces config keys (all `apply: 'live'`, group `homeassistant`):
  `HA_ENABLED` bool default false; `HA_MQTT_HOST` string (hostname or IP, no scheme); `HA_MQTT_PORT` int 1..65535 optional;
  `HA_MQTT_TLS` bool default false; `HA_MQTT_USER` string optional; `HA_MQTT_PASSWORD` secret (no `hint`); `HA_DISCOVERY_PREFIX`
  string default `homeassistant`, `/^[a-z0-9_-]{1,64}$/`; `HA_KIDS` bool default false. `probe: 'homeassistant'` on the group's keys.
- Produces in `connect.ts`:
  - `export interface MqttLike { connected: boolean; publish(topic: string, payload: string, opts: { qos: 0 | 1; retain: boolean }, cb?: (e?: Error) => void): void; subscribe(topic: string, cb?: (e: Error | null) => void): void; unsubscribe(topic: string): void; on(ev: 'connect' | 'close' | 'error' | 'message', fn: (...a: any[]) => void): void; end(force?: boolean, cb?: () => void): void }`
  - `export interface HaConn { host: string; port: number; tls: boolean; user?: string; password?: string; prefix: string }`
  - `export function haConn(cfg: Config): HaConn | null` — null when `HA_ENABLED` is false or host is empty; port = `HA_MQTT_PORT ?? (tls ? 8883 : 1883)`.
  - `export type ConnectFn = (c: HaConn, will: { topic: string; payload: string }) => MqttLike` and `export const connectMqtt: ConnectFn`
    (MQTT.js `connect`, protocol `mqtts`/`mqtt`, clientId `friendflix-<8 random hex>`, `reconnectPeriod: 0` — the publisher owns
    backoff, `connectTimeout: 5000`, will retained QoS 1).
  - `export async function probeHomeAssistant(cfg: Config, connect?: ConnectFn): Promise<ProbeResult>` — connect, publish
    `friendflix/status` `online` retained, end; codes: `ok`; `unreachable` (ECONNREFUSED/ENOTFOUND/EHOSTUNREACH); `unauthorized`
    (CONNACK 4 or 5); `invalid` (TLS errors); `timeout` (5 s). The `detail` never contains the password.

- [ ] **Step 1: Write failing tests** in `backend/test/homeassistant-connect.test.ts`:
  `haConn` returns null when disabled or host empty; port 1883 / 8883 by TLS when unset, explicit port wins; `probeHomeAssistant`
  with a fake `ConnectFn` maps connect → `{ ok: true, code: 'ok' }`, a `connack` refusal (error `code: 5`) → `unauthorized`,
  `ECONNREFUSED` → `unreachable`, no event within 5 s (fake timers) → `timeout`, and `detail` never includes the password string.
  Registry test: every `HA_*` key is in group `homeassistant`, `HA_MQTT_PASSWORD.secret === true`.
- [ ] **Step 2:** Run `npx vitest run test/homeassistant-connect.test.ts` in `backend/` — FAIL (module missing).
- [ ] **Step 3:** Implement config keys, registry entries, probe registration in `probes.ts` (`probeConfigured('homeassistant')` true when `haConn(cfg)` is non-null), `connect.ts`, group wiring in backend route list and web `api.ts`/`tabs.ts`, locale texts in all 7 files (de labels e.g. "Home Assistant verbinden", "Broker-Adresse", "Port", "TLS", "Benutzer", "Passwort", "Discovery-Präfix", "Kinderprofile melden"; help for the port: "Leer: 1883, mit TLS 8883.").
- [ ] **Step 4:** Run the new test, the registry/tabs tests you touched, `npm run typecheck` in backend and web — PASS.
- [ ] **Step 5:** Commit `feat(homeassistant): settings, probe and MQTT connect`.

### Task 2: Device opt-in and the kids flag on Live

**Files:**
- Modify: `backend/src/db.ts` (migration 63), `backend/src/routes/admin.ts` (`/api/devices` routes), `backend/src/live.ts`
  (`Live.kids?: boolean`), `backend/src/routes/media.ts` (`playbackReport` writes `kids: Boolean(who.profile?.kids) || undefined`),
  `backend/src/livetv/tokens.ts` (`rightsOf` returns `kids`; `touch` writes it on a new Live record)
- Test: `backend/test/devices-ha.test.ts`, the existing playback-report and livetv-tokens tests gain one assertion each

**Interfaces:**
- Produces: column `devices.ha boolean not null default false` (migration 63, rerunnable `add column if not exists`).
- Produces: `GET /api/devices` adds `ha: boolean` per device and top-level `haEnabled: boolean` (= `HA_ENABLED`).
- Produces: `PUT /api/devices/:id/ha` body `{ on: boolean }`, `requireGrownUp(ctx)`, rate limit 30/min, own device only (404
  otherwise), 409 `{ error: 'ha_off' }` while `HA_ENABLED` is false and `on` is true, audit `device.ha` with meta `{ on }`; returns
  `{ ok: true, ha: boolean }`.
- Produces: `Live.kids?: boolean` (absent = not kids).

- [ ] **Step 1: Failing tests:** opt-in sets and clears the flag; other user's device → 404; `on: true` while disabled → 409
  `ha_off`, `on: false` while disabled → 200; GET returns `ha` and `haEnabled`; a kids profile's start report writes a Live record with
  `kids: true`; a grown-up's has no `kids`; a Live TV view on a kids profile writes `kids: true`.
- [ ] **Step 2:** Run those test files — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same tests and backend typecheck — PASS.
- [ ] **Step 5:** Commit `feat(homeassistant): per-device opt-in and kids flag on live records`.

### Task 3: Pure model — keys, topics, discovery, playback diff

**Files:**
- Create: `backend/src/homeassistant/model.ts`
- Test: `backend/test/homeassistant-model.test.ts`

**Interfaces:**
- Consumes: `Live` (Task 2), `Language` from `i18n.ts`.
- Produces:
  - `export const BASE = 'friendflix'`, `export const AVAIL = 'friendflix/status'`
  - `export function deviceKey(salt: string, userId: string, deviceId: string): string` (12 hex)
  - `export interface HaDevice { key: string; userId: string; deviceId: string; name: string; client: string | null }` (name = `devices.name ?? devices.label`)
  - `export type MediaType = 'movie' | 'episode' | 'live' | 'other'`; `export function mediaType(l: Live): MediaType` (`Movie`→movie,
    `Episode`→episode, `source === 'livetv'`→live, else other)
  - `export interface PlaybackAttrs { type: MediaType | null; title: string | null; series: string | null; season: number | null; episode: number | null; channel: string | null; profile: string | null; runtime_s: number | null; position_s: number | null; started_at: string | null; via: 'chromecast' | 'airplay' | null; device: string; device_key: string }`
  - `export type PlayState = 'playing' | 'paused' | 'idle'`; `export type PlayEvent = 'started' | 'paused' | 'resumed' | 'stopped'`
  - `export interface DeviceTrack { ps: string | null; state: PlayState; attrs: PlaybackAttrs; startedAt: number | null; lastPositionAt: number }`
  - `export function diffPlayback(prev: ReadonlyMap<string, DeviceTrack>, lives: readonly Live[], devices: readonly HaDevice[], opts: { kids: boolean; now: number }): { next: Map<string, DeviceTrack>; states: { key: string; state: PlayState; attrs: PlaybackAttrs }[]; events: { key: string; event: PlayEvent; attrs: PlaybackAttrs }[] }`
    — `states` lists only devices whose state or attrs changed (`position_s` counts as a change at most every 30 s); events per the spec
    "When playback events fire". Lives without `deviceId`, with `source: 'jellyfin'`, or of a device not in `devices` are ignored;
    kids lives are ignored while `opts.kids` is false. Several lives on one device: newest `startedAt` (first seen) shows. A `stopped`
    event carries the attrs the session last had.
  - `export function discovery(prefix: string, lang: Language, d: HaDevice): { topic: string; payload: string }[]` (sensor + event of a device)
  - `export function serverDiscovery(prefix: string, lang: Language): { topic: string; payload: string }[]`
  - `export function deviceTopics(prefix: string, key: string): string[]` (all retained topics of a device, for clearing)
  - Topics: state `friendflix/device/<key>/playback`, attributes `friendflix/device/<key>/attributes`, event
    `friendflix/device/<key>/event`; server `friendflix/server/streams`, `friendflix/server/systemcheck` (+ `/attributes`),
    `friendflix/server/update` (`ON`/`OFF`, + `/attributes`), `friendflix/server/recordings`, `friendflix/server/event`.
    Discovery `<prefix>/<component>/friendflix/<object>/config` with objects `<key>_playback`, `<key>_event`, `server_streams`,
    `server_systemcheck`, `server_update`, `server_recordings`, `server_event`; `unique_id` `friendflix_<object>`; every config has
    `availability_topic: AVAIL`, `device` `{ identifiers: ['friendflix_<key>'] | ['friendflix_server'], name, manufacturer: 'FriendFlix', model: client ?? 'FriendFlix', via_device: 'friendflix_server' (devices only) }`.
    Event configs: `event_types` `['started','paused','resumed','stopped']` / `['request_available','recording_finished']`.
  - Entity names from the backend catalog (`messages.ts`, new keys `ha.playback`, `ha.playbackEvent`, `ha.streams`, `ha.systemcheck`,
    `ha.update`, `ha.recordings`, `ha.events`, in all languages the catalog has) in the instance language.

- [ ] **Step 1: Failing tests** (`homeassistant-model.test.ts`):
  - `deviceKey` stable, 12 hex, differs per salt, never contains the device id.
  - "starts, pauses, resumes, stops": start report Live → state `playing` + event `started` with `type: 'movie'`,
    `device: 'Wohnzimmer TV'`; `isPaused: true` → `paused`/`paused`; back → `resumed`; Live gone → `idle` + `stopped` with the last title.
  - "expired session stops once": Live gone in two consecutive diffs → one `stopped` only.
  - "switch session on one device": new `playSessionId` → `stopped` (old title) then `started` (new title), in that order.
  - "kids session never publishes": kids Live with `kids: false` option → no state/event; with `kids: true` → published.
  - "two sessions on one device": newer one shows; when it ends the older shows with no `started` event.
  - "position throttled": progress 10 s later → no state change; 31 s later → one change.
  - Live TV Live (`source: 'livetv'`, `itemId: 'ch:…'`) → `type: 'live'`, `channel` = title.
  - `discovery()` topics and `unique_id`s as above; payload JSON has no `deviceId` value.
- [ ] **Step 2:** Run — FAIL.
- [ ] **Step 3:** Implement `model.ts` and the message keys.
- [ ] **Step 4:** Run test + backend typecheck — PASS.
- [ ] **Step 5:** Commit `feat(homeassistant): discovery model and playback diff`.

### Task 4: Publisher — connection lifecycle, devices, playback

**Files:**
- Create: `backend/src/homeassistant/publisher.ts`
- Modify: `backend/src/server.ts` (start under `BACKGROUND_JOBS=true`, stop on shutdown, restart on `settings.onChange(['HA_ENABLED','HA_MQTT_HOST','HA_MQTT_PORT','HA_MQTT_TLS','HA_MQTT_USER','HA_MQTT_PASSWORD','HA_DISCOVERY_PREFIX','HA_KIDS'])`)
- Test: `backend/test/homeassistant-publisher.test.ts` (fake `MqttLike` recording publishes; fake timers)

**Interfaces:**
- Consumes: Task 1 `haConn`, `ConnectFn`, `MqttLike`; Task 3 model; `listLive`; `ctx.db` for `select user_id, device_id, name, label, client from devices where ha`.
- Produces:
  - `export interface HaStatus { state: 'off' | 'connecting' | 'connected' | 'error'; error?: 'unreachable' | 'unauthorized' | 'invalid' | 'timeout' | 'unexpected'; since: string }`
    written to kv key `ha:status` (TTL 120 s, refreshed each tick) so any replica can read it.
  - `export function createPublisher(ctx: Ctx, deps?: { connect?: ConnectFn; now?: () => number }): { start(): Promise<void>; stop(): Promise<void>; apply(): Promise<void>; publishServer(topic: string, payload: string, retain: boolean): void; serverEvent(type: 'request_available' | 'recording_finished', attrs: Record<string, unknown>): void }`
    (`apply` = settings changed: clear on the old connection, end it, start again with the new config).
  - `export async function readStatus(ctx: Ctx): Promise<HaStatus>` (kv, `off` when missing).
- Behavior: on connect publish `online` retained, subscribe `<prefix>/status`, subscribe `<prefix>/+/friendflix/+/config` for 2 s
  to collect retained configs then unsubscribe and clear (empty retained) those not expected; publish all discovery configs and
  current states (retained QoS 1). Tick every 2 s: `diffPlayback` → states (retained QoS 1) and events (QoS 0, not retained).
  Device refresh every 30 s (and on start): changed name/client → republish config; gone → clear `deviceTopics` and its configs.
  `<prefix>/status` = `online` → republish configs and states. Disconnect → status `error`/`connecting`, retry 2 s, doubling to 60 s;
  while disconnected keep only the latest state per entity; events in the outage drop. `apply`/`stop` with HA turned off: clear every
  retained topic published (configs and states), publish `offline` retained, end. Errors log with a code, never the payload or password.
- Salt: read `app_settings` `homeassistant.salt`; create with `randomBytes(16).toString('hex')` (`insert … on conflict do nothing`, then re-read).

- [ ] **Step 1: Failing tests:** connect publishes `online` and discovery for an opted-in device; "starts a movie" tick → retained
  `playing` + one `started` event payload with `event_type: 'started'`; "backs off and keeps the latest state only" (close →
  retries at 2, 4, 8 … ≤ 60 s; two state changes while down → only the last is published on reconnect; no queued events);
  "switching off clears retained topics first" (apply with `HA_ENABLED=false` → empty retained on every published topic, then
  `offline`, then `end`, in that order); "removed device is cleared" (device row gone at refresh → empty retained on its configs and
  states); "stale retained config cleanup" (retained config of an unknown key arrives on the cleanup subscription → cleared);
  HA birth message republishes; `readStatus` returns `off` without kv entry; no published payload or log line contains the password
  or a raw device id.
- [ ] **Step 2:** Run — FAIL.
- [ ] **Step 3:** Implement `publisher.ts` and the `server.ts` wiring.
- [ ] **Step 4:** Run test + backend typecheck — PASS.
- [ ] **Step 5:** Commit `feat(homeassistant): MQTT publisher for devices and playback`.

### Task 5: Server sensors, server events and status route

**Files:**
- Create: `backend/src/homeassistant/server.ts`, `backend/src/routes/homeassistant.ts` (registered where admin routes are registered)
- Modify: `backend/src/bus.ts` (`'ha.event': [{ type: 'request_available' | 'recording_finished'; title: string; mediaType?: 'movie' | 'tv'; channel?: string }]`),
  `backend/src/routes/seerr.ts` (emit on `MEDIA_AVAILABLE`, once per webhook, title only, no user), `backend/src/livetv/recsched.ts`
  (`collect`: emit when the row ends `done` or `partial`, with title and channel name), `backend/src/homeassistant/publisher.ts`
  (subscribe to `ha.event`, publish server sensors)
- Test: `backend/test/homeassistant-server.test.ts`, one assertion in the existing seerr webhook and recsched tests

**Interfaces:**
- Consumes: Task 4 `publishServer`, `serverEvent`, `readStatus`.
- Produces: `export async function serverValues(ctx: Ctx): Promise<{ streams: number; systemcheck: 'ok' | 'warning' | 'error'; failing: string[]; update: boolean; version: string | null; recordings: number }>`
  — streams = number of `listLive` records (all users and sources, a count only); systemcheck from `getSnapshot(ctx)`
  `worst` mapped to ok/warning/error with failing issue ids; update from `updateInfo(ctx)` (`updateAvailable === true`, version from
  `latest`/`release`); recordings = count of `livetv_recordings` with `state = 'recording'` (0 when the table has none).
  Published on change and at least every 5 min (retained).
- Produces: `GET /api/admin/homeassistant/status` (admin only) → `HaStatus`.

- [ ] **Step 1: Failing tests:** `serverValues` maps a snapshot with worst `warn` to `warning` and lists failing ids; publisher
  publishes server sensors on connect, not again within 5 min unless changed; `ha.event` request → event payload
  `{ event_type: 'request_available', title, type }` with no user field; recsched `done` emits `recording_finished`, `failed` does not;
  status route returns `off` for a fresh instance and 403 for a non-admin.
- [ ] **Step 2:** Run — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the touched tests + backend typecheck — PASS.
- [ ] **Step 5:** Commit `feat(homeassistant): server sensors, events and status`.

### Task 6: Web — device switch and admin status line

**Files:**
- Modify: `web/src/lib/api.ts` (device type `ha`, `haEnabled`; `setDeviceHa(id: string, on: boolean)`), the device list UI
  (`web/src/routes/devices/+page.svelte` and/or `web/src/lib/account/SessionsCard.svelte`, wherever rename lives), the admin settings
  page's `notifications` tab (a status line above the `homeassistant` group card), locales (7) in the files those components use
- Create: `web/src/lib/admin/settings/HaStatus.svelte` (+ `haStatus.ts` for the text mapping if logic grows), tests next to them
- Modify: `e2e/mocks/admin.ts` (status route and device `ha` fields)

**Interfaces:**
- Consumes: Task 2 API, Task 5 status route.
- Switch "An Home Assistant melden" (de) per own device, only while `haEnabled`; optimistic toggle with rollback and the error text on
  failure; 44 px target; no layout shift when the list loads (reserve the row).
- Status line: "Verbunden" / "Verbinde …" / "Fehler: Broker nicht erreichbar | Anmeldung abgelehnt | TLS-Fehler | Zeitüberschreitung"
  / "Aus", with "seit <time>"; polled every 10 s while the tab is visible.

- [ ] **Step 1: Failing tests:** switch hidden when `haEnabled` false; toggle calls `setDeviceHa` and rolls back on error; status
  mapping per state/error in de and en.
- [ ] **Step 2:** Run `npx vitest run <files>` in `web/` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run tests, `npm run check` (svelte-check) and lint for web — PASS.
- [ ] **Step 5:** Commit `feat(homeassistant): device switch and admin status`.

### Task 7: Docs and changelog

**Files:**
- Create: `docs/homeassistant.md`, `docs/de/homeassistant.md`
- Modify: `CHANGELOG.md` (one bullet under the unreleased section), the docs index files that list integrations (en + de)

**Content:** what it does; setup (broker, Admin → Einstellungen → Benachrichtigungen → Home Assistant, Test, device switch);
entity list with topics; kids switch; the example automation: dim `light.wohnzimmer` when "Wohnzimmer TV" starts a movie or episode,
back to 100 % on `paused`/`stopped`:

```yaml
automation:
  - alias: FriendFlix Kino-Licht
    trigger:
      - platform: state
        entity_id: event.wohnzimmer_tv_wiedergabe_ereignis
    variables:
      ev: "{{ trigger.to_state.attributes.event_type }}"
      kind: "{{ trigger.to_state.attributes.type }}"
    action:
      - choose:
          - conditions: "{{ ev in ['started','resumed'] and kind in ['movie','episode'] }}"
            sequence: [{ service: light.turn_on, target: { entity_id: light.wohnzimmer }, data: { brightness_pct: 10, transition: 3 } }]
          - conditions: "{{ ev in ['paused','stopped'] }}"
            sequence: [{ service: light.turn_on, target: { entity_id: light.wohnzimmer }, data: { brightness_pct: 100, transition: 2 } }]
```

- [ ] **Step 1:** Write both docs and the CHANGELOG bullet.
- [ ] **Step 2:** Run the docs tests that run without Postgres (`npx vitest run test/docs*.test.ts` in `backend/` if they exist; skip those needing port 5433 and say so).
- [ ] **Step 3:** Commit `docs(homeassistant): setup and automation example`.

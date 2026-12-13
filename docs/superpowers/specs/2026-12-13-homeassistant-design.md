# Home Assistant integration (MQTT) — design

Date: 2026-12-13 · Status: draft for owner review

## Intent

The owner runs Home Assistant at home and wants FriendFlix to show up there, so automations can react to it. The main
case, in the owner's words: "if a movie or series starts it should also tell the device so i can make automations with
dimming lights and such". So: when playback starts, pauses, resumes or stops on a known device (the living-room TV),
Home Assistant learns it within about two seconds, with the device and what kind of thing plays (movie, episode, live
TV). Besides that, a few server facts for dashboards and alerts: active streams, Systemcheck status, update available,
recordings running, and events when a request becomes available or a recording finishes.

## Goals

- MQTT with Home Assistant auto-discovery: the owner enters the broker in Admin, entities appear in Home Assistant with
  no YAML.
- One Home Assistant device per opted-in FriendFlix device, with a playback sensor and a playback event entity that both
  carry the device, the profile, title and type.
- One Home Assistant device "FriendFlix" (the server) with the server sensors and server events.
- Start/pause/resume/stop reach Home Assistant within 2 s of the player's report.
- When FriendFlix stops, Home Assistant shows the entities as unavailable (MQTT last will), not as stale "playing".

## Non-goals

- No control from Home Assistant (no play/pause, no commands, no subscriptions to command topics). Read-only.
- No Home Assistant custom integration (HACS) and no `media_player` entity (MQTT discovery has none).
- No direct Home Assistant API calls (no long-lived token in FriendFlix).
- No webhook mode. MQTT only.

## Anti-goals (a failure even if it works)

- Friends' viewing shows up in the owner's Home Assistant without their say. A device only reports when its own user
  switched it on.
- A kids profile's viewing leaks unless the admin allows it.
- The device cookie id (`ff_dev`) or any token appears in a topic or payload.
- A broker outage slows or breaks playback reports. Publishing is fire-and-forget off the request path.
- Broker password in logs, in the API response or in the browser after saving.

## Constraints (project-wide)

- Never write the two forbidden brand words in user-facing text; fictional names and placeholder hosts in docs and tests
  (e.g. broker `192.0.2.10:1883`, device "Wohnzimmer TV", profile "Anna Beispiel").
- Docker socket stays with docker-proxy only. No new container. The backend already sits on `front`, a normal bridge with
  outbound access (it reaches Authentik, ntfy, Discord), so it can reach a broker on the home network without compose
  changes.
- 7 locales with identical key order, "…", German "du".
- UI: 44 px targets, transform/opacity animation only, nothing jumps.
- Web statements coverage stays ≥ 94 %.

## Approaches

1. **MQTT with discovery (picked).** Home Assistant's standard path for apps; entities appear by themselves, last will
   gives availability, retained state survives a Home Assistant restart. Costs a broker (most HA users have Mosquitto)
   and one dependency.
2. Home Assistant webhooks (FriendFlix POSTs to `/api/webhook/<id>`). No broker, but no entities: the owner writes
   template sensors by hand, nothing shows offline state.
3. Home Assistant reads FriendFlix (REST sensors polling an API with a token). Needs personal API tokens FriendFlix does
   not have (Authentik sign-in), and polling makes the lights lag.

The owner approved approach 1 in chat ("sounds good …").

## Design

### Admin settings (Admin → Einstellungen → card "Home Assistant")

- Switch "Home Assistant verbinden" (off by default).
- Broker: host, port (default 1883, 8883 with TLS), TLS switch, user, password (optional). Password stored encrypted in
  `app_settings` with `APP_ENC_KEY` (`crypto.ts` `encrypt`/`decrypt`, the same blob shape as other secrets); the API
  never returns it, only "set" / "not set". Leaving the field empty keeps the stored one; a clear button removes it.
- Discovery prefix (default `homeassistant`). Base topic is fixed: `friendflix`.
- Switch "Kinderprofile melden" (off by default).
- "Verbindung testen": connect, publish the availability topic, disconnect; shows ok or the broker's error in words
  (unreachable, refused login, TLS failure, timeout 5 s).
- Status line: connected / connecting / error with the last error and since when.
- Saving applies at once (reconnect with the new settings), no restart.
- Switching the integration off or changing broker, port, user or discovery prefix: first, on the old connection, clear
  every retained topic FriendFlix published (discovery configs, states) and publish `offline`; then disconnect and apply.

### Per-device opt-in (the user's own device settings)

- In the user's device list (where they rename devices) each device gets a switch "An Home Assistant melden", shown only
  while the admin switched the integration on. Off by default. Stored on the device row (`devices.ha boolean not null
  default false`).
- Only the device's own user can switch it. Admins don't switch other people's devices.
- Turning it off, deleting or forgetting the device, or deleting the user removes its entities in Home Assistant (empty
  retained discovery configs) and its retained state.
- The flag stays when the admin switches the integration off; switching it on again brings those devices back.

### Topics and identity

- Availability: `friendflix/status` — `online` retained on connect, last will `offline` retained.
- Device key: first 12 hex chars of `HMAC-SHA256(salt, user id + ":" + device id)`. The salt is 16 random bytes created
  on first enable and stored with the Home Assistant settings, so a key rotation does not rename entities. Stable, not
  reversible, never the cookie value.
- Discovery `unique_id`s: `friendflix_<key>_playback`, `friendflix_<key>_event`, `friendflix_server_<name>`.
- Home Assistant device name for a FriendFlix device: its user-set name (`devices.name`), else its label
  (`devices.label`). Rename updates the discovery config. Model: the client kind (`web`, `tizen`, `webos`, `firetv`,
  `desktop`, `android`). Manufacturer: "FriendFlix". `via_device` the server device.

### Per-device entities

- `sensor` "Wiedergabe": state `playing`, `paused` or `idle`; retained. Attributes (JSON, retained):
  - `type`: `movie`, `episode`, `live` (anything else maps to `other`)
  - `title`, `series` (episodes), `season`, `episode`, `channel` (live: the channel name, which is the Live title)
  - `profile` (display name), `runtime_s`, `position_s` (updated at most every 30 s, not on every progress report)
  - `started_at` (ISO time)
  - `device` (the name) and `device_key`
  When idle all media attributes are null.
- `event` "Wiedergabe-Ereignis": event types `started`, `paused`, `resumed`, `stopped`; not retained. Payload carries
  `event_type` plus the same attributes as the sensor at that moment, so an automation can trigger on
  `started` with `type` in movie/episode and dim the lights.

### Server entities (device "FriendFlix")

- `sensor` active streams (count of `listLive`, all users, no names).
- `sensor` Systemcheck: `ok`, `warning`, `error` (worst result of the existing health checks), attribute: failing check
  names.
- `binary_sensor` update available (from the updater state the Admin update card shows), attribute: the new version.
- `sensor` recordings running (Live TV; 0 when Live TV is off).
- `event` "FriendFlix-Ereignis": `request_available` (title, type; no user name) and `recording_finished` (title,
  channel).
- Server sensors publish on change and at least every 5 min (retained).

### When playback events fire

- Source of truth: the `Live` records in kv (`listLive`), which the playback reports (`POST /api/playback/start|progress|stop`,
  `playbackReport` in `routes/media.ts`) and the Live TV views (`livetv/tokens.ts`) already write with `deviceId`. Reading
  kv instead of hooking the request path covers every source and every backend replica the same way.
- The publisher runs only in the backend with `BACKGROUND_JOBS=true` (extra replicas run with `false`), so there is one
  MQTT connection and one last will. It reads `listLive` every 2 s and diffs per device key against its last state:
  a new play session = `started`; `isPaused` flipping = `paused`/`resumed`; a play session gone (stop report clears it,
  or the 45 s TTL ran out) = `stopped`; another play session on the same device = `stopped` for the old one, then
  `started`. Live TV never pauses.
- `Live` gains `kids?: boolean`, written where the record is written (both places know the profile: `playbackReport`
  gets it with the request, `livetv/tokens.ts` loads it in `rightsOf`). A record without the field counts as not kids.
- Several play sessions on one device: the sensor shows the newest by start; when it ends, the other one shows again
  (without a new `started` event).
- Cast/AirPlay (`via`): reports for the device that casts, as the Live record does today, with attribute
  `via: chromecast|airplay`. TV apps (Tizen, webOS, Fire TV, Android) are FriendFlix devices of their own, which is the
  main case for dimming lights.
- Kids profile on an opted-in device: nothing is published unless "Kinderprofile melden" is on; while off, the device
  shows `idle`.
- Probe reports (`probe: true`) never publish. Media server sessions outside FriendFlix's player
  (`source: 'jellyfin'`) have no FriendFlix device; not published.

### Connection behavior

- One MQTT connection in the backend (MQTT 3.1.1, QoS 0 for events, QoS 1 retained for discovery and state). Client id
  `friendflix-<8 random hex>` per process start.
- Reconnect with backoff 2 s → 60 s. While disconnected, nothing queues except the latest state per entity, which is
  published on reconnect (events in the outage are dropped).
- On (re)connect: publish availability, all discovery configs, all current states.
- On Home Assistant restart (`homeassistant/status` = `online`): republish discovery and states.
- Publishing never awaits on the HTTP path; errors are logged without payloads or credentials.

### Docs

- `docs/homeassistant.md` and `docs/de/homeassistant.md`: what it does, setup (broker, Admin card, device switch),
  entity list, and one example automation: dim the living-room lights when a movie or episode starts on "Wohnzimmer TV",
  bring them back on pause/stop.

## Left to the builder

- MQTT client: the `mqtt` package (MQTT.js) in `backend/` is the default pick; a different small, maintained client is
  fine if it supports last will, retain, TLS and reconnect.
- Module layout under `backend/src/homeassistant/`, the bus event's exact name and shape.
- Where exactly the request-available and recording-finished hooks attach: the notification code for "available"
  (`backend/src/notifications/`) and the Live TV recording code (`backend/src/livetv/recordings.ts`, `recsched.ts`). Adding
  a hook or a bus event where none exists is in scope. Systemcheck reads the cached `buildSnapshot` (`health.ts`,
  `worstOf`); update available reads the state the Admin update card shows; recordings running counts recordings in
  state recording.
- Admin card and device-switch component structure, following the existing Admin settings cards.
- Test approach for the publisher (fake client capturing publishes is expected; no real broker in CI).

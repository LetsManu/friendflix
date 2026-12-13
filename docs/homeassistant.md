<!--
SPDX-FileCopyrightText: 2026 Manuel Weißböck
SPDX-License-Identifier: AGPL-3.0-or-later
-->
# Home Assistant

FriendFlix can report to [Home Assistant](https://www.home-assistant.io/) over MQTT, **read-only**: Home Assistant learns when playback starts, pauses, resumes or stops on a device, and a few facts about the server. The classic use is an automation that dims the lights when a film starts on the living-room TV. Entities appear in Home Assistant by themselves (MQTT discovery), no YAML needed. There is no control from Home Assistant: FriendFlix subscribes to no command topic and holds no Home Assistant token.

Nothing here is needed to run FriendFlix. Playback never waits for the broker: publishing runs in the background, and an unreachable broker only shows up as a status line in Admin. *Deutsch: [de/homeassistant.md](de/homeassistant.md)*

## What you need

- An MQTT broker that Home Assistant is connected to (most people use the Mosquitto add-on) and Home Assistant's MQTT integration with discovery switched on (it is by default).
- A broker that the **backend container** can reach. The backend sits on the `front` network, a normal Docker bridge with outbound access, so a broker on your home network works as it is: **no change to the compose files**, no new container. Use an address that works from inside the container, e.g. `192.0.2.10` (port 1883) or `mqtt.example.com`; `localhost` is the container itself.
- Only the backend instance with `BACKGROUND_JOBS=true` (the default single backend) talks to the broker, so there is one connection and one last will, also with several backend replicas.

## Set it up

1. *Admin → Einstellungen → Benachrichtigungen → Home Assistant*: switch on *Home Assistant verbinden* and fill in the broker.

   | Setting | Key | Default | Notes |
   |---|---|---|---|
   | *Home Assistant verbinden* | `HA_ENABLED` | off | |
   | *Broker-Adresse* | `HA_MQTT_HOST` | empty | Host name or IP address, no scheme, no port, e.g. `192.0.2.10`. |
   | *Port* | `HA_MQTT_PORT` | empty | Empty means 1883, with TLS 8883. |
   | *TLS* | `HA_MQTT_TLS` | off | The broker's certificate is verified. |
   | *Benutzer* | `HA_MQTT_USER` | empty | Empty for a broker without login. |
   | *Passwort* | `HA_MQTT_PASSWORD` | empty | Stored encrypted, never shown again. |
   | *Discovery-Präfix* | `HA_DISCOVERY_PREFIX` | `homeassistant` | Only change it if you changed it in Home Assistant's MQTT settings too. |
   | *Kinderprofile melden* | `HA_KIDS` | off | See [Kids profiles](#kids-profiles). |

   A value set in `.env` or as a Docker secret wins and shows locked, like every setting ([setup.md §15](setup.md#15-advanced-configure-by-environment)). Saving applies at once, no restart.
2. Press *Testen*. FriendFlix connects, publishes one non-retained message to `friendflix/probe` and disconnects, and says in words whether it worked (broker unreachable, login refused, TLS error, timeout after 5 s). The test never touches the live topics.
3. The status line *Verbindung zu Home Assistant* shows *Verbunden*, *Verbinde …* or the last error and since when. A broker that is down or a wrong password never stops FriendFlix from starting or playing; it reconnects by itself, waiting 2 s, doubling up to 60 s between tries.
4. Each person switches on their own devices: on the page **Geräte** (`/devices`) every device has the switch *An Home Assistant melden*, off by default and shown only while Home Assistant is switched on in Admin. Only the device's own user can switch it, nobody else, admins included. Friends' viewing therefore never shows up in your Home Assistant without their say.

**Fresh sign-in.** Saving a password needs a sign-in at most 10 minutes old, like every secret under *Admin → Einstellungen*. Changing the broker address, the port or TLS needs one too when a password is saved, so a stored password cannot be sent to a broker you did not mean (the same rule as the mail password, see [mail.md](mail.md#where-to-set-it-up)).

## What shows up in Home Assistant

Names follow the **instance default language** (German unless one is set), the table shows German and English. Topics start with `friendflix/`; `<key>` is a device key.

**Per device.** Every device with the switch on becomes a Home Assistant device named like in the device list (the name the person gave it, otherwise the automatic label), model = the app kind (`web`, `tizen`, `webos`, `firetv`, `desktop`, `android`), manufacturer FriendFlix.

| Entity (de / en) | Kind | Topic | Values |
|---|---|---|---|
| *Wiedergabe* / *Playback* | sensor | `friendflix/device/<key>/playback`, attributes `…/attributes` (retained) | `playing`, `paused`, `idle` |
| *Wiedergabe-Ereignis* / *Playback event* | event | `friendflix/device/<key>/event` (not retained) | event types `started`, `paused`, `resumed`, `stopped` |

Attributes of the sensor, and the same ones in every event next to `event_type`:

- `type`: `movie`, `episode`, `live` (Live TV) or `other`
- `title`, `series` (episodes), `channel` (Live TV: the channel name)
- `profile`: the profile's display name
- `runtime_s`, `position_s`: `position_s` is republished at most every 30 s, not on every progress report; both are null for Live TV
- `started_at`: ISO time the session was first seen
- `device`, `device_key`
- `season`, `episode`: the season and episode number of an episode (null for anything else, or when the media server does not know them; specials are season 0)
- `via`: `chromecast` or `airplay` while the device has handed the play to a Chromecast or an AirPlay target, else null

When the device is `idle` every media attribute is null. Several play sessions on one device: the newest shows, and when it ends the older one shows again, without a new `started`. Live TV never pauses. Plays that are only a capability probe (the "can this TV play it" test) and plays on the media server outside FriendFlix's own player never publish.

**Server** (one device "FriendFlix"):

| Entity (de / en) | Kind | Topic | Values |
|---|---|---|---|
| *Aktive Streams* / *Active streams* | sensor | `friendflix/server/streams` | number of running plays of all users, no names |
| *Systemcheck* / *System check* | sensor | `friendflix/server/systemcheck` | `ok`, `warning`, `error`; attribute `failing`: the ids of the failing checks |
| *Update verfügbar* / *Update available* | binary sensor | `friendflix/server/update` | on/off; attribute `latest_version` |
| *Laufende Aufnahmen* / *Recordings in progress* | sensor | `friendflix/server/recordings` | number of Live TV recordings running (0 when Live TV is off) |
| *FriendFlix-Ereignis* / *FriendFlix event* | event | `friendflix/server/event` (not retained) | `request_available` (attributes `title`, `type` = `movie` or `tv`; no user name), `recording_finished` (`title`, `channel`; a kids profile's recording only with *Kinderprofile melden*) |

The server values are published when they change and at least every 5 minutes. The update sensor asks for update information at most every 10 minutes (the same data as the Admin update card), so it adds no extra load on GitHub; between two asks the last answer stands.

**Availability.** `friendflix/status` carries `online` (retained) while FriendFlix is connected; the last will sets it to `offline`. When FriendFlix stops or loses the broker, Home Assistant shows all entities as *unavailable* instead of a stale "playing". When Home Assistant restarts (`<prefix>/status` = `online`), FriendFlix republishes discovery and states.

### Identity and privacy

- The device key is the first 12 hex characters of an HMAC-SHA256 over the user id and the device id, with a random salt created on first use (`app_settings` key `homeassistant.salt`). It is stable, cannot be reversed, and neither the raw device id, the device cookie, any token nor the broker password ever appears in a topic, payload or log line.
- The password is stored encrypted and the API only says whether one is set.
- Turning a device's switch off, deleting or forgetting the device, or deleting the user removes its entities from Home Assistant within 30 s (empty retained discovery configs and states). Renaming a device renames it in Home Assistant. The switch stays set when Home Assistant is switched off in Admin, so those devices come back when you switch it on again.

### Kids profiles

Playback of a kids profile publishes **nothing** while *Kinderprofile melden* is off: the device shows `idle`, not even a `stopped` event carries the title. This includes a kids profile casting to a Chromecast or AirPlay target from an opted-in device, and `recording_finished` for a recording a kids profile made. With the switch on, kids profiles are reported like any other. The switch is global; a person cannot report one profile and not another.

## Home Assistant side

Home Assistant derives the entity id from the device name and the entity name. For a device named "Wohnzimmer TV" on a German instance the playback event is `event.wohnzimmer_tv_wiedergabe_ereignis`; on an English instance it is `event.wohnzimmer_tv_playback_event`. Look the id up in *Settings → Devices & services → MQTT* and adjust it in the example below if yours differs (a renamed device keeps its entity id in Home Assistant once created).

### Example: dim the lights when a film starts

Dim `light.wohnzimmer` when "Wohnzimmer TV" starts or resumes a film or an episode, and bring it back to 100 % on pause or stop:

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

## Behaviour worth knowing

- **Restart.** After a backend restart FriendFlix does not send `started` for sessions that are already playing; their state is republished (retained sensor), only later changes produce events. Events during a broker outage are dropped; the latest state per entity is published on reconnect.
- **When entities are removed.** Home Assistant deletes an entity (and its area, renamed id and automations that refer to it) when its retained discovery config is emptied. FriendFlix does that only when Home Assistant is **switched off**, the **broker host** changes or the **discovery prefix** changes, and clears the old broker's topics first. Changing port, TLS, user or password just reconnects and keeps all entities. Leftover configs of devices that no longer exist are cleaned up after each connect. Clearing needs a connection to the broker: if the broker is unreachable at the moment you switch off or change host or prefix, nothing is cleared and the entities stay *unavailable* in Home Assistant until you switch the integration on again on the same broker (the cleanup after connecting removes them) or delete the device on Home Assistant's MQTT page.
- **A session that vanishes** (app killed, no stop report) ends with one `stopped` once its live record expires (about 45 s).
- **Delay.** FriendFlix reads the live records every 2 s, so Home Assistant learns of a start, pause or stop about 2 s after the player reports it.
- **Probe and test plays** on TVs never publish.
- **Several backend replicas.** A request-available webhook that lands on a replica with `BACKGROUND_JOBS=false` is not published (that replica has no broker connection); point the webhook at the instance with `BACKGROUND_JOBS=true` if you need every `request_available`.

## Troubleshooting

| Status or symptom | Cause |
|---|---|
| *Broker nicht erreichbar* | Wrong address or port, or the broker is not reachable from the backend container (check with the same address from another container on the host). |
| *Anmeldung abgelehnt* | User or password wrong, or the broker refuses anonymous clients. |
| *TLS-Fehler* | The certificate does not match the host name or is not trusted; FriendFlix always verifies it. |
| Connected, but no entities | The discovery prefix differs from Home Assistant's, or MQTT discovery is off there; no device has the switch on yet (the server device appears anyway). |
| Entities *unavailable* | FriendFlix is stopped or lost the broker (`friendflix/status` is `offline`). |

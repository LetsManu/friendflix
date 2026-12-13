<!--
SPDX-FileCopyrightText: 2026 Manuel Weißböck
SPDX-License-Identifier: AGPL-3.0-or-later
-->
# Home Assistant

FriendFlix kann per MQTT an [Home Assistant](https://www.home-assistant.io/) melden, **nur lesend**: Home Assistant erfährt, wann auf einem Gerät die Wiedergabe startet, pausiert, weiterläuft oder endet, dazu ein paar Fakten über den Server. Der klassische Fall ist eine Automation, die das Licht dimmt, wenn auf dem Wohnzimmer-Fernseher ein Film beginnt. Die Entitäten erscheinen von selbst in Home Assistant (MQTT-Discovery), ganz ohne YAML. Steuern kannst du FriendFlix von Home Assistant aus nicht: FriendFlix abonniert kein Befehlsthema und hält kein Home-Assistant-Token.

Für den Betrieb von FriendFlix ist nichts davon nötig. Die Wiedergabe wartet nie auf den Broker: Das Melden läuft im Hintergrund, und ein nicht erreichbarer Broker zeigt sich nur als Statuszeile im Admin-Bereich. *English: [../homeassistant.md](../homeassistant.md)*

## Was du brauchst

- Einen MQTT-Broker, mit dem Home Assistant verbunden ist (die meisten nehmen das Mosquitto-Add-on), und die MQTT-Integration von Home Assistant mit eingeschalteter Discovery (standardmäßig an).
- Einen Broker, den der **Backend-Container** erreicht. Das Backend hängt im Netz `front`, einer normalen Docker-Bridge mit Zugriff nach außen. Ein Broker in deinem Heimnetz funktioniert also so, wie er ist: **keine Änderung an den Compose-Dateien**, kein neuer Container. Nimm eine Adresse, die aus dem Container heraus funktioniert, z. B. `192.0.2.10` (Port 1883) oder `mqtt.example.com`; `localhost` ist der Container selbst.
- Nur die Backend-Instanz mit `BACKGROUND_JOBS=true` (das normale einzelne Backend) spricht mit dem Broker, es gibt also eine Verbindung und ein Last-Will, auch bei mehreren Backend-Replikaten.

## Einrichten

1. *Admin → Einstellungen → Benachrichtigungen → Home Assistant*: *Home Assistant verbinden* einschalten und den Broker eintragen.

   | Einstellung | Schlüssel | Standard | Hinweis |
   |---|---|---|---|
   | *Home Assistant verbinden* | `HA_ENABLED` | aus | |
   | *Broker-Adresse* | `HA_MQTT_HOST` | leer | Hostname oder IP-Adresse, ohne Schema und Port, z. B. `192.0.2.10`. |
   | *Port* | `HA_MQTT_PORT` | leer | Leer heißt 1883, mit TLS 8883. |
   | *TLS* | `HA_MQTT_TLS` | aus | Das Zertifikat des Brokers wird geprüft. |
   | *Benutzer* | `HA_MQTT_USER` | leer | Leer bei einem Broker ohne Anmeldung. |
   | *Passwort* | `HA_MQTT_PASSWORD` | leer | Verschlüsselt gespeichert, nie wieder angezeigt. |
   | *Discovery-Präfix* | `HA_DISCOVERY_PREFIX` | `homeassistant` | Nur ändern, wenn du es in den MQTT-Einstellungen von Home Assistant auch geändert hast. |
   | *Kinderprofile melden* | `HA_KIDS` | aus | Siehe [Kinderprofile](#kinderprofile). |

   Ein Wert aus der `.env` oder als Docker-Secret hat Vorrang und erscheint gesperrt, wie bei jeder Einstellung ([setup.md §15](setup.md#15-fortgeschritten-konfiguration-über-die-umgebung)). Speichern wirkt sofort, ohne Neustart.
2. Drück *Testen*. FriendFlix verbindet sich, sendet eine nicht gespeicherte (nicht retained) Nachricht an `friendflix/probe` und trennt wieder. Das Ergebnis steht in Worten da (Broker nicht erreichbar, Anmeldung abgelehnt, TLS-Fehler, Zeitüberschreitung nach 5 s). Die echten Themen berührt der Test nie.
3. Die Statuszeile *Verbindung zu Home Assistant* zeigt *Verbunden*, *Verbinde …* oder den letzten Fehler und seit wann. Ein Broker, der ausgefallen ist, oder ein falsches Passwort hält FriendFlix weder beim Start noch beim Abspielen auf; es verbindet sich von selbst neu und wartet dabei 2 s, verdoppelt bis höchstens 60 s zwischen den Versuchen.
4. Jeder schaltet seine eigenen Geräte selbst ein: Auf der Seite **Geräte** (`/devices`) hat jedes Gerät den Schalter *An Home Assistant melden*, standardmäßig aus und nur sichtbar, solange Home Assistant im Admin-Bereich eingeschaltet ist. Nur der Besitzer des Geräts kann ihn umlegen, sonst niemand, auch Admins nicht. Was Freunde schauen, erscheint also nie ohne ihr Einverständnis in deinem Home Assistant.

**Frische Anmeldung.** Ein Passwort zu speichern braucht eine Anmeldung, die höchstens 10 Minuten alt ist, wie jedes Geheimnis unter *Admin → Einstellungen*. Broker-Adresse, Port oder TLS zu ändern braucht sie ebenfalls, sobald ein Passwort gespeichert ist, damit ein gespeichertes Passwort nicht an einen Broker geht, den du nicht gemeint hast (dieselbe Regel wie beim Mail-Passwort, siehe [mail.md](../mail.md#where-to-set-it-up) (englisch)).

## Was in Home Assistant erscheint

Die Namen folgen der **Standardsprache der Instanz** (Deutsch, solange keine andere gesetzt ist); die Tabelle nennt Deutsch und Englisch. Alle Themen beginnen mit `friendflix/`, `<key>` ist der Geräteschlüssel.

**Pro Gerät.** Jedes Gerät mit eingeschaltetem Schalter wird ein Home-Assistant-Gerät mit dem Namen aus der Geräteliste (der selbst vergebene, sonst der automatische), Modell = die App-Art (`web`, `tizen`, `webos`, `firetv`, `desktop`, `android`), Hersteller FriendFlix.

| Entität (de / en) | Art | Thema | Werte |
|---|---|---|---|
| *Wiedergabe* / *Playback* | Sensor | `friendflix/device/<key>/playback`, Attribute `…/attributes` (retained) | `playing`, `paused`, `idle` |
| *Wiedergabe-Ereignis* / *Playback event* | Event | `friendflix/device/<key>/event` (nicht retained) | Ereignistypen `started`, `paused`, `resumed`, `stopped` |

Attribute des Sensors, dieselben stehen in jedem Ereignis neben `event_type`:

- `type`: `movie`, `episode`, `live` (Live-TV) oder `other`
- `title`, `series` (Folgen), `channel` (Live-TV: der Sendername)
- `profile`: der Anzeigename des Profils
- `runtime_s`, `position_s`: `position_s` wird höchstens alle 30 s neu gesendet, nicht bei jedem Fortschrittsbericht; beide sind bei Live-TV null
- `started_at`: ISO-Zeit, zu der die Sitzung zuerst gesehen wurde
- `device`, `device_key`
- `season`, `episode`: Staffel- und Folgennummer einer Folge (bei allem anderen null, ebenso wenn der Mediaserver sie nicht kennt; Specials sind Staffel 0)
- `via`: `chromecast` oder `airplay`, solange das Gerät die Wiedergabe an ein Chromecast- oder AirPlay-Ziel übergeben hat, sonst null

Ist das Gerät `idle`, sind alle Medien-Attribute null. Mehrere Wiedergaben auf einem Gerät: Die neueste wird gezeigt, und wenn sie endet, erscheint die ältere wieder, ohne neues `started`. Live-TV pausiert nie. Wiedergaben, die nur ein Fähigkeitstest sind (der Test „kann dieser Fernseher das abspielen“), und Wiedergaben auf dem Mediaserver außerhalb des FriendFlix-Players werden nie gemeldet.

**Server** (ein Gerät „FriendFlix“):

| Entität (de / en) | Art | Thema | Werte |
|---|---|---|---|
| *Aktive Streams* / *Active streams* | Sensor | `friendflix/server/streams` | Anzahl der laufenden Wiedergaben aller Nutzer, ohne Namen |
| *Systemcheck* / *System check* | Sensor | `friendflix/server/systemcheck` | `ok`, `warning`, `error`; Attribut `failing`: die IDs der fehlschlagenden Prüfungen |
| *Update verfügbar* / *Update available* | Binärsensor | `friendflix/server/update` | an/aus; Attribut `latest_version` |
| *Laufende Aufnahmen* / *Recordings in progress* | Sensor | `friendflix/server/recordings` | Anzahl laufender Live-TV-Aufnahmen (0, wenn Live-TV aus ist) |
| *FriendFlix-Ereignis* / *FriendFlix event* | Event | `friendflix/server/event` (nicht retained) | `request_available` (Attribute `title`, `type` = `movie` oder `tv`; kein Nutzername), `recording_finished` (`title`, `channel`; die Aufnahme eines Kinderprofils nur mit *Kinderprofile melden*) |

Die Serverwerte werden bei Änderung gesendet und mindestens alle 5 Minuten. Der Update-Sensor fragt höchstens alle 10 Minuten nach Update-Infos (dieselben Daten wie die Update-Karte im Admin-Bereich), belastet GitHub also nicht zusätzlich; dazwischen gilt die letzte Antwort.

**Verfügbarkeit.** `friendflix/status` trägt `online` (retained), solange FriendFlix verbunden ist; das Last-Will setzt es auf `offline`. Stoppt FriendFlix oder verliert es den Broker, zeigt Home Assistant alle Entitäten als *nicht verfügbar*, statt ein veraltetes „playing“ zu behalten. Startet Home Assistant neu (`<Präfix>/status` = `online`), sendet FriendFlix Discovery und Zustände erneut.

### Identität und Datenschutz

- Der Geräteschlüssel sind die ersten 12 Hex-Zeichen eines HMAC-SHA256 über Nutzer-ID und Geräte-ID mit einem zufälligen Salt, das beim ersten Gebrauch entsteht (`app_settings`-Schlüssel `homeassistant.salt`). Er ist stabil und nicht umkehrbar; die rohe Geräte-ID, das Geräte-Cookie, Tokens und das Broker-Passwort stehen nie in einem Thema, einer Nachricht oder einer Logzeile.
- Das Passwort wird verschlüsselt gespeichert, die API sagt nur, ob eines gesetzt ist.
- Schaltest du den Schalter eines Geräts aus, löschst oder vergisst du das Gerät oder wird der Nutzer gelöscht, verschwinden seine Entitäten binnen 30 s aus Home Assistant (leere retained Discovery-Konfigurationen und Zustände). Wird ein Gerät umbenannt, ändert sich der Name in Home Assistant mit. Der Schalter bleibt gesetzt, wenn du Home Assistant im Admin-Bereich ausschaltest; diese Geräte kommen beim Wiedereinschalten zurück.

### Kinderprofile

Die Wiedergabe eines Kinderprofils meldet **nichts**, solange *Kinderprofile melden* aus ist: Das Gerät zeigt `idle`, und auch ein `stopped`-Ereignis trägt den Titel nicht. Das gilt auch, wenn ein Kinderprofil von einem freigegebenen Gerät an ein Chromecast- oder AirPlay-Ziel castet, und für `recording_finished` einer Aufnahme, die ein Kinderprofil angelegt hat. Mit eingeschaltetem Schalter werden Kinderprofile wie alle anderen gemeldet. Der Schalter gilt für alle; einzelne Profile lassen sich nicht getrennt wählen.

## Seite von Home Assistant

Home Assistant bildet die Entitäts-ID aus Gerätenamen und Entitätsnamen. Bei einem Gerät „Wohnzimmer TV“ auf einer deutschen Instanz ist das Wiedergabe-Ereignis `event.wohnzimmer_tv_wiedergabe_ereignis`, auf einer englischen `event.wohnzimmer_tv_playback_event`. Die ID findest du unter *Einstellungen → Geräte & Dienste → MQTT*; passe sie im Beispiel unten an, falls deine abweicht (ein umbenanntes Gerät behält in Home Assistant die einmal vergebene Entitäts-ID).

### Beispiel: Licht dimmen, wenn ein Film beginnt

`light.wohnzimmer` dimmen, wenn „Wohnzimmer TV“ einen Film oder eine Folge startet oder fortsetzt, und bei Pause oder Ende wieder auf 100 %:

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

## Gut zu wissen

- **Neustart.** Nach einem Neustart des Backends sendet FriendFlix kein `started` für Wiedergaben, die schon laufen; deren Zustand wird neu gesendet (retained Sensor), erst spätere Änderungen erzeugen Ereignisse. Ereignisse während eines Broker-Ausfalls gehen verloren; der jeweils neueste Zustand pro Entität wird beim Wiederverbinden gesendet.
- **Wann Entitäten verschwinden.** Home Assistant löscht eine Entität (samt Bereich, geänderter ID und Automationen, die auf sie zeigen), wenn ihre retained Discovery-Konfiguration geleert wird. FriendFlix tut das nur, wenn Home Assistant **ausgeschaltet** wird, die **Broker-Adresse** wechselt oder das **Discovery-Präfix** wechselt, und räumt zuerst die Themen des alten Brokers. Port, TLS, Benutzer oder Passwort zu ändern verbindet nur neu und behält alle Entitäten. Reste von Geräten, die es nicht mehr gibt, werden nach jedem Verbinden aufgeräumt. Zum Aufräumen braucht FriendFlix eine Verbindung zum Broker: Ist er beim Ausschalten oder beim Wechsel von Adresse oder Präfix nicht erreichbar, wird nichts geleert, und die Entitäten bleiben in Home Assistant *nicht verfügbar*, bis du die Integration am selben Broker wieder einschaltest (das Aufräumen nach dem Verbinden entfernt sie) oder das Gerät auf der MQTT-Seite von Home Assistant löschst.
- **Eine Wiedergabe, die einfach verschwindet** (App beendet, kein Stopp-Bericht), endet mit genau einem `stopped`, sobald ihr Live-Eintrag abläuft (nach etwa 45 s).
- **Verzögerung.** FriendFlix liest die Live-Einträge alle 2 s, Home Assistant erfährt von Start, Pause oder Ende also etwa 2 s nach dem Bericht des Players.
- **Test-Wiedergaben** auf Fernsehern werden nie gemeldet.
- **Mehrere Backend-Replikate.** Ein Webhook „Titel verfügbar“, der bei einem Replikat mit `BACKGROUND_JOBS=false` ankommt, wird nicht gemeldet (dieses Replikat hat keine Broker-Verbindung); richte den Webhook auf die Instanz mit `BACKGROUND_JOBS=true`, wenn du jedes `request_available` brauchst.

## Fehlersuche

| Status oder Symptom | Ursache |
|---|---|
| *Broker nicht erreichbar* | Adresse oder Port falsch, oder der Broker ist vom Backend-Container aus nicht erreichbar (mit derselben Adresse aus einem anderen Container auf dem Host prüfen). |
| *Anmeldung abgelehnt* | Benutzer oder Passwort falsch, oder der Broker lehnt anonyme Clients ab. |
| *TLS-Fehler* | Das Zertifikat passt nicht zum Hostnamen oder wird nicht als vertrauenswürdig erkannt; FriendFlix prüft es immer. |
| Verbunden, aber keine Entitäten | Das Discovery-Präfix weicht von dem in Home Assistant ab oder die MQTT-Discovery ist dort aus; noch kein Gerät hat den Schalter an (das Serverelement erscheint trotzdem). |
| Entitäten *nicht verfügbar* | FriendFlix ist gestoppt oder hat den Broker verloren (`friendflix/status` ist `offline`). |

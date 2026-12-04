<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img src="docs/images/logo.svg" alt="FriendFlix" width="360">
  </picture>
</p>

<p align="center"><b>Dein eigener Streamingdienst für Freunde und Familie – auf Basis der Jellyfin-Bibliothek, die du schon hast.</b></p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.de.md">Deutsch</a>
  <br><br>
  <a href="https://github.com/LetsManu/friendflix/actions/workflows/ci.yml"><img src="https://github.com/LetsManu/friendflix/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/self--hosted-Docker-2496ED" alt="Selbst gehostet mit Docker">
  <img src="https://img.shields.io/badge/Sprachen-7-ff4f6d" alt="7 Sprachen">
  <a href="https://www.bestpractices.dev/projects/15445"><img src="https://www.bestpractices.dev/projects/15445/badge" alt="OpenSSF Best Practices"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/Lizenz-AGPL--3.0-blue" alt="Lizenz: AGPL-3.0"></a>
</p>

<p align="center"><img src="docs/images/de/hero.jpg" alt="FriendFlix-Startseite mit großem Billboard unter der Kopfzeile aus Milchglas und Titelreihen" width="900"></p>

FriendFlix ist ein privates Streaming-Portal vor **Jellyfin** (deine Medien) und einem optionalen Wunsch-Dienst. Deine Freunde bekommen ein schickes, vertrautes Streaming-Erlebnis auf Laptop, Handy und Fernseher – mit Profilen, Downloads, Watch-Partys und Empfehlungen untereinander. Jellyfin und den Wunsch-Dienst sehen sie nie direkt, und du bestimmst, wer hineinkommt.

**Jellyfin oder Plex.** Dieselben Images funktionieren auch mit **Plex Media Server**: mit `compose.plex.yaml` starten (setzt `MEDIA_SERVER=plex`) und im Einrichtungsassistenten Plex-Adresse und Token eintragen – ein Token für den ganzen Server, der nie einen Browser erreicht; deine Freunde brauchen kein plex.tv-Konto ([docs/de/plex.md](docs/de/plex.md)). Umstieg von den bisherigen friendflix-plex-Images: [Umstiegsanleitung](docs/de/plex.md#umstieg-von-friendflix-plex-auf-friendflix-20).

> Alle Titel und Bilder in diesen Screenshots sind erfunden und für die Demo generiert.

## Inhalt

- [Loslegen](#loslegen)
- [Freunde einladen](#freunde-einladen)
- [Das bekommst du](#das-bekommst-du)
- [Datenschutz und Sicherheit](#datenschutz-und-sicherheit)
- [Für Admins: Einrichtung und Betrieb](#für-admins-einrichtung-und-betrieb)

## Loslegen

**Du brauchst:**

- Einen Linux-Server oder ein NAS mit **Docker** und dem **Compose-v2**-Plugin.
- Eine Domain mit HTTPS und einen Reverse Proxy, z. B. **Nginx Proxy Manager**: ein Proxy-Host `friend.example.com` → `127.0.0.1:3080`, Websockets an, dazu [deploy/npm/portal.advanced.conf](deploy/npm/portal.advanced.conf) im Reiter *Advanced*.
- **Authentik** für die Anmeldung, installiert mit Admin-Konto, z. B. unter `auth.example.com` ([docs/de/authentik.md §2](docs/de/authentik.md#2-authentik-installieren)).
- **Jellyfin** (deine Bibliothek) mit abgeschlossenem eigenem Einrichtungsassistenten, am Docker-Netz `friendflix_media` erreichbar oder mit `--profile bundled` gestartet – oder ein vorhandener **Plex Media Server** ([docs/de/plex.md](docs/de/plex.md)). Ein Wunsch-Dienst ist optional.

**Schnellstart.** Eine neue Installation braucht keine `.env`; der Produktions-Stack zieht fertige Images.

1. **Starten:**

   ```bash
   git clone https://github.com/LetsManu/friendflix.git && cd friendflix
   docker compose -f compose.prod.yaml up -d
   ```

   Das startet auch den **Updater**: Ab dann installiert *Admin → Update* neue Versionen selbst (standardmäßig Kanal *Stabil* = Image-Tag `latest`, kein `FF_TAG` nötig; nur der separate Socket-Proxy sieht Docker, nie Backend oder Web-App). Ohne ihn: `-f compose.no-updater.yaml` dazunehmen ([docs/de/setup.md, Updater](docs/de/setup.md#updater)).

2. **Den einmaligen Einrichtungscode** aus dem Backend-Log lesen (die Zeile erscheint, sobald das Backend läuft; bei leerer Ausgabe nach ein paar Sekunden wiederholen):

   ```bash
   docker compose -f compose.prod.yaml logs backend | grep "setup code"
   ```

3. **`https://friend.example.com` öffnen und den Einrichtungsassistenten durcharbeiten:** Code, öffentliche Adresse, Medienserver (er legt den Jellyfin-API-Schlüssel aus einem Admin-Login an), Anmeldung (er richtet Authentik mit einem einmaligen Admin-Token ein: Provider, Gruppen, Einladungen, Wiederherstellung), dann wird deine erste Anmeldung Admin. Optionale Extras (Wunsch-Dienst, Push, Webhooks, Datenquellen) kommen zuletzt. Keiner der beiden Logins wird gespeichert.

<p align="center"><img src="docs/images/de/setup-code.jpg" alt="Einrichtungsassistent, Schritt 1: Eingabe des Einrichtungscodes" width="600"></p>

<p align="center"><img src="docs/images/de/setup-signin.jpg" alt="Einrichtungsassistent, Schritt Anmeldung: Plan, was in Authentik angelegt wird" width="600"></p>

Danach in Authentik den einmaligen Token widerrufen und MFA zur Pflicht machen ([docs/de/setup.md, Authentik absichern](docs/de/setup.md#authentik-absichern)). Ab dann melden sich alle auf der eigenen Anmeldeseite von FriendFlix an, über einer Wand aus Covern deiner Bibliothek (`LOGIN_UI`, automatisch, sobald Authentik verbunden ist); Authentik prüft dahinter weiter jedes Passwort und jeden zweiten Faktor, und *Admin → Status → Anmeldung* sagt dir, wenn ein Ablauf eine Korrektur braucht. Jede Einstellung lässt sich später unter *Admin → Einstellungen* ändern, und jede Änderung wird vor dem Speichern getestet. Außerdem sinnvoll: `./scripts/backup-bootstrap.sh` sichert die erzeugten Secrets (siehe [docs/de/setup.md](docs/de/setup.md#7-stack-starten)). Die ganze Anleitung vom leeren Server aus, mit den typischen Fehlern jedes Assistenten-Schritts: **[docs/de/setup.md](docs/de/setup.md)**.

Bestehende Installation? Deine `.env` bleibt erhalten; sie sieht den Assistenten nie ([docs/de/setup.md §14](docs/de/setup.md#14-umstieg-auf-einstellungen-in-der-datenbank)). Von 1.x kommend: umbenannte Variablen, Updater und `FF_TAG` in [docs/de/setup.md §16, Upgrade auf 2.0](docs/de/setup.md#16-upgrade-auf-20). `.env` und Docker-Secrets bleiben außerdem eine fortgeschrittene Option, um Werte festzunageln ([unten](#fortgeschritten-konfiguration-über-die-umgebung)).

*Die Screenshots zeigen die deutsche Oberfläche mit erfundenen Beispieldaten und Platzhalter-Hosts.*

## Freunde einladen

Unter *Admin → Nutzer → Einladungen* eine Rolle wählen und einen Einladungslink erstellen; den Link an deinen Freund schicken ([docs/de/setup.md §10](docs/de/setup.md#10-freunde-einladen)). Dein Freund:

1. öffnet den Link und klickt **Konto anlegen & loslegen**;
2. legt das Konto auf den Anmeldebildschirmen von FriendFlix an (Passwort, Authenticator-App, Wiederherstellungscodes; Authentik führt die Registrierung dahinter aus) und landet angemeldet im Portal;
3. wählt beim ersten Besuch eine Sprache, prüft Profilname und Farbe und wählt 3 Titel, die ihm gefallen, damit die Empfehlungen von Anfang an passen (**Willkommen**, ein paar Klicks, überspringbar).

Was Freunde Schritt für Schritt sehen: [docs/de/setup.md, Was ein Freund sieht](docs/de/setup.md#was-ein-freund-sieht).

## Das bekommst du

Schauen · Entdecken · Gemeinsam · Familie und Kinder · Handy und TV · Admin

**Der Look:** dunkel, mit Flächen aus milchigem Glas – Kopfzeile, Vorschaukarte, Detail-Panel, Menüs, Hinweise, die Tab-Leiste und Blätter am Handy und der Admin-Bereich –, durch die die Farben der Bilder scheinen. Menüs wachsen aus dem Knopf, den du gedrückt hast, zwischen Tabs gleitet eine Pille, und ein Hinweis mit *Rückgängig* zeigt einen kleinen Ring, der herunterzählt. Ruhiger Modus, die Systemeinstellung *Bewegung reduzieren* oder ein Gerät, das nicht hinterherkommt, machen aus jeder Glasfläche ein festes Panel und halten die Bewegung an; Fernseher und Kinderprofile zeigen immer die feste Variante.

### Schauen

#### Eine Startseite wie bei einem echten Streamingdienst

Ein großes Billboard mit Titel-Logo, darunter Reihen wie *Weiterschauen*, *Nächste Folge*, *Von Freunden empfohlen*, *Freunde haben bewertet*, *Diese Woche bei uns*, *Weil du … gesehen hast*, *Top 10* und *Merkliste*. Am Desktop spielt das Billboard den Trailer (außer bei ruhigem Modus, Datensparmodus oder abgeschaltetem Trailer), die Kopfzeile ist eine schwebende Pille aus Milchglas mit Menü und einer Suche, die aus ihr herauswächst, und jede Reihe blättert mit Pfeilen und Punkten. Bleibst du mit der Maus auf einer Karte, wächst eine Glaskarte aus ihr heraus, mit größerem Bild und den wichtigsten Aktionen: abspielen, auf die Liste, bewerten, mehr Infos.

Kleine **Labels** auf den Karten zeigen, was neu ist – *Neu*, *Neue Folge*, *Neue Staffel*, *Staffelfinale*, *Neue Serie*. Weiß der Admin, dass ein Titel bald die Bibliothek verlässt, steht auf seiner Karte „Nur noch 6 Tage“, und eine Reihe **Bald nicht mehr verfügbar** sammelt diese Titel; wer einen davon auf der Liste oder in *Weiterschauen* hat, bekommt eine Woche und einen Tag vorher eine Erinnerung. Gelöscht wird nichts – das Datum ist nur eine Ankündigung.

<p align="center"><img src="docs/images/de/home.jpg" alt="Startseite mit Themenlisten, Neu- und Bald-weg-Labels und der Reihe „Bald nicht mehr verfügbar“" width="900"></p>

<p align="center"><img src="docs/images/de/popout.jpg" alt="Glaskarte, die aus einem Poster wächst, mit Abspielen, Liste und Bewertung sowie Bild- und Ton-Chips" width="900"></p>

#### Alles zu einem Titel an einem Ort

Am Desktop ist die Detailansicht eine eigene Seite (die Karte gleitet hinein): Titel, Fakten und Knöpfe liegen auf einem Glas-Panel über dem Hintergrundbild, und zwischen den Tabs gleitet eine Pille; am Handy öffnet ein Tippen erst eine Vorschau, die ganze Seite mit Tabs liegt einen Wisch nach oben entfernt. Sie zeigt Beschreibung, Ton- und Untertitelsprachen, Besetzung, welche Freunde den Titel empfohlen oder gesehen haben und – bei Serien – alle Staffeln und Folgen mit Fortschrittsbalken. Weiterschauen genau dort, wo du aufgehört hast. Kleine Chips verraten vor dem Start **Bild und Ton** (4K, HDR, Dolby Vision, Dolby Atmos, 5.1 Surround). Steht eine neue Staffel an oder warst du ein paar Wochen weg, fasst **Die Geschichte bisher** kurz zusammen, was passiert ist und wo du stehengeblieben bist – die Karte lässt sich ausblenden. Ein Tab **Extras** sammelt Trailer und Bonusmaterial aus Jellyfin, und jede Folge hat ihre eigenen **Kommentare** von Freunden: Kommentare zu einer Folge, die du noch nicht gesehen hast, bleiben verschwommen, bis du „Spoiler – trotzdem zeigen“ wählst.

<table>
  <tr>
    <td><img src="docs/images/de/detail.jpg" alt="Detailseite einer Serie: Glas-Panel über dem Hintergrundbild mit Neue-Staffel-Label, Qualitäts-Chips und Knöpfen, darunter die Tabs" width="440"></td>
    <td><img src="docs/images/de/detail-episodes.jpg" alt="Tab-Pille auf „Folgen“, die Karte „Die Geschichte bisher“ und Folgen-Kacheln mit Fortschritt und Beschreibungen" width="440"></td>
  </tr>
</table>

#### Ein Player für Serienabende

Intro überspringen, nächste Folge mit Countdown, Tonspur und Untertitel (mit eigenem Untertitel-Stil), Wiedergabegeschwindigkeit, Lesezeichen, Tastenkürzel und „Noch da?“ nach mehreren automatisch gestarteten Folgen. Direct Play, wenn möglich, sonst adaptives Streaming (HLS). **Vorschau überspringen** springt über „Nächstes Mal bei …“-Abschnitte. Wechselst du einmal Tonspur oder Untertitel, merkt sich FriendFlix das **für die ganze Serie**; mit „Anime: Originalton mit Untertiteln“ starten Anime auf Japanisch mit Untertiteln in deiner Sprache, solange du für die Serie nichts anderes gewählt hast.

Am Desktop hat der Player eine Kinoleiste: der Titel groß, darüber das aktuelle Kapitel, eine Zeitleiste, die sich beim Darüberfahren vergrößert und eine Vorschau des Bildes zeigt, und die Bedienung in zwei Glas-Pillen mit Beschriftung beim Darüberfahren. Folgen, Audio & Untertitel, Tempo, Szenen und Mehr öffnen sich als Karten, die aus ihrem Knopf herauswachsen. Nach fünf Sekunden Pause wird das Bild abgedunkelt, und ein Pausenbildschirm zeigt *Du schaust gerade* mit Titel, Folge und Inhaltsangabe sowie einen Knopf *Besetzung & Infos*. Endet eine Folge, erscheinen *Abspann ansehen* und *Nächste Folge*; das Bild gleitet dann in eine Ecke und läuft weiter, während die nächste Folge zehn Sekunden herunterzählt, darunter *Ähnliche Titel*. Bei Filmen und der letzten Folge gibt es Vorschläge ohne Countdown. *Abspann ansehen*, Esc oder ein Klick auf das kleine Bild bringt das volle Bild zurück. Ruhiger Modus und reduzierte Bewegung schalten alles sofort um.

Am Handy sieht der Player genauso aus: Titel unten links, Zeitleiste mit beiden Zeiten und zwei Glas-Pillen, quer in beide Richtungen und hochkant, ohne dass sich etwas überlappt und immer frei von der Kamera-Aussparung. Panels öffnen sich über der Zeitleiste, Zurück schließt sie; Pausenbildschirm und Abspann funktionieren wie am Desktop, hochkant sitzt das kleine Bild oben.

- **Besetzung & Infos** (<kbd>I</kbd> für einen kurzen Blick, dann „Alle Infos“): wer wen spielt, die Gaststars dieser Folge, Regie, Drehbuch, Studio und Schlagwörter – ein Tipp auf eine Person zeigt ihre weiteren Titel in deiner Bibliothek.
- **Szenen**: Kapitelmarken auf der Zeitleiste und ein Fenster mit einem Vorschaubild je Szene – direkt zur besten Stelle springen.
- **Auf einem anderen Gerät weiterschauen**: Titel am Fernseher angehalten, innerhalb von 6 Stunden FriendFlix am Handy, PC oder einem anderen Fernseher geöffnet, und die Startseite bietet *Hier weiterschauen ab 23:10* an (die Titelseite sagt auch, wo du aufgehört hast). Gib deinen Geräten unter *Geräte* einen Namen („Wohnzimmer“), und er steht auf der Karte.
- **Klare Stimmen** und **Nachtmodus** im Klang-Menü: Dialoge hervorheben oder dafür sorgen, dass laute Szenen nicht das ganze Haus wecken.
- **Ruckelfreies Streaming**: Die Qualität „Automatisch“ passt sich deiner Verbindung an und sinkt, wenn das Bild hängt (ein Chip erklärt den Grund). Unterwegs, also außerhalb des Heimnetzes, gilt je Rolle ein Bitraten-Limit; der Player startet mit einem Poster des Titels statt mit einem schwarzen Bild.
- **HEVC und Raumklang ohne unnötige Umwandlung**: Ein Gerät, das HEVC abspielt, bekommt HEVC-Dateien unverändert, auch in einem neu verpackten Stream, und ein Gerät mit 5.1-Ausgabe behält die Surround-Spur (durchgereicht oder als Dolby Digital Plus, Dolby Digital oder AAC 5.1). Passt nur der Ton nicht, wird nur der Ton umgewandelt. Kopfhörer, Bluetooth und jede andere Stereo-Ausgabe bekommen Stereo. Ein Schalter *Raumklang* im *Klang*-Fenster des Players schaltet 5.1 je Gerät ab, und die Seite *Diagnose* zeigt, was jedes Gerät abspielt und bekommen hat und warum. Unterwegs kann der Server für ein besseres Bild bei kleinem Upload in HEVC umwandeln, aber nur, wenn ein zeitgesteuerter Test zeigt, dass sein Encoder schnell genug ist, nie im Heimnetz und nur wenige Streams gleichzeitig (`HEVC_STREAMS`). Dolby Vision läuft direkt und kommt nie in einen umgewandelten Stream. Siehe [docs/operations.md](docs/operations.md#hevc-umwandlung-und-surround-ton). Chromecast: Der eigene Empfänger von FriendFlix meldet dem Server, was der Fernseher und der AV-Receiver dahinter bestätigen (HEVC, Dolby Digital Plus, Dolby Digital), und bekommt dann HEVC- und Raumklang-Streams; Googles Default Media Receiver und AirPlay bekommen weiter H.264 in Stereo.

<p align="center"><img src="docs/images/de/player.jpg" alt="Player mit geöffneter Folgenliste und der Bedienung in zwei Glas-Pillen" width="900"></p>

<p align="center"><img src="docs/images/de/player-scenes.jpg" alt="Player mit dem Szenen-Fenster und einem Vorschaubild je Kapitel" width="900"></p>

#### Live-TV (optional)

Ein Admin kann unter *Admin → Live-TV* **Live-TV** einschalten: einen eigenen Container, der bis dahin aus und unsichtbar bleibt. Einrichtung und Fehlersuche: [docs/de/livetv.md](docs/de/livetv.md).

- **Sender von dort, wo du sie hast:** die M3U-Liste eines IPTV-Anbieters (mit Programmdaten im XMLTV-Format) oder eigene Streams, abgeholt (HLS, MPEG-TS, SRT) oder per SRT an FriendFlix geschickt – etwa ein Sender *Nordlicht TV* aus OBS. *Prüfen* zeigt vor dem Speichern, was eine Liste enthält, und du hakst an, welche Gruppen des Anbieters übernommen werden. Anbieter-Adressen und SRT-Zugangsdaten liegen verschlüsselt und erreichen nie einen Browser.
- **Gruppen und Rechte:** Gruppen, die ein Anbieter später hinzufügt, kommen ohne Freigabe an und bleiben unsichtbar, bis du sie für Rollen freigibst; eine Person kann eigene Ausnahmen haben, Kinderprofile sehen nur kinderfreundliche Gruppen, und *Sicht prüfen* bei einer Person sagt, warum ein Sender fehlt.
- **Programmführer und Nummern:** Sender werden exakt dem Programm zugeordnet (über die Kennung, dann über den Namen), nie geraten. Zusätzliche Programmführer – ein Link oder eine hochgeladene XMLTV-Datei – füllen die Sender, für die der Programmführer des Anbieters nichts hat, und eine Zeitverschiebung korrigiert Programme, die Stunden danebenliegen. Die Nummern kommen aus der Liste oder werden ab einer Zahl deiner Wahl gezählt; selbst gesetzte Nummern und hochgeladene Logos bleiben erhalten.
- **Schauen:** Der Tab *Live-TV* zeigt, was jetzt und danach läuft, deine sortierten Favoriten und *Zuletzt gesehen*. Alle auf einem Sender teilen sich einen Stream mit Zeitpuffer (standardmäßig 30 Minuten, bis zu 120): Pause, zurückspulen, *Von Anfang an*, ein Info-Banner und die Senderliste. H.264-Sender werden durchgereicht oder umverpackt – Ton, den ein Browser nicht abspielen kann, wird zu AAC – und brauchen keine Umwandlung; der Rest zählt zur serverweiten Grenze für Umwandlungen, die Filme abspielbar hält.
- **Fernseher und Übertragen:** Am Fernseher schalten ▲/▼ um; Programm-, Zahlen- und Info-Tasten gehen, wo die Fernbedienung sie sendet. Live-Sender lassen sich auf Chromecast und AirPlay übertragen, auch aus der Android-App.

### Entdecken

- **Marken-Hubs** – breite Kacheln, die der Admin aus deinen eigenen Jellyfin-Studios, -Sammlungen, -Tags oder -Genres baut (etwa „Anime“ oder „Dokus“) – führen auf eine eigene Seite mit *Neu*, *Beliebt*, *Filme*, *Serien* und A–Z.
- **Themenlisten** – jede Liste kann zur redaktionellen Seite mit Titel, Farbe und Emoji werden; der Admin heftet einige als Reihen auf die Startseite aller an („Filmabend am Freitag“, „Gemütlicher Herbst“).
- **Eine ausführlichere Detailseite** – Bewertungen in einer Zeile (Community, Kritik, Freunde; mit optionalem OMDb-Schlüssel auch IMDb, Rotten Tomatoes und Metacritic), eine Sammlungsreihe mit „Teil 2 von 3“ und Gesehen-Häkchen sowie ein Tab *Details* mit Fakten und Links zu TMDB, IMDb, TVDB und Trakt. Auf dem Handy bleiben die Tabs beim Scrollen in Reichweite.
- **Weil du … gesehen hast** – mehrere Reihen, jede zu einem anderen zuletzt gesehenen Titel, verteilt zwischen den übrigen Reihen.
- **Was als Nächstes kommt, nach der letzten Folge** – endet ein Film oder die letzte verfügbare Folge, zeigt ein ruhiger Bildschirm *Du hast … gesehen* oder *Du bist auf dem neuesten Stand* (mit dem Termin der nächsten Folge und *Erinnere mich*), führt zum nächsten Teil, einer Fortsetzung oder einer übersprungenen Folge, bietet für eine fehlende Staffel einen Wunsch an und schlägt Titel aus derselben Welt, *Weil du … gesehen hast*, von Freunden und nach deinem Geschmack vor. Ab dem Abspann erscheint eine kleine Karte *Fertig? Sieh dir an, was als Nächstes kommt*; am Desktop, auf dem Handy und auf dem TV übernimmt der Abspann im Player diese Stelle. Nichts startet von selbst, Esc oder Zurück lässt dich beim Titel, und *Einstellungen → Vorschläge nach der letzten Folge zeigen* schaltet die Vorschläge ab.
- **Suche und Stöbern** finden Personen, Genres, Titel und Folgen; filtern geht nach Jahrzehnt, Bewertung, Sprache und **Bildqualität** (4K, HDR, Dolby Vision, Atmos). „Heute Abend“ schlägt drei Titel nach Stimmung und Zeit vor.
- **Simulcast** (verlinkt im Kalender) zeigt die gerade laufenden Serien nach Wochentag und Season, mit Filter „Nur Anime“.

### Gemeinsam

- **Watch-Partys** mit synchroner Wiedergabe, Chat und Live-Emoji-Reaktionen, die für alle in der Party über das Bild schweben. **Filmabend-Abstimmung** mit Countdown und automatischem Start. „Was hat noch keiner von uns gesehen?“ – der Gruppen-Matcher findet Titel für alle.
- **Empfehlungen**: Titel an Freunde empfehlen, sehen, was Freunde bewertet und diese Woche geschaut haben, geteilte Listen mit Editoren und Lesern, kuratierte Reihen vom Admin.
- **Wünsche**: Fehlt etwas? Direkt aus der Suche wünschen und benachrichtigt werden, sobald es da ist – mit einem monatlichen Limit pro Rolle. Bei Serien die gewünschten Staffeln wählen (bei einer teilweise vorhandenen nur die fehlenden), oder eine ganze Filmreihe auf einmal anfragen. „Erinnere mich“ für kommende Titel.
- **Immer auf dem Laufenden**: Benachrichtigungen in der App, als Web-Push auf jedem Gerät, über ntfy oder Discord und ein optionaler Wochenrückblick.
- **Die Extras**: Reaktionen und Kurzkritiken (erst sichtbar, wenn du den Titel gesehen hast), Bewertungen, Statistik, Achievements und eine teilbare „Jahresrückblick“-Karte mit deinen Zahlen.

### Familie und Kinder

Bis zu fünf Profile pro Konto, jedes mit eigenem Verlauf, eigener Liste, Favoriten, Sprache und Wiedergabe-Einstellungen. Profile lassen sich mit einer 4-stelligen PIN sperren. Jedes neue Profil beginnt mit einem kurzen **Willkommen**: Name und Farbe bestätigen, dann drei Titel wählen, die dir gefallen – so wissen die Empfehlungen, wo sie anfangen sollen.

**Kinderprofile** bekommen eine eigene, bunte Startseite mit großen Kacheln, eine einfache Suche und eine Altersgrenze (0, 6 oder 12), die der Server bei jeder Liste, Suche und jedem Titel durchsetzt. Soziales gibt es dort nicht – keine Freunde, Reaktionen, Bewertungen, Kommentare, Watch-Partys, geteilten Listen, Wünsche oder Statistiken –, und die Einstellungen bieten nur Sprache und Wiedergabesprachen. Ein Kinderprofil verlässt man nur mit der PIN des Zielprofils oder, wenn dieses keine hat, mit der PIN des Hauptprofils; ein Fernseher, der aus einem Kinderprofil gekoppelt wurde, bleibt auf diesem Kinderprofil. Angeheftete Themenlisten („Gemütlicher Herbst“ für die Kleinen) erscheinen dort ebenfalls.

Der **Ruhige Modus** (pro Profil, auch für Kinder) hält alles still: kein Trailer im Billboard, keine Vorschau beim Darüberfahren, kein Ton, weniger Bewegung in der ganzen App und feste Panels statt Glas.

<table>
  <tr>
    <td><img src="docs/images/de/profiles.jpg" alt="Profilauswahl mit vier Profilen, eines mit PIN gesperrt" width="440"></td>
    <td><img src="docs/images/de/kids.jpg" alt="Kinder-Startseite mit großen Kacheln und freundlicher Begrüßung" width="440"></td>
  </tr>
</table>

### Handy und TV

App-artige Oberfläche mit Kopfzeile aus Milchglas und schwebender Glas-Tab-Leiste (Start, Neu, Meine Liste, Downloads), Knöpfen, die auf ein Tippen mit einem kurzen Druck-Effekt antworten, einem Wisch-Karussell mit Empfehlungen auf der Startseite, einer Glas-Vorschau beim Antippen eines Posters, einer Detailseite mit Tabs nur einen Wisch entfernt, einer Suche mit beliebten Titeln und Genre-Kacheln und einem Kino-Player, der quer in beide Richtungen und hochkant funktioniert. FriendFlix lässt sich auf dem Home-Bildschirm installieren (PWA) – mit **Verknüpfungen** per langem Druck (Weiterschauen, Merkliste, Suche, Downloads), einem **Badge** mit deinen ungelesenen Benachrichtigungen auf dem Symbol und Name und Beschreibung der App in deiner Sprache.

<table>
  <tr>
    <td><img src="docs/images/de/phone-home.jpg" alt="Startseite auf dem Handy mit Wisch-Karussell und schwebender Glas-Tab-Leiste" width="260"></td>
    <td><img src="docs/images/de/phone-preview.jpg" alt="Vorschau aus Milchglas über der Startseite auf dem Handy" width="260"></td>
    <td><img src="docs/images/de/phone-detail.jpg" alt="Detailseite auf dem Handy mit Qualitäts-Chips" width="260"></td>
  </tr>
</table>

**Auf dem großen Bildschirm:** TV-Modus für Smart-TV-Browser, Sticks und Konsolen – große Schrift, Steuerung mit Pfeiltasten, Kopplung per Code oder QR-Code und das **Handy als Fernbedienung**. Chromecast aus Chrome, Edge und Android; **AirPlay** aus Safari auf iPhone, iPad und Mac zu Apple TV und AirPlay-2-Fernsehern (z. B. LG webOS ab 2019). Die Übertragung läuft beim Stöbern weiter: eine **Leiste am unteren Rand** steuert den Fernseher, die Play-Tasten senden neue Titel direkt dorthin und die nächste Folge startet auf dem Fernseher, wenn Autoplay erlaubt ist (sonst bietet die Leiste sie an). Eine Chromecast-Übertragung **überlebt das Schließen des Tabs** und wird beim Zurückkommen wieder aufgenommen, eine neue Fernbedienung zeigt, was als Nächstes kommt (mit Autoplay-Schalter pro Übertragung), „Abspielen auf …“ ersetzt die einzelnen Geräte-Tasten und `/diagnose` bekommt einen Abschnitt „Übertragung“ mit Testvideo. Details: [docs/cast.md](docs/cast.md).

**Downloads für Zug und Flugzeug:** Filme und Folgen herunterladen (bei Serien auch gleich die nächsten Folgen) und offline im Browser ansehen. Der Fortschritt wird beim nächsten Online-Sein abgeglichen. Lizenzen pro Gerät mit Ablaufdatum; funktioniert in Chrome, Edge, Firefox, Safari 17+ und als Home-Bildschirm-App auf iOS 17+. Auf Android (Chrome, Edge) laden Downloads auch im Hintergrund und bei geschlossener App weiter; auf dem iPhone pausieren sie, solange die App im Hintergrund ist, und laufen beim Öffnen sofort weiter.

**Android-App:** FriendFlix als App für Android ab 8.0, geteilt über einen geschlossenen Test bei Google Play (oder als APK an jedem Release). Sie zeigt dieselbe Weboberfläche und bringt einen nativen Player (Direktwiedergabe, Bild-im-Bild, Ton im Hintergrund), Downloads im Hintergrund aufs Telefon oder eine SD-Karte, verschlüsselt gespeichert und offline abspielbar, Chromecast (auch für Live-Sender) und Benachrichtigungen, die die App selbst bei deinem Server abholt – ohne Push-Dienst von Google, ohne Analyse. Installation, Einstellungen, Sicherheit und die Signatur-Schritte für den Betreiber: [docs/de/android.md](docs/de/android.md).

**Windows-App:** FriendFlix als Programm für Windows 10 und 11, installiert aus dem GitHub-Release. Es zeigt dieselbe Weboberfläche und bringt einen nativen mpv-Player, der fast jede Datei direkt abspielt (AC3, DTS, TrueHD, HEVC, Bild-Untertitel), mit FriendFlix' eigener Bedienung, Fortsetzen und Fortschritt im Gleichklang mit Web, Android und TV, Tray-Symbol und automatischen Updates. Keine Downloads, kein Chromecast. Installation, Player-Tasten, Fehlersuche und die Update-Signatur-Schritte für den Betreiber: [docs/de/windows.md](docs/de/windows.md).

**Samsung-TV-App:** FriendFlix für Samsung-Smart-TVs (Tizen 6.5 und neuer), vom PC aus über den Entwicklermodus mit einem Samsung-Zertifikat installiert. Diese erste Version ist ein Probe-Build plus die App-Hülle (Serveradresse, dann dein TV-Modus); der Player folgt, sobald die Probe zeigt, was der Fernseher abspielen kann. Einrichtung, Zertifikat und Probe: [docs/de/tizen.md](docs/de/tizen.md).

**LG-TV-App:** FriendFlix für LG-Smart-TVs (webOS 22 und neuer), vom PC aus über den Entwicklermodus mit einem Installationsskript installiert, ohne Zertifikat. Sie öffnet deinen TV-Modus im Vollbild und sagt dem Server, was der Fernseher abspielen kann, damit Dateien, die der Fernseher selbst kann, nicht umgewandelt werden. Einrichtung, Fernbedienungstasten und Test-App: [docs/de/webos.md](docs/de/webos.md).

**Fire-TV-App:** FriendFlix für Amazon Fire TV Sticks, Cubes und Fernseher (Fire OS 7 und neuer), aus dem Amazon Appstore oder als APK an jedem Release. Sie öffnet deinen TV-Modus im Vollbild, lässt sich mit der Fire-TV-Fernbedienung und deinem Handy als Fernbedienung steuern und sagt dem Server, was das Gerät abspielen kann, damit Dateien, die es selbst kann, nicht umgewandelt werden. Ohne Google-Dienste, ohne Downloads. Installation, Fernbedienungstasten und die Appstore-Schritte für den Betreiber: [docs/de/firetv.md](docs/de/firetv.md).

<p align="center"><img src="docs/images/de/downloads.jpg" alt="Downloads-Seite mit fertigen, pausierten und vorbereiteten Downloads" width="700"></p>

**Sieben Sprachen:** Die Oberfläche spricht **Deutsch, Englisch, Französisch, Spanisch, Italienisch, Türkisch und Polnisch**. Jedes Profil wählt seine eigene Sprache; beim ersten Login fragt FriendFlix einmal nach und schlägt die Browsersprache vor. Der Admin legt die Standardsprache der ganzen Instanz fest.

<p align="center"><img src="docs/images/de/language.jpg" alt="Sprachauswahl beim ersten Login" width="700"></p>

### Admin

Ein aufgeräumter Admin-Bereich in dichtem Glas mit Seitenleiste (Personen, Inhalte, Betrieb) und einer **Übersicht**, die mit einer Zeile zum Systemzustand und Kacheln beginnt und offene Entscheidungen – einen Wunsch oder ein neues Gerät gleich dort freigeben oder ablehnen –, die letzte Aktivität in ganzen Sätzen, Zahlen und Speicher zeigt. Alles meldet sich zurück: keine Pop-up-Fenster, riskante Aktionen fragen vorher, kleine bieten **Rückgängig**, Zahlen zählen hoch und eine gespeicherte Einstellung zeigt kurz einen Haken. Auf dem Handy ist derselbe Bereich eine einfache, gegliederte Liste mit großen Tippflächen.

**Einrichtung im Browser:** eine neue Installation beginnt mit einem Einrichtungsassistenten, den ein einmaliger Code aus dem Server-Log freischaltet; er verbindet Jellyfin (oder Plex) und richtet Authentik automatisch ein. Danach liegt jede Einstellung unter *Admin → Einstellungen*, vor dem Speichern geprüft: in Tabs (Allgemein, Anmeldung, Medien, Wiedergabe, Updates, Benachrichtigungen), mit einer Suche, die jede Einstellung über Name, Schlüssel oder Hilfetext findet, und mit Links, die genau eine Einstellung öffnen und hervorheben.

Außerdem im Admin-Bereich: Einladungen, **Marken-Hubs**, hervorgehobene und Themenlisten, **Bald-weg-Termine**, Vorschau-Clips, der nächtliche Wiedergabe-Check mit der gemeinsamen Grenze für Umwandlungen, der Wochenrückblick, Live-TV und ein Audit-Log. **Updates** unter *Admin → Update*: Der Updater installiert den gewählten Kanal (Stabil, Nightly oder eine feste Version), oder FriendFlix stößt bei einem Portainer-Stack ein Redeploy an (Portainer-API oder Webhook) und verfolgt es Schritt für Schritt – Images ziehen, Container neu erstellen, Gesundheitsprüfung – und sagt, warum es nicht gelaufen ist.

**Personen und Rechte:** eine Liste aller Konten mit Filtern (Rolle, Status, letzte Aktivität, Rechte) und Sammelaktionen (Rolle, ein Recht, sperren, Zugang bis, überall abmelden), ein Reiter *Warten auf Freigabe* für Leute, die sich ohne Einladung angemeldet haben, und Einladungen mit mehreren Nutzungen und Zugangstagen. *Rollen & Rechte* ist eine Tabelle aller Rollen und aller Rechte – Bibliotheken, Altersgrenze, Streams, Bitrate, Downloads, Wünsche, Chromecast und AirPlay, Watch-Party –, in der du Rollen duplizierst, umbenennst, ordnest und löschst und vor dem Speichern siehst, wen es betrifft. Eine Seite pro Person zeigt Nutzung, Rechte mit eigenen Ausnahmen (und welche Ebene jeweils entscheidet), Profile (eines zum Kinderprofil machen, seine Altersgrenze setzen, seine PIN zurücksetzen), Geräte, Downloads, Verlauf und Audit-Log; *Sicht prüfen* sagt, was ein Profil sieht und warum ein Titel verborgen ist. Der Zugang kann an einem Datum enden: FriendFlix erinnert drei Tage vorher und sperrt das Konto am Stichtag. Schon das Ansehen des Verlaufs einer Person landet im Audit-Log.

**Admin-Pflege:** *Admin → Status* beginnt mit dem **Systemcheck**: eine Checkliste in sechs Gruppen (Grundlagen, Anmeldung, Medien, Live-TV, Updates, Reverse-Proxy), jede Zeile mit Zustand, Grund und dem Weg zur Lösung, samt Link zur passenden Einstellung. Er prüft auch deinen Reverse-Proxy aus dem Browser (Websockets, Pufferung von `/media/`, Upload-Größe, Sicherheits-Header). Darunter: Speicherplatz, laufende Streams (direkt oder umgewandelt, und warum) und die letzten Fehler, dazu ein schmales Warnband, wenn etwas dich braucht; eine Seite **Bibliothekspflege**, die fehlende Bilder, Sprachlücken, Doppelte und Problemdateien findet; und eine Seite **Nutzung** mit Sehzeit, Streams und Geräten pro Konto (nur Summen, keine Titel).

<table>
  <tr>
    <td><img src="docs/images/de/admin.jpg" alt="Admin-Übersicht in dichtem Glas mit Seitenleiste, Kacheln zum Systemzustand, offenen Wünschen und Geräten und der letzten Aktivität" width="600"></td>
    <td><img src="docs/images/de/phone-admin.jpg" alt="Admin-Bereich auf dem Handy als gegliederte Glas-Listen" width="260"></td>
  </tr>
</table>

## Datenschutz und Sicherheit

- **Selbst gehostet.** Alles läuft auf deinem eigenen Server. FriendFlix hat keine Werbung und keine Analyse-Dienste von Dritten.
- **Nur mit Einladung oder Freigabe.** Neue Leute kommen über Einladungslinks (einmalig oder mit begrenzten Nutzungen) dazu oder melden sich an und warten, bis ein Admin sie freigibt. Die Anmeldung läuft über dein Authentik mit **verpflichtender Zwei-Faktor-Authentifizierung**, auf der eigenen Anmeldeseite von FriendFlix über einer Wand aus Covern (Passwort, Authenticator-Code, Wiederherstellung per E-Mail und Passkeys, ohne die App zu verlassen; die Seite von Authentik bleibt als Ausweg), neue Geräte können eine Freigabe brauchen.
- **Deine Daten, dein Konto.** Alle verwalten ihr Konto selbst in der App (Name, Farbe, Geräte) und unter *Sicherheit* Passwort, Authenticator-App, Passkeys, Wiederherstellungscodes und E-Mail-Adresse (vorher eine frische Anmeldung; eine neue Adresse gilt erst, wenn ihr Bestätigungslink geklickt ist). *Passwort vergessen?* auf der Anmeldeseite schickt einen Link zum Zurücksetzen per E-Mail. Alle können alles, was FriendFlix über sie speichert, als eine JSON-Datei herunterladen und ihr Konto selbst löschen. Das Löschen braucht eine erneute Anmeldung, lässt sich 7 Tage lang rückgängig machen und entfernt das Konto dann aus FriendFlix, dem Medienserver und dem Wunsch-Dienst; das Audit-Log behält ein Pseudonym statt des Namens.
- **Jellyfin und der Wunsch-Dienst bleiben unsichtbar.** Freunde sprechen nur mit dem Portal. Medien-Tokens bleiben auf dem Server; Videos und Bilder laufen über ein Gateway, das jede Anfrage prüft.
- **Du bestimmst, was Freunde sehen.** „Verlauf teilen“ (standardmäßig aus) und „Bewertungen teilen“ stellt jede Person in den Einstellungen ein; „Diese Woche bei uns“ zeigt nur Zahlen, nie wer geschaut hat. Reaktionen zu einem Titel erscheinen erst, wenn du ihn gesehen hast, und der optionale Spoilerschutz blendet Bilder und Beschreibungen ungesehener Folgen aus.
- **Trailer ohne Tracking.** Trailer für Titel, die noch nicht in der Bibliothek sind, laufen im datenschutzfreundlichen `youtube-nocookie.com`-Player und laden erst nach einem Klick.
- **Fehlerberichte bleiben bei dir.** Stürzt die App im Browser von jemandem ab, landet eine bereinigte Fehlermeldung (ohne Query-Strings, Tokens oder E-Mail-Adressen) im Log *deines* Servers – und nirgendwo sonst.
- **Ehrlich zu Downloads.** Downloads sind für vertrauenswürdige Freunde und Familie gedacht: Es gibt keinen Kopierschutz (kein DRM); Ablauf und Widerruf setzt die App durch.
- **Geprüft, bevor es ausgeliefert wird.** Jedes Image wird gescannt, signiert und mit einer Software-Stückliste veröffentlicht; die Pipeline macht außerdem einen Web-Sicherheitsscan, und die Lieferkette wird öffentlich bewertet (siehe unten). Jede Seite kommt mit einer strikten Content-Security-Policy und Sicherheits-Headern.

---

## Für Admins: Einrichtung und Betrieb

Ab hier wird es technisch. Die Installation steht unter [Loslegen](#loslegen); die ausführliche Betriebsdoku steht unter [Dokumentation](#dokumentation).

**Installationsanleitung:** vom leeren Server bis zum ersten eingeladenen Freund – [docs/de/setup.md](docs/de/setup.md); Authentik (Installation, Provider, Flows, Einladungen) – [docs/de/authentik.md](docs/de/authentik.md).

### Fortgeschritten: Konfiguration über die Umgebung

Eine neue Installation braucht davon nichts: Einrichtungsassistent und *Admin → Einstellungen* speichern die Einstellungen in der Datenbank. `.env` und Docker-Secrets sind dazu da, Werte festzunageln: Was sie setzen, hat Vorrang und ist im Assistenten und unter *Admin → Einstellungen* gesperrt ([docs/de/setup.md §15](docs/de/setup.md#15-fortgeschritten-konfiguration-über-die-umgebung), [docs/de/setup.md, Einstellungen in der Datenbank](docs/de/setup.md#einstellungen-in-der-datenbank)). Jede Einstellung lässt sich so setzen: Compose reicht jeden Schlüssel aus *Admin → Einstellungen* an das Backend durch (ein generierter Block in `compose.prod.yaml`; eine nicht gesetzte Zeile ändert nichts). Vorlage: [.env.example](.env.example). Jede Variable kann mit der Endung `_FILE` auch aus einer Datei gelesen werden (Docker Secrets, siehe [compose.secrets.yaml](compose.secrets.yaml)). Die Standardwerte stammen aus [compose.prod.yaml](compose.prod.yaml).

<details>
<summary>Alle Variablen</summary>

| Variable | Standard | Bedeutung |
|---|---|---|
| `PUBLIC_URL` | – (Einrichtungsassistent) | Öffentliche https-URL des Portals |
| `POSTGRES_PASSWORD`, `REDIS_PASSWORD` | erzeugt | Passwörter für Datenbank und Redis; nur bei Installationen setzen, die sie schon hatten (werden ins Volume `bootstrap` kopiert) |
| `APP_ENC_KEY` | erzeugt | 32 Byte base64; verschlüsselt gespeicherte Zugangsdaten und geheime Einstellungen. **Volume `bootstrap` getrennt sichern** (`scripts/backup-bootstrap.sh`) |
| `INTERNAL_SECRET` | erzeugt | Backend ↔ Gateway (≥ 16 Zeichen, wenn gesetzt) |
| `WEBHOOK_SECRET` | – | Jellyfin-/Wunsch-Dienst-Webhooks (≥ 16 Zeichen); *Admin → Einstellungen → Allgemein → Neu erzeugen*. Ohne: Die Webhooks antworten mit 403 |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | – (Einrichtungsassistent) | Authentik-OIDC-Provider |
| `TMDB_API_KEY`, `OMDB_API_KEY` (oder `…_FILE`) | leer | Optionale Zusatzdaten für die Detailseite (Links, Bewertungen); oder unter *Admin → Datenquellen* setzen. Siehe [docs/integrations.md](docs/integrations.md#tmdb--omdb-optional) |
| `MEDIA_SERVER` | `jellyfin` | Art des Medienservers: `jellyfin` oder `plex` (nur Umgebung; `compose.plex.yaml` setzt `plex`, siehe [docs/de/plex.md](docs/de/plex.md) und [docs/architecture.md](docs/architecture.md)) |
| `JELLYFIN_URL`, `JELLYFIN_ADMIN_API_KEY` | – (Einrichtungsassistent) | Interne Jellyfin-URL, z. B. `http://jellyfin:8096`, und Admin-API-Key (nur mit `MEDIA_SERVER=jellyfin`) |
| `PLEX_URL`, `PLEX_TOKEN` | – (Einrichtungsassistent) | Nur mit `MEDIA_SERVER=plex`: die Plex-Adresse, unter der Backend und Gateway Plex erreichen, z. B. `http://plex.example.com:32400` (nur die Adresse: kein `?…`, `#…` oder `benutzer:passwort@`), und der Token des Plex-Kontos, das FriendFlix nutzt (verschlüsselt in der Datenbank, nur schreibbar; `PLEX_TOKEN_FILE` als Docker-Secret). *Admin → Einstellungen* zeigt sie nur auf einer Plex-Instanz; ein Wert hier gewinnt und sperrt das Feld |
| `REQUESTS_URL`, `REQUESTS_API_KEY` | – (optional) | Interne URL (mitgeliefert: `http://requests:5055`) und API-Key des Wunsch-Dienstes; ohne beide sind Wünsche und Anfragen ausgeblendet (seit 2.0 nur diese Namen; die Namen aus 1.x werden ignoriert, siehe [Upgrade auf 2.0](docs/de/setup.md#16-upgrade-auf-20)) |
| `ADMIN_GROUP` | `friendflix-admins` | Authentik-Gruppe, deren Mitglieder Portal-Admins werden |
| `BIND_ADDR` | `127.0.0.1` | Host-Adresse für die drei Ports – nie eine öffentliche Schnittstelle |
| `WEB_PORT`, `BACKEND_PORT`, `GATEWAY_PORT` | `3080`, `3081`, `3082` | Host-Ports für den Reverse Proxy |
| `FF_REGISTRY`, `FF_TAG` | `ghcr.io/letsmanu`, `latest` | Herkunft und Tag der Images. **Nur ohne Updater** (`compose.no-updater.yaml`): `FF_TAG` ist dann der Release-Kanal: `latest` = stabile Releases, `nightly` = jeder grüne Commit auf main, `2` / `2.0` / `2.0.0` (oder `sha-<7>`) zum Festnageln ([Release-Kanäle](docs/de/setup.md#release-kanäle-ohne-updater)). Mit Updater weglassen: den Kanal wählt *Admin → Update*. Portainer-Stacks: *Jetzt aktualisieren* schickt Portainer den gewählten Kanal als `FF_TAG` (API: Stack-Variable; Webhook: `?FF_TAG=` an der Webhook-URL) |
| `SESSION_TTL_SECONDS`, `SESSION_IDLE_SECONDS` | `7776000`, `7776000` | Maximale Sitzungsdauer und Ablauf bei Inaktivität (beide 90 Tage) |
| `TZ` | `Europe/Vienna` | Zeitzone für geplante Jobs (Rückblick, Wiedergabe-Check, Backups) |
| `AUTHENTIK_URL`, `AUTHENTIK_API_TOKEN`, `AUTHENTIK_ENROLL_FLOW` | leer | Einladungen, die auch das Authentik-Konto anlegen (alle drei nötig); URL und Token liefern der Admin-Nutzerseite auch den Zwei-Faktor-Stand und *Passwort-Link senden* |
| `LOGIN_UI`, `LOGIN_COVER_WALL`, `PASSKEYS_IN_APP` | automatisch, `true`, `auto` | Die eigenen Anmeldebildschirme von FriendFlix (`app`) oder die Seite von Authentik (`authentik`; nicht gesetzt = `app`, sobald `AUTHENTIK_URL` und `AUTHENTIK_API_TOKEN` gesetzt sind), die Cover-Wand dahinter und Passkeys in FriendFlix (`off` = nur auf der Seite von Authentik). Das Backend erreicht Authentik über `AUTHENTIK_URL` unter dem öffentlichen Namen; für Passkeys in der App über einen eigenen Weg ([docs/de/authentik.md §10a](docs/de/authentik.md#10a-anmeldung-in-der-app)) |
| `AUTHENTIK_RECOVERY_FLOW`, `AUTHENTIK_TOTP_SETUP_FLOW` | `default-recovery-flow`, `default-authenticator-totp-setup` | Wiederherstellungs-Flow, dessen E-Mail-Stage den Passwort-Link sendet (Authentik 2024.4 oder neuer); der zweite ist reserviert. Siehe [docs/de/authentik.md](docs/de/authentik.md#10-passwort-wiederherstellung-per-e-mail) |
| `NTFY_URL`, `NTFY_BASE_URL`, `DISCORD_WEBHOOK_URL` | leer | Gemeinsamer ntfy-/Discord-Kanal; ntfy-Server für persönliche Themen |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | leer, leer, `PUBLIC_URL` | Web-Push; nur aktiv, wenn beide Schlüssel gesetzt sind |
| `DIGEST_DAY`, `DIGEST_HOUR` | `0` (Sonntag), `18` | Zeitplan des Wochenrückblicks; `-1` = aus; im Admin-Bereich änderbar |
| `CAST_ENABLED` | `true` | Chromecast und AirPlay (braucht eine https-`PUBLIC_URL`); bei Plan B `false` |
| `CAST_RECEIVER_APP_ID` | – | App-ID des eigenen FriendFlix-Cast-Empfängers (`/cast-receiver/`, in der Google Cast SDK Developer Console registriert): „Nächste Folge“ mit Countdown, „Noch da?“ und Fortschritt auf dem Fernseher; leer = Googles Standard-Empfänger ([docs/de/cast-receiver.md](docs/de/cast-receiver.md)) |
| `CAST_AIRPLAY_CONTINUOUS` | `false` | Experimentell: Eine AirPlay-Übertragung einer Folge kann bis zu drei Folgen als einen Stream tragen und läuft so bei gesperrtem iPhone weiter (nur Jellyfin; auch in den Admin-Einstellungen; [docs/cast.md](docs/cast.md)) |
| `POSTPLAY_ENABLED` | `true` | Der Bildschirm nach einem Film oder der letzten Folge („Du bist auf dem neuesten Stand“, Vorschläge); `false` schaltet ihn für alle ab. Siehe [docs/discovery.md](docs/discovery.md). Auch unter *Admin → Einstellungen → Empfehlungen* änderbar (gilt sofort, ohne Neustart); ein Wert aus der `.env` hat Vorrang und sperrt das Feld dort |
| `DOWNLOADS_ENABLED` | `true` | Offline-Downloads; bei Plan B `false` |
| `DOWNLOADS_PATH`, `PREVIEWS_PATH` | Volumes `downloads`, `previews` | Host-Ordner (absoluter Pfad, beschreibbar für uid 1000) für vorbereitete Downloads und Vorschau-Clips |
| `DOWNLOAD_CACHE_MAX_GB`, `DOWNLOAD_MIN_FREE_GB` | `50`, `2` | Obergrenze für vorbereitete Downloads; Mindest-Freiplatz |
| `DOWNLOAD_PREP_CONCURRENCY`, `DOWNLOAD_PAUSE_STREAMS` | `1`, `2` | Parallele Vorbereitungen; Pause, solange so viele Streams laufen (`0` = nie) |
| `DOWNLOAD_FILE_TTL_HOURS`, `DOWNLOAD_OFFLINE_GRACE_DAYS`, `DOWNLOAD_CREATE_PER_HOUR` | `48`, `7`, `20` | Aufräumen ungenutzter Dateien, Offline-Kulanz, Rate-Limit für Lizenzen |
| `DIRECT_PLAY_REQUIRES_DOWNLOAD` | `false` | `true`: Rollen ohne Download-Recht verlieren auch Direct Play |
| `PREVIEW_WARM` | `true` | Hintergrundjob, der Vorschau-Clips für Karten und Billboard vorab erzeugt |
| `HOME_NETWORKS` | private und Loopback-Bereiche | Kommagetrennte Adressbereiche, die als Zuhause gelten, z. B. `192.168.0.0/16`: Zuschauer dort bekommen keine Bitrate-Grenze für unterwegs |
| `UPLOAD_MBPS` | – | Upload des Servers in Mbit/s; ist er ausgelastet, starten neue Streams von unterwegs mit weniger Bitrate ([Regel](docs/operations.md)). Leer = aus |
| `HEVC_STREAMS` | `2` | Höchstzahl gleichzeitiger HEVC-Umwandlungen für Zuschauer unterwegs (`0` = aus, bis `4`). Blieb der letzte zeitgesteuerte Test des Servers unter 3-facher Echtzeit, gilt 1. Nie im Heimnetz, nie für HDR oder Dolby Vision und nur nach bestandenem Test; Jellyfin muss HEVC-Kodierung erlauben ([Einrichtung](docs/operations.md#hevc-umwandlung-und-surround-ton), [Status-Zeile](docs/monitoring.md#zustand-im-portal-admin--status)). Auch unter *Admin → Einstellungen → Wiedergabe* änderbar |
| `CONVERSION_SLOTS` | – | Höchstzahl gleichzeitiger Video-Umwandlungen, für Filme & Serien, Live-TV und Downloads zusammen (1–16). Leer = automatisch: die Empfehlung der Messung des Servers, bis zur ersten Messung 2. Laufende Umwandlungen werden nie beendet; Direktwiedergabe und Kopien zählen nicht ([Regeln](docs/operations.md#umwandlungen-ein-gemeinsames-limit)). Auch unter *Admin → Betrieb → Wiedergabe-Check* |
| `CONVERSION_PRIORITY` | `films` | Wer bei knappen Plätzen zuerst drankommt: `films` (Filme & Serien), `live` (Live-TV) oder `equal` (gleichrangig). Ab 2 Plätzen bleibt einer für die bevorzugte Art frei; Downloads warten, bis nichts anderes mehr umwandelt |
| `SURROUND_AUDIO` | `true` | Geräten, die 5.1-Ausgabe bestätigen, in umgewandelten Streams Raumklang geben; `false` = Stereo für alle. Kopfhörer, Bluetooth oder ein Klangmodus ergeben immer Stereo. Auch unter *Admin → Einstellungen → Wiedergabe* änderbar |
| `RECO_W_GENRES`, `RECO_W_TAGS`, `RECO_W_STUDIOS`, `RECO_W_PEOPLE`, `RECO_W_TEXT`, `RECO_W_NUMERIC`, `RECO_W_COLLECTION` | `1`, `0.6`, `0.4`, `0.8`, `1`, `0.3`, `1.5` | Gewicht (0–10, `0` = aus) je Merkmalsgruppe des Empfehlungs-Index: Genres, Tags, Studios, Personen, Beschreibungstext, Zahlen (Jahr, Laufzeit, Bewertungen), Sammlung. Die Empfehlungs-Engine v2 liest ihn (siehe `RECO_ENGINE`). Feineinstellung: nur in der `.env` |
| `RECO_ENGINE` | `v1` | Engine hinter „Weil du … gesehen hast“: `v1` = ähnliche Titel des Medienservers (wie bisher), `shadow` = zusätzlich Engine v2 rechnen und nur als Metrik festhalten, wie sehr beide übereinstimmen (Zuschauer bekommen weiter v1), `v2` = mit v2 antworten (Geschmacksprofil je Profil, Titel-Index, MMR-Umsortierung). Mit `v2` kommen die Startseitenzeilen, die Zeilen nach dem Ende (auch „Was andere nach X schauen“) und die Begründung aus der neuen Engine; bei jedem Fehler antwortet v1. Auf `v1` lassen, bis `scripts/reco-eval.mjs` und die Shadow-Metriken gut aussehen; siehe [docs/discovery.md](docs/discovery.md). Auch unter *Admin → Einstellungen → Empfehlungen* änderbar (gilt sofort, ohne Neustart); ein Wert aus der `.env` hat Vorrang und sperrt das Feld dort (die Empfehlungskarte der Admin-Übersicht verlinkt dorthin) |
| `RECO_HALF_LIFE_DAYS` | `120` | Halbwertszeit (Tage) des Zeitabfalls der Geschmackssignale: ein Daumen hoch zählt nach so vielen Tagen nur noch halb. Auch unter *Admin → Einstellungen → Empfehlungen* änderbar (gilt sofort, ohne Neustart); ein Wert aus der `.env` hat Vorrang und sperrt das Feld dort |
| `RECO_COEFFS` | – | JSON-Objekt, das Bewertungs-Koeffizienten per Punkt-Namen überschreibt, z. B. `{"signal.thumbUp2":4,"rank.lambda":0.8}`; unbekannte Namen werden ignoriert. Die Namen stehen in docs/discovery.md. Feineinstellung: nur in der `.env` |
| `RECO_EXPLORE` | `0` | Exploration der Engine v2: Anteil (0–0,5) der Plätze einer Zeile, die statt des gerankten Titels mit einem Titel mittleren Scores gefüllt werden, damit eine Offline-Auswertung später andere Rankings gewichten kann. `0` = aus; `0.1` = etwa jeder zehnte. Protokolliert werden nur Zähler je Zeilenart (`friendflix_reco_explore_*`), nie Titel oder Nutzer. Auch unter *Admin → Einstellungen → Empfehlungen* änderbar (gilt sofort, ohne Neustart); ein Wert aus der `.env` hat Vorrang und sperrt das Feld dort |
| `PLAYBACK_CHECK_HOUR` | `4` | Nächtlicher Wiedergabe-Check mit Admin-Hinweis; `-1` = aus |
| `BACKGROUND_JOBS` | `true` | Download-Vorbereitung/-Aufräumen, Sprach- und Bildqualitäts-Index, Bald-weg-Erinnerungen, Jellyfin-Session-Polling (auf dem einzigen Backend `true` lassen) |
| `API_COMPRESSION` | `true` | gzip/brotli für JSON-Antworten ab 1 KB; `false`, wenn der Proxy `/api` schon komprimiert |
| `GATEWAY_URL` | `http://gateway:4000` | Interne Gateway-Adresse für die Status-Seite im Admin-Bereich (nur `/health` wird abgefragt) |
| `WEB_INTERNAL_URL` | `http://web:3000` | Interne Web-Adresse; ohne Updater liest das Backend den Commit des Web-Images aus `/_app/version.json` |
| `HEALTH_DISK_WARN_PCT`, `HEALTH_DISK_CRIT_PCT` | `85`, `95` | Belegung (Prozent), ab der Status-Seite und Warnband gelb / rot werden (Warnwert muss unter dem kritischen liegen, sonst gelten beide Standardwerte, mit Warnung beim Start) |
| `HEALTH_DB_WARN_GB` | `10` | Datenbankgröße (GB), ab der die Status-Seite warnt |
| `DB_CONNECT_TIMEOUT_MS`, `DB_STATEMENT_TIMEOUT_MS`, `DB_IDLE_TX_TIMEOUT_MS` | `5000`, `30000`, `300000` | Grenzen des Datenbank-Pools (ms, `0` = keine): wie lange eine Anfrage auf eine freie Verbindung wartet, nach welcher Zeit Postgres eine Anweisung abbricht und nach welcher Zeit es eine Sitzung beendet, die untätig in einer Transaktion hängt. Eine hängende Datenbank lässt Anfragen dann scheitern, statt den Pool zu füllen. Migrationen laufen ohne Grenze. Nur in der `.env` |
| `DB_LONG_STATEMENT_TIMEOUT_MS` | `600000` | Grenze (ms, `0` = keine) für die wenigen langen Anweisungen der Hintergrundjobs: EPG-Import und tägliches Aufräumen, Live-TV-Listenimport, Bibliothekspflege und Empfehlungs-Index. Erhöhen, wenn diese auf langsamem Speicher eine abgebrochene Anweisung melden. Nur in der `.env` |
| `METRICS_TOKEN` | leer | Bearer-Token für `/metrics` |
| `PORTAINER_WEBHOOK_URL` oder `PORTAINER_URL` + `PORTAINER_API_KEY` + `PORTAINER_STACK_ID` | leer | Updates per Knopfdruck unter *Admin → Update*; die Stack-ID ist die Zahl nach `id=` in der Adresse des Stacks in Portainer (`PORTAINER_ENDPOINT_ID`, Standard `1`, nur wenn der Stack keine Umgebung nennt) |
| `UPDATE_REPO`, `GITHUB_TOKEN` | `LetsManu/friendflix`, leer | Versionsprüfung; das Token hebt nur das GitHub-Limit an |
| `UPDATE_CHANNEL`, `UPDATE_VERSION` | `stable`, leer | Wird mit dem Schalter *Stabil / Nightly / Feste Version* unter *Admin → Update* gesetzt (in der Datenbank, keine `.env` nötig): womit die Update-Prüfung vergleicht und, mit dem Updater, was er installiert. Ohne Updater (`compose.no-updater.yaml`) wechselt es nie Images, das macht `FF_TAG` |
| `UPDATER_URL`, `UPDATER_COMPOSE_FILES`, `UPDATER_PROJECT_DIR` | `http://updater:7070`, leer (automatisch), das aktuelle Verzeichnis | Der Updater (seit 2.0 standardmäßig an, [Installationsanleitung](docs/de/setup.md#updater)): seine interne Adresse (nur Umgebung); die Compose-Dateien, mit denen er den Stack neu erstellt (leer = die Dateien, mit denen der Stack zuletzt gestartet wurde, `compose.plex.yaml` und andere Overrides bleiben also drin; nur setzen, um eine Liste zu erzwingen, die dann jede Datei nennen muss); der absolute Pfad des Stack-Verzeichnisses, nur wenn Compose ohne `PWD` läuft (z. B. `sudo`) |
| `LIVETV_URL`, `LIVETV_SRT_PORTS`, `LIVETV_SRT_BIND`, `LIVETV_CACHE_MAX_GB`, `LIVETV_PIDS_LIMIT`, `LIVETV_MEM_LIMIT` | `http://livetv:8090`, `9000-9009`, `127.0.0.1`, `6`, `512`, `4g` | Der optionale Live-TV-Dienst (Compose-Profil `livetv`, aus, bis du ihn einschaltest, [docs/de/livetv.md](docs/de/livetv.md)): seine interne Adresse (nur Umgebung, für Backend und Gateway); der UDP-Portbereich für per SRT geschickte Feeds (`A-B`, 1–100 Ports, nur Compose) und die Host-Adresse, auf der er veröffentlicht wird (Standard `127.0.0.1` = kein Push von außen; `0.0.0.0` oder die LAN-Adresse nur, wenn du Feeds schickst – von Docker veröffentlichte Ports umgehen ufw); die Speichergrenze seines Wegwerf-Caches in GB; Prozess- und Speichergrenze des Containers (nur Compose; für viele parallele Umwandlungen erhöhen) |
| `LIVETV_DVR_MINUTES`, `LIVETV_ENCODER`, `LIVETV_MAX_BITRATE`, `LIVETV_SRT_HOST` | `30`, `auto`, `10000000`, der Host von `PUBLIC_URL` | Live-TV-Einstellungen, bearbeitet unter *Admin → Live-TV → Einstellungen*: der Zeitpuffer in Minuten (0–120), der Encoder für Live-Umwandlungen (`auto`, `qsv`, `vaapi`, `nvenc`, `software`), die höchste Bitrate (bit/s), die aus den HLS-Varianten eines Anbieters gewählt wird, und der Host im SRT-Push-Hinweis |
| `COMPOSE_PROFILES`, `RENDER_GID` | –, – | `COMPOSE_PROFILES=livetv` schaltet Live-TV ohne Updater ein (auch als Stack-Variable in Portainer); `RENDER_GID` ist die `render`-Gruppe des Hosts für das manuelle Intel/AMD-Overlay `compose.livetv-gpu.yaml` (mit dem Schalter unter *Admin → Live-TV → Einstellungen* nicht nötig) ([docs/de/livetv.md](docs/de/livetv.md#gpu)) |
| `AUTO_UPDATE`, `AUTO_UPDATE_TIME` | `off`, `04:00` | Automatische Updates über den Updater: `nightly-window` startet den Update-Auftrag einmal pro Nacht ab dieser Uhrzeit (Zeitzone des Servers); unter *Admin → Update* einstellbar |
| `GRAFANA_ADMIN_PASSWORD`, `GRAFANA_PORT`, `PROMETHEUS_RETENTION` | – (Pflicht für den Monitoring-Stack), `3083`, `30d` | Optionales Prometheus + Grafana (`compose.monitoring.yaml`); kein Standardpasswort |
| `BACKUP_PATH`, `BACKUP_HOUR`, `BACKUP_KEEP_DAYS`, `BACKUP_RUN_ON_START` | `./backups`, `3`, `14`, `false` | Backup-Sidecar (Profil `backup`) |
| `MEDIA_PATH` | `./media` | Medienordner für das mitgelieferte Jellyfin (Profil `bundled`) |

Die vollständige Liste mit Erklärungen steht in [.env.example](.env.example).

</details>

### Architektur

```mermaid
---
config:
  flowchart:
    curve: basis
    nodeSpacing: 50
    rankSpacing: 65
    padding: 14
  themeVariables:
    edgeLabelBackground: 'rgba(150,150,150,0.12)'
  themeCSS: '.labelBkg { background-color: rgba(127,127,127,0.12) !important; }'
---
flowchart TB
  accTitle: So greift FriendFlix ineinander
  accDescr: Zuschauer in Browser, Handy- und TV-Apps erreichen über HTTPS einen Reverse-Proxy. Dieser leitet an Web, Backend und Gateway von FriendFlix weiter. Das Gateway streamt von Jellyfin oder Plex und, mit dem optionalen Live-TV, vom Dienst livetv, der als einziger die Senderquellen abruft. Das Backend speichert in Postgres und Redis, meldet über Authentik an und spricht mit dem Wunsch-Dienst und den Benachrichtigungskanälen. Updates gehen vom Backend an den Updater, der Docker nur über den docker-proxy erreicht, oder an Portainer.
  V("📺 <b>Zuschauer</b><br/><small>Browser · PWA · Android<br/>Fire TV · Samsung · LG · Windows</small>"):::ext
  P("🛡️ <b>Reverse-Proxy</b><br/><small>Nginx Proxy Manager · TLS</small>"):::edge
  subgraph FF["FriendFlix"]
    W("🖥️ <b>web</b><br/><small>die App im Browser</small>"):::app
    G("📡 <b>gateway</b><br/><small>Video- und Bild-Pipe</small>"):::app
    B("⚙️ <b>backend</b><br/><small>Login · API · Regeln</small>"):::app
    LT("📺 <b>livetv</b><br/><small>optional · umverpacken · umwandeln</small>"):::app
    UP("🔄 <b>updater</b><br/><small>+ docker-proxy</small>"):::app
    DB[("🗄️ <b>Postgres · Redis</b>")]:::store
  end
  S("🎬 <b>Jellyfin oder Plex</b><br/><small>Medienserver</small>"):::media
  PV("📡 <b>Senderquellen</b><br/><small>M3U · XMLTV · HLS · SRT</small>"):::ext
  RQ("🔔 <b>Wunsch-Dienst</b><br/><small>+ ntfy · Discord · Web-Push</small>"):::svc
  AK("🔑 <b>Authentik</b><br/><small>Anmeldung · Einladungen · Passkeys</small>"):::svc
  PT("🚢 <b>Portainer</b><br/><small>optional</small>"):::svc
  V -->|HTTPS| P
  P -->|"/ · Seiten"| W
  P -->|"/media/*"| G
  P -->|"/api /auth /ws"| B
  P -.->|"auth.example.com"| AK
  G -->|"darf schauen?"| B
  G ==>|"Video"| S
  G ==>|"live · /media/l"| LT
  B -->|"was laufen soll"| LT
  LT -.->|abrufen| PV
  B -->|"Bibliotheks-API"| S
  B -->|"SQL · RESP"| DB
  B -->|"REST · push"| RQ
  B -.->|"OIDC · flows"| AK
  B -->|"signierte Anfrage"| UP
  B -.->|"API oder Webhook"| PT
  RQ ~~~ AK
  UP ~~~ PT
  classDef ext fill:#30363d,stroke:#8b949e,stroke-width:1px,color:#f0f6fc
  classDef edge fill:#2d2a4a,stroke:#9d8cf0,stroke-width:1px,color:#f0f6fc
  classDef app fill:#4a1a24,stroke:#ff4f6d,stroke-width:1px,color:#fff5f7
  classDef store fill:#4a3a14,stroke:#d4a72c,stroke-width:1px,color:#fff8e6
  classDef media fill:#173f30,stroke:#3fb68b,stroke-width:1px,color:#eafff6
  classDef svc fill:#163e4c,stroke:#56b6d6,stroke-width:1px,color:#eaf9ff
  classDef fork fill:#4a1d3c,stroke:#e070b0,stroke-width:1px,stroke-dasharray:4 3,color:#fff0f8
  linkStyle default stroke:#8b949e,stroke-width:1.4px
  linkStyle 6,7 stroke:#3fb68b,stroke-width:3px
  linkStyle 16,17 stroke:none
  style FF fill:none,stroke:#ff4f6d,stroke-width:1px,stroke-dasharray:4 4
```

> 🟥 FriendFlix · 🟩 Medienserver · 🟦 weitere Dienste · 🟪 Reverse-Proxy · 🟨 Datenspeicher · ⬛ Zuschauer / extern · gestrichelter Rahmen = Netz bzw. Grenze · dicke grüne Linie = Videostream · gepunktet = optional / über öffentliche URL

- Öffentlich ist nur der Proxy. `web`, `backend` und `gateway` sind nur auf `127.0.0.1` veröffentlicht; Jellyfin und der Wunsch-Dienst haben gar keine Ports und hängen im internen Netz `media`, Postgres und Redis im internen Netz `db`. Der optionale Dienst `livetv` hat ein eigenes internes Netz und veröffentlicht nur den UDP-Bereich für per SRT geschickte Feeds (auf `127.0.0.1`, solange du `LIVETV_SRT_BIND` nicht änderst).
- Alle Videodaten (Playlists, Segmente, Direct Play, Bilder, Untertitel, Downloads, Chromecast, Live-Sender) laufen durch das Gateway: ohne Pufferung, mit HTTP-Range, Jellyfin-Tokens nur serverseitig, Pfad-Allowlist, fester Upstream, Bitrate-Grenze pro Rolle.
- Container laufen ohne Root, mit schreibgeschütztem Dateisystem, `cap_drop: ALL` und `no-new-privileges`. Strikte CSP, CSRF-Tokens, Rate-Limits, Audit-Log.
- Kein Docker-Socket in der App: Das Backend schickt signierte Anfragen an den `updater`, und nur der `docker-proxy` daneben bindet den Socket ein (schreibgeschützt, der größte Teil der Docker-API gesperrt); jedes Image wird mit cosign geprüft, bevor irgendetwas neu startet. Ein Portainer-Stack wird stattdessen über die Portainer-API oder den Webhook neu ausgerollt. Der einmalige Container `bootstrap` schreibt die erzeugten Secrets in Volumes, bevor irgendetwas anderes startet.
- Der Medienserver hängt hinter einer neutralen Schnittstelle (`MediaServer` im Backend, ein `Upstream`-Adapter im Gateway, gewählt über `MEDIA_SERVER`). Jellyfin (`backend/src/jellyfin`, `gateway/src/upstream/jellyfin.ts`) und Plex (`backend/src/plex`, `gateway/src/upstream/plex.ts`) sind die beiden Implementierungen, zur Laufzeit aus denselben Images gewählt; außer dem Schnittstellen-Index importiert sie nichts außerhalb ihrer Ordner – Container, Netze, der Ablauf von „Play drücken“ und die Schnittstelle stehen in [docs/architecture.md](docs/architecture.md), die Plex-Details in [docs/de/plex.md](docs/de/plex.md).
- Alternative „Plan B“: nginx liefert `/media/` selbst über `auth_request` aus – [docs/operations.md](docs/operations.md).

### Betrieb

- **Backups:** Der optionale Sidecar `backup` macht täglich um `BACKUP_HOUR` einen `pg_dump`, prüft jeden Dump mit `pg_restore --list`, behält `BACKUP_KEEP_DAYS` Tage und wird `unhealthy`, wenn ein Lauf fehlschlägt. Wiederherstellung und monatlicher Restore-Test (`scripts/restore-test.sh`): [docs/operations.md](docs/operations.md). Das Volume `bootstrap` (`scripts/backup-bootstrap.sh`, enthält `APP_ENC_KEY`) getrennt von den Dumps sichern.
- **Updates:** *Admin → Update* zeigt die installierte Version und das neueste Release samt Notizen (dazu die Commits auf main) und stößt über Portainer (API oder Webhook) ein Redeploy an. Von Hand: `docker compose -f compose.prod.yaml pull && docker compose -f compose.prod.yaml up -d`. Datenbank-Migrationen laufen beim Start.
- **Monitoring:** `/health` (Liveness) und `/health/ready` (Redis, Postgres, Jellyfin) auf `127.0.0.1:3081`; Prometheus-Metriken unter `:3081/metrics` und `:3082/metrics` (Bearer `METRICS_TOKEN`). Beispiele für Icinga und Prometheus sowie ein optionaler Prometheus-+-Grafana-Stack mit fertigem Dashboard (`compose.monitoring.yaml`, internes Netz, kein Standardpasswort): [docs/monitoring.md](docs/monitoring.md).
- **Lieferkette:** Images werden gescannt (Trivy), keyless mit cosign signiert und mit SBOM- und Provenienz-Attestations veröffentlicht; vor dem Deployen lassen sie sich prüfen – [docs/operations.md](docs/operations.md). Die Builds sind reproduzierbar: jedes Release lässt sich aus dem Quellcode nachbauen und ergibt denselben Image-Digest – [docs/reproducible-builds.md](docs/reproducible-builds.md) (englisch; das optionale Image `livetv` ist ausgenommen, [warum](docs/de/livetv.md#image-und-reproduzierbare-builds-ausnahme), ebenso das Test-Image `mediaserver`, [warum](docs/reproducible-builds.md#exemption-mediaserver)).
- **Ladezeiten:** Jede API-Antwort trägt einen `Server-Timing`-Header (`jf` = Jellyfin, `db` = Postgres, `kv` = Redis, `app` = gesamt), das Gateway ergänzt `authz` und `upstream`; sichtbar in den Browser-DevTools unter *Network → Timing*. Anfragen ab 500 ms erscheinen als `slow request` im Log. Browser-Fehler landen im Backend-Log und in `friendflix_client_errors_total`.

### Versionen und Releases

FriendFlix nutzt [SemVer](https://semver.org) (`version.json`, angezeigt in der Fußzeile am Desktop und unter *Admin → Update*). Jede Hauptversion bekommt einen Codenamen: den nächsten Kino-Snack von A bis Z (1 = Arancini, 2 = Brezel, …; Liste in `codenames.json`). Releases entstehen über den manuellen Workflow **Release** (patch / minor / major): er erhöht die Version (`none` veröffentlicht beim allerersten Release 1.0.0 unverändert), verschiebt den *Unreleased*-Teil des [CHANGELOG.md](CHANGELOG.md) unter die neue Version, setzt den Tag `vX.Y.Z` und legt das GitHub-Release an. Gepusht wird mit dem optionalen Secret `RELEASE_TOKEN` (ein fine-grained Token, einziger Bypass-Akteur der Rulesets für main und Tags; ohne ihn muss main direkte Pushes von GitHub Actions zulassen). Die Images erscheinen danach als `X.Y.Z`, `X.Y`, `X` und, nur für die höchste Version, `latest` (jeder grüne Commit auf main erscheint als `nightly`, nie als `latest`); mit `FF_TAG=1` bleibt die Installation auf Hauptversion 1 und bekommt trotzdem deren Minor- und Patch-Releases. Details: [docs/operations.md](docs/operations.md#release-erstellen).

### Entwicklung

Node.js ≥ 22, npm-Workspaces `backend`, `gateway`, `web`, `updater`, `livetv`.

```bash
npm ci
npm run lint && npm run typecheck && npm test   # Backend-Tests brauchen Postgres: TEST_DATABASE_URL=postgres://postgres@localhost:5433/ff_test
npm run dev -w backend                          # API auf :3000
npm run dev -w web                              # UI auf :5173 (Proxy auf backend/gateway)
npm run e2e                                     # Playwright: baut die Web-App und testet sie gegen eine vollständig gemockte API
npm run spdx:check                              # Lizenz-Header, wie in der CI
```

- `E2E_SKIP_BUILD=1` nutzt einen vorhandenen Build; `PW_CHROMIUM=/pfad/zu/chrome` nimmt ein lokal installiertes Chromium.
- `./scripts/setup-hooks.sh` installiert den gitleaks-Pre-Commit-Hook.
- Entwicklung gegen ein http-Authentik: `OIDC_ALLOW_INSECURE=true` (nie in Produktion).
- CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)): Lint, Lizenz-Header, Typecheck, Tests mit Coverage, `npm audit`, E2E, OWASP-ZAP-Baseline-Scan (DAST, Regeln in `.zap/rules.tsv`), gitleaks, Trivy (Ergebnisse auch im Code-Scanning) und ein Neubau von Grund auf, der dieselben Image-Digests ergeben muss; Images veröffentlicht [publish.yml](.github/workflows/publish.yml) erst, wenn alles grün ist, mit SBOM- und Provenienz-Attestations und keyless cosign-Signatur – Prüfung und empfohlener Branch-Schutz: [docs/operations.md](docs/operations.md).
- Lieferketten-Prüfung: OpenSSF Scorecard ([scorecard.yml](.github/workflows/scorecard.yml)), wöchentlich und bei jedem Push auf `main`. [![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/LetsManu/friendflix/badge)](https://scorecard.dev/viewer/?uri=github.com/LetsManu/friendflix)
- Übersetzungen: Deutsch ist die Quelle, alle anderen Sprachen liegen daneben – wie man eine Sprache korrigiert oder hinzufügt: [docs/i18n.md](docs/i18n.md).

### Dokumentation

| Thema | Datei |
|---|---|
| Installation Schritt für Schritt | [docs/de/setup.md](docs/de/setup.md) |
| Architektur: Container und Netze, Play drücken, Medienserver-Schnittstelle | [docs/architecture.md](docs/architecture.md) |
| Authentik: Installation, Provider, Flows, Einladungen | [docs/de/authentik.md](docs/de/authentik.md) |
| Jellyfin, Wunsch-Dienst, ntfy/Discord, Web-Push | [docs/integrations.md](docs/integrations.md) |
| Plex Media Server statt Jellyfin, Umstieg von friendflix-plex | [docs/de/plex.md](docs/de/plex.md) |
| Backups, Wiederherstellung, Firewall, Updates, Image-Prüfung, Branch-Schutz, Plan B | [docs/operations.md](docs/operations.md) |
| Monitoring, Metriken, Grafana-Dashboard, Server-Timing, Browser-Fehler | [docs/monitoring.md](docs/monitoring.md) |
| Offline-Downloads (Plattformen, Speicher, Grenzen) | [docs/downloads.md](docs/downloads.md) |
| TV-Modus und Handy als Fernbedienung | [docs/tv-mode.md](docs/tv-mode.md) |
| Chromecast und AirPlay | [docs/cast.md](docs/cast.md) |
| Der eigene Cast-Empfänger von FriendFlix: Registrierung, HEVC und Raumklang, Checkliste für einen echten Fernseher | [docs/de/cast-receiver.md](docs/de/cast-receiver.md) |
| Live-TV: einschalten, GPU, Ports, Quellen und Programmführer, Rechte, SRT-Feeds, Fehlersuche | [docs/de/livetv.md](docs/de/livetv.md) |
| Von FriendFlix verwalteter Medienserver (Ferrofin oder offizielles Jellyfin, in Admin eingerichtet), eigenes Image (auf Ferrofin-Basis, Test): GPU-Prüfung, Test neben Jellyfin, Weg zurück | [docs/de/mediaserver.md](docs/de/mediaserver.md) |
| Android-App: Installation, Einstellungen, Offline, Benachrichtigungen, Signatur und Google Play | [docs/de/android.md](docs/de/android.md) |
| Windows-App: Installation, Player-Tasten, Updates, Fehlersuche, Update-Signatur | [docs/de/windows.md](docs/de/windows.md) |
| Samsung-TV-App: Entwicklermodus, Zertifikat, Installationsskript, Probe | [docs/de/tizen.md](docs/de/tizen.md) |
| LG-TV-App: Entwicklermodus, Installationsskript, Fernbedienungstasten, Test-App | [docs/de/webos.md](docs/de/webos.md) |
| Checkliste für den LG Content Store (spätere Phase, englisch) | [docs/webos-store.md](docs/webos-store.md) |
| Fire-TV-App: Installation, Fernbedienung, Test, Amazon-Appstore-Schritte | [docs/de/firetv.md](docs/de/firetv.md) |
| Such- und Entdecken-API, Labels, Bald weg, Qualität, Regeln für Kinderprofile | [docs/discovery.md](docs/discovery.md) |
| Themenlisten, Ruhiger Modus, Klang im Player, Handy-Verknüpfungen und Badge | [docs/personal.md](docs/personal.md) |
| UI-Kit, Glas-Look und Admin-Rahmen | [docs/ui-kit.md](docs/ui-kit.md) |
| Sprachen und Übersetzungen | [docs/i18n.md](docs/i18n.md) |
| Sicherheitsmodell, Vertrauensgrenzen, Härtung von Updater und livetv (englisch) | [docs/security.md](docs/security.md) |
| Reproduzierbare Builds: ein Image nachbauen und den Digest vergleichen (englisch) | [docs/reproducible-builds.md](docs/reproducible-builds.md) |
| Android-App: Datenschutzerklärung und Kontolöschung | [docs/de/privacy.md](docs/de/privacy.md), [docs/de/account-deletion.md](docs/de/account-deletion.md) |
| Änderungen | [CHANGELOG.md](CHANGELOG.md) |

### Bekannte Einschränkungen

- Ein Backend-Replikat: Watch-Party-Räume, Rate-Limits und Fernbedienungs-Räume liegen im Speicher.
- Bildbasierte Untertitel (PGS) werden nicht angeboten; Text-Untertitel kommen als WebVTT.
- Intro überspringen braucht Jellyfin ≥ 10.10 mit Media Segments (z. B. vom Intro-Skipper-Plugin).
- Die APIs von Jellyfin, Wunsch-Dienst und Authentik unterscheiden sich je Version – nach Upgrades siehe [docs/operations.md](docs/operations.md) und [docs/integrations.md](docs/integrations.md).
- Optional: ein Wunsch-Dienst für Wünsche (mitgeliefert als Container `requests`; Upstream-Projekt: siehe seine `image:`-Zeile in [compose.prod.yaml](compose.prod.yaml)) – siehe [docs/integrations.md](docs/integrations.md). Mit Jellyfin sind Profile versteckte Jellyfin-Nutzer: den automatischen Jellyfin-Nutzerimport im Wunsch-Dienst ausschalten, damit sie nicht auftauchen. Ein Medienserver ohne Jellyfin-Konten bekommt stattdessen je FriendFlix-Konto einen lokalen Nutzer im Wunsch-Dienst.
- Jellyfin und Plex sind umgesetzt (Plex: Funktionstabelle in [docs/de/plex.md](docs/de/plex.md)). Besetzung & Infos, Szenen und die Bild-/Ton-Chips brauchen vom Medienserver Besetzungslisten, Kapitel und Stream-Details; kann er sie nicht liefern, blendet die Oberfläche die Funktion aus (`capabilities` in `/api/me`).
- „Bald nicht mehr verfügbar“ ist eine Ankündigung eines Admins; FriendFlix löscht nie Medien. Das Label „Staffelfinale“ ist eine Heuristik (letzte Folge der neuesten Staffel ist neu, die Serie läuft nicht mehr weiter). Der Bildqualitäts-Filter liest einen Hintergrund-Index (`BACKGROUND_JOBS=true`), der sich nach dem ersten Start erst nach und nach füllt.
- Klare Stimmen und Nachtmodus nutzen die Audioverarbeitung des Browsers: nicht auf jedem Gerät verfügbar und nicht beim Streamen auf ein anderes Gerät. PWA-Widgets für den Home-Bildschirm gibt es nur unter Windows 11; Verknüpfungen und das Symbol-Badge (nicht auf jeder iOS-Version) sind der Ersatz auf dem Handy.
- Die Grenze für Umwandlungen wird nur mit Jellyfin gemessen: Mit Plex bleibt sie bei 2 (oder deinem Wert), und Plex-Sitzungen werden mitgezählt, aber nie abgelehnt.
- Der Reverse-Proxy muss das Backend von einer Loopback- oder privaten Adresse aus erreichen: Weitergeleitete Header glaubt das Backend nur von so einer Gegenstelle; ein Proxy mit öffentlicher Adresse, über Tailscale oder über öffentliches IPv6 wird nicht unterstützt.
- Mit Intel QSV/VAAPI in Jellyfin „VPP Tone mapping“ ausschalten, wenn der Treiber kein HDR kann; sonst scheitern 4K-HDR-Titel.
- Kinderprofile sind ein Jugendschutz, kein Schloss gegen jemanden, der den Konto-Login kennt. Die PIN des Hauptprofils setzt „PIN vergessen?“ (`/auth/login?resetPin=1`) zurück: Das verlangt eine frische Anmeldung bei Authentik (geprüft über `auth_time` im Token) und wird auf jedem Gerät abgelehnt, das an ein Kinderprofil gebunden ist – der Inhaber setzt sie auf seinem eigenen Gerät zurück. Den Authentik-Login (samt zweitem Faktor) also nicht den Kindern überlassen. Ist gar keine PIN gesetzt, lässt sich ein Kinderprofil frei verlassen; der Inhaber bekommt dann einen Hinweis, eine PIN zu setzen.

### Mitmachen

Beiträge sind willkommen – die Anforderungen (Code-Standard, Tests, alle 7 Sprachen) stehen in [CONTRIBUTING.md](CONTRIBUTING.md), Sicherheitslücken bitte wie in [SECURITY.md](SECURITY.md) beschrieben melden. Bitte halte dich an den [Verhaltenskodex](CODE_OF_CONDUCT.md); die Pläne für die nächsten Monate stehen in der [ROADMAP](ROADMAP.md), wie Entscheidungen getroffen werden in [GOVERNANCE.md](GOVERNANCE.md); wie das Sicherheitskonzept funktioniert, beschreibt [docs/security.md](docs/security.md) (englisch).

### Lizenz

Copyright © 2026 Manuel Weißböck.

FriendFlix ist freie Software: Du darfst sie unter den Bedingungen der **GNU Affero General Public License v3.0 oder später** (AGPL-3.0-or-later) weitergeben und verändern – siehe [LICENSE](LICENSE). Wer eine veränderte Version als Dienst für andere betreibt, muss ihnen deren Quellcode anbieten. FriendFlix kommt ohne jede Gewährleistung.

### Markenhinweis

Disney+, Prime Video, Crunchyroll, Plex, Jellyfin, TMDB, OMDb, IMDb, Rotten Tomatoes, Metacritic, TVDB, Trakt und weitere genannte Namen sind Marken ihrer jeweiligen Inhaber. FriendFlix ist ein unabhängiges Open-Source-Projekt und steht in keiner Verbindung zu diesen Anbietern; es wird von ihnen weder gesponsert noch empfohlen. This product uses the TMDB API but is not endorsed or certified by TMDB.

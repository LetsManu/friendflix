# Roadmap

What the maintainer plans for FriendFlix over roughly the next 12 months. This is a **plan, not a promise**: FriendFlix has a single maintainer, priorities shift with bug reports and free time, and items may move, shrink or be dropped. Day-to-day work is tracked in [GitHub issues](https://github.com/LetsManu/friendflix/issues); finished work is listed in the [CHANGELOG](CHANGELOG.md).

## Done recently

Shipped since the last roadmap (details in the [CHANGELOG](CHANGELOG.md)): admin care (health, disk, errors, hygiene), **Plex support built in** since 2.0 (`MEDIA_SERVER=plex`, [docs/plex.md](docs/plex.md); the separate friendflix-plex project is archived), coverage reporting with high thresholds, tagged releases with codenames and signed images, SPDX license headers, the 3.0 redesign (desktop, phone, TV, glass look), apps for Android, Fire TV, LG webOS, Samsung Tizen and Windows, and the 3.1 reliability and accessibility pass; **HEVC and surround sound** (see [docs/operations.md](docs/operations.md#hevc-umwandlung-und-surround-ton)); **Live TV, Phases 1 to 3** (channels, the live player with a rewind buffer, the programme guide with search and reminders, and recordings; see [docs/livetv.md](docs/livetv.md)); **cast and AirPlay, Phases 1, 2 and 4** (remote screen, cast bar and "Play on" sheet, casts that survive closing the tab, and the cast bar in the Android app); kids profiles with **PIN-gated switching**; watch-party **emoji reactions**; **"Because you watched …"** rows and **continue on another device**; a CI check of the Gradle wrapper; and the **managed media server** (FriendFlix runs Ferrofin or Jellyfin for you, and moves an existing Jellyfin to Ferrofin with a way back; see [docs/mediaserver.md](docs/mediaserver.md)), with *Neu einlesen* for single titles.

## Planned

1. **Managed media server, finishing touches.** Kids profiles must not see unrated episodes of a series above their age after a move (Ferrofin drops the rating episodes inherit from their series); intro and credits markers and their settings carried over instead of a full new analysis; the move takes over Jellyfin's user and group; announced episodes in the calendar without manual settings; fewer manual steps for the subtitle account and the request service. Then Ferrofin becomes the only managed choice for new installs.
2. **Cast and AirPlay, last checks.** Phase 3 (subtitles inside the AirPlay stream) and continuous AirPlay wait for the owner's checks on a real Apple TV and LG webOS TV; continuous AirPlay stays off until that acceptance run passes.
3. **Downloads on desktop and TV.** Offline downloads in the desktop app like on Android, and on TVs where the platform allows enough storage (Fire TV first; LG webOS and Samsung Tizen after a storage check).
4. **Profiles and household.** "Who's watching" on the TV apps and viewing-time limits for kids.
5. **Watch party 2.0.** Reactions on the timeline, a shared queue, smoother sync.
6. **Smarter home.** An optional weekly "new for you" notice.
7. **Admin media insights.** Which titles force a conversion and why, with suggestions that make them play directly. The first part has shipped: the Diagnose page shows, per device, what it plays and was given last time and why, and Admin → Status shows the HEVC conversion state.
8. **Security hygiene.** Fuzz tests for the security-relevant parsers (invite codes, cast tokens), and the desktop app's move to a GTK 4 based toolkit once it is stable.

## Out of scope

- **Public multi-tenant hosting.** FriendFlix is for one household or friend group on a server you run yourself, not a service for strangers.
- **DRM.** There is no copy protection; downloads are for trusted people (see the README, "Privacy and safety").
- **A transcoding engine of its own.** Transcoding stays the job of the media server (Ferrofin, Jellyfin or Plex); FriendFlix only chooses and caps what it asks for.

## Influence the plan

Open an issue with the feature request template, or comment on an existing one. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to contribute.

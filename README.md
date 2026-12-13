<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img src="docs/images/logo.svg" alt="FriendFlix" width="360">
  </picture>
</p>

<p align="center"><b>Your own streaming service for friends and family – built on the Jellyfin library you already have.</b></p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.de.md">Deutsch</a>
  <br><br>
  <a href="https://github.com/LetsManu/friendflix/actions/workflows/ci.yml"><img src="https://github.com/LetsManu/friendflix/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/self--hosted-Docker-2496ED" alt="Self-hosted with Docker">
  <img src="https://img.shields.io/badge/languages-7-ff4f6d" alt="7 languages">
  <a href="https://www.bestpractices.dev/projects/15445"><img src="https://www.bestpractices.dev/projects/15445/badge" alt="OpenSSF Best Practices"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue" alt="License: AGPL-3.0"></a>
</p>

<p align="center"><img src="docs/images/en/hero.jpg" alt="FriendFlix home page with a large billboard under the frosted glass top bar and rows of titles" width="900"></p>

FriendFlix is a private streaming portal that sits in front of **Jellyfin** (your media) and an optional request service. Your friends get a polished, familiar streaming experience on their laptop, phone and TV – with profiles, downloads, watch parties and recommendations from each other. They never see Jellyfin or the request service directly, and you stay in control of who gets in.

**Jellyfin or Plex.** The same images work with **Plex Media Server** too: start with `compose.plex.yaml` (it sets `MEDIA_SERVER=plex`) and enter the Plex address and token in the setup wizard – one server-wide token that never reaches a browser, your friends need no plex.tv account ([docs/plex.md](docs/plex.md)). Coming from the former friendflix-plex images: [migration guide](docs/plex.md#migrating-from-friendflix-plex-to-friendflix-20).

> All titles and artwork in these screenshots are invented and generated for the demo.

## Contents

- [Get started](#get-started)
- [Invite your friends](#invite-your-friends)
- [What you get](#what-you-get)
- [Privacy and safety](#privacy-and-safety)
- [For admins: setup and operation](#for-admins-setup-and-operation)

## Get started

**You need:**

- A Linux server or NAS with **Docker** and the **Compose v2** plugin.
- A domain with HTTPS and a reverse proxy, e.g. **Nginx Proxy Manager**: one proxy host `friend.example.com` → `127.0.0.1:3080`, WebSockets on, plus [deploy/npm/portal.advanced.conf](deploy/npm/portal.advanced.conf) in its *Advanced* tab.
- **Authentik** for sign-in, installed with its admin account at e.g. `auth.example.com` ([docs/authentik.md §2](docs/authentik.md#2-install-authentik)).
- **Jellyfin** (your library) with its own setup finished, reachable on the Docker network `friendflix_media` or started with `--profile bundled` – or an existing **Plex Media Server** ([docs/plex.md](docs/plex.md)). A request service is optional.

**Quick start.** A new install needs no `.env`; the production stack pulls prebuilt images.

1. **Start:**

   ```bash
   git clone https://github.com/LetsManu/friendflix.git && cd friendflix
   docker compose -f compose.prod.yaml up -d
   ```

   This also starts the **updater**: from then on *Admin → Update* installs new versions itself (channel *Stable* = image tag `latest` by default, no `FF_TAG` needed; only the separate socket proxy sees Docker, never the backend or the web app). Without it: add `-f compose.no-updater.yaml` ([docs/setup.md, Updater](docs/setup.md#updater)).

2. **Read the one-time setup code** from the backend log (the line appears once the backend is up, so repeat after a few seconds if it is empty):

   ```bash
   docker compose -f compose.prod.yaml logs backend | grep "setup code"
   ```

3. **Open `https://friend.example.com` and work through the setup wizard:** the code, the public address, the media server (it creates the Jellyfin API key from an admin login), sign-in (it sets up Authentik with a one-time admin token: provider, groups, invitations, recovery), then your first sign-in becomes the admin. Optional extras (request service, push, webhooks, data sources) come last. Neither login is stored.

Afterwards revoke the one-time token in Authentik and make MFA mandatory there ([docs/setup.md, Harden Authentik](docs/setup.md#harden-authentik)). From then on people sign in on FriendFlix's own sign-in page over a wall of covers from your library (`LOGIN_UI`, automatic once Authentik is connected); Authentik still checks every password and second factor behind it, and *Admin → Status → Sign-in* tells you if a flow needs a fix. Every setting can be changed later in *Admin → Settings*, and each change is tested before it is saved. Also worth doing: `./scripts/backup-bootstrap.sh` backs up the generated secrets (see [docs/setup.md](docs/setup.md#7-start-the-stack)). The full walkthrough from an empty server, with the typical errors of every wizard step: **[docs/setup.md](docs/setup.md)**.

Upgrading an existing install? Keep your `.env`; it never sees the wizard ([docs/setup.md §14](docs/setup.md#14-upgrading-to-settings-in-the-database)). Coming from 1.x: renamed variables, the updater and `FF_TAG` in [docs/setup.md §16, Upgrade to 2.0](docs/setup.md#16-upgrade-to-20). `.env` and Docker secrets also remain an advanced option for pinning values ([below](#advanced-configure-by-environment)).

## Invite your friends

In *Admin → Users → Invites* choose a role and create an invite link; send it to your friend ([docs/setup.md §10](docs/setup.md#10-invite-friends)). Your friend:

1. opens the link and clicks **Create account & get started**;
2. creates the account on FriendFlix's sign-in screens (password, authenticator app, recovery codes; Authentik runs the sign-up behind them) and lands signed in on the portal;
3. on the first visit picks a language, checks the profile name and colour and chooses 3 titles they like, so recommendations fit from the start (**onboarding**, a few clicks, skippable).

What friends see step by step: [docs/setup.md, What a friend sees](docs/setup.md#what-a-friend-sees).

## What you get

Watching · Discovering · Together · Family and kids · Phone and TV · Admin

**The look:** dark, with surfaces of milky frosted glass – the top bar, the hover card, the detail panel, menus, notices, the phone's tab bar and sheets, and the admin area – that let the colours of the artwork shine through. Menus grow out of the button you pressed, a pill slides between tabs, and a notice with *Undo* shows a small ring that counts down. Calm mode, the system setting *reduce motion* or a device that cannot keep up turn every glass surface into a solid panel and stop the motion; TVs and kids profiles always use the solid look.

### Watching

#### A home page that feels like a real streaming service

A large billboard with the title logo, then rows such as *Continue Watching*, *Next Episode*, *Recommended by friends*, *Rated by friends*, *Popular this week*, *Because you watched …*, *Top 10* and *Watchlist*. On desktop the billboard plays the trailer (unless calm mode, data saver or your trailer setting says otherwise), the top bar is a floating pill of frosted glass with the menu and a search that grows out of it, and each row pages with arrows and dots. Rest the pointer on a card and a glass card grows out of it, with a bigger picture and the most important actions: play, add to your list, rate, more info.

Small **labels** on the cards tell you what is new – *New*, *New episode*, *New season*, *Season finale*, *New series*. When the admin knows that a title is about to leave the library, its card says "Only 6 days left" and a **Leaving soon** row collects those titles; everyone who has one on their list or in *Continue Watching* gets a reminder a week and a day before. Nothing is deleted – the date is only an announcement.

<p align="center"><img src="docs/images/en/home.jpg" alt="Home page rows with a themed list, new and leaving-soon labels and a Leaving soon row" width="900"></p>

<p align="center"><img src="docs/images/en/popout.jpg" alt="A glass hover card grows out of a poster, with play, list and rating buttons and picture and sound chips" width="900"></p>

#### Everything about a title in one place

On desktop, the detail view is a full page (the card glides into it): title, facts and buttons sit on a glass panel over the backdrop, and a pill slides between the tabs; on phones a tap opens a preview sheet and the full page with tabs is one swipe up. It shows the description, audio and subtitle languages, cast, which friends recommended or watched it, and – for shows – every season and episode with progress bars. Pick up exactly where you left off. Small chips tell you the **picture and sound** before you press play (4K, HDR, Dolby Vision, Dolby Atmos, 5.1 surround). When a new season is about to start, or you have been away for a few weeks, **The story so far** gives a short recap and where you stopped – and you can hide the card. An **Extras** tab collects trailers and special features from Jellyfin, and every episode has its own **comments** from your friends: comments on an episode you have not seen yet stay blurred until you choose "Spoiler – show anyway".

<table>
  <tr>
    <td><img src="docs/images/en/detail.jpg" alt="Detail page of a series: a glass panel over the backdrop with a new-season label, quality chips and buttons, and the tabs below" width="440"></td>
    <td><img src="docs/images/en/detail-episodes.jpg" alt="The tab pill on Episodes, the story so far card and episode tiles with progress and descriptions" width="440"></td>
  </tr>
</table>

#### A player made for binge nights

Skip intro, next episode with countdown, audio track and subtitles (with your own subtitle style), playback speed, bookmarks, keyboard shortcuts and "Are you still watching?" after several autoplayed episodes. Direct play when possible, adaptive streaming (HLS) otherwise. **Skip preview** jumps over "next time on …" segments. Change the audio track or subtitles once and FriendFlix remembers it **for the whole series**; with "Anime: original audio with subtitles" turned on, anime starts in Japanese with subtitles in your language unless you picked something else for that series.

On desktop the player has a cinema bar: the title in large type with the current chapter above it, a timeline that grows on hover with a preview of the frame, and the controls in two glass pills with labels on hover. Episodes, audio & subtitles, speed, scenes and more open as cards that grow out of their button. After five seconds of pause the picture dims and a pause screen shows *You're watching* with the title, the episode and its synopsis, plus a *Cast & info* button. When an episode ends, *Watch credits* and *Next episode* appear; the picture then glides into the corner and keeps playing while the next episode counts down from ten seconds, with *More like this* suggestions below it. Films and the last episode show suggestions without a countdown. *Watch credits*, Esc or a click on the small picture brings the full picture back. Calm mode and reduced motion switch everything at once.

On phones the player has the same look: the title bottom left, the timeline with both times and two glass pills, held sideways either way round or upright, with nothing overlapping and everything clear of the camera cut-out. Panels open above the timeline and Back closes them; the pause screen and the credits sequence work as on desktop, with the small picture at the top when the phone is upright.

- **Cast & info** (press <kbd>I</kbd> for a quick look, then "All info"): who plays whom, the guest stars of this episode, director, writers, studio and tags – tap a person to see their other titles in your library.
- **Scenes**: chapter marks on the timeline and a panel with a thumbnail for every scene – jump straight to the good part.
- **Continue on another device**: stopped a title on the TV and open FriendFlix on your phone, PC or another TV within 6 hours, and the start page offers *Continue here from 23:10* (the title page says where you stopped, too). Name your devices under *Devices* ("Living room") and that name shows on the card.
- **Clear voices** and **Night mode** in the sound menu: bring dialogue forward, or keep loud scenes from waking the house.
- **Smooth streaming**: *Auto* quality adapts to your connection and steps down when the picture stalls (a chip says why); outside your home network each role has its own bitrate limit, and the player starts from a poster of the title instead of a black screen.
- **HEVC and surround sound without needless conversions**: a device that plays HEVC gets HEVC files as they are, also inside a repackaged stream, and a device that outputs 5.1 keeps the surround track (passed through, or as Dolby Digital Plus, Dolby Digital or AAC 5.1). If only the audio does not fit, only the audio is converted. Headphones, Bluetooth and every other stereo output get stereo. A *Surround sound* switch in the player's *Sound* panel turns 5.1 off per device, and the *Diagnose* page shows what each device plays and was given, and why. Away from home the server can convert to HEVC for a better picture on a small upload, but only after a timed test shows its encoder is fast enough, never at home, and only a few streams at a time (`HEVC_STREAMS`). Dolby Vision plays directly and is never put into a converted stream. See [docs/operations.md](docs/operations.md#hevc-umwandlung-und-surround-ton). Chromecast: FriendFlix's own receiver tells the server what the TV and the AV receiver behind it confirm (HEVC, Dolby Digital Plus, Dolby Digital) and then gets HEVC and surround streams; Google's Default Media Receiver and AirPlay keep getting H.264 stereo.

<p align="center"><img src="docs/images/en/player.jpg" alt="Player with the episode list open and the controls in two glass pills" width="900"></p>

<p align="center"><img src="docs/images/en/player-scenes.jpg" alt="Player with the Scenes panel showing a thumbnail for every chapter" width="900"></p>

#### Live TV (optional)

An admin can turn on **Live TV** under *Admin → Live TV*: its own container that stays off, and invisible, until then. Setup and troubleshooting: [docs/livetv.md](docs/livetv.md).

- **Channels from where you have them:** an IPTV provider's M3U list (with XMLTV programme data), or your own streams, pulled (HLS, MPEG-TS, SRT) or pushed to FriendFlix over SRT – say a channel *Nordlicht TV* from OBS. *Check* shows what a list holds before you save, and you tick which of the provider's groups to import. Provider addresses and SRT secrets are stored encrypted and never reach a browser.
- **Groups and rights:** groups a provider adds later arrive unreleased and stay invisible until you release them to roles; a person can have their own exceptions, kids profiles only see groups marked kid-friendly, and *Check view* on a person says why a channel is missing.
- **Programme guide and numbers:** channels are matched to the guide exactly (by id, then by name), never by guesswork. Extra guides – a link, or an XMLTV file you upload – fill the channels the provider's guide leaves empty, and a time shift fixes guides that are hours off. Numbers come from the list or are counted from a number you pick; numbers you set yourself and logos you upload are kept.
- **Watching:** the *Live TV* tab shows what runs now and next, your ordered favourites and *Recently watched*. Everyone on a channel shares one stream with a rewind buffer (30 minutes by default, up to 120): pause, go back, *From the start*, an info banner and the channel list. H.264 channels are passed through or repackaged – sound a browser cannot play becomes AAC – and need no conversion; the rest counts against the server-wide conversion limit, which keeps films playable.
- **TV and casting:** on TVs ▲/▼ switch channels, and channel, number and Info keys work where the remote sends them. Live channels cast to Chromecast and AirPlay, also from the Android app.
- **Recordings:** record a programme, a whole series or a time slot from the player's info panel, watch it in *Meine Aufnahmen* – also while it is still being recorded – in the normal player, keep, share, cast and continue it on another device; the admin picks the storage (FriendFlix folder or a Jellyfin library), limit and retention.

### Discovering

- **Brand hubs** – wide tiles the admin builds from your own Jellyfin studios, collections, tags or genres (say "Anime" or "Documentaries") – open a page of their own with *New*, *Popular*, *Movies*, *Series* and A–Z.
- **Themed lists** – any list can become an editorial page with a title, a colour and an emoji; the admin pins a few of them as rows on everyone's home page ("Friday movie night", "Cosy autumn").
- **A fuller detail page** – ratings in one line (community, critics, friends; IMDb, Rotten Tomatoes and Metacritic with an optional OMDb key), a collection row with "Part 2 of 3" and watched ticks, and a *Details* tab with facts and links to TMDB, IMDb, TVDB and Trakt. On phones the tabs stay in reach while you scroll.
- **Because you watched …** – several rows, each based on a different recent title, spread between the other rows.
- **What's next, after the last episode** – when a film or the last available episode ends, a calm screen says *You finished …* or *You're caught up* (with the next air date and *Remind me*), points to the next part, a sequel or an episode you skipped, offers a wish for a missing season, and suggests titles from the same universe, *Because you watched …*, from friends and for your taste. A small *Done? See what's next* card appears when the credits start; on desktop, phones and TV the credits sequence in the player takes its place. Nothing starts by itself, Esc or Back keeps you on the title, and *Settings → Show suggestions after the last episode* turns the suggestions off.
- **Search and browse** find people, genres, titles and episodes; filter by decade, rating, language and **picture quality** (4K, HDR, Dolby Vision, Atmos). "Tonight" suggests three titles by mood and time.
- **Simulcast** (linked from the calendar) lists the series that are airing right now, grouped by weekday and season, with an "Anime only" filter.

### Together

- **Watch parties** with synchronised playback, chat and live emoji reactions that float over the picture for everyone in the party. **Movie-night voting** with countdown and automatic start. "What has none of us seen yet?" – the group matcher finds titles for everyone.
- **Recommendations**: recommend titles to friends, see what friends rated and watched this week, shared lists with editors and readers, curated rows from the admin.
- **Wishes**: missing something? Wish for it right from the search and get notified when it arrives – with a monthly limit per role. Pick the seasons of a series you want (only the missing ones of a series that is partly there), or request a whole film series in one go. "Remind me" for upcoming titles.
- **Stay in the loop**: notifications in the app, as web push on every device, via ntfy or Discord, and an optional weekly digest.
- **The fun extras**: reactions and short reviews (visible only after you watched it), ratings, stats, achievements and a shareable "year in review" card of your viewing stats.

### Family and kids

Up to five profiles per account, each with its own history, list, favourites, language and playback settings. Profiles can be locked with a 4-digit PIN. Every new profile starts with a short **welcome**: confirm name and colour, then pick three titles you like so the recommendations know where to start.

**Kids profiles** get a bright home of their own with big tiles, a simple search and an age limit (0, 6 or 12) that the server enforces on every list, search and title. Nothing social is shown – no friends, reactions, ratings, comments, watch parties, shared lists, requests or stats – and the settings only offer language and playback languages. Leaving a kids profile needs the PIN of the target profile, or the owner's PIN if the target has none; a TV paired from a kids profile stays on that kids profile. Pinned themed lists (a "Cosy autumn" for the little ones) show up there too.

**Calm mode** (per profile, also for kids) keeps everything quiet: no trailer in the billboard, no preview on hover, no sound, less motion across the whole app, and solid panels instead of glass.

<table>
  <tr>
    <td><img src="docs/images/en/profiles.jpg" alt="Profile picker with four profiles, one locked with a PIN" width="440"></td>
    <td><img src="docs/images/en/kids.jpg" alt="Kids home with big tiles and a friendly greeting" width="440"></td>
  </tr>
</table>

### Phone and TV

An app-like layout with a frosted top bar and a floating glass tab bar (Home, New, My list, Downloads), buttons that answer a tap with a short press effect, a swipe carousel of recommended titles on the home page, a glass preview sheet when you tap a poster, a detail page with tabs one swipe away, a search page with popular titles and genre tiles, and a cinema player that works held sideways either way round or upright. FriendFlix can be installed to the home screen (PWA) – with long-press **shortcuts** (Continue Watching, Watchlist, Search, Downloads), an icon **badge** with your unread notifications and the app name and description in your language.

<table>
  <tr>
    <td><img src="docs/images/en/phone-home.jpg" alt="Phone home page with the swipe carousel and the floating glass tab bar" width="260"></td>
    <td><img src="docs/images/en/phone-preview.jpg" alt="Phone preview sheet in frosted glass over the home page" width="260"></td>
    <td><img src="docs/images/en/phone-detail.jpg" alt="Phone detail page with quality chips" width="260"></td>
  </tr>
</table>

**On the big screen:** TV mode for smart-TV browsers, sticks and consoles – big type, arrow-key navigation, pairing with a code or QR code, and your **phone as the remote**. Chromecast from Chrome, Edge and Android; **AirPlay** from Safari on iPhone, iPad and Mac to Apple TV and AirPlay 2 TVs (e.g. LG webOS 2019+). Casting keeps running while you browse: a **bar at the bottom** controls the TV, Play buttons send new titles straight to it and the next episode starts on the TV when autoplay is allowed (otherwise the bar offers it). A Chromecast cast **survives closing the tab** and is picked up again when you return, a redesigned remote screen shows what plays next with a per-cast autoplay switch, a "Play on" sheet replaces the separate device buttons, and Diagnose gets a casting section with a test clip. Details: [docs/cast.md](docs/cast.md).

**Downloads for the train and the plane:** download movies and episodes (or the next few episodes of a show in one go) and watch them offline in the browser. Progress syncs back the next time you are online. Per-device licences with expiry; works in Chrome, Edge, Firefox, Safari 17+ and as a home-screen app on iOS 17+. On Android (Chrome, Edge) downloads keep going in the background, even with the app closed; on iPhone they pause while the app is in the background and continue as soon as it is open again.

**Android app:** FriendFlix as an app for Android 8.0 and newer, shared through a Google Play closed test (or as an APK on each release). It shows the same web UI and adds a native player (direct play, picture-in-picture, background audio), downloads in the background to the phone or an SD card, stored encrypted and playable offline, Chromecast (also of live channels), and notifications that the app fetches from your server itself – no Google push service, no analytics. Install, settings, security and the owner's signing steps: [docs/android.md](docs/android.md).

**Windows app:** FriendFlix as a program for Windows 10 and 11, installed from the GitHub Release. It shows the same web UI and adds a native mpv player that plays almost every file directly (AC3, DTS, TrueHD, HEVC, image subtitles), with FriendFlix's own controls, resume and progress in sync with web, Android and TV, tray icon and automatic updates. No downloads, no Chromecast. Install, player keys, troubleshooting and the owner's update-signing steps: [docs/windows.md](docs/windows.md).

**Samsung TV app:** FriendFlix for Samsung smart TVs (Tizen 6.5 and newer), installed from your PC over developer mode with a Samsung certificate. This first version is a probe build plus the app shell (server address, then your TV mode); the player follows once the probe shows what the TV can play. Setup, certificate and the probe: [docs/tizen.md](docs/tizen.md).

**LG TV app:** FriendFlix for LG smart TVs (webOS 22 and newer), installed from your PC over Developer Mode with an install script, no certificate needed. It opens your TV mode full screen and tells the server what the TV can play, so files the TV handles itself are not converted. Setup, remote keys and the test app: [docs/webos.md](docs/webos.md).

**Fire TV app:** FriendFlix for Amazon Fire TV sticks, cubes and TVs (Fire OS 7 and newer), from the Amazon Appstore or as an APK on each release. It opens your TV mode full screen, works with the Fire TV remote and your phone as the remote, and tells the server what the device can play, so files it handles itself are not converted. No Google services, no downloads. Install, remote keys and the owner's Appstore steps: [docs/firetv.md](docs/firetv.md).

<p align="center"><img src="docs/images/en/downloads.jpg" alt="Downloads page with finished, paused and preparing downloads" width="700"></p>

**Seven languages:** the interface speaks **English, German, French, Spanish, Italian, Turkish and Polish**. Every profile picks its own language; on first login FriendFlix asks once and suggests the browser language. The admin sets the default language for the whole instance.

<p align="center"><img src="docs/images/en/language.jpg" alt="Choose your language screen on first login" width="700"></p>

### Admin

A tidy admin area in dense glass with a sidebar (People, Content, Operations) and an **overview** that opens with a one-line health summary and status tiles, what is waiting for you – approve or decline a wish or a new device right there –, recent activity in plain sentences, counts and storage. Everything gives feedback: no pop-up boxes, risky actions ask first, small ones offer **Undo**, numbers count up and a saved setting shows a short check. On the phone the same area is a simple grouped list with big touch targets.

**Setup in the browser:** a new install starts with a setup wizard that is unlocked by a one-time code from the server log; it connects Jellyfin (or Plex) and sets up Authentik automatically. Afterwards every setting lives in *Admin → Settings*, tested before it is saved: tabs (General, Sign-in, Media, Playback, Updates, Notifications), a search that finds any setting by name, key or help text, and links that open one exact setting and highlight it.

**Branding:** give the installation its own name, byline ("by …"), logo, app symbol, accent colour and background mood in *Admin → Branding*, with a live preview for desktop, phone, TV and sign-in; colours are kept readable automatically ([docs/branding.md](docs/branding.md)).

**E-Mail:** an admin connects an SMTP server in *Admin → Settings → Notifications → E-Mail* (your provider or your own mail server, encrypted, the password stored encrypted), checks it with *Test* and a branded test mail, and the Systemcheck keeps watching it. People then get a welcome mail and mails about wishes that became available, their recordings and downloads about to expire, each switchable on the account page and unsubscribable with one click and without signing in; admins can send an invitation by mail. Mails go through a durable outbox with retries and rate limits, with no tracking ([docs/mail.md](docs/mail.md)).

Also in the admin area: invitations, **brand hubs**, featured and themed lists, **leaving-soon** dates, hover-preview clips, the nightly playback check with the shared conversion limit, the weekly digest, Live TV and an audit log. **Updates** in *Admin → Update*: the updater installs the channel you pick (Stable, Nightly or a fixed version), or FriendFlix redeploys a Portainer stack (Portainer API or webhook) and follows it step by step – pulling the images, recreating the containers, health check – and says why it did not run.

**People and rights:** one list of every account with filters (role, status, last activity, rights) and bulk actions (role, a right, lock, access until, sign out everywhere), a *Waiting for approval* tab for people who signed in without an invite, and invites with several uses and access days. *Roles & rights* is a table of every role and every right – libraries, age limit, streams, bitrate, downloads, wishes, Chromecast and AirPlay, watch party – where you duplicate, rename, order and delete roles and see who is affected before you save. A page per person shows usage, rights with their own exceptions (and which layer decides each one), profiles (switch one to kids, set its age limit, reset its PIN), devices, downloads, viewing history and the audit log; *Check view* tells you what one profile sees and why a title is hidden. Access can end on a date: FriendFlix reminds three days ahead and locks the account on the day. Looking at someone's viewing history is itself written to the audit log.

**Admin care:** *Admin → Status* opens with the **System check**: one checklist in six groups (basics, sign-in, media, Live TV, updates, reverse proxy), each line with its state, why, and how to fix it, with a link to the exact setting. It also tests your reverse proxy from the browser (websockets, buffering of `/media/`, upload size, security headers). Below it: disk space, running streams (direct or converted, and why) and recent errors, plus a slim warning banner when something needs you; a **library care** page that finds missing artwork, language gaps, duplicates and problem files; and a **usage** page with watch time, streams and devices per account (aggregates only, no titles).

<table>
  <tr>
    <td><img src="docs/images/en/admin.jpg" alt="Admin overview in dense glass with the sidebar, system health tiles, requests and devices waiting for approval and recent activity" width="600"></td>
    <td><img src="docs/images/en/phone-admin.jpg" alt="Admin area on the phone as grouped glass lists" width="260"></td>
  </tr>
</table>

## Privacy and safety

- **Self-hosted.** Everything runs on your own server. FriendFlix has no ads and no third-party analytics.
- **Invite or approval only.** New people join with invitation links (single or limited use), or sign in and wait until an admin approves them. Sign-in goes through your Authentik with **mandatory multi-factor authentication**, on FriendFlix's own sign-in page over a wall of cover art (password, authenticator code, recovery by e-mail and passkeys without leaving the app; Authentik's page stays as the fallback), and new devices can require approval.
- **Your data, your account.** Everyone manages their own account in the app (name, colour, devices) and, under *Security*, their password, authenticator app, passkeys, recovery codes and e-mail address (a fresh sign-in first; a new address only counts once its confirmation link is clicked). *Forgot your password?* on the sign-in page sends a reset link by e-mail. Everyone can download everything FriendFlix keeps about them as one JSON file, and can delete the account themselves. Deletion needs a fresh sign-in, can be undone for 7 days, and then removes the account from FriendFlix, the media server and the request service; the audit log keeps a pseudonym instead of the name.
- **Jellyfin and the request service stay hidden.** Friends only ever talk to the portal. Media tokens stay on the server; video and images are streamed through a gateway that checks every request.
- **You decide what friends see.** "Share history" (off by default) and "Share ratings" are switched in each person's settings; "Popular this week" only shows counts, never who watched. Reactions to a title only appear once you have watched it, and optional spoiler protection hides thumbnails and descriptions of unwatched episodes.
- **Trailers without tracking.** Trailers for titles that are not in the library play in the privacy-friendly `youtube-nocookie.com` player and only load after a click.
- **Error reports stay with you.** If the app crashes in someone's browser, a scrubbed error message (no query strings, tokens or e-mail addresses) is written to *your* server's log – and goes nowhere else.
- **Honest about downloads.** Downloads are for trusted friends and family: there is no copy protection (no DRM); expiry and revocation are enforced by the app.
- **Checked before it ships.** Every image is scanned, signed and published with a software bill of materials; the pipeline also runs a web security scan and the supply chain is scored publicly (see below). Every page comes with a strict content security policy and security headers.

---

## For admins: setup and operation

Everything below is technical. Installation is covered in [Get started](#get-started); some of the detailed operating docs are still in German (see [Documentation](#documentation)).

**Setup guide:** from an empty server to the first invited friend – [docs/setup.md](docs/setup.md); Authentik (installation, provider, flows, invitations) – [docs/authentik.md](docs/authentik.md).

### Advanced: configure by environment

A new install needs none of this: the setup wizard and *Admin → Settings* store the settings in the database. `.env` and Docker secrets are for pinning values: what they set wins and shows locked in the wizard and in *Admin → Settings* ([docs/setup.md §15](docs/setup.md#15-advanced-configure-by-environment), [docs/setup.md, settings in the database](docs/setup.md#settings-in-the-database)). Any setting can be set this way: compose passes every *Admin → Settings* key through to the backend (one generated block in `compose.prod.yaml`; an unset line changes nothing). Template: [.env.example](.env.example). Every variable can also be read from a file with the `_FILE` suffix (Docker secrets, see [compose.secrets.yaml](compose.secrets.yaml)). Defaults are the ones in [compose.prod.yaml](compose.prod.yaml).

<details>
<summary>All variables</summary>

| Variable | Default | Purpose |
|---|---|---|
| `PUBLIC_URL` | – (setup wizard) | Public https URL of the portal |
| `POSTGRES_PASSWORD`, `REDIS_PASSWORD` | generated | Database and Redis passwords; set only on installs that had them before (copied into the `bootstrap` volume) |
| `APP_ENC_KEY` | generated | 32 bytes base64; encrypts stored credentials and secret settings. **Back up the `bootstrap` volume separately** (`scripts/backup-bootstrap.sh`) |
| `INTERNAL_SECRET` | generated | Backend ↔ gateway secret (≥ 16 chars when set) |
| `WEBHOOK_SECRET` | – | Jellyfin/request-service webhooks (≥ 16 chars); *Admin → Settings → General → Generate new*. Unset: the webhooks answer 403 |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | – (setup wizard) | Authentik OIDC provider |
| `TMDB_API_KEY`, `OMDB_API_KEY` (or `…_FILE`) | empty | Optional extra data for the detail page (links, ratings); or set in *Admin → Data sources*. See [docs/integrations.md](docs/integrations.md#tmdb--omdb-optional) |
| `MEDIA_SERVER` | `jellyfin` | Media server kind: `jellyfin` or `plex` (env only; `compose.plex.yaml` sets `plex`, see [docs/plex.md](docs/plex.md) and [docs/architecture.md](docs/architecture.md)) |
| `JELLYFIN_URL`, `JELLYFIN_ADMIN_API_KEY` | – (setup wizard) | Internal Jellyfin URL, e.g. `http://jellyfin:8096`, and admin API key (only with `MEDIA_SERVER=jellyfin`) |
| `PLEX_URL`, `PLEX_TOKEN` | – (setup wizard) | Only with `MEDIA_SERVER=plex`: the Plex address as backend and gateway reach it, e.g. `http://plex.example.com:32400` (address only: no `?…`, `#…` or `user:password@`), and the token of the Plex account FriendFlix uses (encrypted in the database, write-only; `PLEX_TOKEN_FILE` as a Docker secret). Admin → Settings shows them only on a Plex instance; a value here wins and locks the field |
| `REQUESTS_URL`, `REQUESTS_API_KEY` | – (optional) | Internal URL (bundled: `http://requests:5055`) and API key of the request service; without both, wishes and requests are hidden (since 2.0 only these names; the 1.x names are ignored, see [Upgrade to 2.0](docs/setup.md#16-upgrade-to-20)) |
| `ADMIN_GROUP` | `friendflix-admins` | Authentik group whose members become portal admins |
| `BIND_ADDR` | `127.0.0.1` | Host address the three ports are published on – never a public interface |
| `WEB_PORT`, `BACKEND_PORT`, `GATEWAY_PORT` | `3080`, `3081`, `3082` | Host ports for the reverse proxy |
| `FF_REGISTRY`, `FF_TAG` | `ghcr.io/letsmanu`, `latest` | Image source and tag. **Only without the updater** (`compose.no-updater.yaml`): `FF_TAG` is then the release channel: `latest` = stable releases, `nightly` = every green commit on main, `2` / `2.0` / `2.0.0` (or `sha-<7>`) to pin ([release channels](docs/setup.md#release-channels-without-the-updater)). With the updater leave it unset: the channel is chosen in *Admin → Update*. Portainer stacks: *Update now* sends the chosen channel to Portainer as `FF_TAG` (API: stack variable; webhook: `?FF_TAG=` on the webhook URL) |
| `SESSION_TTL_SECONDS`, `SESSION_IDLE_SECONDS` | `7776000`, `7776000` | Absolute session length and idle timeout (both 90 days) |
| `TZ` | `Europe/Vienna` | Time zone for scheduled jobs (digest, playback check, backups) |
| `AUTHENTIK_URL`, `AUTHENTIK_API_TOKEN`, `AUTHENTIK_ENROLL_FLOW` | empty | Invitations that also create the Authentik account (all three needed); URL and token also give the admin user page the two-factor state and *Send password link* |
| `LOGIN_UI`, `LOGIN_COVER_WALL`, `PASSKEYS_IN_APP` | automatic, `true`, `auto` | FriendFlix's own sign-in screens (`app`) or Authentik's page (`authentik`; unset = `app` as soon as `AUTHENTIK_URL` and `AUTHENTIK_API_TOKEN` are set), the cover wall behind them, and passkeys inside FriendFlix (`off` = only on Authentik's page). The backend reaches Authentik at `AUTHENTIK_URL` under its public name; for passkeys in the app over a route of its own ([docs/authentik.md §10a](docs/authentik.md#10a-in-app-sign-in)) |
| `AUTHENTIK_RECOVERY_FLOW`, `AUTHENTIK_TOTP_SETUP_FLOW` | `default-recovery-flow`, `default-authenticator-totp-setup` | Recovery flow whose e-mail stage sends the password link (Authentik 2024.4 or newer); the second is reserved. See [docs/authentik.md](docs/authentik.md#10-password-recovery-by-e-mail) |
| `NTFY_URL`, `NTFY_BASE_URL`, `DISCORD_WEBHOOK_URL` | empty | Shared ntfy/Discord channel; ntfy server for personal topics |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | empty, empty, `PUBLIC_URL` | Web push; active only when both keys are set |
| `DIGEST_DAY`, `DIGEST_HOUR` | `0` (Sunday), `18` | Weekly digest schedule; `-1` = off; can be changed in the admin area |
| `CAST_ENABLED` | `true` | Chromecast and AirPlay (needs an https `PUBLIC_URL`); `false` with Plan B |
| `CAST_RECEIVER_APP_ID` | – | App ID of FriendFlix's own Cast receiver (`/cast-receiver/`, registered in the Google Cast SDK Developer Console): next-up countdown, "Still there?" and progress on the TV; empty = Google's Default Media Receiver ([docs/cast-receiver.md](docs/cast-receiver.md)) |
| `CAST_AIRPLAY_CONTINUOUS` | `false` | Experimental: an AirPlay cast of an episode can carry up to three episodes as one stream, so it keeps playing while the iPhone is locked (Jellyfin only; also in the admin settings; [docs/cast.md](docs/cast.md)) |
| `POSTPLAY_ENABLED` | `true` | The post-play screen after a film or the last episode ("You're caught up", suggestions); `false` turns it off for everyone. See [docs/discovery.md](docs/discovery.md). Also editable in *Admin → Settings → Recommendations* (applies at once, no restart); a value set in `.env` wins and locks the field there |
| `DOWNLOADS_ENABLED` | `true` | Offline downloads; `false` with Plan B |
| `DOWNLOADS_PATH`, `PREVIEWS_PATH` | named volumes `downloads`, `previews` | Host folder (absolute path, writable by uid 1000) for prepared downloads and preview clips |
| `DOWNLOAD_CACHE_MAX_GB`, `DOWNLOAD_MIN_FREE_GB` | `50`, `2` | Size cap for prepared downloads; minimum free space to keep |
| `DOWNLOAD_PREP_CONCURRENCY`, `DOWNLOAD_PAUSE_STREAMS` | `1`, `2` | Parallel preparations; pause preparation while this many streams run (`0` = never) |
| `DOWNLOAD_FILE_TTL_HOURS`, `DOWNLOAD_OFFLINE_GRACE_DAYS`, `DOWNLOAD_CREATE_PER_HOUR` | `48`, `7`, `20` | Cleanup of unused files, offline grace period, licence rate limit |
| `DIRECT_PLAY_REQUIRES_DOWNLOAD` | `false` | `true`: roles without download permission also lose direct play |
| `PREVIEW_WARM` | `true` | Background job that pre-generates hover/billboard preview clips |
| `HOME_NETWORKS` | private and loopback ranges | Comma-separated address ranges that count as home, e.g. `192.168.0.0/16`: viewers there get no away-from-home bitrate cap |
| `UPLOAD_MBPS` | – | Server upload in Mbit/s; while it is busy, new remote streams start at a lower bitrate ([rule](docs/operations.md)). Empty = off |
| `HEVC_STREAMS` | `2` | Most simultaneous HEVC conversions for viewers away from home (`0` = off, up to `4`). While the server's last timed test stayed below 3× real time, the limit is 1. Never at home, never for HDR or Dolby Vision, and only after a passing test; Jellyfin must allow HEVC encoding ([setup](docs/operations.md#hevc-umwandlung-und-surround-ton), [Health row](docs/monitoring.md#zustand-im-portal-admin--status)). Also editable in *Admin → Settings → Playback* |
| `CONVERSION_SLOTS` | – | Most video conversions at the same time, for films & series, Live TV and downloads together (1–16). Empty = automatic: the recommendation of the server's measurement, 2 until it measured once. Running conversions are never stopped; direct play and copies do not count ([rules](docs/operations.md#umwandlungen-ein-gemeinsames-limit)). Also on *Admin → Operations → Playback check* |
| `CONVERSION_PRIORITY` | `films` | Who goes first when slots are scarce: `films` (films & series), `live` (Live TV) or `equal`. With 2 or more slots one stays free for the preferred kind; downloads wait until nothing else converts |
| `SURROUND_AUDIO` | `true` | Give devices that confirm 5.1 output surround sound in converted streams; `false` = stereo for everyone. Devices with headphones, Bluetooth or a sound mode on always get stereo. Also editable in *Admin → Settings → Playback* |
| `RECO_W_GENRES`, `RECO_W_TAGS`, `RECO_W_STUDIOS`, `RECO_W_PEOPLE`, `RECO_W_TEXT`, `RECO_W_NUMERIC`, `RECO_W_COLLECTION` | `1`, `0.6`, `0.4`, `0.8`, `1`, `0.3`, `1.5` | Weight (0–10, `0` = off) of each feature group of the recommendation item index: genres, tags, studios, people, overview text, numbers (year, runtime, ratings), collection. The recommendation engine v2 reads it (see `RECO_ENGINE`). Expert tuning: `.env` only |
| `RECO_ENGINE` | `v1` | Engine behind "Because you watched": `v1` = the media server's similar titles (as before), `shadow` = also compute engine v2 and record how much the two agree (metrics only, viewers still get v1), `v2` = answer with v2 (taste profile per profile, item index, MMR re-ranking). With `v2` the home rows, the post-play rows (incl. "What people watch after X") and the reason caption come from the new engine; it falls back to v1 on any error. Leave on `v1` until `scripts/reco-eval.mjs` and the shadow metrics look good; see [docs/discovery.md](docs/discovery.md). Also editable in *Admin → Settings → Recommendations* (applies at once, no restart); a value set in `.env` wins and locks the field there (the recommendation card of the admin overview links there) |
| `RECO_HALF_LIFE_DAYS` | `120` | Half-life (days) of the recency decay of taste signals: a thumbs-up counts half as much after this many days. Also editable in *Admin → Settings → Recommendations* (applies at once, no restart); a value set in `.env` wins and locks the field there |
| `RECO_COEFFS` | – | JSON object that overrides scoring coefficients by dotted name, e.g. `{"signal.thumbUp2":4,"rank.lambda":0.8}`; unknown names are ignored. The names are listed in docs/discovery.md. Expert tuning: `.env` only |
| `RECO_EXPLORE` | `0` | Exploration of engine v2: the share (0–0.5) of the slots of a row that are filled with a medium-score title instead of the ranked one, so that offline replay can later weigh other rankings. `0` = off; `0.1` = about 1 in 10. Only counters by row kind (`friendflix_reco_explore_*`) are logged, never titles or users. Also editable in *Admin → Settings → Recommendations* (applies at once, no restart); a value set in `.env` wins and locks the field there |
| `PLAYBACK_CHECK_HOUR` | `4` | Nightly playback check with admin alert; `-1` = off |
| `BACKGROUND_JOBS` | `true` | Download preparation/cleanup, language and picture-quality index, leaving-soon reminders, Jellyfin session polling (keep `true` on the single backend) |
| `API_COMPRESSION` | `true` | gzip/brotli for JSON responses ≥ 1 KB; `false` if the proxy already compresses `/api` |
| `GATEWAY_URL` | `http://gateway:4000` | Internal gateway address for the admin status page (only `/health` is called) |
| `WEB_INTERNAL_URL` | `http://web:3000` | Internal web address; the backend reads the web image's commit from `/_app/version.json` when no updater is installed |
| `HEALTH_DISK_WARN_PCT`, `HEALTH_DISK_CRIT_PCT` | `85`, `95` | Disk usage (percent) at which the status page and the banner turn amber / red (warn must be below crit, else both fall back to the defaults with a startup warning) |
| `HEALTH_DB_WARN_GB` | `10` | Database size (GB) above which the status page warns |
| `DB_CONNECT_TIMEOUT_MS`, `DB_STATEMENT_TIMEOUT_MS`, `DB_IDLE_TX_TIMEOUT_MS` | `5000`, `30000`, `300000` | Database pool limits (ms, `0` = none): how long a request waits for a free connection, after how long Postgres cancels a statement, and after how long it ends a session left idle inside a transaction. A stalled database then fails requests instead of filling the pool. Migrations run without a limit. `.env` only |
| `DB_LONG_STATEMENT_TIMEOUT_MS` | `600000` | Statement limit (ms, `0` = none) of the few long statements of background jobs: EPG import and daily prune, Live TV list import, library hygiene and recommendation index sweeps. Raise it if those report a cancelled statement on slow storage. `.env` only |
| `METRICS_TOKEN` | empty | Bearer token for `/metrics` |
| `PORTAINER_WEBHOOK_URL` or `PORTAINER_URL` + `PORTAINER_API_KEY` + `PORTAINER_STACK_ID` | empty | One-click updates from *Admin → Update*; the stack ID is the number after `id=` in the stack's address in Portainer (`PORTAINER_ENDPOINT_ID`, default `1`, only when the stack names no environment) |
| `UPDATE_REPO`, `GITHUB_TOKEN` | `LetsManu/friendflix`, empty | Version check; the token only raises the GitHub rate limit |
| `UPDATE_CHANNEL`, `UPDATE_VERSION` | `stable`, empty | Set with the *Stable / Nightly / Fixed version* switch under *Admin → Update* (stored in the database, no `.env` needed): what the update check compares with and, with the updater, what it installs. Without the updater (`compose.no-updater.yaml`) it never switches images; `FF_TAG` does |
| `UPDATER_URL`, `UPDATER_COMPOSE_FILES`, `UPDATER_PROJECT_DIR` | `http://updater:7070`, empty (automatic), the current directory | The updater (on by default since 2.0, [setup guide](docs/setup.md#updater)): its internal address (env only); the compose files it recreates the stack with (empty = the files the stack was last started with, so `compose.plex.yaml` and other overrides stay in; set it only to force a list, which must then name every file); the stack directory's absolute path, only when compose runs without `PWD` (e.g. `sudo`) |
| `LIVETV_URL`, `LIVETV_SRT_PORTS`, `LIVETV_SRT_BIND`, `LIVETV_CACHE_MAX_GB`, `LIVETV_PIDS_LIMIT`, `LIVETV_MEM_LIMIT` | `http://livetv:8090`, `9000-9009`, `127.0.0.1`, `6`, `512`, `4g` | The optional Live TV service (compose profile `livetv`, off until you turn it on, [docs/livetv.md](docs/livetv.md)): its internal address (env only, for backend and gateway); the UDP port range published for pushed SRT feeds (`A-B`, 1–100 ports, compose only) and the host address it is published on (default `127.0.0.1` = no push from outside; `0.0.0.0` or the LAN address only when you push feeds, Docker-published ports bypass ufw); the disk limit of its disposable cache in GB; the container's process and memory limits (compose only; raise them for many parallel transcodes) |
| `LIVETV_DVR_MINUTES`, `LIVETV_ENCODER`, `LIVETV_MAX_BITRATE`, `LIVETV_SRT_HOST` | `30`, `auto`, `10000000`, the host of `PUBLIC_URL` | Live TV settings, edited in *Admin → Live TV → Settings*: the rewind buffer in minutes (0–120), the encoder for live conversions (`auto`, `qsv`, `vaapi`, `nvenc`, `software`), the highest bitrate (bit/s) taken from a provider's HLS variants, and the host named in the SRT push hint |
| `COMPOSE_PROFILES`, `RENDER_GID` | –, – | `COMPOSE_PROFILES=livetv` turns Live TV on without the updater (also as a Portainer stack variable); `RENDER_GID` is the host's `render` group for the manual Intel/AMD overlay `compose.livetv-gpu.yaml` (not needed with the switch in *Admin → Live-TV → Einstellungen*) ([docs/livetv.md](docs/livetv.md#gpu)) |
| `AUTO_UPDATE`, `AUTO_UPDATE_TIME` | `off`, `04:00` | Automatic updates through the updater: `nightly-window` runs the update job once a night from this time (server time zone); set in *Admin → Update* |
| `GRAFANA_ADMIN_PASSWORD`, `GRAFANA_PORT`, `PROMETHEUS_RETENTION` | – (required for the monitoring stack), `3083`, `30d` | Optional Prometheus + Grafana (`compose.monitoring.yaml`); no default password |
| `BACKUP_PATH`, `BACKUP_HOUR`, `BACKUP_KEEP_DAYS`, `BACKUP_RUN_ON_START` | `./backups`, `3`, `14`, `false` | Backup sidecar (profile `backup`) |
| `MEDIA_PATH` | `./media` | Media folder for the bundled Jellyfin (profile `bundled`) |

The full list with explanations is in [.env.example](.env.example).

</details>

### Architecture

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
  accTitle: How FriendFlix fits together
  accDescr: Viewers on the browser, phone apps and TV apps reach one reverse proxy over HTTPS. It routes to the FriendFlix web, backend and gateway. The gateway streams from Jellyfin or Plex and, with optional Live TV, from the livetv service, which alone fetches the channel sources. The backend keeps its data in Postgres and Redis, signs in through Authentik, and talks to the request service and the notification channels. Updates go from the backend to the updater, which reaches Docker only through the docker-proxy, or to Portainer.
  V("📺 <b>Viewers</b><br/><small>browser · PWA · Android<br/>Fire TV · Samsung · LG · Windows</small>"):::ext
  P("🛡️ <b>Reverse proxy</b><br/><small>Nginx Proxy Manager · TLS</small>"):::edge
  subgraph FF["FriendFlix"]
    W("🖥️ <b>web</b><br/><small>the app you see</small>"):::app
    G("📡 <b>gateway</b><br/><small>video + image pipe</small>"):::app
    B("⚙️ <b>backend</b><br/><small>login · API · rules</small>"):::app
    LT("📺 <b>livetv</b><br/><small>optional · remux · transcode</small>"):::app
    UP("🔄 <b>updater</b><br/><small>+ docker-proxy</small>"):::app
    DB[("🗄️ <b>Postgres · Redis</b>")]:::store
  end
  S("🎬 <b>Jellyfin or Plex</b><br/><small>media server</small>"):::media
  PV("📡 <b>Channel sources</b><br/><small>M3U · XMLTV · HLS · SRT</small>"):::ext
  RQ("🔔 <b>Request service</b><br/><small>+ ntfy · Discord · web push</small>"):::svc
  AK("🔑 <b>Authentik</b><br/><small>sign-in · invites · passkeys</small>"):::svc
  PT("🚢 <b>Portainer</b><br/><small>optional</small>"):::svc
  V -->|HTTPS| P
  P -->|"/ · pages"| W
  P -->|"/media/*"| G
  P -->|"/api /auth /ws"| B
  P -.->|"auth.example.com"| AK
  G -->|"may play?"| B
  G ==>|"video"| S
  G ==>|"live · /media/l"| LT
  B -->|"what to run"| LT
  LT -.->|fetch| PV
  B -->|"library API"| S
  B -->|"SQL · RESP"| DB
  B -->|"REST · push"| RQ
  B -.->|"OIDC · flows"| AK
  B -->|"signed request"| UP
  B -.->|"API or webhook"| PT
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

> 🟥 FriendFlix · 🟩 media server · 🟦 other service · 🟪 reverse proxy · 🟨 data store · ⬛ viewers / outside · dashed frame = network or boundary · thick green line = video stream · dotted = optional / via public URL

- Only the proxy is public. `web`, `backend` and `gateway` are published on `127.0.0.1` only; Jellyfin and the request service have no ports at all and live on the internal `media` network, Postgres and Redis on the internal `db` network. The optional `livetv` service has its own internal network and publishes only the UDP range for pushed SRT feeds (on `127.0.0.1` unless you set `LIVETV_SRT_BIND`).
- All video data (playlists, segments, direct play, images, subtitles, downloads, Chromecast, live channels) flows through the gateway: no buffering, HTTP range, Jellyfin tokens only server-side, path allowlist, fixed upstream, bitrate cap per role.
- Containers run non-root with a read-only root filesystem, `cap_drop: ALL` and `no-new-privileges`. Strict CSP, CSRF tokens, rate limits, audit log.
- No Docker socket in the app: the backend sends signed requests to the `updater`, and only the `docker-proxy` next to it mounts the socket (read-only, most of the Docker API refused); every image is checked with cosign before anything restarts. A Portainer stack is redeployed through the Portainer API or webhook instead. The one-shot `bootstrap` container writes the generated secrets into volumes before anything else starts.
- The media server sits behind a neutral interface (`MediaServer` in the backend, an `Upstream` adapter in the gateway, chosen with `MEDIA_SERVER`). Jellyfin (`backend/src/jellyfin`, `gateway/src/upstream/jellyfin.ts`) and Plex (`backend/src/plex`, `gateway/src/upstream/plex.ts`) are the two implementations, picked at runtime from the same images; nothing outside their folders imports them except the seam index – containers, networks, the "press play" walk-through and the seam are in [docs/architecture.md](docs/architecture.md), the Plex specifics in [docs/plex.md](docs/plex.md).
- Alternative "Plan B": nginx serves `/media/` itself via `auth_request` – [docs/operations.md](docs/operations.md).

### Operations

- **Backups:** the opt-in `backup` sidecar runs `pg_dump` daily at `BACKUP_HOUR`, verifies each dump with `pg_restore --list`, keeps `BACKUP_KEEP_DAYS` days and turns `unhealthy` if a run fails. Restore steps and a monthly restore test (`scripts/restore-test.sh`) are in [docs/operations.md](docs/operations.md). Back up the `bootstrap` volume (`scripts/backup-bootstrap.sh`, holds `APP_ENC_KEY`) separately from the dumps.
- **Updates:** *Admin → Update* shows the installed version and the newest release with its notes (plus the commits on main) and redeploys the stack through Portainer (API or webhook). Manually: `docker compose -f compose.prod.yaml pull && docker compose -f compose.prod.yaml up -d`. Database migrations run on start.
- **Monitoring:** `/health` (liveness) and `/health/ready` (Redis, Postgres, Jellyfin) on `127.0.0.1:3081`; Prometheus metrics on `:3081/metrics` and `:3082/metrics` (Bearer `METRICS_TOKEN`). Icinga and Prometheus examples and an optional Prometheus + Grafana stack with a provisioned dashboard (`compose.monitoring.yaml`, internal network, no default password): [docs/monitoring.md](docs/monitoring.md).
- **Supply chain:** images are scanned (Trivy), signed with cosign (keyless) and published with SBOM and provenance attestations; verify them before you deploy – [docs/operations.md](docs/operations.md). Builds are reproducible: rebuild any release from source and get the same image digest – [docs/reproducible-builds.md](docs/reproducible-builds.md) (the optional `livetv` image is exempt, [why](docs/livetv.md#image-and-reproducible-builds-exemption), and so is the trial `mediaserver` image, [why](docs/reproducible-builds.md#exemption-mediaserver)).
- **Performance:** every API response carries a `Server-Timing` header (`jf` = Jellyfin, `db` = Postgres, `kv` = Redis, `app` = total), the gateway adds `authz` and `upstream`; see them in the browser DevTools under *Network → Timing*. Requests ≥ 500 ms are logged as `slow request`. Browser errors are reported to the backend log and counted in `friendflix_client_errors_total`.

### Versions & releases

FriendFlix uses [SemVer](https://semver.org) (`version.json`, shown in the desktop footer and under *Admin → Update*). Every major version gets a codename: the next cinema snack from A to Z (1 = Arancini, 2 = Brezel, …; list in `codenames.json`). Releases are cut with the manual **Release** workflow (patch / minor / major): it bumps the version (`none` for the very first release publishes 1.0.0 as it is), moves the *Unreleased* part of [CHANGELOG.md](CHANGELOG.md) under the new version, tags `vX.Y.Z` and creates the GitHub Release. The workflow pushes with the optional `RELEASE_TOKEN` secret (a fine-grained token that is the only bypass actor of the main/tag rulesets; without it, main must accept direct pushes from GitHub Actions). Images are then published as `X.Y.Z`, `X.Y`, `X` and, for the highest version only, `latest` (every green commit on main is published as `nightly`, never as `latest`); set `FF_TAG=1` to stay on major version 1 and still get its minor and patch releases. Details: [docs/operations.md](docs/operations.md#release-erstellen).

### Development

Node.js ≥ 22, npm workspaces `backend`, `gateway`, `web`, `updater`, `livetv`.

```bash
npm ci
npm run lint && npm run typecheck && npm test   # backend tests need Postgres: TEST_DATABASE_URL=postgres://postgres@localhost:5433/ff_test
npm run dev -w backend                          # API on :3000
npm run dev -w web                              # UI on :5173 (proxies to backend/gateway)
npm run e2e                                     # Playwright: builds the web app and runs it against a fully mocked API
npm run spdx:check                              # licence headers, as in CI
```

- `E2E_SKIP_BUILD=1` reuses an existing build; `PW_CHROMIUM=/path/to/chrome` uses a locally installed Chromium.
- `./scripts/setup-hooks.sh` installs the gitleaks pre-commit hook.
- Development against an http Authentik: `OIDC_ALLOW_INSECURE=true` (never in production).
- CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)): lint, licence headers, typecheck, tests with coverage, `npm audit`, e2e, OWASP ZAP baseline scan (DAST, rules in `.zap/rules.tsv`), gitleaks, Trivy (results also in code scanning) and a from-scratch rebuild that must give the same image digests; images are published by [publish.yml](.github/workflows/publish.yml) only after everything is green, with SBOM + provenance attestations and a keyless cosign signature – verification and recommended branch protection: [docs/operations.md](docs/operations.md).
- Supply-chain checks: OpenSSF Scorecard ([scorecard.yml](.github/workflows/scorecard.yml)), weekly and on every push to `main`. [![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/LetsManu/friendflix/badge)](https://scorecard.dev/viewer/?uri=github.com/LetsManu/friendflix)
- Translations: German is the source, all other languages live next to it – how to fix or add a language: [docs/i18n.md](docs/i18n.md).

### Documentation

| Topic | File |
|---|---|
| Installation step by step | [docs/setup.md](docs/setup.md) |
| Architecture: containers and networks, press play, media server seam | [docs/architecture.md](docs/architecture.md) |
| Authentik: installation, provider, flows, invitations | [docs/authentik.md](docs/authentik.md) |
| Jellyfin, request service, ntfy/Discord, web push | [docs/integrations.md](docs/integrations.md) |
| Plex Media Server instead of Jellyfin, migration from friendflix-plex | [docs/plex.md](docs/plex.md) |
| Backups, restore, firewall, updates, image verification, branch protection, Plan B | [docs/operations.md](docs/operations.md) |
| Monitoring, metrics, Grafana dashboard, Server-Timing, browser errors | [docs/monitoring.md](docs/monitoring.md) |
| Offline downloads (platforms, storage, limits) | [docs/downloads.md](docs/downloads.md) |
| TV mode and phone remote | [docs/tv-mode.md](docs/tv-mode.md) |
| Chromecast and AirPlay | [docs/cast.md](docs/cast.md) |
| FriendFlix's own Cast receiver: registration, HEVC and surround, checklist for a real TV | [docs/cast-receiver.md](docs/cast-receiver.md) |
| Live TV: turning it on, GPU, ports, sources and guides, rights, SRT feeds, troubleshooting | [docs/livetv.md](docs/livetv.md) |
| Media server managed by FriendFlix (Ferrofin or official Jellyfin, set up from Admin), own image (Ferrofin-based, trial): GPU probe, trial next to Jellyfin, way back | [docs/mediaserver.md](docs/mediaserver.md) |
| Android app: install, settings, offline, notifications, signing and Google Play | [docs/android.md](docs/android.md) |
| Windows app: install, player keys, updates, troubleshooting, update signing | [docs/windows.md](docs/windows.md) |
| Samsung TV app: developer mode, certificate, install script, probe | [docs/tizen.md](docs/tizen.md) |
| LG TV app: Developer Mode, install script, remote keys, test app | [docs/webos.md](docs/webos.md) |
| LG Content Store submission checklist (later phase) | [docs/webos-store.md](docs/webos-store.md) |
| Fire TV app: install, remote keys, probe, Amazon Appstore steps | [docs/firetv.md](docs/firetv.md) |
| Search and discovery API, labels, leaving soon, quality, kids rules | [docs/discovery.md](docs/discovery.md) |
| Themed lists, calm mode, sound in the player, phone shortcuts and badge | [docs/personal.md](docs/personal.md) |
| UI kit, glass look and admin shell | [docs/ui-kit.md](docs/ui-kit.md) |
| Branding: name, byline, logo and symbol, colours, where it shows, image rules | [docs/branding.md](docs/branding.md) |
| E-Mail: SMTP settings, providers, your own mail server, which mails people get, unsubscribing, outbox and error codes | [docs/mail.md](docs/mail.md) |
| Home Assistant: MQTT broker, entities and topics, per-device switch, kids profiles, example automation | [docs/homeassistant.md](docs/homeassistant.md), [docs/de/homeassistant.md](docs/de/homeassistant.md) |
| Languages and translations | [docs/i18n.md](docs/i18n.md) |
| Security model, trust boundaries, updater and livetv hardening | [docs/security.md](docs/security.md) |
| Reproducible builds: rebuild an image and compare its digest | [docs/reproducible-builds.md](docs/reproducible-builds.md) |
| Android app: privacy policy and account deletion | [docs/privacy.md](docs/privacy.md), [docs/account-deletion.md](docs/account-deletion.md) |
| Changes | [CHANGELOG.md](CHANGELOG.md) |

### Known limitations

- One backend replica: watch-party rooms, rate limits and remote-control rooms live in memory.
- Image-based subtitles (PGS) are not offered; text subtitles are delivered as WebVTT.
- Skip intro needs Jellyfin ≥ 10.10 with media segments (e.g. from the Intro Skipper plugin).
- Jellyfin, request service and Authentik APIs differ between versions – after upgrades see [docs/operations.md](docs/operations.md) and [docs/integrations.md](docs/integrations.md).
- Optional: a request service for wishes (bundled as the `requests` container; upstream project: see its `image:` line in [compose.prod.yaml](compose.prod.yaml)) – see [docs/integrations.md](docs/integrations.md). With Jellyfin, profiles are hidden Jellyfin users: turn off the automatic Jellyfin user import in the request service so they do not show up. A media server without Jellyfin accounts gets one local request-service user per FriendFlix account instead.
- Jellyfin and Plex are implemented (Plex: feature parity table in [docs/plex.md](docs/plex.md)). Cast & info, scenes and the picture-quality chips need the media server to report credits, chapters and stream details; where it cannot, the UI hides the feature (`capabilities` in `/api/me`).
- "Leaving soon" is an announcement set by an admin; FriendFlix never deletes media. The "Season finale" label is a heuristic (last episode of the newest season is new, the series is no longer continuing). The picture-quality filter reads a background index (`BACKGROUND_JOBS=true`) that fills a little after the first start.
- Clear voices and Night mode use the browser's audio processing: not available on every device and not while casting. PWA home-screen widgets exist only on Windows 11; shortcuts and the icon badge (not on every iOS version) are what the phone gets instead.
- The conversion limit is measured on Jellyfin only: with Plex it stays at 2 (or your value), and Plex sessions are counted but never refused.
- The reverse proxy must reach the backend from a loopback or private address: forwarding headers are believed only from such a peer, so a proxy on a public address, over Tailscale or over public IPv6 is not supported.
- With Intel QSV/VAAPI, switch off "VPP Tone mapping" in Jellyfin if the driver has no HDR support; otherwise 4K HDR titles fail.
- Kids profiles are a parental guard, not a lock against someone who knows the account login. The owner PIN is reset with "Forgot PIN?" (`/auth/login?resetPin=1`): it needs a fresh sign-in at Authentik (checked via the token's `auth_time`) and is refused on any device that is tied to a kids profile – the owner resets it from their own device. Keep the Authentik login (and its second factor) away from the kids. If no PIN is set at all, leaving a kids profile is allowed and the owner sees a hint to set one.

### Contributing

Contributions are welcome – see [CONTRIBUTING.md](CONTRIBUTING.md) for the requirements (code standard, tests, all 7 languages) and [SECURITY.md](SECURITY.md) for reporting vulnerabilities. Please follow the [Code of Conduct](CODE_OF_CONDUCT.md); plans for the next months are in the [ROADMAP](ROADMAP.md), how decisions are made in [GOVERNANCE.md](GOVERNANCE.md); how the security design works is described in [docs/security.md](docs/security.md).

Copyright © 2026 Manuel Weißböck.

FriendFlix is free software: you can redistribute it and/or modify it under the terms of the **GNU Affero General Public License v3.0 or later** (AGPL-3.0-or-later) – see [LICENSE](LICENSE). If you run a modified version as a service for other people, you must offer them its source code. FriendFlix comes with no warranty.

### Trademarks

Disney+, Prime Video, Crunchyroll, Plex, Jellyfin, TMDB, OMDb, IMDb, Rotten Tomatoes, Metacritic, TVDB, Trakt and other names are trademarks of their respective owners. FriendFlix is an independent open-source project and is not affiliated with, sponsored or endorsed by any of them. This product uses the TMDB API but is not endorsed or certified by TMDB.

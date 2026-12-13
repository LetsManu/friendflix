// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { z } from 'zod';
import { MEDIA_FIELDS, MEDIA_SERVERS } from './media/index.js';
import { isValidCidr } from './netaddr.js';

/**
 * Setting names removed in 2.0, with the name to use instead. They are no longer read; when one is still set (compose passes only the
 * word "set" for them, never the value) the backend warns at startup and the admin banner names the replacement (health.ts).
 */
export const REMOVED_ENV: Readonly<Record<string, string>> = {
  SEERR_URL: 'REQUESTS_URL',
  SEERR_API_KEY: 'REQUESTS_API_KEY',
  SEERR_URL_FILE: 'REQUESTS_URL_FILE',
  SEERR_API_KEY_FILE: 'REQUESTS_API_KEY_FILE',
};

/** Removed setting names that are still set, as "OLD is no longer read since 2.0, use NEW" messages (names only, never values). */
export function removedEnvNames(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(REMOVED_ENV).filter(([old]) => env[old]).map(([old, now]) => `${old} is no longer read since 2.0, use ${now}`);
}

/** Reads VAR, or the file referenced by VAR_FILE (Docker secrets). */
function withFileSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  // Only known settings: unrelated *_FILE variables of the host environment must never be read.
  for (const key of Object.keys(configSchema.shape)) {
    const path = env[`${key}_FILE`];
    if (path) out[key] = readFileSync(path, 'utf8').trim();
  }
  return out;
}

let warnedPublicUrlPath = false;

/**
 * Env layer only: an existing install whose PUBLIC_URL carries a path, query, fragment or credentials keeps starting with its origin
 * (FriendFlix only runs at the root), with one warning that never echoes the raw value. Saved values (DB, wizard) stay strict
 * (publicUrlSchema rejects them with origin_only). The settings resolver's env layer uses the same step.
 */
export function withOriginPublicUrl(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const raw = env.PUBLIC_URL;
  if (!raw) return env;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return env; // the schema reports it
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return env;
  if (u.pathname === '/' && !u.search && !u.hash && !u.username && !u.password) return env;
  if (!warnedPublicUrlPath) {
    warnedPublicUrlPath = true;
    console.warn(`PUBLIC_URL has a path, query or credentials; using its origin ${u.origin} (FriendFlix only runs at the root)`);
  }
  return { ...env, PUBLIC_URL: u.origin };
}

const opt = z.string().optional().transform((v) => (v ? v : undefined));
/** compose passes '' for an unset variable */
const emptyAsUnset = (v: unknown) => (v === '' ? undefined : v);
/**
 * Settings that must be set once setup is complete (registry `runRequired`) but may be missing before: validated when set,
 * '' when unset (the type stays string). Routes that need them only run once setup is complete.
 */
const setupRequired = (s: z.ZodType<string, string>) => z.preprocess(emptyAsUnset, s.optional()).transform((v) => v ?? '');
/** a setting first registered for a later block (phase 3 of Block 23): optional, with its default */
const later = (fallback: string) => z.preprocess(emptyAsUnset, z.string().default(fallback));

/** The public app URL is an origin: a trailing slash is dropped; a path, query or fragment is rejected (redirect URIs are built from it). */
export const publicUrlSchema = z.string().transform((v, ctx) => {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'invalid URL', params: { code: 'invalid_url' } });
    return z.NEVER;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    ctx.addIssue({ code: 'custom', message: 'expected an http(s) URL', params: { code: 'invalid_url' } });
    return z.NEVER;
  }
  if (u.pathname !== '/' || u.search || u.hash || u.username || u.password) {
    ctx.addIssue({ code: 'custom', message: 'expected an origin without path, e.g. https://tv.example.com', params: { code: 'origin_only' } });
    return z.NEVER;
  }
  return u.origin;
});

/** one DNS label: letters, digits and inner hyphens, at most 63 characters */
const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOST_NAME_RE = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})*$`);
/**
 * A bare host for display (the SRT push hint): a host name (one trailing dot allowed; the last label is never all digits, so `1` or
 * `999.1.1.1` is no name) or a valid IPv4 literal, lower-cased; an IPv6 literal with or without brackets is kept bracketed, as
 * `URL.hostname` gives it, never with a zone id (`%eth0`). No scheme, port, userinfo or path (`invalid_host`).
 */
const hostSchema = z.string().trim().toLowerCase().transform((v, ctx) => {
  const bare = v.startsWith('[') && v.endsWith(']') ? v.slice(1, -1) : v;
  if (!bare.includes('%') && isIP(bare) === 6) return `[${bare}]`;
  if (bare === v && isIP(v) === 4) return v;
  const name = v.endsWith('.') ? v.slice(0, -1) : v;
  if (bare === v && name.length <= 253 && HOST_NAME_RE.test(name) && !/^[0-9]+$/.test(name.slice(name.lastIndexOf('.') + 1))) return v;
  ctx.addIssue({ code: 'custom', message: 'expected a host name or IP address without scheme or port', params: { code: 'invalid_host' } });
  return z.NEVER;
});

/** an optional host: blank (also only spaces) is unset */
const optionalHost = () => z.preprocess((v) => (typeof v === 'string' && !v.trim() ? undefined : v), hostSchema.optional());

/** an e-mail address (zod's check: no display name, no whitespace), trimmed; anything else is `invalid_email` */
const mailAddressSchema = z.string().trim().transform((v, ctx) => {
  if (z.email().safeParse(v).success) return v;
  ctx.addIssue({ code: 'custom', message: 'expected an e-mail address, e.g. kino@example.com', params: { code: 'invalid_email' } });
  return z.NEVER;
});

/** a RECO_W_* weight: 0 to 10, compose passes '' for an unset variable */
const recoWeight = (dflt: number) => z.preprocess(emptyAsUnset, z.coerce.number().min(0).max(10).default(dflt));

/**
 * Every key FriendFlix reads from its environment. This literal object is the type source of Config; settings/registry.ts classifies
 * each key (setting / env-only / bootstrap / build) and uses the field schemas below for settings as well.
 */
export const configSchema = z.object({
  PORT: z.coerce.number().int().default(3000),
  PUBLIC_URL: setupRequired(publicUrlSchema),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  /** absolute session lifetime (90 days: stay signed in like a streaming service; until 2.1 it was 8 h, migration 42) */
  SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(90 * 86400),
  /** sessions without any authenticated request for this long expire (sliding; 90 days, until 2.1 it was 2 h) */
  SESSION_IDLE_SECONDS: z.coerce.number().int().positive().default(90 * 86400),
  /** base64 of 32 random bytes: encrypts Jellyfin passwords/tokens at rest. */
  APP_ENC_KEY: z.string().min(43),
  /** Shared secret between backend and gateway (never reaches browsers). */
  INTERNAL_SECRET: z.string().min(16),
  /** Shared secret for Jellyfin/request service webhooks. */
  WEBHOOK_SECRET: setupRequired(z.string().min(16)),
  ADMIN_GROUP: z.string().default('friendflix-admins'),
  OIDC_ISSUER: setupRequired(z.string().url()),
  OIDC_CLIENT_ID: setupRequired(z.string()),
  OIDC_CLIENT_SECRET: setupRequired(z.string()),
  /** which media server implementation backs this instance (one per instance), see docs/architecture.md "Media server seam" */
  MEDIA_SERVER: z.enum(MEDIA_SERVERS).default('jellyfin'),
  /** the media server kinds' own fields (Jellyfin: JELLYFIN_URL, JELLYFIN_ADMIN_API_KEY), owned by media/index.ts; see mediaSettings() */
  ...MEDIA_FIELDS,
  /** the request service, optional: without URL and key ctx.seerr is null and the request UI is hidden (the 1.x names are no longer read, see REMOVED_ENV) */
  REQUESTS_URL: setupRequired(z.string().url()),
  REQUESTS_API_KEY: setupRequired(z.string()),
  NTFY_URL: opt, // e.g. https://ntfy.example.com/friendflix
  DISCORD_WEBHOOK_URL: opt,
  /** personal push (ntfy topics per user): base URL of the ntfy server; default = origin of NTFY_URL */
  NTFY_BASE_URL: opt,
  /** weekly digest: day of week (0 = Sunday, Date.getDay) and local server hour 0-23, -1 = off. Admins can override both in the UI. */
  DIGEST_DAY: z.coerce.number().int().min(0).max(6).default(0),
  DIGEST_HOUR: z.coerce.number().int().min(-1).max(23).default(18),
  /** Web Push (VAPID): enabled only when both keys are set. Generate with scripts/gen-vapid.mjs */
  VAPID_PUBLIC_KEY: opt,
  VAPID_PRIVATE_KEY: opt,
  /** mailto: or https: contact for push services, default PUBLIC_URL */
  VAPID_SUBJECT: opt,
  /**
   * E-mail through the owner's SMTP server (mail/transport.ts): configured once host and sender are set (a relay may need no login).
   * starttls requires the upgrade, tls is implicit TLS (port 465), none is a relay inside the home network and refuses user/password.
   */
  MAIL_SMTP_HOST: optionalHost(),
  MAIL_SMTP_PORT: z.preprocess(emptyAsUnset, z.coerce.number().int().min(1).max(65535).default(587)),
  MAIL_SMTP_TLS: z.preprocess(emptyAsUnset, z.enum(['starttls', 'tls', 'none']).default('starttls')),
  MAIL_SMTP_USER: opt,
  MAIL_SMTP_PASSWORD: opt,
  /** the sender address; the display name comes from Branding */
  MAIL_FROM: z.preprocess(emptyAsUnset, mailAddressSchema.optional()),
  /**
   * Home Assistant over MQTT (homeassistant/): read-only playback and server facts with auto-discovery. Configured once enabled and a
   * broker host is set. The port defaults to 1883 (8883 with TLS); HA_KIDS lets kids-profile playback show up.
   */
  HA_ENABLED: z.enum(['true', 'false']).default('false'),
  HA_MQTT_HOST: optionalHost(),
  HA_MQTT_PORT: z.preprocess(emptyAsUnset, z.coerce.number().int().min(1).max(65535).optional()),
  HA_MQTT_TLS: z.enum(['true', 'false']).default('false'),
  HA_MQTT_USER: opt,
  HA_MQTT_PASSWORD: opt,
  HA_DISCOVERY_PREFIX: z.preprocess(emptyAsUnset, z.string().regex(/^[a-z0-9_-]{1,64}$/).default('homeassistant')),
  HA_KIDS: z.enum(['true', 'false']).default('false'),
  /** Chromecast sender support (needs a PUBLIC_URL with a valid https certificate) */
  CAST_ENABLED: z.enum(['true', 'false']).default('true'),
  /**
   * Google Cast application ID of FriendFlix's own Web Receiver (served at /cast-receiver/, registered by the admin in the Google Cast
   * SDK Developer Console). Empty = the Default Media Receiver (no TV-side next-up card, still-watching or progress reports).
   */
  CAST_RECEIVER_APP_ID: z.string().trim().toUpperCase().regex(/^([0-9A-F]{8})?$/).default(''),
  /** continuous AirPlay (one joined stream for up to three episodes): experimental, an admin turns it on after testing with their TV; Jellyfin only */
  CAST_AIRPLAY_CONTINUOUS: z.enum(['true', 'false']).default('false'),
  METRICS_TOKEN: opt,
  /** optional external data sources for the detail page (an admin can also save the keys in the UI; a key from env/file wins) */
  TMDB_API_KEY: opt,
  OMDB_API_KEY: opt,
  AUTHENTIK_URL: opt,
  AUTHENTIK_API_TOKEN: opt,
  AUTHENTIK_ENROLL_FLOW: opt,
  /** slug of the recovery flow whose first e-mail stage sends the admin's "password reset" mail (default default-recovery-flow) */
  AUTHENTIK_RECOVERY_FLOW: opt,
  /** slug of the TOTP setup flow (default default-authenticator-totp-setup); reserved for a "send 2FA setup" link */
  AUTHENTIK_TOTP_SETUP_FLOW: opt,
  /** JSON overriding role templates, see roles.ts */
  ROLE_TEMPLATES: opt,
  /** DEV ONLY: allow an http:// OIDC issuer (openid-client requires https otherwise). */
  OIDC_ALLOW_INSECURE: z.enum(['true', 'false']).default('false'),
  /** where the cached hover/billboard preview clips (<itemId>.mp4) are stored */
  PREVIEW_DIR: z.string().default('/data/previews'),
  /** background warmer: pre-generates one missing clip per minute while idle */
  PREVIEW_WARM: z.enum(['true', 'false']).default('true'),
  /** baked into the images at build time (Dockerfile ARG), 'dev' when built locally */
  GIT_SHA: z.string().default('dev').transform((v) => v || 'dev'),
  /**
   * the commit of this image's own sources (Dockerfile ENV, 40 hex; 'dev' locally). Images from before it only carry GIT_SHA:
   * read it through imageCommit() (version.ts), never directly.
   */
  FF_IMAGE_COMMIT: opt,
  /** where the web app answers on the internal network */
  WEB_INTERNAL_URL: z.string().default('http://web:3000'),
  BUILD_TIME: opt,
  /** release version + codename from version.json, baked into the images at build time; unset = read version.json */
  APP_VERSION: opt,
  APP_CODENAME: opt,
  /** GitHub repo checked for newer versions (Admin -> Update) */
  UPDATE_REPO: z.string().regex(/^[\w.-]+\/[\w.-]+$/).default('LetsManu/friendflix'),
  /**
   * update channel (Admin -> Update): stable (releases), nightly (main) or pinned (UPDATE_VERSION). Without the updater it only
   * chooses the comparison and the suggested FF_TAG line; with the updater it is the tag the updater installs.
   */
  UPDATE_CHANNEL: z.preprocess(emptyAsUnset, z.enum(['stable', 'nightly', 'pinned']).default('stable')),
  /** the fixed version of the `pinned` channel (X.Y.Z) */
  UPDATE_VERSION: z.preprocess(emptyAsUnset, z.string().regex(/^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$/).optional()),
  /** the updater service (compose.prod.yaml; off with compose.no-updater.yaml): internal http URL; unset or unreachable = Admin -> Update shows the manual steps */
  UPDATER_URL: z.preprocess(emptyAsUnset, z.string().regex(/^http:\/\/[a-z0-9][a-z0-9.-]{0,62}(:[0-9]{2,5})?$/).optional()),
  /** the optional livetv service (compose profile `livetv`, spec §3.1): internal http URL on the `livetv` network; unreachable = Live TV not installed */
  LIVETV_URL: z.preprocess(emptyAsUnset, z.string().regex(/^http:\/\/[a-z0-9][a-z0-9.-]{0,62}(:[0-9]{2,5})?$/).default('http://livetv:8090')),
  /** Admin -> Live-TV: the optional entry is hidden ("Nicht mehr anzeigen", spec §4.5) */
  LIVETV_OFFER_HIDDEN: z.preprocess(emptyAsUnset, z.enum(['true', 'false']).default('false')),
  /** the admin turned Live TV on (stored by the enable/disable routes, never shown as a setting): the first detection after it starts the benchmark */
  LIVETV_WANTED: z.preprocess(emptyAsUnset, z.enum(['true', 'false']).default('false')),
  /** Live TV conversions (spec §5.4): auto = Jellyfin's hardware when livetv can use it, else VA-API, NVENC, software; read per stream start */
  LIVETV_ENCODER: z.preprocess(emptyAsUnset, z.enum(['auto', 'qsv', 'vaapi', 'nvenc', 'software']).default('auto')),
  /** the host shown in the SRT push setup hint (spec §3.5); unset = the host of PUBLIC_URL, derived when read (livetv/channels.ts srtHost) */
  LIVETV_SRT_HOST: optionalHost(),
  /** the rewind buffer of a live channel in minutes (spec §3.3, ruling 47: 0-120); read per stream start and per watch answer */
  LIVETV_DVR_MINUTES: z.preprocess(emptyAsUnset, z.coerce.number().int().min(0).max(120).default(30)),
  /** the highest bitrate livetv picks from a provider's HLS variants (spec §3.3), bit/s; read per stream start */
  LIVETV_MAX_BITRATE: z.preprocess(emptyAsUnset, z.coerce.number().int().min(1_000_000).max(40_000_000).default(10_000_000)),
  /** recordings (spec §6.4, §15.3): ff = the FriendFlix folder (`/recordings`), library = the Jellyfin library folder, both = ff plus *Behalten → in Bibliothek* */
  LIVETV_RECORD_STORAGE: z.preprocess(emptyAsUnset, z.enum(['ff', 'library', 'both']).default('ff')),
  /** the Jellyfin library the library modes export into (its id); unset = none chosen yet */
  LIVETV_RECORD_LIBRARY_ID: z.preprocess(emptyAsUnset, z.string().trim().regex(/^[A-Za-z0-9-]{1,64}$/).optional()),
  /** the recordings folder as Jellyfin sees it (spec §15.3) */
  LIVETV_RECORD_LIBRARY_JF_PATH: z.preprocess(emptyAsUnset, z.string().trim().regex(/^\/[^\u0000-\u001f]{0,250}$/).default('/media/Aufnahmen')),
  /** the recordings limit in GB (spec §15.5): over 90 % the oldest unprotected recordings are scheduled for deletion */
  LIVETV_RECORD_LIMIT_GB: z.preprocess(emptyAsUnset, z.coerce.number().min(1).max(100_000).default(200)),
  /** days after a recording was watched until it is deleted (0 = never; *Behalten* protects) */
  LIVETV_RECORD_RETENTION_DAYS: z.preprocess(emptyAsUnset, z.coerce.number().int().min(0).max(365).default(30)),
  /** the default padding of a recording in minutes (editable per recording and rule) */
  LIVETV_RECORD_PAD_BEFORE_MIN: z.preprocess(emptyAsUnset, z.coerce.number().int().min(0).max(30).default(2)),
  LIVETV_RECORD_PAD_AFTER_MIN: z.preprocess(emptyAsUnset, z.coerce.number().int().min(0).max(120).default(5)),
  /** how many channels may be recorded at once (spec §15.4: the conflict warning) */
  LIVETV_RECORD_MAX_PARALLEL: z.preprocess(emptyAsUnset, z.coerce.number().int().min(1).max(8).default(4)),
  /** automatic updates through the updater: off (default) or once a night at AUTO_UPDATE_TIME (server time zone TZ) */
  AUTO_UPDATE: z.preprocess(emptyAsUnset, z.enum(['off', 'nightly-window']).default('off')),
  AUTO_UPDATE_TIME: z.preprocess(emptyAsUnset, z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/).default('04:00')),
  GITHUB_TOKEN: opt,
  /** one-click update: Portainer stack webhook, or API (URL + key + stack id) */
  PORTAINER_WEBHOOK_URL: opt,
  PORTAINER_URL: opt,
  PORTAINER_API_KEY: opt,
  PORTAINER_STACK_ID: opt,
  PORTAINER_ENDPOINT_ID: z.coerce.number().int().default(1),
  /** nightly playback check: local server hour 0-23, -1 = off */
  PLAYBACK_CHECK_HOUR: z.coerce.number().int().min(-1).max(23).default(4),
  /** offline downloads ("Herunterladen"); false = off (Plan B) */
  DOWNLOADS_ENABLED: z.enum(['true', 'false']).default('true'),
  // 'true': roles without download permission also lose Direct Play (the original file could be saved); costs transcoding
  DIRECT_PLAY_REQUIRES_DOWNLOAD: z.enum(['true', 'false']).default('false'),
  DOWNLOAD_DIR: z.string().default('/data/downloads'),
  DOWNLOAD_CACHE_MAX_GB: z.coerce.number().positive().default(50),
  /** a preparation only starts while the download volume keeps at least this much free (GB) */
  DOWNLOAD_MIN_FREE_GB: z.coerce.number().min(0).default(2),
  DOWNLOAD_PREP_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(1),
  /** preparation pauses between segments while at least this many live streams run (0 = never pause) */
  DOWNLOAD_PAUSE_STREAMS: z.coerce.number().int().min(0).default(2),
  DOWNLOAD_FILE_TTL_HOURS: z.coerce.number().positive().default(48),
  DOWNLOAD_OFFLINE_GRACE_DAYS: z.coerce.number().positive().default(7),
  /** POST /api/downloads: license creations per hour and session (rate limit) */
  DOWNLOAD_CREATE_PER_HOUR: z.coerce.number().int().positive().default(20),
  /** the server's upload in Mbit/s: new remote streams start lower while it is busy (uploadcap.ts); unset = off */
  UPLOAD_MBPS: z.preprocess(emptyAsUnset, z.coerce.number().min(1).max(100_000).optional()),
  /** HEVC conversions at once (0 = off; remote viewers only, once the server's HEVC conversion is proven; hevcenc.ts); HEVC remux and direct play do not depend on it */
  HEVC_STREAMS: z.coerce.number().int().min(0).max(4).default(2),
  /** video conversions at once for the whole server: films, live TV, downloads, re-encodes (convbudget.ts); unset = automatic (the measured recommendation, else 2) */
  CONVERSION_SLOTS: z.preprocess(emptyAsUnset, z.coerce.number().int().min(1).max(16).optional()),
  /** which of films and live TV keeps one slot free from the other once there are 2 or more (convbudget.ts holdback) */
  CONVERSION_PRIORITY: z.enum(['films', 'live', 'equal']).default('films'),
  /** surround sound (5.1) for devices that state a 5.1 output; false = stereo for everyone */
  SURROUND_AUDIO: z.enum(['true', 'false']).default('true'),
  /** comma-separated CIDRs counted as the home network (no remote bitrate cap); unknown/ambiguous addresses count as remote */
  HOME_NETWORKS: z.string().default('10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,127.0.0.0/8,::1/128,fc00::/7,fe80::/10').transform((v, ctx) => {
    const list = v.split(',').map((c) => c.trim()).filter(Boolean);
    const bad = list.filter((c) => !isValidCidr(c));
    if (bad.length) ctx.addIssue({ code: 'custom', params: { code: 'invalid_cidr' }, message: `HOME_NETWORKS: invalid CIDR ${bad.map((b) => `'${b}'`).join(', ')} (expected e.g. 192.168.0.0/16 or fd00::/8)` });
    return list;
  }),
  /** recommendation index (docs/discovery.md): weight of each feature group when item vectors are combined; 0 switches a group off */
  RECO_W_GENRES: recoWeight(1),
  RECO_W_TAGS: recoWeight(0.6),
  RECO_W_STUDIOS: recoWeight(0.4),
  RECO_W_PEOPLE: recoWeight(0.8),
  RECO_W_TEXT: recoWeight(1),
  RECO_W_NUMERIC: recoWeight(0.3),
  RECO_W_COLLECTION: recoWeight(1.5),
  /** R2: which recommendation engine answers "because you watched": v1 (Jellyfin similar), v2 (own taste model), shadow (v2 computed beside v1, v1 returned) */
  RECO_ENGINE: z.preprocess(emptyAsUnset, z.enum(['v1', 'v2', 'shadow']).default('v1')),
  /** R2: half-life (days) of the recency decay of a taste signal */
  RECO_HALF_LIFE_DAYS: z.preprocess(emptyAsUnset, z.coerce.number().min(1).max(3650).default(120)),
  /** R3b: exploration share of the slots in a row (0 = off, the default; 0.1 = about 1 in 10 titles drawn from medium-score candidates, logged as aggregate counters) */
  RECO_EXPLORE: z.preprocess(emptyAsUnset, z.coerce.number().min(0).max(0.5).default(0)),
  /** R2: JSON object with coefficient overrides by dotted name (reco/weights.ts lists them), e.g. {"signal.thumbUp":2,"surface.because.seed":0.5}; empty = defaults */
  RECO_COEFFS: z.preprocess(emptyAsUnset, z.string().max(4000).optional().superRefine((v, ctx) => {
    if (v === undefined) return;
    try {
      const o = JSON.parse(v) as unknown;
      if (o && typeof o === 'object' && !Array.isArray(o)) return;
    } catch {
      // falls through to the issue below
    }
    ctx.addIssue({ code: 'custom', message: 'expected a JSON object', params: { code: 'invalid_json' } });
  })),
  BACKGROUND_JOBS: z.enum(['true', 'false']).default('true'),
  /**
   * Database pool limits (db.ts poolOptions), env only: they apply before the settings store can be read. A request waits at most
   * DB_CONNECT_TIMEOUT_MS for a free connection; Postgres cancels a statement after DB_STATEMENT_TIMEOUT_MS and ends a session left idle
   * inside a transaction after DB_IDLE_TX_TIMEOUT_MS, so a stalled database cannot strand the pool. The few library-wide statements of
   * background jobs (EPG swap and prune, Live TV list import, hygiene and recommendation sweeps) get DB_LONG_STATEMENT_TIMEOUT_MS
   * instead (db.ts longQuery / inTransaction); migrations run without a limit. 0 = no limit.
   */
  DB_CONNECT_TIMEOUT_MS: z.preprocess(emptyAsUnset, z.coerce.number().int().min(0).max(600_000).default(5_000)),
  DB_STATEMENT_TIMEOUT_MS: z.preprocess(emptyAsUnset, z.coerce.number().int().min(0).max(86_400_000).default(30_000)),
  DB_IDLE_TX_TIMEOUT_MS: z.preprocess(emptyAsUnset, z.coerce.number().int().min(0).max(86_400_000).default(300_000)),
  DB_LONG_STATEMENT_TIMEOUT_MS: z.preprocess(emptyAsUnset, z.coerce.number().int().min(0).max(86_400_000).default(600_000)),
  /** gzip/brotli for JSON API responses >= 1 KB (off when a reverse proxy already compresses) */
  API_COMPRESSION: z.enum(['true', 'false']).default('true'),
  /** Block 22 admin health: the gateway's internal address (only GET /health is called, no token) */
  GATEWAY_URL: z.string().url().default('http://gateway:4000'),
  /** disk usage levels on the admin health page: warn / critical at this percentage used */
  HEALTH_DISK_WARN_PCT: z.coerce.number().int().min(50).max(99).default(85),
  HEALTH_DISK_CRIT_PCT: z.coerce.number().int().min(51).max(100).default(95),
  /** database size (GB) above which the admin health page warns */
  HEALTH_DB_WARN_GB: z.coerce.number().positive().default(10),
  // Block 23 phase 3 (pre-registered, hidden in Admin -> Settings until phase 3 wires them)
  /** sign-in UI: the app's own pages or Authentik's; unset = phase 3 decides */
  LOGIN_UI: z.preprocess(emptyAsUnset, z.enum(['app', 'authentik']).optional()),
  AUTHENTIK_LOGIN_FLOW: later('default-authentication-flow'),
  AUTHENTIK_STATIC_SETUP_FLOW: later('default-authenticator-static-setup'),
  AUTHENTIK_WEBAUTHN_SETUP_FLOW: later('default-authenticator-webauthn-setup'),
  AUTHENTIK_PASSWORD_CHANGE_FLOW: later('default-password-change'),
  AUTHENTIK_INVALIDATION_FLOW: later('default-invalidation-flow'),
  AUTHENTIK_EMAIL_CHANGE_FLOW: later('friendflix-email-change'),
  PASSKEYS_IN_APP: z.preprocess(emptyAsUnset, z.enum(['auto', 'off']).default('auto')),
  LOGIN_COVER_WALL: z.preprocess(emptyAsUnset, z.enum(['true', 'false']).default('true')),
  /** 1.1: the post-play screen ("caught up", suggestions after the last episode / a film); false = off for everybody */
  POSTPLAY_ENABLED: z.preprocess(emptyAsUnset, z.enum(['true', 'false']).default('true')),
});

export type Config = z.infer<typeof configSchema>;

/** The origin browsers use (Origin header checks); null while PUBLIC_URL is not set yet (setup), which matches no request. */
export function publicOrigin(cfg: Pick<Config, 'PUBLIC_URL'>): string | null {
  try {
    return cfg.PUBLIC_URL ? new URL(cfg.PUBLIC_URL).origin : null;
  } catch {
    return null;
  }
}

/** Cookies get the Secure flag when the app is served over https. */
export const secureCookies = (cfg: Pick<Config, 'PUBLIC_URL'>): boolean => cfg.PUBLIC_URL.startsWith('https://');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const c = configSchema.parse(withOriginPublicUrl(withFileSecrets(env)));
  // yellow must come before red: a warn level at or above the critical one would never show, so both fall back to the defaults
  if (c.HEALTH_DISK_WARN_PCT >= c.HEALTH_DISK_CRIT_PCT) {
    console.warn(`HEALTH_DISK_WARN_PCT (${c.HEALTH_DISK_WARN_PCT}) must be below HEALTH_DISK_CRIT_PCT (${c.HEALTH_DISK_CRIT_PCT}); using 85 / 95`);
    return { ...c, HEALTH_DISK_WARN_PCT: 85, HEALTH_DISK_CRIT_PCT: 95 };
  }
  return c;
}

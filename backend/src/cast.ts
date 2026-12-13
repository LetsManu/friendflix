// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIPv6 } from 'node:net';
import type { Ctx } from './ctx.js';
import { jfUserFor, getProfile } from './profiles.js';
import { effectiveRole } from './roles.js';
import { clearLive, draining, getLive, setLive } from './live.js';
import { effectiveLimits } from './limits.js';
import { countStreams, streamSerial } from './streamclaim.js';
import { getUserById } from './users.js';
import { playbackReport, type PlaybackKind, type PlaybackReporter } from './routes/media.js';
import type { JfUser, ProfileRow, UserRow } from './types.js';

/**
 * Chromecast tokens ("ct"): opaque, short-lived, scoped credentials that live in the receiver's URL path
 * (/media/c/<ct>/...), because the Default Media Receiver cannot send cookies or headers.
 *
 * - The raw token only ever exists in the response of POST /api/cast/session and in the gateway's request path.
 *   Redis stores sha256(ct) only, so a Redis dump does not yield usable tokens.
 * - Each token is scoped to ONE item + media source + play session of ONE profile on ONE approved device.
 * - The first client address that uses a token pins it (castpin:<hash>); other addresses get 401. The TTL is sliding
 *   (CAST_IDLE_TTL, refreshed at most every CAST_TOUCH_MS) up to an absolute cap (record.exp).
 * - A second, image-only token (kind 'img') carries the poster URL: the poster is fetched by the receiver and may be
 *   shown/logged elsewhere, so it must not carry the media token.
 * - It must never be logged, put into metrics labels or error messages, or forwarded to Jellyfin.
 * - AirPlay (Safari "video URL" mode, `via: 'airplay'`) uses the same tokens: the TV fetches the stream without the user's cookies.
 *   Its pin admits TWO client addresses (castpin: + castpin2:): the player puts the token URL on the phone's <video> BEFORE the
 *   AirPlay picker opens (the TV must never get a cookie URL it cannot load), so the phone pins the first address, and the TV,
 *   once the user picked it, the second (on a home network they reach the server from different addresses). The second address
 *   can only be taken within AIRPLAY_PIN2_WINDOW_MS of the token's creation; after that the token is locked to what it has.
 */
export type CastVia = 'chromecast' | 'airplay';
/** an AirPlay token's second pin can only be taken this soon after creation (the phone pins slot 1 when it loads the token stream, the TV slot 2 once the user picked it; the picker may take a while) */
export const AIRPLAY_PIN2_WINDOW_MS = 120_000;
export const CAST_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const MAX_CAST_TOKENS = 2;
/** the Default Media Receiver decodes H.264 up to level 4.1 */
export const CAST_MAX_BITRATE = 20_000_000;
export const CAST_MAX_HEIGHT = 1080;
const MIN_TTL = 3600;
const MAX_TTL = 6 * 3600;
/** a token that was not used for this long expires (sliding), never beyond the absolute cap */
export const CAST_IDLE_TTL = 45 * 60;
/** record / TTL / live refresh happens at most this often per token (limits Redis writes; also keeps the 45 s live record alive) */
export const CAST_TOUCH_MS = 20_000;
/**
 * A queued next episode's token (`afterPs`) is served while the play session it follows is still live (not stopped) only within
 * this window from its first such fetch: the receiver's preload of the next item. It never counts as a stream meanwhile; after the
 * window it is refused until that play session is over, so the queue cannot be a way past maxStreams.
 */
export const NEXT_OVERLAP_MS = 180_000;

export interface CastRecord {
  userId: string;
  profileId: string;
  deviceId: string;
  itemId: string;
  mediaSourceId: string;
  playSessionId: string;
  maxBitrate: number;
  /** 'img' = poster-only token (default 'media') */
  kind?: 'media' | 'img';
  /** display title for the live record while no sender reports */
  title?: string;
  /** which sender protocol asked for the token (audit; AirPlay gets a two-address pin). Default 'chromecast'. */
  via?: CastVia;
  /** epoch ms, absolute cap */
  exp: number;
  createdAt: number;
  /** epoch ms of the last sliding refresh */
  seen?: number;
  /** a queued next episode's token: the play session it follows (the newest other media token of the same device) */
  afterPs?: string;
  /** runtime of the item in ticks (lookup answer; not secret) */
  runtimeTicks?: number;
  /** series name for the lookup answer */
  seriesName?: string;
  /** AirPlay only: the HLS stream carries one WebVTT subtitle rendition the gateway keeps (scope.hlsSub) */
  hlsSub?: boolean;
  /** with hlsSub: the source's subtitle stream index of that rendition (the gateway keeps exactly that track's playlist and serves only its paths) */
  hlsSubIndex?: number;
  /** the subtitle tracks of the cast (index, language, title; URLs are never stored here) */
  subs?: CastSubtitleInfo[];
  /**
   * Continuous AirPlay (admin switch CAST_AIRPLAY_CONTINUOUS, Jellyfin only): the episodes ONE token streams in a row, in order, at
   * least two. Item 0 is the record's own item (the fields above describe it); absent = an ordinary single-item token. Minting needs the
   * switch; resolving and serving never check it, so a joined stream minted before the admin turned it off plays to its end.
   */
  items?: JoinedItem[];
}
/**
 * One episode of a joined AirPlay stream: its own media source and play session (the gateway checks each path against exactly this
 * tuple). `hlsPath` = its Jellyfin HLS master as minted, without the `/media` prefix (never a credential: no api key, no token);
 * `hlsSubIndex` = the source's subtitle stream index of its one WebVTT rendition (absent = this part carries none).
 */
export interface JoinedItem {
  itemId: string; mediaSourceId: string; playSessionId: string; runtimeTicks?: number; hlsPath: string; hlsSubIndex?: number;
  /** display title for the live record of this part (as CastRecord.title; never in the gateway's scope) */
  title?: string;
}
export interface CastSubtitleInfo { index: number; language?: string; title: string }

export interface CastAuth {
  userId: string;
  token: string;
  deviceId: string;
  maxBitrate: number;
  maxHeight: number;
  kind: 'media' | 'img';
  scope: {
    itemId: string; mediaSourceId: string; playSessionId: string;
    /** AirPlay token whose stream carries one subtitle rendition: the gateway keeps it */
    hlsSub?: boolean; hlsSubIndex?: number;
    /** a joined AirPlay token (media only): each episode it streams, item 0 = the fields above (see CastRecord.items) */
    items?: Array<Omit<JoinedItem, 'runtimeTicks'>>;
  };
}

export const hashToken = (ct: string) => createHash('sha256').update(ct).digest('hex');
const dataKey = (hash: string) => `cast:${hash}`;
const pinKey = (hash: string) => `castpin:${hash}`;
const pin2Key = (hash: string) => `castpin2:${hash}`;
/** counts of refused fetches of a token (never an address): { n, v4, v6 } */
const refuseKey = (hash: string) => `castrefuse:${hash}`;
/** a queued next episode's token of a play session (value: its hash), so the predecessor's touches keep it alive */
const nextKey = (userId: string, ps: string) => `castnext:${userId}:${ps}`;
const idxKey = (userId: string, castId: string) => `castidx:${userId}:${castId}`;
/** start of the preload overlap of the queued next episode(s) after a play session (one window per predecessor, set once) */
const ovlKey = (userId: string, ps: string) => `povl:${userId}:${ps}`;
/** public, non-secret handle of a token (cannot be turned back into the token) */
const castIdOf = (hash: string) => hash.slice(0, 32);
/** continuous AirPlay: the server's progress of a joined token (JoinedProgress), as long as the token's keys live */
const jpKey = (hash: string) => `castjp:${hash}`;

export const castEnabled = (ctx: Ctx) => ctx.cfg.CAST_ENABLED === 'true' && ctx.cfg.PUBLIC_URL.startsWith('https://');
/** continuous AirPlay is on: the admin switch alone (no per-profile opt-in); joined playlists are built from Jellyfin's HLS playlists, so Plex never offers it */
export const airplayContinuousOn = (ctx: Ctx): boolean => castEnabled(ctx) && ctx.cfg.CAST_AIRPLAY_CONTINUOUS === 'true' && ctx.jf.kind === 'jellyfin';

/** 5 s memo of resolved tokens (keyed by hash + client): keeps per-segment auth cheap. Cleared on every revoke. */
const memo = new Map<string, { exp: number; v: CastAuth | null }>();

export const castTtlSeconds = (runtimeTicks: number | undefined, startTicks: number) => {
  const remaining = runtimeTicks ? Math.max(0, runtimeTicks - startTicks) / 10_000_000 : 0;
  return Math.min(MAX_TTL, Math.max(MIN_TTL, Math.ceil(remaining) + 3600));
};

/**
 * Absolute-cap TTL of a queued next episode's token: its own TTL plus what its predecessor has left beyond the 1 h that every
 * token already adds, capped at 6 h. Queued from the start of an episode, the token must outlive the episode it follows.
 */
export function castNextTtlSeconds(ownTtl: number, predExp: number, now = Date.now()): number {
  return Math.min(MAX_TTL, ownTtl + Math.max(0, Math.ceil((predExp - now) / 1000) - 3600));
}

/** Redis TTL of a token's keys: idle window, but never past the absolute cap (0 = already over). */
export const castKeyTtl = (exp: number, now = Date.now()) => Math.max(0, Math.min(CAST_IDLE_TTL, Math.ceil((exp - now) / 1000)));

interface IdxEntry { hash: string; createdAt: number; deviceId?: string; kind?: 'media' | 'img'; imgHash?: string; /** a queued next episode's token */ next?: boolean }

async function dropByHash(ctx: Ctx, userId: string, hash: string, imgHash?: string) {
  for (const h of imgHash ? [hash, imgHash] : [hash]) {
    await ctx.kv.del(dataKey(h));
    await ctx.kv.del(pinKey(h));
    await ctx.kv.del(pin2Key(h));
    await ctx.kv.del(refuseKey(h));
    await ctx.kv.del(idxKey(userId, castIdOf(h)));
  }
}

async function listIdx(ctx: Ctx, userId: string): Promise<Array<IdxEntry & { key: string }>> {
  const out: Array<IdxEntry & { key: string }> = [];
  for (const k of await ctx.kv.keys(`castidx:${userId}:`)) {
    const raw = await ctx.kv.get(k);
    if (raw) out.push({ key: k, ...(JSON.parse(raw) as IdxEntry) });
  }
  return out;
}

/** how long a minted media token that nobody fetched holds a stream slot (a receiver loads within seconds; an abandoned one frees it) */
export const UNFETCHED_CAST_S = 120;
/**
 * The play sessions of the account's media cast tokens that were minted but not fetched yet (no pin), within UNFETCHED_CAST_S of
 * their mint (review 3): they count toward `maxStreams` like unfetched live tokens, so minting several casts first cannot get past it.
 * A queued next episode's token is not among them (it follows its predecessor's slot).
 */
export async function unfetchedCastSessions(ctx: Ctx, userId: string): Promise<string[]> {
  const out: string[] = [];
  const now = Date.now();
  for (const i of await listIdx(ctx, userId)) {
    if (i.kind === 'img' || i.next || now - i.createdAt > UNFETCHED_CAST_S * 1000) continue;
    const raw = await ctx.kv.get(dataKey(i.hash));
    const rec = raw ? (JSON.parse(raw) as CastRecord) : null;
    if (!rec || rec.afterPs || (rec.kind ?? 'media') !== 'media' || rec.exp <= now || (await ctx.kv.get(pinKey(i.hash)))) continue;
    out.push(rec.playSessionId);
  }
  return out;
}

/** a queued next token was requested while its predecessor has no pin yet (never fetched): nothing is minted */
export class CastUnpinnedError extends Error {
  constructor() { super('cast_unpinned'); }
}

/** true once the token has a pin (slot 1) */
export const castPinned = async (ctx: Ctx, hash: string): Promise<boolean> => Boolean(await ctx.kv.get(pinKey(hash)));

/**
 * Creates a media token (plus, with `image`, a poster-only token), keeping at most MAX_CAST_TOKENS media tokens per account (oldest
 * revoked). A queued next episode's token (`rec.afterPs`) replaces the device's earlier one and may be one more than that.
 * The limit is enforced AFTER the insert, so two simultaneous creations converge to the limit instead of racing past it.
 * Returns the raw tokens (once).
 */
export async function createCast(ctx: Ctx, rec: Omit<CastRecord, 'exp' | 'createdAt' | 'kind' | 'seen'>, ttlSeconds: number, image = false, pred?: { hash: string }): Promise<{ ct: string; imgCt?: string; castId: string; expiresAt: number }> {
  // a queued next token takes over the pin of its predecessor at mint (nobody on the LAN can take it first); no pin, no token
  let predPin: string | null = null;
  if (rec.afterPs) {
    predPin = pred ? await ctx.kv.get(pinKey(pred.hash)) : null;
    if (!predPin) throw new CastUnpinnedError();
  }
  const now = Date.now();
  const exp = now + ttlSeconds * 1000;
  const ttl = castKeyTtl(exp, now);
  const mint = async (kind: 'media' | 'img', extra: Partial<IdxEntry> = {}) => {
    const ct = randomBytes(32).toString('base64url');
    const hash = hashToken(ct);
    // a poster token never carries a joined stream's items (their HLS paths are the media token's business only)
    const { items: _joined, ...plain } = rec;
    await ctx.kv.set(dataKey(hash), JSON.stringify({ ...(kind === 'media' ? rec : plain), kind, exp, createdAt: now, seen: now } satisfies CastRecord), ttl);
    await ctx.kv.set(idxKey(rec.userId, castIdOf(hash)), JSON.stringify({ hash, createdAt: now, deviceId: rec.deviceId, kind, ...extra } satisfies IdxEntry), ttl);
    if (kind === 'media' && predPin) {
      await ctx.kv.set(pinKey(hash), predPin, ttl);
      await ctx.kv.set(nextKey(rec.userId, rec.afterPs!), hash, ttl);
    } else if (kind === 'img' && predPin) {
      await ctx.kv.set(pinKey(hash), predPin, ttl); // the queued poster is fetched by the same receiver
    }
    return { ct, hash };
  };
  const next = Boolean(rec.afterPs);
  // one queued next episode per device: a repeated request replaces a still waiting one (one that plays already stays)
  if (next) for (const i of await listIdx(ctx, rec.userId)) if (i.next && i.deviceId === rec.deviceId && (await waiting(ctx, i))) await dropByHash(ctx, rec.userId, i.hash, i.imgHash);
  const img = image ? await mint('img') : undefined;
  const media = await mint('media', { ...(img ? { imgHash: img.hash } : {}), ...(next ? { next: true } : {}) });
  const active = (await listIdx(ctx, rec.userId)).filter((i) => i.kind !== 'img' && i.hash !== media.hash).sort((a, b) => a.createdAt - b.createdAt);
  while (active.length >= MAX_CAST_TOKENS + (next ? 1 : 0)) {
    const old = active.shift()!;
    await dropByHash(ctx, rec.userId, old.hash, old.imgHash);
    // an evicted joined token ends like an expired one: no stop report, the last progress stands (its live record runs out)
    await ctx.kv.del(jpKey(old.hash));
  }
  memo.clear();
  return { ct: media.ct, imgCt: img?.ct, castId: castIdOf(media.hash), expiresAt: exp };
}

/**
 * The play session a queued next episode follows still plays: it has a live record. Its stop clears that record and, within
 * DRAIN_MS, nothing brings it back, so a stopped predecessor is over; one still fetched after the drain counts as live again
 * (touch), and then it still plays here too: the safe side (the next token waits / is refused, never a stream uncounted).
 */
const predecessorPlays = async (ctx: Ctx, r: CastRecord) => Boolean(r.afterPs && (await getLive(ctx, r.userId, r.afterPs)));

/** a queued next episode's token whose predecessor still plays: it waits, it is no predecessor itself */
async function waiting(ctx: Ctx, i: IdxEntry, rec?: CastRecord | null): Promise<boolean> {
  if (!i.next) return false;
  const r = rec ?? (await ctx.kv.get(dataKey(i.hash)).then((x) => (x ? (JSON.parse(x) as CastRecord) : null)));
  return Boolean(r && (await predecessorPlays(ctx, r)));
}

/** the cast a queued next episode follows: the newest media token of this device that is not a waiting queued one (null = none) */
export async function castPredecessor(ctx: Ctx, userId: string, deviceId: string): Promise<{ castId: string; playSessionId: string; exp: number; hash: string } | null> {
  const mine = (await listIdx(ctx, userId)).filter((i) => i.kind !== 'img' && i.deviceId === deviceId).sort((a, b) => b.createdAt - a.createdAt);
  for (const i of mine) {
    const raw = await ctx.kv.get(dataKey(i.hash));
    const rec = raw ? (JSON.parse(raw) as CastRecord) : null;
    if (rec && !(await waiting(ctx, i, rec))) return { castId: castIdOf(i.hash), playSessionId: rec.playSessionId, exp: rec.exp, hash: i.hash };
  }
  return null;
}

/** Revokes one token of an account by its public handle (a media token takes its poster token with it). */
export async function revokeCast(ctx: Ctx, userId: string, castId: string): Promise<boolean> {
  const raw = await ctx.kv.get(idxKey(userId, castId));
  if (!raw) return false;
  const i = JSON.parse(raw) as IdxEntry;
  const recRaw = await ctx.kv.get(dataKey(i.hash));
  const rec = recRaw ? (JSON.parse(recRaw) as CastRecord) : null;
  await dropByHash(ctx, userId, i.hash, i.imgHash);
  memo.clear();
  // a joined stream has no sender that reports: the server stops its current episode and every part's encoding
  if (rec && isJoined(rec)) await stopJoined(ctx, i.hash, rec);
  // a stream only its segment fetches counted (touch; never a `start` report, e.g. a queued next episode the receiver preloaded
  // and that was dropped) ends with its token; a reported one ends with its own stop
  const ps = rec?.playSessionId;
  const live = ps ? await getLive(ctx, userId, ps) : null;
  if (ps && live && !live.playMethod) await clearLive(ctx, userId, ps);
  return true;
}

/** Revokes all tokens of an account, or only those created from one device; `exceptDeviceId` spares one device. Called by revokeSessions / logout. */
export async function revokeCasts(ctx: Ctx, userId: string, deviceId?: string, exceptDeviceId?: string): Promise<number> {
  let n = 0;
  for (const i of await listIdx(ctx, userId)) {
    if (deviceId && i.deviceId !== deviceId) continue;
    if (exceptDeviceId && i.deviceId === exceptDeviceId) continue;
    const raw = i.kind === 'img' ? null : await ctx.kv.get(dataKey(i.hash));
    const rec = raw ? (JSON.parse(raw) as CastRecord) : null;
    await dropByHash(ctx, userId, i.hash, i.imgHash);
    memo.clear(); // before the stop below: the gateway's next fetch of a dropped token must not pass a memoised answer
    // in the background: logout, profile switch and device revokes never wait for the media server (stopJoined never throws)
    if (rec && isJoined(rec)) stopInBackground(ctx, i.hash, rec);
    n++;
  }
  memo.clear();
  return n;
}

/**
 * Sliding refresh (called on a successful authz, at most every CAST_TOUCH_MS): extends the Redis TTL up to the absolute cap.
 * `replace` (SET XX) so a token revoked in between is never resurrected. Media tokens also keep their play session
 * counted as live (maxStreams), because the Chromecast may never get progress reports from a sender.
 */
/** the play session a media token counts as: a joined stream's current part (the server's progress moved it there), else its own */
async function castPart(ctx: Ctx, hash: string, rec: CastRecord): Promise<{ itemId: string; playSessionId: string; title: string; jp?: string }> {
  let part: { itemId: string; playSessionId: string; title: string; jp?: string } = { itemId: rec.itemId, playSessionId: rec.playSessionId, title: rec.title ?? '' };
  if (isJoined(rec)) {
    const jp = await ctx.kv.get(jpKey(hash));
    const st = jp ? (JSON.parse(jp) as JoinedProgress) : null;
    const it = st ? rec.items![st.idx] : undefined;
    if (st && it) part = st.idx > 0 ? { itemId: it.itemId, playSessionId: it.playSessionId, title: it.title ?? '', jp: jp! } : { ...part, jp: jp! };
  }
  return part;
}

/**
 * `create`: write the live record when there is none. Only resolveCast's checked path does (the account's limit was checked in the
 * stream queue, review round 2 A); the sliding refresh only keeps an existing record alive and never brings one back.
 */
async function touch(ctx: Ctx, hash: string, rec: CastRecord, userName: string, prof: Pick<ProfileRow, 'name' | 'kids'>, overlap = false, create = false) {
  const now = Date.now();
  const ttl = castKeyTtl(rec.exp, now);
  if (ttl <= 0) return;
  if (!(await ctx.kv.replace(dataKey(hash), JSON.stringify({ ...rec, seen: now } satisfies CastRecord), ttl))) return;
  const ik = idxKey(rec.userId, castIdOf(hash));
  const idx = await ctx.kv.get(ik);
  if (idx) await ctx.kv.replace(ik, idx, ttl);
  // a queued token (and its poster token) never pins by itself: its mint-time pin lives as long as the token does
  if (rec.afterPs) {
    const pin = await ctx.kv.get(pinKey(hash));
    if (pin) await ctx.kv.replace(pinKey(hash), pin, ttl);
  }
  if (rec.kind !== 'img') await keepQueue(ctx, hash, rec);
  if (rec.kind === 'img' || overlap) return; // a queued next episode's preload: the stream it follows is the counted one
  // a joined stream counts as its current part (the server's progress moved it there; before the first progress: episode 1)
  const part = await castPart(ctx, hash, rec);
  if (part.jp) await ctx.kv.replace(jpKey(hash), part.jp, ttl);
  const cur = await getLive(ctx, rec.userId, part.playSessionId);
  // no record: only the checked path brings one back; its stop was reported just now (title switch / end): the receiver only drains
  // buffered segments until the revoke, no ghost stream
  if (!cur && (!create || (await draining(ctx, rec.userId, part.playSessionId)))) return;
  // the token's profile decides the kids flag from the first write on (the Home Assistant publisher withholds a kids profile's plays);
  // a record already marked kids stays so
  const kids = prof.kids || cur?.kids ? { kids: true } : {};
  await setLive(ctx, cur
    ? { ...cur, ...kids, updatedAt: now }
    : { userId: rec.userId, userName, profileName: prof.name, ...kids, itemId: part.itemId, title: part.title, positionTicks: 0, isPaused: false, playSessionId: part.playSessionId, updatedAt: now, source: 'portal', via: rec.via ?? 'chromecast' });
}

/**
 * Continuous AirPlay, server-side progress (spec device-handoff §5.4 c/f). The TV reports nothing and the page sends no reports for a
 * joined token, so the gateway tells the backend which segment (episode, position) the TV fetches (POST /internal/cast/progress, at once
 * on a part change, else at most every 15 s) and the server reports each episode as the token's user, profile and device (`via:
 * 'airplay'`, so the hand-off row follows the episode): `Playing` when a part starts, `Playing/Progress` at most every JOINED_REPORT_MS,
 * `Playing/Stopped` of the previous part when the fetches move to another one. Positions are the fetch positions (no lead correction,
 * decision 10). State per token in `castjp:<hash>`; calls of one token run one at a time. Revoke stops the current part (stopJoined);
 * expiry and eviction stop nothing: the last progress stands. Nothing is logged on success; a failure only by its error class.
 */
interface JoinedProgress { /** the current part */ idx: number; /** its last fetched position */ pos: number; /** epoch ms of its last report */ at: number }
export const JOINED_REPORT_MS = 30_000;
/** a part whose last known position is this close to its end played to its end (the gateway's 15 s throttle plus a few segments) */
export const JOINED_END_TICKS = 300_000_000;
/**
 * the next part's first fetch at most this far into it (its first segment or two) means the previous part played to its end, when that
 * part's last known position was within JOINED_NEAR_END_TICKS of its end (a TV filling its buffer fast fetches far ahead of the
 * gateway's 15 s throttle); from further away it is a jump ("next" on the remote screen) and the part stops where it was
 */
export const JOINED_START_TICKS = 100_000_000;
export const JOINED_NEAR_END_TICKS = 1_800_000_000;
/**
 * the watch time one server report closes is at most this (the TV fetched nothing for longer: paused or gone). The server cannot see a
 * pause on a joined stream, so a pause of up to this long without fetches still counts as watched (accepted).
 */
export const JOINED_ELAPSED_MAX_MS = 60_000;

/** a joined AirPlay media token (more than one item) */
const isJoined = (rec: CastRecord) => Boolean(rec.items && rec.items.length > 1 && rec.via === 'airplay' && (rec.kind ?? 'media') === 'media');

/** the record of a joined AirPlay token by its hash while it is valid; null = unknown, expired or no joined token */
export async function joinedCastRecord(ctx: Ctx, hash: string): Promise<CastRecord | null> {
  const raw = await ctx.kv.get(dataKey(hash));
  const rec = raw ? (JSON.parse(raw) as CastRecord) : null;
  return rec && rec.exp > Date.now() && isJoined(rec) ? rec : null;
}

const joinedChains = new Map<string, Promise<void>>();
/**
 * Runs `fn` after every earlier call of the same token. In-process only: with several backend replicas two calls of one token can
 * interleave. The gateway sends at most one call per part change (>= 1 s apart) or 15 s, so that is rare; the worst normal case is a
 * duplicate Playing / Progress, and fast seeks back and forth across a boundary on two replicas could leave a second live record until its
 * 45 s TTL. A KV lock is not worth it for that.
 */
async function oneAtATime(hash: string, fn: () => Promise<void>): Promise<void> {
  const run = (joinedChains.get(hash) ?? Promise.resolve()).then(fn);
  const tail = run.catch(() => undefined);
  joinedChains.set(hash, tail);
  try { await run; } finally { if (joinedChains.get(hash) === tail) joinedChains.delete(hash); }
}

const reportPart = (ctx: Ctx, kind: PlaybackKind, it: JoinedItem, positionTicks: number, who: PlaybackReporter, elapsedMs: number) =>
  playbackReport(ctx, kind, {
    itemId: it.itemId, playSessionId: it.playSessionId, mediaSourceId: it.mediaSourceId, positionTicks, isPaused: false, playMethod: 'Transcode',
    ...(Number.isInteger(it.hlsSubIndex) ? { subtitleIndex: it.hlsSubIndex } : {}),
  }, who, { elapsedMs });

/** watch time since the part's last report (the server is the only reporter of a joined stream; the token refresh does not cut it) */
const watched = (st: JoinedProgress, now: number) => Math.max(0, Math.min(now - st.at, JOINED_ELAPSED_MAX_MS));

/** Notes a joined token's segment position (see above). Throws the first report failure (after the state is kept); the caller logs its class. */
export async function noteJoinedProgress(ctx: Ctx, hash: string, rec: CastRecord, p: { itemId: string; positionTicks: number }): Promise<void> {
  if (!isJoined(rec) || !rec.items!.some((i) => i.itemId === p.itemId)) return;
  await oneAtATime(hash, async () => {
    const cur = await joinedCastRecord(ctx, hash); // again in turn: a revoke in between ends it
    const items = cur?.items;
    const idx = items ? items.findIndex((i) => i.itemId === p.itemId) : -1;
    if (!cur || !items || idx < 0) return;
    const owner = await liveOwner(ctx, cur);
    if (!owner) return;
    const who: PlaybackReporter = { user: owner.user, jfUser: jfUserFor(owner.user, owner.prof), profile: owner.prof, deviceId: cur.deviceId, via: 'airplay' };
    const now = Date.now();
    const jp = await ctx.kv.get(jpKey(hash));
    const st = jp ? (JSON.parse(jp) as JoinedProgress) : null;
    const part = items[idx]!;
    const pos = part.runtimeTicks ? Math.min(p.positionTicks, part.runtimeTicks) : p.positionTicks;
    const todo: Array<[PlaybackKind, JoinedItem, number, number]> = [];
    let at = st?.at ?? now;
    /** the first report is of a later part: the live record the token's fetches made (touch) is episode 1's and goes */
    let dropFirst = false;
    if (!st || st.idx !== idx) {
      const prev = st ? items[st.idx] : undefined;
      if (prev) {
        // it played to its end when its last position was within its last 30 s, or when the next part starts at its beginning while it
        // was within its last 180 s (fast fetching); else it stops where it was (a seek, or "next" from the middle)
        const nearEnd = prev.runtimeTicks !== undefined && st!.pos >= prev.runtimeTicks - JOINED_NEAR_END_TICKS;
        const ended = prev.runtimeTicks && (st!.pos >= prev.runtimeTicks - JOINED_END_TICKS || (idx === st!.idx + 1 && pos < JOINED_START_TICKS && nearEnd));
        todo.push(['Playing/Stopped', prev, ended ? prev.runtimeTicks! : st!.pos, watched(st!, now)]);
      } else if (idx !== 0) {
        dropFirst = true;
      }
      todo.push(['Playing', part, pos, 0]);
      at = now;
    } else if (now - st.at >= JOINED_REPORT_MS) {
      todo.push(['Playing/Progress', part, pos, watched(st, now)]);
      at = now;
    }
    // the state first: a token refresh from here on already counts the new part (never episode 1's record again)
    const ttl = castKeyTtl(cur.exp, now);
    if (ttl > 0) await ctx.kv.set(jpKey(hash), JSON.stringify({ idx, pos, at } satisfies JoinedProgress), ttl);
    if (dropFirst) {
      const l = await getLive(ctx, cur.userId, items[0]!.playSessionId);
      if (l && !l.playMethod) await clearLive(ctx, cur.userId, items[0]!.playSessionId);
    }
    let failed: unknown;
    for (const [kind, it, ticks, elapsedMs] of todo) {
      try { await reportPart(ctx, kind, it, ticks, who, elapsedMs); } catch (e) { failed ??= e; }
    }
    if (failed !== undefined) throw failed;
  });
}

/** stops of joined tokens still running in the background (revokeCasts never waits for them) */
const pendingStops = new Set<Promise<void>>();
/** settles once every background stop started so far is done, or after `maxMs` (graceful shutdown: server.ts; tests) */
export async function joinedStopsSettled(maxMs?: number): Promise<void> {
  const all = Promise.allSettled([...pendingStops]).then(() => undefined);
  if (maxMs === undefined) return all;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([all, new Promise<void>((r) => { timer = setTimeout(r, maxMs); timer.unref?.(); })]);
  clearTimeout(timer);
}
const stopInBackground = (ctx: Ctx, hash: string, rec: CastRecord) => {
  const p = stopJoined(ctx, hash, rec).catch(() => undefined); // never throws; belt and braces
  pendingStops.add(p);
  void p.finally(() => pendingStops.delete(p));
};

/**
 * A joined token was revoked (revokeCast / revokeCasts; called after its keys are gone): its current part stops at its last position and
 * every part's encoding ends (not only episode 1's), all at once (none waits for another or for the stop report). Never throws (a revoke
 * always completes); a failure logs its error class only.
 */
export async function stopJoined(ctx: Ctx, hash: string, rec: CastRecord): Promise<void> {
  if (!isJoined(rec)) return;
  const fail = (e: unknown) => console.warn('cast: continuous AirPlay stop failed', e instanceof Error ? e.name : 'unknown');
  // the account's media identity even when the revoke is about the device or the session (no approval check here)
  const user = await getUserById(ctx, rec.userId).catch(() => undefined);
  const prof = user ? await getProfile(ctx, rec.userId, rec.profileId).catch(() => null) : null;
  const jfUser = user && prof ? jfUserFor(user, prof) : null;
  const report = oneAtATime(hash, async () => {
    const jp = await ctx.kv.get(jpKey(hash));
    await ctx.kv.del(jpKey(hash));
    const st = jp ? (JSON.parse(jp) as JoinedProgress) : null;
    const it = st ? rec.items![st.idx] : undefined;
    if (it && user && prof && jfUser) await reportPart(ctx, 'Playing/Stopped', it, st!.pos, { user, jfUser, profile: prof, deviceId: rec.deviceId, via: 'airplay' }, watched(st!, Date.now()));
  }).catch(fail);
  // every part's transcode, in parallel and whatever happens to the report
  const encodings = jfUser ? rec.items!.map((i) => ctx.jf.stopEncoding(jfUser, i.playSessionId).catch(() => undefined)) : [];
  await Promise.allSettled([report, ...encodings]);
}

/**
 * A queued next episode's life follows its predecessor: every touch of a media token refreshes the keys of its successor
 * (`castnext:`) up to the successor's own cap, and a queued token refreshes its own pin (it was written at mint with the idle TTL).
 * Replace only: a revoked successor is never resurrected.
 */
async function keepQueue(ctx: Ctx, hash: string, rec: CastRecord) {
  const nk = nextKey(rec.userId, rec.playSessionId);
  const succ = await ctx.kv.get(nk);
  if (!succ) return;
  const raw = await ctx.kv.get(dataKey(succ));
  const r = raw ? (JSON.parse(raw) as CastRecord) : null;
  const t = r ? castKeyTtl(r.exp) : 0; // its own idle window (<= its cap, which is never below the predecessor's)
  if (!r || t <= 0) { await ctx.kv.del(nk); return; }
  await ctx.kv.replace(dataKey(succ), raw!, t);
  const sidx = await ctx.kv.get(idxKey(rec.userId, castIdOf(succ)));
  const imgHash = sidx ? (JSON.parse(sidx) as IdxEntry).imgHash : undefined;
  for (const k of [idxKey(rec.userId, castIdOf(succ)), pinKey(succ), nk]) {
    const v = await ctx.kv.get(k);
    if (v) await ctx.kv.replace(k, v, t);
  }
  if (imgHash) { // its poster token lives as long
    for (const k of [dataKey(imgHash), idxKey(rec.userId, castIdOf(imgHash)), pinKey(imgHash)]) {
      const v = await ctx.kv.get(k);
      if (v) await ctx.kv.replace(k, v, t);
    }
  }
}

/**
 * Token -> Jellyfin credentials + scope, or null. Re-validates on every (memoised, 5 s) call:
 * token exists and not expired, user exists and is enabled, role known, profile still belongs to the account, sender device still approved,
 * and the caller is the client address that first used the token (pin; atomic, first writer wins).
 */
export async function resolveCast(ctx: Ctx, ct: string, client: string): Promise<CastAuth | null> {
  if (!CAST_TOKEN_RE.test(ct) || !castEnabled(ctx)) return null;
  const hash = hashToken(ct);
  const mk = `${hash}|${client}`;
  const hit = memo.get(mk);
  if (hit && hit.exp > Date.now()) return hit.v;
  let v: CastAuth | null = null;
  const raw = await ctx.kv.get(dataKey(hash));
  const rec = raw ? (JSON.parse(raw) as CastRecord) : null;
  if (rec && rec.exp > Date.now()) {
    const owner = await liveOwner(ctx, rec);
    // a queued next token never takes a pin of its own (0 slots): it only matches the pin it got at mint
    const slots = rec.afterPs ? 0 : rec.via === 'airplay' && Date.now() - rec.createdAt <= AIRPLAY_PIN2_WINDOW_MS ? 2 : 1;
    // the first fetch of a media token takes its stream slot (review 3): checked with the gateway's claims in one queue, and the live
    // record is written at once, so it counts from this fetch on (not only from the first sliding refresh)
    // A media token's stream slot is checked where it is served (review 3, round 2 A): at its first fetch, and whenever its play session
    // has no live record (expired, or ended by a stop report), in the same queue as the gateway's claims. Beyond the limit the fetch is
    // refused; otherwise the live record is written at once. Within a reported stop's drain window it is served only while it fits,
    // without a record. Other tokens nobody fetched yet are checked at their own first fetch: here only what runs counts.
    let ok = false;
    let overlap: boolean | null = false;
    if (owner) {
      const fits = async (ps: string) => (await countStreams(ctx, rec.userId, { ps: [ps, ...(await unfetchedCastSessions(ctx, rec.userId))] })) < (await effectiveLimits(ctx, owner.user))!.maxStreams;
      /** the token's current play session holds a live record, or gets one if it fits (`checked`: the limit was just checked) */
      const slot = async (checked: boolean) => {
        const part = await castPart(ctx, hash, rec);
        if (await getLive(ctx, rec.userId, part.playSessionId)) return true;
        if (!checked && !(await fits(part.playSessionId))) return false;
        await touch(ctx, hash, rec, owner.user.name, owner.prof, false, true); // writes nothing while draining
        return true;
      };
      if ((rec.kind ?? 'media') !== 'media') ok = await pinned(ctx, hash, client, rec.exp, slots, rec.via === 'airplay');
      else if (rec.afterPs) {
        // a queued next episode: served uncounted inside its preload overlap; once that is over (its predecessor gone) a normal stream
        ok = await pinned(ctx, hash, client, rec.exp, slots, rec.via === 'airplay');
        overlap = ok ? await nextOverlap(ctx, rec) : false;
        if (ok && overlap === false) ok = await streamSerial(rec.userId, () => slot(false));
      } else {
        ok = await streamSerial(rec.userId, async () => {
          const first = !(await castPinned(ctx, hash));
          if (first && !(await fits(rec.playSessionId))) return false;
          if (!(await pinned(ctx, hash, client, rec.exp, slots, rec.via === 'airplay'))) return false;
          return slot(first);
        });
      }
    }
    if (ok && owner && overlap !== null) {
      const { user, role, prof } = owner;
      const jfUser = jfUserFor(user, prof);
      v = {
        userId: user.id,
        ...(await ctx.jf.mediaAuth(jfUser)),
        maxBitrate: Math.min(role.maxBitrate, rec.maxBitrate),
        maxHeight: Math.min(role.maxHeight ?? CAST_MAX_HEIGHT, CAST_MAX_HEIGHT),
        kind: rec.kind ?? 'media',
        scope: {
          itemId: rec.itemId, mediaSourceId: rec.mediaSourceId, playSessionId: rec.playSessionId,
          ...(rec.hlsSub && Number.isInteger(rec.hlsSubIndex) && rec.via === 'airplay' && (rec.kind ?? 'media') === 'media' ? { hlsSub: true, hlsSubIndex: rec.hlsSubIndex } : {}),
          // a joined AirPlay token lists its episodes as tuples (never checks the admin switch: a running joined stream plays to its end)
          ...(rec.items && rec.items.length > 1 && rec.via === 'airplay' && (rec.kind ?? 'media') === 'media'
            ? { items: rec.items.map(({ itemId, mediaSourceId, playSessionId, hlsPath, hlsSubIndex }) => ({ itemId, mediaSourceId, playSessionId, hlsPath, ...(Number.isInteger(hlsSubIndex) ? { hlsSubIndex } : {}) })) }
            : {}),
        },
      };
      if (Date.now() - (rec.seen ?? rec.createdAt) > CAST_TOUCH_MS) await touch(ctx, hash, rec, user.name, prof, overlap);
    }
  }
  memo.set(mk, { exp: Date.now() + (v ? 5_000 : 2_000), v });
  if (memo.size > 5000) memo.clear();
  return v;
}

/**
 * A queued next episode's token while the play session it follows still plays: true = inside the preload overlap (served, not
 * counted), null = the overlap is over (refused), false = a normal token. The overlap starts with the first such fetch of ANY
 * next token after that play session (`povl:`, set once): re-minting the next token never renews it.
 */
async function nextOverlap(ctx: Ctx, rec: CastRecord): Promise<boolean | null> {
  if (!rec.afterPs || (rec.kind ?? 'media') !== 'media' || !(await predecessorPlays(ctx, rec))) return false;
  const key = ovlKey(rec.userId, rec.afterPs), now = Date.now();
  await ctx.kv.setnx(key, String(now), 6 * 3600);
  const at = Number(await ctx.kv.get(key));
  return Number.isFinite(at) && now - at <= NEXT_OVERLAP_MS ? true : null;
}

/** The token's account, role and profile while all are still usable (account enabled, role known, profile of the account, sender device approved). */
async function liveOwner(ctx: Ctx, rec: CastRecord): Promise<{ user: UserRow; role: NonNullable<Awaited<ReturnType<typeof effectiveRole>>>; prof: ProfileRow } | null> {
  const user = await getUserById(ctx, rec.userId);
  const role = user && !user.disabled ? await effectiveRole(ctx, user.role) : undefined;
  const prof = role ? await getProfile(ctx, rec.userId, rec.profileId) : null;
  const dev = prof ? await ctx.db.query<{ approved: boolean }>('select approved from devices where user_id=$1 and device_id=$2', [rec.userId, rec.deviceId]) : null;
  return user && role && prof && dev?.rows[0]?.approved ? { user, role, prof } : null;
}

/**
 * Subtitles FriendFlix serves itself (capabilities.subtitleExtract: PlaybackDto subtitle URLs are /api/items/<id>/subtitle/<ms>/<index>/stream.vtt)
 * are not under /media/, so the receiver cannot reach them through the gateway's /media/c/<ct>/ route, and the media token must not
 * appear in an /api/ URL (proxy access logs). Instead the cast session gets a signed URL per subtitle track:
 *   /api/cast/subtitle/<account>/<castId>/<expiry s>/<sig>/<itemId>/<ms>/<index>/stream.vtt
 * sig = HMAC (key derived from APP_ENC_KEY) over everything else. It is valid while the cast token it was minted with is (same absolute
 * cap, revoked with it, same account/role/profile/device checks) and only for that token's item + media source.
 */
export const CAST_SUBTITLE_SOURCE_RE = /^\/api\/items\/([0-9a-f]{32})\/subtitle\/([\w-]{1,64})\/(\d{1,3})\/stream\.vtt$/;
export interface CastSubtitleRef { uid: string; cid: string; exp: number; itemId: string; ms: string; index: number }
const subKey = (ctx: Pick<Ctx, 'encKey'>) => createHmac('sha256', ctx.encKey).update('friendflix cast subtitle v1').digest();
const subSig = (ctx: Pick<Ctx, 'encKey'>, r: CastSubtitleRef) =>
  createHmac('sha256', subKey(ctx)).update([r.uid, r.cid, r.exp, r.itemId, r.ms, r.index].join('|')).digest('base64url');

/** Cast-reachable path for a FriendFlix-served subtitle URL, or null when `url` is not one. */
export function castSubtitlePath(ctx: Pick<Ctx, 'encKey'>, url: string, cast: { userId: string; castId: string; expiresAt: number }): string | null {
  const m = CAST_SUBTITLE_SOURCE_RE.exec(url);
  if (!m) return null;
  const r: CastSubtitleRef = { uid: cast.userId, cid: cast.castId, exp: Math.ceil(cast.expiresAt / 1000), itemId: m[1]!, ms: m[2]!, index: Number(m[3]) };
  return `/api/cast/subtitle/${r.uid}/${r.cid}/${r.exp}/${subSig(ctx, r)}/${r.itemId}/${r.ms}/${r.index}/stream.vtt`;
}

/** Verifies a signed cast subtitle URL (see castSubtitlePath): the media user to fetch the track as, or null (invalid, expired, revoked). */
export async function resolveCastSubtitle(ctx: Ctx, r: CastSubtitleRef, sig: string): Promise<JfUser | null> {
  if (!castEnabled(ctx) || r.exp * 1000 <= Date.now()) return null;
  const want = Buffer.from(subSig(ctx, r));
  const got = Buffer.from(sig);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  const idx = await ctx.kv.get(idxKey(r.uid, r.cid)); // gone = revoked or expired
  const hash = idx ? (JSON.parse(idx) as IdxEntry).hash : undefined;
  const raw = hash ? await ctx.kv.get(dataKey(hash)) : null;
  const rec = raw ? (JSON.parse(raw) as CastRecord) : null;
  if (!rec || rec.exp <= Date.now() || (rec.kind ?? 'media') !== 'media' || rec.userId !== r.uid || rec.itemId !== r.itemId || rec.mediaSourceId !== r.ms) return null;
  const owner = await liveOwner(ctx, rec);
  return owner ? jfUserFor(owner.user, owner.prof) : null;
}

/**
 * First successful client wins the pin (SET NX, lives as long as the token can); everyone else must match it.
 * `slots` = 2 (AirPlay, early): the second distinct client takes a second pin the same way; a third one is refused.
 * `twoPins` (AirPlay, later): no new pin is taken any more, but an address pinned in either slot keeps working.
 */
async function pinned(ctx: Ctx, hash: string, client: string, exp: number, slots: 0 | 1 | 2 = 1, twoPins = false): Promise<boolean> {
  const ttl = Math.max(1, Math.ceil((exp - Date.now()) / 1000));
  if (await takePin(ctx, twoPins ? [pinKey(hash), pin2Key(hash)] : [pinKey(hash)], client, ttl, slots)) return true;
  await noteRefused(ctx, hash, client, Math.max(1, Math.min(CAST_IDLE_TTL, ttl))); // lives no longer than the token's idle window
  return false;
}

/**
 * The pin rule of a token-in-the-path credential (cast tokens here, live tokens in livetv/tokens.ts): `keys` = its pin slots in order;
 * the first `slots` of them may still be taken (SET NX, first writer wins, `ttl` seconds); an address held in any slot passes.
 */
export async function takePin(ctx: Pick<Ctx, 'kv'>, keys: string[], client: string, ttl: number, slots: number): Promise<boolean> {
  for (const [i, key] of keys.entries()) {
    if (i < slots && (await ctx.kv.setnx(key, client, ttl))) return true;
    if ((await ctx.kv.get(key)) === client) return true;
  }
  return false;
}

export const addrFamily = (client: string): 'v4' | 'v6' => (isIPv6(client) ? 'v6' : 'v4');

/** Counts a refused fetch of a token (for Diagnose): how many, and from which address families; never the address itself. */
export async function noteRefused(ctx: Ctx, hash: string, client: string, ttl: number): Promise<void> {
  const raw = await ctx.kv.get(refuseKey(hash));
  const cur = raw ? (JSON.parse(raw) as { n: number; v4: boolean; v6: boolean }) : { n: 0, v4: false, v6: false };
  const fam = addrFamily(client);
  await ctx.kv.set(refuseKey(hash), JSON.stringify({ n: Math.min(cur.n + 1, 1_000_000), v4: cur.v4 || fam === 'v4', v6: cur.v6 || fam === 'v6' }), ttl);
}

export interface CastLookup {
  castId: string; itemId: string; mediaSourceId: string; playSessionId: string; expiresAt: number; runtimeTicks?: number; via: CastVia;
  next: boolean; reported: boolean; title: string; seriesName?: string; subtitles: CastSubtitleInfo[]; pins: 0 | 1 | 2;
  /** the address family of the TV's pin: the second slot of an AirPlay token when set, else the first (for AirPlay before the TV fetched: the sender's own address, which the Network row then compares against); the family only, never an address; null while unpinned */
  pinFamily: 'v4' | 'v6' | null;
  refused: { count: number; families: Array<'v4' | 'v6'> };
}

/**
 * Token-free lookup of a device's running cast by its public handle (re-adoption after the tab was gone, Diagnose). Answers only for
 * a media token of exactly this account, profile and device; the answer has no token, URL or address.
 */
export async function castLookup(ctx: Ctx, who: { userId: string; profileId: string; deviceId: string }, castId: string): Promise<CastLookup | null> {
  const idxRaw = await ctx.kv.get(idxKey(who.userId, castId));
  const idx = idxRaw ? (JSON.parse(idxRaw) as IdxEntry) : null;
  if (!idx || idx.kind === 'img') return null;
  const raw = await ctx.kv.get(dataKey(idx.hash));
  const rec = raw ? (JSON.parse(raw) as CastRecord) : null;
  if (!rec || rec.exp <= Date.now() || (rec.kind ?? 'media') !== 'media') return null;
  if (rec.userId !== who.userId || rec.profileId !== who.profileId || rec.deviceId !== who.deviceId) return null;
  const live = await getLive(ctx, rec.userId, rec.playSessionId);
  const pins = ((await ctx.kv.get(pinKey(idx.hash))) ? 1 : 0) + ((await ctx.kv.get(pin2Key(idx.hash))) ? 1 : 0);
  const tvPin = (await ctx.kv.get(pin2Key(idx.hash))) ?? (await ctx.kv.get(pinKey(idx.hash)));
  const rf = await ctx.kv.get(refuseKey(idx.hash));
  const r = rf ? (JSON.parse(rf) as { n: number; v4: boolean; v6: boolean }) : { n: 0, v4: false, v6: false };
  return {
    castId, itemId: rec.itemId, mediaSourceId: rec.mediaSourceId, playSessionId: rec.playSessionId, expiresAt: rec.exp,
    ...(rec.runtimeTicks !== undefined ? { runtimeTicks: rec.runtimeTicks } : {}),
    via: rec.via ?? 'chromecast', next: Boolean(rec.afterPs), reported: Boolean(live?.playMethod), title: rec.title ?? '',
    ...(rec.seriesName ? { seriesName: rec.seriesName } : {}),
    subtitles: (rec.subs ?? []).map((s) => ({ index: s.index, ...(s.language ? { language: s.language } : {}), title: s.title })),
    pins: pins as 0 | 1 | 2,
    pinFamily: tvPin ? addrFamily(tvPin) : null,
    refused: { count: r.n, families: [...(r.v4 ? ['v4' as const] : []), ...(r.v6 ? ['v6' as const] : [])] },
  };
}

/**
 * FriendFlix's own Cast Web Receiver (/cast-receiver/): the admin registered its app ID (CAST_RECEIVER_APP_ID) in the Google Cast
 * console. '' = the Default Media Receiver (casting off, or no / an invalid app ID): nothing below is handed out then.
 */
export const CAST_APP_ID_RE = /^[0-9A-F]{8}$/;
export const castReceiverAppId = (ctx: Ctx): string => (castEnabled(ctx) && CAST_APP_ID_RE.test(ctx.cfg.CAST_RECEIVER_APP_ID ?? '') ? ctx.cfg.CAST_RECEIVER_APP_ID : '');

/**
 * Receiver report token ("rt"): lets the receiver on the TV (no user session, no cookie) report start / progress / stop of ONE cast
 * token's play session while the phone sleeps. It grants nothing else: no media, no new tokens, no other item or play session.
 *   rt = base64url(JSON claims) "." base64url(HMAC-SHA256(key, claims part)), key derived from APP_ENC_KEY ("friendflix cast report v1")
 * Valid only while ALL hold (checked on every use, verifyCastReport):
 * - the signature matches and `exp` (= the cast token's absolute cap) is in the future;
 * - the cast token it was minted with still exists (revoke, logout, device revocation, idle expiry and the token cap all end it) and
 *   carries the same account, profile, device, item, media source and play session;
 * - the caller is the address the cast token is pinned to (the receiver that streams it; a token never streamed has no pin: refused);
 * - account enabled, role known, profile of the account, sender device approved (liveOwner, as for the media);
 * - a queued next episode's token is refused while the play session it follows still plays (the next-token gate, nextOverlap).
 * It is only sent to the receiver over the sender's private cast channel (never in media metadata other senders can read) and never logged.
 */
export interface CastReportClaims { v: 1; u: string; p: string; d: string; c: string; i: string; ps: string; ms: string; exp: number }
export const CAST_REPORT_RE = /^[A-Za-z0-9_-]{16,1024}\.[A-Za-z0-9_-]{43}$/;
const reportKey = (ctx: Pick<Ctx, 'encKey'>) => createHmac('sha256', ctx.encKey).update('friendflix cast report v1').digest();
const reportSig = (ctx: Pick<Ctx, 'encKey'>, body: string) => createHmac('sha256', reportKey(ctx)).update(body).digest('base64url');

/** Report token for a cast token just created (createCast's castId / expiresAt and the record it was created with). */
export function castReportToken(ctx: Pick<Ctx, 'encKey'>, rec: Pick<CastRecord, 'userId' | 'profileId' | 'deviceId' | 'itemId' | 'mediaSourceId' | 'playSessionId'>, cast: { castId: string; expiresAt: number }): string {
  const claims: CastReportClaims = { v: 1, u: rec.userId, p: rec.profileId, d: rec.deviceId, c: cast.castId, i: rec.itemId, ps: rec.playSessionId, ms: rec.mediaSourceId, exp: cast.expiresAt };
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${body}.${reportSig(ctx, body)}`;
}

export type CastReportCheck =
  | { ok: true; claims: CastReportClaims; user: UserRow; prof: ProfileRow; jfUser: JfUser }
  | { ok: false; status: 401 | 409; error: 'invalid' | 'predecessor_live' };

/** Verifies a report token for a request from `client` (see castReportToken). Never throws on bad input. */
export async function verifyCastReport(ctx: Ctx, rt: string, client: string): Promise<CastReportCheck> {
  const bad = { ok: false, status: 401, error: 'invalid' } as const;
  if (!castReceiverAppId(ctx) || !CAST_REPORT_RE.test(rt)) return bad;
  const [body, sig] = rt.split('.') as [string, string];
  const want = Buffer.from(reportSig(ctx, body));
  const got = Buffer.from(sig);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return bad;
  let c: CastReportClaims;
  try { c = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as CastReportClaims; } catch { return bad; }
  if (c?.v !== 1 || !Number.isFinite(c.exp) || c.exp <= Date.now() || typeof c.c !== 'string' || typeof c.u !== 'string') return bad;
  const idx = await ctx.kv.get(idxKey(c.u, c.c)); // gone = revoked or expired
  const hash = idx ? (JSON.parse(idx) as IdxEntry).hash : undefined;
  const raw = hash ? await ctx.kv.get(dataKey(hash)) : null;
  const rec = raw ? (JSON.parse(raw) as CastRecord) : null;
  if (!hash || !rec || rec.exp <= Date.now() || (rec.kind ?? 'media') !== 'media' || rec.via === 'airplay') return bad;
  if (rec.userId !== c.u || rec.profileId !== c.p || rec.deviceId !== c.d || rec.itemId !== c.i || rec.mediaSourceId !== c.ms || rec.playSessionId !== c.ps) return bad;
  // the receiver that streams this token: the address its first media fetch pinned
  if ((await ctx.kv.get(pinKey(hash))) !== client) return bad;
  const owner = await liveOwner(ctx, rec);
  if (!owner) return bad;
  // a queued next episode reports nothing while the cast it follows still plays (its preload is not a stream of its own)
  if (await predecessorPlays(ctx, rec)) return { ok: false, status: 409, error: 'predecessor_live' };
  return { ok: true, claims: c, user: owner.user, prof: owner.prof, jfUser: jfUserFor(owner.user, owner.prof) };
}

// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { clearHint } from '#lib/gate';
import type { PermKey } from '#lib/perms';
import type { AreaKey } from '#lib/capabilities';
import { tellAppSession } from '#lib/native/sessionSync';

export class ApiError extends Error {
  constructor(public status: number, public body: any) {
    super(`API ${status}`);
  }
}
/** the backend's error code of a failed call (`{ "error": "name_taken" }`), undefined for anything else */
export function apiCode(e: unknown): string | undefined {
  if (!(e instanceof ApiError)) return undefined;
  const c = (e.body as { error?: unknown } | null)?.error;
  return typeof c === 'string' ? c : undefined;
}

let csrf = '';
/** a burst of parallel requests all hit the same 401: the app hears the sign-out once; a successful sign-in (setCsrf) arms it again */
let signOutTold = false;
export const setCsrf = (t: string) => { signOutTold = false; return (csrf = t); };
/** for requests outside api() (the player's start-time report: a keepalive fetch that must never redirect on 401) */
export const getCsrf = () => csrf;
/** id of the profile the page loaded with; sent as x-ff-profile so the backend can detect a profile switch in another tab */
let activeProfile = '';
export const setActiveProfile = (id: string | null | undefined) => (activeProfile = id ?? '');
export const getActiveProfile = () => activeProfile;
/** the active profile's display name (only for texts the viewer sees, e.g. the TV's "Cast from Anna's phone"; never sent anywhere as an identifier) */
let activeProfileName = '';
export const setActiveProfileName = (name: string | null | undefined) => (activeProfileName = name ?? '');
export const getActiveProfileName = () => activeProfileName;

/** set while keepaliveDuring() runs: every request started meanwhile survives page unload */
let forceKeepalive = false;
/** Runs fn with keepalive on for every api() call it starts synchronously (commits flushed on pagehide / reload). */
export function keepaliveDuring<T>(fn: () => T): T {
  const prev = forceKeepalive;
  forceKeepalive = true;
  try { return fn(); } finally { forceKeepalive = prev; }
}

/**
 * The 401 path of every API call (a call that does not go through api(), like the live list's ETag fetch, calls it too): the session is
 * gone, so the app hears the sign-out, the hint is dropped and the page goes to the sign-in (a TV re-pairs). Never resolves when it
 * redirects; returns at once for any other status, a `reauth_required` 401 (the caller starts that) and the public pages.
 */
export async function sessionGone(status: number, json: any): Promise<void> {
  // public pages (invite, TV pairing, waiting room, restore, setup, the in-app sign-in and reset, the e-mail links) handle a 401 themselves: no redirect loop
  // 401 reauth_required: the session is fine, only a sensitive action wants a fresh sign-in; the caller starts it (lib/account/reauth.ts)
  if (status === 401 && json?.error !== 'reauth_required' && !location.pathname.startsWith('/invite/') && location.pathname !== '/tv' && location.pathname !== '/pending' && location.pathname !== '/restore' && location.pathname !== '/setup' && location.pathname !== '/login' && location.pathname !== '/reset' && location.pathname !== '/confirm-email' && location.pathname !== '/mail/unsubscribe') {
    if (!signOutTold) { signOutTold = true; void tellAppSession(null); } // the Android app's own cast must not stay controllable for whoever signs in next (fire and forget; no-op outside the app / with API 1)
    clearHint(); // the session is gone: the next start must not render early with this account's hint/profile
    location.href = localStorage.getItem('ff_tv_device') ? '/tv' : '/auth/login'; // a TV re-pairs instead of typing a login
    await new Promise(() => undefined);
  }
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; signal?: AbortSignal; /** survive page unload (progress/stop reports) */ keepalive?: boolean; /** a raw body (an image upload) sent as is with its own content-type instead of JSON */ raw?: Blob; /** extra request headers (never the CSRF or profile header) */ headers?: Record<string, string> } = {}): Promise<T> {
  const res = await fetch(path, {
    method: opts.method ?? 'GET',
    credentials: 'same-origin',
    signal: opts.signal,
    keepalive: opts.keepalive || forceKeepalive || undefined,
    headers: { ...(opts.raw ? { 'content-type': opts.raw.type } : opts.body === undefined ? {} : { 'content-type': 'application/json' }), ...opts.headers, 'x-csrf-token': csrf, ...(activeProfile ? { 'x-ff-profile': activeProfile } : {}) },
    body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
  const text = await res.text();
  let json: any = null;
  // an error page of a proxy (a 401, a 413 "Request Entity Too Large") is not JSON: the status still reaches the caller as an ApiError
  try { json = text ? JSON.parse(text) : null; } catch (e) { if (res.ok) throw e; }
  await sessionGone(res.status, json);
  if (res.status === 409 && json?.error === 'profile_required' && !/^\/(profiles|invite\/|tv$)/.test(location.pathname)) {
    location.href = '/profiles'; // no profile chosen (yet) for this session
    await new Promise(() => undefined);
  }
  if (res.status === 409 && json?.error === 'profile_changed') {
    // the profile was switched in another tab: reload once (the guard avoids reload loops)
    let again = false;
    try { again = sessionStorage.getItem('ff_profile_reload') === '1'; sessionStorage.setItem('ff_profile_reload', '1'); setTimeout(() => { try { sessionStorage.removeItem('ff_profile_reload'); } catch { /* ignore */ } }, 5000); } catch { /* ignore */ }
    if (!again) { location.reload(); await new Promise(() => undefined); }
  }
  if (!res.ok) throw new ApiError(res.status, json);
  return json as T;
}

export const img = (id: string, w = 300) => `/media/Items/${id}/Images/Primary?maxWidth=${w}&quality=85`;
export const backdrop = (id: string, w = 1600) => `/media/Items/${id}/Images/Backdrop?maxWidth=${w}&quality=80`;
export type ImageKind = 'Primary' | 'Backdrop';
/** `srcset` value (`<url> <w>w, …`) for an item image; widths are de-duplicated and sorted, URLs are identical to img()/backdrop() so they share the cache. */
export function srcset(kind: ImageKind, id: string, widths: readonly number[]): string {
  const ws = [...new Set(widths.filter((w) => Number.isFinite(w) && w > 0).map(Math.round))].sort((a, b) => a - b);
  return ws.map((w) => `${kind === 'Primary' ? img(id, w) : backdrop(id, w)} ${w}w`).join(', ');
}
/** Row card thumbs; `CARD_SIZES` mirrors the slot widths of Row.svelte (--n = 2.4 / 3 / 4 / 5 / 6 at 0 / 560 / 800 / 1100 / 1400px, minus padding and gaps). */
export const CARD_WIDTHS = [320, 520, 780] as const;
export const CARD_SIZES = '(min-width: 1400px) 16vw, (min-width: 1100px) 19vw, (min-width: 800px) 24vw, (min-width: 560px) 31vw, 40vw';
/** full-bleed hero backdrop */
export const HERO_WIDTHS = [800, 1280, 1920] as const;
/** ItemModal backdrop (dialog is min(880px, 96vw) wide) */
export const MODAL_WIDTHS = [640, 960, 1440] as const;
export const MODAL_SIZES = '(min-width: 920px) 880px, 96vw';
export const logoUrl = (id: string) => `/media/Items/${id}/Images/Logo?maxWidth=700&quality=90`;
export const ticksToSec = (t: number) => t / 10_000_000;
export const secToTicks = (s: number) => Math.floor(s * 10_000_000);
export const fmtMin = (ticks?: number) => (ticks ? `${Math.round(ticks / 600_000_000)} Min.` : '');
export const fmtClock = (s: number) => {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = Math.floor(s % 60);
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(x).padStart(2, '0')}`;
};

export interface Item {
  id: string; name: string; type: string; year?: number; overview?: string; runtimeTicks?: number;
  seriesId?: string; seriesName?: string; seasonId?: string; indexNumber?: number; parentIndexNumber?: number;
  genres: string[]; rating?: string; communityRating?: number; premiereDate?: string; image: boolean; backdrop: boolean; logo: boolean; trailers?: number; caption?: string;
  played: boolean; favorite: boolean; positionTicks: number; playedPercentage?: number; lastPlayedDate?: string;
  langs?: { audio: string[]; subs: string[] };
  /** when the title was added to the library (ISO; both media servers) – "Neu seit N Tagen" on the new-titles page */
  dateCreated?: string;
  /** Jellyfin DateLastMediaAdded (ISO) – newest child for series */
  lastAdded?: string; childCount?: number; unplayedCount?: number;
  /** only on /api/library/trending: number of distinct viewers this week */
  viewers?: number;
  /** recommendation engine v2: why the title is in a row (seed + up to two shared traits); see lib/reason.ts */
  reason?: Reason;
}
export interface Reason { seed: { id: string; name: string } | null; traits: string[] }
export interface Me { id: string; name: string; role: string; roleLabel: string; isAdmin: boolean; csrfToken: string; deviceApproved: boolean; tv: boolean; profile?: MeProfile | null; profileRequired?: boolean; profileCount?: number; profileChosen?: boolean; downloads?: { allowed: boolean; max: number };
  /** effective UI language (profile → instance default → 'de'); see docs/i18n.md */ language?: string;
  /** false = the active profile never chose a language (first-login picker); absent on older servers */ languageChosen?: boolean;
  /** instance default language */ defaultLanguage?: string;
  /** false = no admin stored the instance language yet (asked once) */ defaultLanguageSet?: boolean;
  /** browser language from Accept-Language when supported, else null */ suggestedLanguage?: string | null;
  /** the active profile is a kids profile (kids home, no social features); absent on older servers */ kids?: boolean;
  /** false = the active profile never finished /welcome (absent = onboarded) */ onboarded?: boolean;
  /** media server kind + capabilities (see lib/capabilities.ts); absent on older servers = everything supported */ server?: { kind: string; capabilities?: unknown };
  /** optional services of this instance (lib/capabilities.ts featuresFrom); absent on older servers = everything on */ features?: { requests?: boolean; postplay?: boolean; livetv?: boolean }, /** TV app only: this paired TV opens Live TV at start (devices.start_live, admin sets it) */ startLive?: boolean, /** the acting profile's effective rights (lib/perms.ts permsFrom); absent = everything allowed */ perms?: Partial<Record<PermKey, boolean>>,
  /** the parts of the app the profile may use (lib/capabilities.ts areasFrom, roles redesign §4.6); absent = all on */ areas?: Partial<Record<AreaKey, boolean>> }
/** GET /api/account (owner profile only): the person's own account for /me/account */
export interface Account {
  name: string;
  /** read-only here (changed on the sign-in page) */
  email: string | null;
  avatar: string;
  /** 2FA devices at Authentik; null = no Authentik API or Authentik unreachable */
  mfa: { totp: boolean; webauthn: boolean; static: boolean } | null;
  /** Authentik's user settings page; null when the sign-in is not Authentik */
  manageUrl: string | null;
  /** epoch ms until which sensitive actions need no new sign-in; null = sign in again first */
  reauthUntil: number | null;
  /** the masked new address of an e-mail change whose link was not opened yet (Block 23 phase 3) */
  emailChangePending?: string | null;
}
/** GET /api/account/security: the second factors and what the security section can offer */
export interface AccountSecurity {
  mfa: { totp: boolean; webauthn: boolean; static: boolean } | null;
  devices: Array<{ id: string; type: 'totp' | 'static' | 'webauthn'; name: string; lastUsed: string | null }>;
  /** `in-app`: passkeys are created on FriendFlix's own page; else on the sign-in page */
  passkeySetup: 'in-app' | 'sign-in page';
  /** the e-mail change flow exists in Authentik */
  emailChange: boolean;
  emailChangePending: string | null;
  /** the Authentik username (null: not readable right now) and whether it can be changed here */
  username?: string | null;
  usernameChange?: boolean;
  /** why Authentik could not be read: the service token was refused, no answer, something else, or no Authentik API at all */
  problem?: 'service_token' | 'unreachable' | 'error' | 'not_configured' | null;
}
/** GET /api/devices: the account's own devices */
/** what kind of client a device is (from its user agent; null until known) */
export type ClientKind = 'web' | 'tizen' | 'webos' | 'firetv' | 'desktop' | 'android';
/** `label` is the auto-detected label and `name` the user's own name; show `deviceName(d, tf)` (#lib/handoff/deviceName), never `label` alone */
/** `ha`: the device is reported to Home Assistant (its own opt-in; only offered while the integration is on) */
export interface OwnDevice { id: string; label: string; name: string | null; kind: ClientKind | null; approved: boolean; current: boolean; created_at: string; last_seen: string; ha: boolean }
/** the whole answer of GET /api/devices: `haEnabled` = the Home Assistant integration is switched on in Admin */
export interface OwnDevices { devices: OwnDevice[]; haEnabled: boolean }
/** PUT /api/devices/:id/ha: report one own device to Home Assistant or stop (409 `ha_off` for `on` while the integration is off) */
export const setDeviceHa = (id: string, on: boolean): Promise<{ ok: true; ha: boolean }> =>
  api<{ ok: true; ha: boolean }>(`/api/devices/${encodeURIComponent(id)}/ha`, { method: 'PUT', body: { on } });
export interface MeProfile { id: string; name: string; avatar: string; isOwner: boolean; kids?: boolean; /** parental cap of a kids profile (0/6/12) */ maxRating?: number }

// ---- shared item cache: the modal / item page render instantly from what a card already had, then revalidate ----
/** detail response of GET /api/items/:id (the item plus per-profile state) */
export interface ItemDetail { item: Item; inWatchlist?: boolean; thumb?: number; langs?: { audio: string[]; subs: string[] } }
type Cached = { item: Item; detail?: ItemDetail; at: number };
const ITEM_TTL = 10 * 60_000, ITEM_MAX = 400;
const itemCache = new Map<string, Cached>();
function putCached(id: string, c: Cached) {
  itemCache.delete(id); // re-insert = most recently used
  itemCache.set(id, c);
  if (itemCache.size > ITEM_MAX) itemCache.delete(itemCache.keys().next().value!);
}
/**
 * Remember an item a card/row already has (call on hover/focus/click of a card). Never downgrades a fuller cached detail:
 * the card's copy only refreshes the item fields. Ignores anything without an id.
 */
export function primeItem(item: Item | null | undefined, now = Date.now()): void {
  if (!item || typeof item.id !== 'string' || !item.id || typeof item.name !== 'string') return;
  const old = itemCache.get(item.id);
  putCached(item.id, { item: old?.detail ? { ...old.detail.item, ...item, langs: item.langs ?? old.detail.item.langs } : item, detail: old?.detail, at: now });
}
/** Store a full detail response (DetailView after GET /api/items/:id). */
export function primeDetail(d: ItemDetail | null | undefined, now = Date.now()): void {
  if (!d?.item?.id) return;
  putCached(d.item.id, { item: d.item, detail: d, at: now });
}
/** Cached item for an id (fresh within 10 min), or undefined. Render it immediately, then revalidate with the API. */
export function cachedItem(id: string, now = Date.now()): Item | undefined {
  const c = itemCache.get(id);
  if (!c) return undefined;
  if (now - c.at > ITEM_TTL) { itemCache.delete(id); return undefined; }
  return c.item;
}
/** Cached full detail (watchlist/thumb/langs included) when one was loaded recently, else undefined. */
export function cachedDetail(id: string, now = Date.now()): ItemDetail | undefined {
  const c = itemCache.get(id);
  if (!c?.detail || now - c.at > ITEM_TTL) return undefined;
  return { ...c.detail, item: c.item };
}
/** The viewer rated a title somewhere (hover card, detail view): patch the cached detail so the next render shows it (freshness unchanged). */
export function setCachedThumb(id: string, thumb: number): void {
  const c = itemCache.get(id);
  if (c?.detail) itemCache.set(id, { ...c, detail: { ...c.detail, thumb } });
}
/** Drop cached entries (tests, profile switch). */
export function clearItemCache(): void { itemCache.clear(); }

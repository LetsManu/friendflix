// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Ctx } from './ctx.js';
import { msg, userLanguage, type Language } from './i18n.js';

export type ClientKind = 'web' | 'tizen' | 'webos' | 'firetv' | 'desktop' | 'android';

/** Which kind of client a user agent belongs to (a display hint for the account's own devices; precedence as listed). */
export function clientKind(ua: string): ClientKind {
  if (ua.includes(' FriendFlixFireTV/')) return 'firetv';
  if (ua.includes(' FriendFlixTizen/') || (ua.includes('Tizen') && ua.includes('SMART-TV'))) return 'tizen';
  if (ua.includes('Web0S')) return 'webos';
  if (ua.includes(' FriendFlixDesktop/')) return 'desktop';
  if (ua.includes(' FriendFlixAndroid/')) return 'android';
  return 'web';
}

/** first match wins: more specific markers before the engines they build on (Opera and Edge before Chrome, Chrome before Safari) */
const BROWSERS: [RegExp, string][] = [
  [/ FriendFlixDesktop\//, 'FriendFlix Desktop'],
  [/ FriendFlixAndroid\//, 'FriendFlix App'],
  [/ (?:Edg|EdgA|EdgiOS)\//, 'Edge'],
  [/ (?:OPR|OPiOS|OPT)\//, 'Opera'],
  [/ SamsungBrowser\//, 'Samsung Internet'],
  [/ (?:Firefox|FxiOS)\//, 'Firefox'],
  [/ (?:Chrome|CriOS)\//, 'Chrome'],
  [/ Safari\//, 'Safari'],
];
/** iPhone and iPad before macOS (their user agents say "like Mac OS X"), Android and ChromeOS before Linux */
const SYSTEMS: [RegExp, string][] = [
  [/Windows/, 'Windows'], [/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/CrOS/, 'ChromeOS'], [/Mac OS X/, 'macOS'], [/Linux/, 'Linux'],
];
/** TVs, streaming sticks and consoles (brand names stay as they are in every language); null = a generic smart TV (`device.smartTv`) */
const TVS: [RegExp, string | null][] = [
  [/ FriendFlixFireTV\/|; AFT/, 'Fire TV'],
  [/Tizen/, 'Samsung TV'],
  [/Web0S|webOS/, 'LG TV'],
  [/CrKey\//, 'Chromecast'],
  [/Xbox/, 'Xbox'],
  [/PlayStation/, 'PlayStation'],
  [/AppleTV|tvOS/, 'Apple TV'],
  [/VIDAA/, 'Hisense TV'],
  [/Android.*(?:\bTV\b|BRAVIA|GoogleTV|AndroidTV)/, 'Android TV'],
  [/SMART-TV|SmartTV|HbbTV|NetCast|NETTV/, null],
];
const first = <T>(list: [RegExp, T][], ua: string): [T] | null => { for (const [re, v] of list) if (re.test(ua)) return [v]; return null; };

/** The name of a TV, streaming stick or console from its user agent; null when it is none of them. */
export function tvLabel(ua: string, lang: Language = 'de'): string | null {
  const tv = first(TVS, ua);
  return tv ? (tv[0] ?? msg(lang, 'device.smartTv')) : null;
}

/** Device name from the user agent, in the account's language: a TV by its brand, anything else "<browser or app> auf <system>". */
export function deviceLabel(ua: string, lang: Language = 'de'): string {
  const tv = tvLabel(ua, lang);
  if (tv) return tv;
  const browser = first(BROWSERS, ua)?.[0] ?? 'Browser';
  const os = first(SYSTEMS, ua)?.[0] ?? msg(lang, 'device.unknownOs');
  return msg(lang, 'device.label', { browser, os }).slice(0, 60);
}

/**
 * Stores the kind and the label of the device when they differ from the stored ones (one conditional update), so a device
 * named before a browser or TV was recognised gets its right name on its next open. The name a person gave it (`devices.name`)
 * is never touched. Only a browser's or web view's user agent (`Mozilla/…`) renames: the native players' own HTTP clients
 * say nothing about the device. A TV paired by code (`tv-…`) only ever takes a TV name.
 * `keepSpecific` (GET /api/me): never downgrade a stored kind to `web`; the native players call /api/me with their own HTTP
 * client (OkHttp, reqwest) and the WebView's cookie, which says nothing about the device.
 */
export async function noteClientKind(ctx: Pick<Ctx, 'db'>, userId: string, deviceId: string, ua: string, keepSpecific = false): Promise<void> {
  let label: string | null = null;
  if (ua.startsWith('Mozilla/')) {
    const lang = await userLanguage(ctx, userId);
    label = deviceId.startsWith('tv-') ? tvLabel(ua, lang) : deviceLabel(ua, lang);
  }
  const guard = keepSpecific ? " and (client is null or client = 'web' or $3 <> 'web')" : '';
  await ctx.db.query(
    `update devices set client = $3, label = coalesce($4, label) where user_id = $1 and device_id = $2${guard}`
      + ' and (client is distinct from $3 or ($4::text is not null and label is distinct from $4))',
    [userId, deviceId, clientKind(ua), label],
  );
}

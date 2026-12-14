// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/db.js';
import { clientKind, deviceLabel } from '../src/deviceKind.js';
import { makeEnv, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(async () => { const e = env; env = undefined as unknown as TestEnv; await e?.close(); });

const LG = 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/94.0 Safari/537.36 WebAppManager';
const TIZEN = 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) 76.0.3809.146/6.0 TV Safari/537.36';
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 FriendFlixDesktop/1.2.0';

describe('clientKind', () => {
  it('maps every shell', () => {
    const rows: [string, string][] = [
      ['Mozilla/5.0 (Linux; Android 9; AFTMM) AppleWebKit/537.36 Chrome/110.0 Safari/537.36 FriendFlixAndroid/2.0.0 FriendFlixFireTV/1.4.0', 'firetv'],
      [TIZEN, 'tizen'],
      ['Mozilla/5.0 (Linux; Tizen 7.0) AppleWebKit/537.36 FriendFlixTizen/2.0', 'tizen'],
      [LG, 'webos'],
      [DESKTOP, 'desktop'],
      ['Mozilla/5.0 (Linux; Android 14; Pixel) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36 FriendFlixAndroid/2.0.0', 'android'],
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1', 'web'],
      ['', 'web'],
    ];
    for (const [ua, kind] of rows) expect(clientKind(ua), ua).toBe(kind);
  });
});

const OPERA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 OPR/115.0.0.0';
const EDGE = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0';

describe('deviceLabel', () => {
  it('names browsers, systems, apps and TVs', () => {
    const rows: [string, string][] = [
      [OPERA, 'Opera auf Windows'],
      [EDGE, 'Edge auf Windows'],
      ['Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36 EdgA/130.0.0.0', 'Edge auf Android'],
      ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36 OPR/85.0.0.0', 'Opera auf Android'],
      ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36', 'Chrome auf Android'],
      ['Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36', 'Samsung Internet auf Android'],
      ['Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0', 'Firefox auf Windows'],
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1', 'Safari auf iPhone'],
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0 Mobile/15E148 Safari/604.1', 'Chrome auf iPhone'],
      ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15', 'Safari auf macOS'],
      ['Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', 'Chrome auf ChromeOS'],
      [DESKTOP, 'FriendFlix Desktop auf Windows'],
      ['Mozilla/5.0 (Linux; Android 14; Pixel) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36 FriendFlixAndroid/2.0.0', 'FriendFlix App auf Android'],
      ['Mozilla/5.0 (Linux; Android 9; AFTMM) AppleWebKit/537.36 Chrome/110.0 Safari/537.36 FriendFlixAndroid/2.0.0 FriendFlixFireTV/1.4.0', 'Fire TV'],
      [TIZEN, 'Samsung TV'],
      [LG, 'LG TV'],
      ['Mozilla/5.0 (Linux; Android 10; BRAVIA 4K VH2 Build/QTG3.200305.006.S292) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36', 'Android TV'],
      ['Mozilla/5.0 (Linux; Android 11; SHIELD Android TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36', 'Android TV'],
      ['Mozilla/5.0 (X11; Linux armv7l) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 CrKey/1.56.500000', 'Chromecast'],
      ['Mozilla/5.0 (Linux; VIDAA 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/88.0 Safari/537.36', 'Hisense TV'],
      ['Mozilla/5.0 (Linux; U; HbbTV/1.5.1 (+DRM; Philips; TPM191E; ; ; ) ) AppleWebKit/537.36 Chrome/96.0 Safari/537.36', 'Smart-TV'],
      ['Mozilla/5.0 (Windows NT 10.0; Win64; x64; Xbox; Xbox Series X) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Edge/44.18363.8131', 'Xbox'],
      ['Mozilla/5.0 (PlayStation; PlayStation 5/6.50) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.0 Safari/605.1.15', 'PlayStation'],
    ];
    for (const [ua, label] of rows) expect(deviceLabel(ua), ua).toBe(label);
    expect(deviceLabel(OPERA, 'en')).toBe('Opera on Windows');
    expect(deviceLabel('Mozilla/5.0 (Linux; U; HbbTV/1.5.1) Safari/537.36', 'en')).toBe('Smart TV');
  });
});

describe('device client kind in the database', () => {
  // log in through the callback only (no /api/me), with the given user agent and device cookie
  const callbackLogin = async (ua: string, dev?: string) => {
    const l = await env.app.inject('/auth/login?classic=1');
    const state = l.cookies.find((x) => x.name === 'ff_oidc')!.value;
    const cb = await env.app.inject({ url: `/auth/callback?state=${state}&code=c`, headers: { 'user-agent': ua }, cookies: { ...(dev ? { ff_dev: dev } : {}), ff_oidc: state } });
    expect(cb.statusCode).toBe(302);
    return cb.cookies.find((x) => x.name === 'ff_dev')!.value;
  };

  it('registration stores the kind (new device and existing device)', async () => {
    env = await makeEnv();
    const dev = await callbackLogin(LG); // new device branch, nothing else touched the row yet
    expect((await env.pool.query('select client from devices')).rows).toEqual([{ client: 'webos' }]);
    await callbackLogin(DESKTOP, dev); // the same device registers again (existing branch)
    expect((await env.pool.query('select client from devices')).rows).toEqual([{ client: 'desktop' }]);
  });

  it('/api/me never downgrades a stored kind to web, but fills an empty one', async () => {
    env = await makeEnv();
    const s = await env.login();
    const me = (ua?: string) => env.app.inject({ url: '/api/me', cookies: s.cookies, ...(ua === undefined ? {} : { headers: { 'user-agent': ua } }) });
    const stored = async () => (await env.pool.query('select client from devices')).rows[0].client;
    await env.pool.query("update devices set client = 'firetv'");
    for (const ua of ['okhttp/4.12.0', '']) {
      expect((await me(ua)).statusCode).toBe(200);
      expect(await stored()).toBe('firetv');
    }
    await me(DESKTOP); // a specific kind may still correct a specific kind
    expect(await stored()).toBe('desktop');
    await env.pool.query('update devices set client = null');
    await me('okhttp/4.12.0'); // nothing stored yet: set, even to web
    expect(await stored()).toBe('web');
  });

  it('TV claim stores the kind', async () => {
    env = await makeEnv();
    const s = await env.login();
    const c = (await env.app.inject({ method: 'POST', url: '/api/tv/code' })).json();
    const pair = await env.app.inject({ method: 'POST', url: '/api/tv/pair', cookies: s.cookies, headers: { 'x-csrf-token': s.csrf }, payload: { code: c.code } });
    expect(pair.statusCode).toBe(200);
    const claim = await env.app.inject({ method: 'POST', url: '/api/tv/claim', headers: { 'user-agent': TIZEN }, payload: { code: c.code, pollToken: c.pollToken } });
    expect(claim.statusCode).toBe(200);
    expect((await env.pool.query("select client from devices where device_id like 'tv-%'")).rows).toEqual([{ client: 'tizen' }]);
  });

  it('/api/me corrects a stored kind', async () => {
    env = await makeEnv();
    const s = await env.login();
    await env.pool.query("update devices set client = 'web'");
    const me = await env.app.inject({ url: '/api/me', cookies: s.cookies, headers: { 'user-agent': DESKTOP } });
    expect(me.statusCode).toBe(200);
    expect((await env.pool.query('select client from devices')).rows).toEqual([{ client: 'desktop' }]);
  });

  it('migration 46 is rerunnable', async () => {
    env = await makeEnv();
    await env.pool.query('delete from schema_migrations where version >= 46');
    await migrate(env.pool);
    const cols = await env.pool.query("select column_name from information_schema.columns where table_name='devices' and column_name in ('client','name')");
    expect(cols.rowCount).toBe(2);
    expect((await env.pool.query("select to_regclass('handoff_recent') r")).rows[0].r).not.toBeNull();
  });
});

describe('device names follow the client on the next open', () => {
  it('/api/me renames a device whose label is outdated, never the name the person gave it', async () => {
    env = await makeEnv();
    const s = await env.login();
    const me = (ua: string) => env.app.inject({ url: '/api/me', cookies: s.cookies, headers: { 'user-agent': ua } });
    const row = async () => (await env.pool.query('select label, name from devices')).rows[0];
    await env.pool.query("update devices set label = 'Chrome auf Windows', client = 'web'");
    expect((await me(OPERA)).statusCode).toBe(200);
    expect(await row()).toEqual({ label: 'Opera auf Windows', name: null });
    await env.pool.query("update devices set name = 'Arbeitszimmer'");
    await me(EDGE);
    expect(await row()).toEqual({ label: 'Edge auf Windows', name: 'Arbeitszimmer' });
  });

  it('a request without a browser user agent (native player, curl) keeps the label', async () => {
    env = await makeEnv();
    const s = await env.login();
    await env.pool.query("update devices set label = 'Fire TV', client = 'firetv'");
    for (const ua of ['okhttp/4.12.0', 'curl/8', '']) {
      expect((await env.app.inject({ url: '/api/me', cookies: s.cookies, headers: { 'user-agent': ua } })).statusCode).toBe(200);
      expect((await env.pool.query('select label, client from devices')).rows[0]).toEqual({ label: 'Fire TV', client: 'firetv' });
    }
  });

  it('a paired TV gets its brand on claim and on open, and keeps the TV-mode name when no brand is known', async () => {
    env = await makeEnv();
    const s = await env.login();
    const pairTv = async (ua: string) => {
      const c = (await env.app.inject({ method: 'POST', url: '/api/tv/code' })).json();
      expect((await env.app.inject({ method: 'POST', url: '/api/tv/pair', cookies: s.cookies, headers: { 'x-csrf-token': s.csrf }, payload: { code: c.code } })).statusCode).toBe(200);
      const claim = await env.app.inject({ method: 'POST', url: '/api/tv/claim', headers: { 'user-agent': ua }, payload: { code: c.code, pollToken: c.pollToken } });
      expect(claim.statusCode).toBe(200);
      return { ff_sid: claim.cookies.find((x) => x.name === 'ff_sid')!.value };
    };
    const tvLabel = async () => (await env.pool.query("select label from devices where device_id like 'tv-%' order by created_at desc limit 1")).rows[0].label;
    await pairTv(TIZEN);
    expect(await tvLabel()).toBe('Samsung TV');
    const tv = await pairTv('Mozilla/5.0 (Linux) AppleWebKit/537.36 Chrome/120.0 Safari/537.36');
    expect(await tvLabel()).toBe('Fernseher (TV-Modus)');
    await env.app.inject({ url: '/api/me', cookies: tv, headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36' } });
    expect(await tvLabel()).toBe('Fernseher (TV-Modus)'); // a TV-mode device only ever takes a TV name
    await env.app.inject({ url: '/api/me', cookies: tv, headers: { 'user-agent': LG } });
    expect(await tvLabel()).toBe('LG TV');
  });
});

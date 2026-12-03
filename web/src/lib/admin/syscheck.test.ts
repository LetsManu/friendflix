// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasKey, setLocale, trDynamic } from '#lib/i18n';
import de from '#lib/i18n/locales/de/index';
import en from '#lib/i18n/locales/en/index';
import es from '#lib/i18n/locales/es/index';
import fr from '#lib/i18n/locales/fr/index';
import it_ from '#lib/i18n/locales/it/index';
import pl from '#lib/i18n/locales/pl/index';
import tr_ from '#lib/i18n/locales/tr/index';
import {
  CHECK_GROUPS, CHECK_IDS, BROWSER_IDS, adviceTexts, cachedBrowserLines, cachedSystemcheck, checkedAtText, countLines, docsHref, forgetSystemcheck, isNewer, lineText, mergeLines, rememberBrowserLines, rememberSystemcheck, settingHref, statusIcon,
  loadSystemcheck, statusTone, summaryOf, type CheckLine, type CheckStatus, type SystemcheckResult,
} from './syscheck';
import { mediaErrorText } from './mediaserver/model';

afterEach(async () => { await setLocale('de'); });

const counts = (o: Partial<Record<CheckStatus, number>>): Record<CheckStatus, number> => ({ ok: 0, warning: 0, problem: 0, not_set_up: 0, unknown: 0, ...o });
const ln = (o: Partial<CheckLine> & Pick<CheckLine, 'id' | 'status'>): CheckLine => ({ group: o.id.split('.')[0] as CheckLine['group'], runs: 'server', ...o });

describe('Systemcheck texts', () => {
  it('core.mail comes right after core.env', () => {
    expect(CHECK_IDS.indexOf('core.mail')).toBe(CHECK_IDS.indexOf('core.env') + 1);
  });

  it('the mail line: its title, a last failure names the code sentence and the SMTP status', () => {
    const t = lineText(ln({ id: 'core.mail', status: 'warning', cause: 'mail_last_failed', fix: 'mail_last_failed', params: { code: 'recipient_refused', smtp: 550 } }));
    expect(t.label).toBe('E-Mail-Versand');
    expect(t.cause).toContain(trDynamic('settings.mail.code.recipient_refused'));
    expect(t.cause).toContain('SMTP 550');
    expect(t.cause).not.toContain('{');
    // without a status, and with a code of another form: the generic sentence, never the raw code
    const bare = lineText(ln({ id: 'core.mail', status: 'warning', cause: 'mail_last_failed', fix: 'mail_last_failed', params: { code: 'Weird Code' } }));
    expect(bare.cause).toContain(trDynamic('settings.mail.code.unexpected'));
    expect(bare.cause).not.toContain('SMTP');
    expect(lineText(ln({ id: 'core.mail', status: 'problem', cause: 'mail_no_user', fix: 'mail_no_user' })).fix).toContain('MAIL_SMTP_USER');
  });

  it('lineText of a known cause and fix', () => {
    const t = lineText(ln({ id: 'core.database', status: 'problem', cause: 'db_down', fix: 'db_down' }));
    expect(t.label).toBe('Datenbank');
    expect(t.cause).toBe('Die Datenbank antwortet nicht.');
    expect(t.fix.length).toBeGreaterThan(10);
    expect(t.fix).not.toContain('{');
  });

  it('Redis persistence: the warning says sign-ins do not survive a restart and links the compose lines; ok has no sentence', async () => {
    const warn = ln({ id: 'core.redisPersistence', status: 'warning', cause: 'redis_not_persistent', fix: 'redis_not_persistent', docs: 'operations.md#redis-volume-redis-data' });
    const t = lineText(warn);
    expect(t.label).toBe('Anmeldungen nach Neustart');
    expect(t.cause).toMatch(/^Anmeldungen überleben keinen Neustart/);
    expect(t.fix).toContain('redis-data');
    expect(docsHref(warn.docs!)).toBe('https://github.com/LetsManu/friendflix/blob/main/docs/operations.md#redis-volume-redis-data');
    const ok = lineText(ln({ id: 'core.redisPersistence', status: 'ok' }));
    expect(ok).toMatchObject({ label: 'Anmeldungen nach Neustart', cause: '', fix: '' });
    for (const lang of ['en', 'es', 'fr', 'it', 'pl', 'tr'] as const) {
      await setLocale(lang);
      const x = lineText(warn);
      expect(x.label.length, lang).toBeGreaterThan(5);
      expect(x.cause.length, lang).toBeGreaterThan(20);
      expect(x.fix, lang).toContain('redis-data');
      // on, but its last write failed: its own sentence, naming the volume
      const w = lineText(ln({ id: 'core.redisPersistence', status: 'warning', cause: 'redis_aof_write_failed', fix: 'redis_aof_write_failed' }));
      expect(w.cause.length, lang).toBeGreaterThan(20);
      expect(w.fix, lang).toContain('redis-data');
    }
  });

  it('an unknown cause or fix gives an empty text, never the raw code', () => {
    const t = lineText(ln({ id: 'core.database', status: 'problem', cause: 'no_such_code', fix: 'other_unknown' }));
    expect(t.cause).toBe('');
    expect(t.fix).toBe('');
  });

  it('a locked setting adds the .env sentence to the fix', () => {
    const t = lineText(ln({ id: 'signin.authentik', status: 'problem', cause: 'ak_token_invalid', fix: 'ak_token_invalid', settingKey: 'AUTHENTIK_API_TOKEN', locked: true }));
    expect(t.fix).toContain('.env');
    expect(t.fix).toContain('AUTHENTIK_API_TOKEN');
    // without its own fix sentence the .env sentence stands alone
    expect(lineText(ln({ id: 'core.publicUrl', status: 'problem', settingKey: 'PUBLIC_URL', locked: true })).fix).toContain('.env');
  });

  it('params are filled: numbers, the flow name, and missing ones never show as {n}', () => {
    expect(lineText(ln({ id: 'core.disk.downloads', status: 'warning', cause: 'disk_full', fix: 'disk_full', params: { pct: 93 } })).cause).toContain('93');
    expect(lineText(ln({ id: 'signin.flows', status: 'warning', cause: 'flow_missing', fix: 'flow_missing', params: { n: 1, flow: 'recovery' } })).cause).toContain('Passwort vergessen');
    const more = lineText(ln({ id: 'signin.flows', status: 'warning', cause: 'flow_missing', fix: 'flow_missing', params: { n: 3, flow: 'setup_totp' } }));
    expect(more.cause).toContain('Authenticator-App einrichten');
    expect(more.note).toContain('2');
    expect(lineText(ln({ id: 'media.playback', status: 'warning', cause: 'playback_failed', fix: 'playback_failed' })).cause).not.toMatch(/\{\w+\}/);
  });

  it('follows the language', async () => {
    await setLocale('en');
    expect(lineText(ln({ id: 'core.database', status: 'problem', cause: 'db_down' })).label).toBe('Database');
    expect(summaryOf(counts({ problem: 1 })).text).toBe('1 problem');
  });

  it('every catalogue line, group and status has a text', () => {
    for (const id of CHECK_IDS) expect(lineText(ln({ id, status: 'ok' })).label, id).not.toBe('');
    for (const g of CHECK_GROUPS) expect(hasKey(`syscheck.group.${g}`), g).toBe(true);
    for (const s of ['ok', 'warning', 'problem', 'not_set_up', 'unknown'] as const) {
      expect(hasKey(`syscheck.status.${s}`), s).toBe(true);
      expect(statusIcon(s)).not.toBe('');
    }
  });
});

describe('encoder advice', () => {
  it('every further advice item has its own cause and fix sentence; the first is the line\'s own; unknown codes are dropped', () => {
    const l = ln({ id: 'media.encoder', status: 'warning', cause: 'hevc_failed', fix: 'hevc_failed', params: { advice: 'hevc_failed,no_tonemap,bogus_code,downmix_plain' } });
    const a = adviceTexts(l);
    expect(a).toHaveLength(2);
    expect(a[0]!.cause).toContain('Tone-Mapping ist aus');
    expect(a[0]!.fix).toContain('Tone-Mapping aktivieren');
    expect(a[1]!.cause).toContain('Stereo-Downmix');
    expect(a[1]!.fix).toContain('Dave750');
    expect(adviceTexts(ln({ id: 'media.encoder', status: 'ok' }))).toEqual([]);
    expect(adviceTexts(ln({ id: 'core.env', status: 'warning', params: { advice: 'a,no_tonemap' } }))).toEqual([]);
  });
});

describe('remembered answer (stale-while-revalidate)', () => {
  const res = (at: string): SystemcheckResult => ({ at, lines: [ln({ id: 'core.database', status: 'problem', cause: 'db_down' })], counts: counts({ problem: 1 }) });
  afterEach(() => { forgetSystemcheck(); vi.unstubAllGlobals(); });

  it('keeps the newest answer and never goes back to an older one', () => {
    expect(cachedSystemcheck()).toBeNull();
    rememberSystemcheck(res('2026-11-14T09:00:00.000Z'));
    rememberSystemcheck(res('2026-11-14T08:00:00.000Z'));
    expect(cachedSystemcheck()?.at).toBe('2026-11-14T09:00:00.000Z');
    expect(isNewer(res('2026-11-14T08:59:00.000Z'), res('2026-11-14T09:00:00.000Z'))).toBe(false);
    expect(isNewer(res('2026-11-14T09:00:00.000Z'), null)).toBe(true);
    rememberSystemcheck({ at: 5 } as unknown as SystemcheckResult); // wrong shape: ignored
    expect(cachedSystemcheck()?.at).toBe('2026-11-14T09:00:00.000Z');
  });

  it('survives a reload through sessionStorage; a broken or missing storage is no error', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
    rememberSystemcheck(res('2026-11-14T09:00:00.000Z'));
    const saved = store.get('ff-syscheck')!;
    forgetSystemcheck();
    store.set('ff-syscheck', saved);
    expect(cachedSystemcheck()?.lines[0]?.id).toBe('core.database');
    forgetSystemcheck();
    store.set('ff-syscheck', '{not json');
    expect(cachedSystemcheck()).toBeNull();
    vi.stubGlobal('sessionStorage', { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); } });
    expect(() => rememberSystemcheck(res('2026-11-14T10:00:00.000Z'))).not.toThrow();
    expect(cachedSystemcheck()?.at).toBe('2026-11-14T10:00:00.000Z');
  });

  it('the browser lines are remembered too (codes only), per tab, and forgotten with the answer', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
    expect(cachedBrowserLines()).toEqual([]);
    const hsts = ln({ id: 'proxy.headers', status: 'warning', cause: 'hsts_missing', fix: 'hsts_missing', docs: 'setup.md#6-nginx-proxy-manager-portal-proxy-host', runs: 'browser' });
    // a server line, a placeholder or a malformed entry is never kept as a browser line
    rememberBrowserLines([hsts, ln({ id: 'core.database', status: 'ok' }), { ...ln({ id: 'proxy.upload', status: 'unknown', runs: 'browser' }), placeholder: true }, null as unknown as CheckLine]);
    expect(cachedBrowserLines()).toEqual([hsts]);
    // a reload reads them back; a stored entry of the wrong shape is ignored
    const saved = store.get('ff-syscheck-browser')!;
    forgetSystemcheck();
    store.set('ff-syscheck-browser', saved);
    expect(cachedBrowserLines()).toEqual([hsts]);
    forgetSystemcheck();
    store.set('ff-syscheck-browser', '[{"id":"proxy.websocket"}]');
    expect(cachedBrowserLines()).toEqual([]);
    rememberBrowserLines([hsts]);
    forgetSystemcheck();
    expect(store.has('ff-syscheck-browser')).toBe(false);
    expect(cachedBrowserLines()).toEqual([]);
  });

  it('a stored entry with a malformed line is ignored, never thrown on in mergeLines', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
    forgetSystemcheck();
    const at = '2026-11-14T09:00:00.000Z';
    for (const lines of [[null], [{ id: 'core.database' }], [{ status: 'ok' }], [{ id: 7, status: 'ok' }], ['core.database']]) {
      store.set('ff-syscheck', JSON.stringify({ at, lines, counts: counts({}) }));
      expect(cachedSystemcheck(), JSON.stringify(lines)).toBeNull();
    }
    // and an answer of that shape is not remembered either
    rememberSystemcheck({ at, lines: [null], counts: counts({}) } as unknown as SystemcheckResult);
    expect(cachedSystemcheck()).toBeNull();
    expect(() => mergeLines(cachedSystemcheck()?.lines ?? [], [])).not.toThrow();
  });
});

describe('the time of the list', () => {
  it('checkedAtText: "geprüft um …" for a current answer, "Stand von …" once a reload failed', () => {
    const at = '2026-11-14T09:05:00.000Z';
    expect(checkedAtText(at, false)).toMatch(/^geprüft um \d{2}:\d{2}$/);
    expect(checkedAtText(at, true)).toMatch(/^Stand von \d{2}:\d{2}/);
    expect(checkedAtText(at, true)).toContain('veraltet');
  });
});

describe('Systemcheck links', () => {
  it('settingHref: the Live-TV settings tab for the livetv group, Admin → Settings otherwise; a bad key opens the settings only', () => {
    expect(settingHref('LIVETV_ENCODER', 'livetv')).toBe('/admin/livetv?tab=settings&setting=LIVETV_ENCODER');
    // the recording settings live on the Aufnahmen tab (fix round 1, W-I10)
    expect(settingHref('LIVETV_RECORD_LIMIT_GB', 'livetv')).toBe('/admin/livetv?tab=recordings&setting=LIVETV_RECORD_LIMIT_GB');
    expect(settingHref('AUTHENTIK_API_TOKEN', 'signin')).toBe('/admin/settings?setting=AUTHENTIK_API_TOKEN');
    expect(settingHref('PUBLIC_URL')).toBe('/admin/settings?setting=PUBLIC_URL');
    expect(settingHref('x"><script')).toBe('/admin/settings');
    expect(settingHref('lower_case')).toBe('/admin/settings');
  });

  it('docsHref builds the blob/main URL and refuses anything else', () => {
    expect(docsHref('setup.md#6-nginx-proxy-manager-portal-proxy-host')).toBe('https://github.com/LetsManu/friendflix/blob/main/docs/setup.md#6-nginx-proxy-manager-portal-proxy-host');
    expect(docsHref('operations.md')).toBe('https://github.com/LetsManu/friendflix/blob/main/docs/operations.md');
    expect(docsHref('../secrets.md')).toBe('');
    expect(docsHref('https://evil.example.com/x.md')).toBe('');
  });
});

describe('Systemcheck status and summary', () => {
  it('statusTone: problem red, warning yellow, not set up and unknown neutral', () => {
    expect(statusTone('ok')).toBe('ok');
    expect(statusTone('warning')).toBe('warn');
    expect(statusTone('problem')).toBe('err');
    expect(statusTone('not_set_up')).toBe('muted');
    expect(statusTone('unknown')).toBe('muted');
  });

  it('summaryOf: problems before warnings, plural; only not set up → Alles in Ordnung', () => {
    expect(summaryOf(counts({ problem: 2, warning: 1, ok: 9 }))).toEqual({ tone: 'err', text: '2 Probleme' });
    expect(summaryOf(counts({ problem: 1 }))).toEqual({ tone: 'err', text: '1 Problem' });
    expect(summaryOf(counts({ warning: 1, ok: 3 }))).toEqual({ tone: 'warn', text: '1 Warnung' });
    expect(summaryOf(counts({ warning: 4 }))).toEqual({ tone: 'warn', text: '4 Warnungen' });
    expect(summaryOf(counts({ not_set_up: 5, ok: 2, unknown: 1 }))).toEqual({ tone: 'ok', text: 'Alles in Ordnung' });
  });
});

describe('Systemcheck lines', () => {
  it('mergeLines keeps catalogue order, fills missing ids with placeholders, browser lines replace them', () => {
    const server = [ln({ id: 'media.server', status: 'ok' }), ln({ id: 'core.database', status: 'problem', cause: 'db_down' })];
    const browser: CheckLine[] = [{ id: 'proxy.websocket', group: 'proxy', status: 'ok', runs: 'browser' }];
    const m = mergeLines(server, browser);
    expect(m.map((l) => l.id)).toEqual([...CHECK_IDS]);
    expect(m.find((l) => l.id === 'core.database')?.status).toBe('problem');
    expect(m.find((l) => l.id === 'proxy.websocket')).toMatchObject({ status: 'ok', runs: 'browser' });
    // not run yet: unknown, without a cause, marked as placeholder
    expect(m.find((l) => l.id === 'proxy.headers')).toMatchObject({ status: 'unknown', runs: 'browser', placeholder: true });
    expect(m.find((l) => l.id === 'livetv.container')).toMatchObject({ status: 'unknown', runs: 'server', placeholder: true });
    expect(m.find((l) => l.id === 'livetv.container')?.cause).toBeUndefined();
    // a server line for a browser id or an unknown id never wins over the catalogue
    expect(mergeLines([ln({ id: 'nope.x' as CheckLine['id'], status: 'problem' })], []).some((l) => (l.id as string) === 'nope.x')).toBe(false);
  });

  it('CHECK_IDS matches the backend catalogue (literal copy of backend/src/syscheck/types.ts)', () => {
    expect([...CHECK_IDS]).toEqual([
      'core.publicUrl', 'core.database', 'core.redis', 'core.redisPersistence', 'core.gateway', 'core.disk.downloads', 'core.disk.previews', 'core.disk.database', 'core.env', 'core.mail',
      'signin.oidc', 'signin.authentik', 'signin.flows', 'signin.issuerHost', 'signin.passkeys', 'signin.mail',
      'media.server', 'media.managed', 'media.requests', 'media.tmdb', 'media.omdb', 'media.playback', 'media.encoder',
      'livetv.container', 'livetv.encoder', 'livetv.sources', 'livetv.guides',
      'updates.updater', 'updates.path', 'updates.portainer',
      'proxy.forwardedProto', 'proxy.peer', 'proxy.websocket', 'proxy.buffering', 'proxy.upload', 'proxy.headers',
    ]);
    expect([...CHECK_GROUPS]).toEqual(['core', 'signin', 'media', 'livetv', 'updates', 'proxy']);
    expect([...BROWSER_IDS]).toEqual(['proxy.websocket', 'proxy.buffering', 'proxy.upload', 'proxy.headers']);
  });

  it('CHECK_IDS is the same list the backend compiles (read from its source)', () => {
    const src = readFileSync(new URL('../../../../backend/src/syscheck/types.ts', import.meta.url), 'utf8');
    const block = src.slice(src.indexOf('export const CHECK_IDS = ['), src.indexOf('] as const;', src.indexOf('export const CHECK_IDS = [')));
    expect([...block.matchAll(/'([a-zA-Z.]+)'/g)].map((m) => m[1])).toEqual([...CHECK_IDS]);
  });
});

/**
 * Every cause and fix code a backend check can send has a German text (the other languages are checked against German by their own
 * tests). The codes are read from the check sources, so a new code without a text fails here, not on the admin's screen.
 */
describe('every backend code has a text', () => {
  const dir = new URL('../../../../backend/src/syscheck/', import.meta.url);
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
  const src = files.map((f) => readFileSync(new URL(f, dir), 'utf8')).join('\n');
  const causes = new Set<string>();
  const fixes = new Set<string>();
  // bad(id, status, 'code', …): the code is the cause and, unless the call names its own fix, the fix
  for (const m of src.matchAll(/\bbad\(\s*[^,]+,\s*[^,]+,\s*'([a-z0-9_]+)'([^\n]*)/g)) {
    causes.add(m[1]!);
    if (!/\bfix: '/.test(m[2]!)) fixes.add(m[1]!);
  }
  for (const m of src.matchAll(/\bcause: '([a-z0-9_]+)'/g)) causes.add(m[1]!);
  for (const m of src.matchAll(/\bfix: '([a-z0-9_]+)'/g)) fixes.add(m[1]!);
  // the engine's own codes (unknown lines: no fix sentence of their own is required, but they have one)
  for (const m of src.matchAll(/'(check_[a-z_]+)'/g)) { causes.add(m[1]!); fixes.add(m[1]!); }
  // timedLine(id, row, 'prefix'): `<prefix>_down` and `<prefix>_slow`
  for (const m of src.matchAll(/\btimedLine\(\s*'[^']+',\s*(?:\w+\([^)]*\)|[^,()]+),\s*'([a-z]+)'/g)) for (const s of ['down', 'slow']) { causes.add(`${m[1]}_${s}`); fixes.add(`${m[1]}_${s}`); }
  // the encoder advice codes (the first is the cause): backend/src/health.ts EncoderAdvice
  const health = readFileSync(new URL('../health.ts', dir), 'utf8');
  const advice = health.slice(health.indexOf('export type EncoderAdvice'), health.indexOf(';', health.indexOf('export type EncoderAdvice')));
  for (const m of advice.matchAll(/'([a-z_]+)'/g)) { causes.add(m[1]!); fixes.add(m[1]!); }
  // signin.flows: the first flow warning of checkLoginFlows is the cause (signin.ts FLOW_WARNING)
  const flowRe = src.match(/const FLOW_WARNING = \/(.+)\/;/)?.[1] ?? '';
  for (const m of flowRe.matchAll(/[a-z]+(?:_[a-z]+)+|consent/g)) { causes.add(m[0]); fixes.add(m[0]); }

  it('found the codes (the patterns still match the sources)', () => {
    expect(causes.size).toBeGreaterThan(50);
    for (const c of ['db_down', 'gateway_slow', 'no_hw_accel', 'downmix_plain', 'flow_missing', 'auth_code_grant', 'consent', 'check_timeout', 'mail_unverified', 'requests_key_invalid']) expect(causes, c).toContain(c);
    expect(fixes).toContain('proxy_forward_host');
    expect(fixes).not.toContain('mail_unverified');
  });
  it('every cause has a text', () => {
    for (const c of causes) expect(hasKey(`syscheck.cause.${c}`), c).toBe(true);
  });
  it('every fix has a text', () => {
    for (const f of fixes) expect(hasKey(`syscheck.fix.${f}`), f).toBe(true);
  });
});

describe('media.managed (the managed media server)', () => {
  // backend/src/syscheck/checks/media.ts managedLine: every cause it can send
  const src = readFileSync(new URL('../../../../backend/src/syscheck/checks/media.ts', import.meta.url), 'utf8');
  // a fix of its own (`fix: 'managed_…'`) needs only a fix text
  const fixOnly = new Set([...src.matchAll(/\bfix: '(managed_[a-z_]+)'/g)].map((m) => m[1]!));
  const managed = [...new Set([...src.matchAll(/'(managed_[a-z_]+)'/g)].map((m) => m[1]!))].filter((c) => !fixOnly.has(c));

  it('comes right after media.server', () => {
    expect(CHECK_IDS.indexOf('media.managed')).toBe(CHECK_IDS.indexOf('media.server') + 1);
  });

  it('every managed_* cause has a label, cause and fix text in all 7 locales', async () => {
    expect(managed).toHaveLength(19);
    for (const l of ['de', 'en', 'es', 'fr', 'it', 'pl', 'tr'] as const) {
      await setLocale(l);
      expect(lineText(ln({ id: 'media.managed', status: 'ok' })).label, l).not.toBe('');
      for (const c of managed) {
        const t = lineText(ln({ id: 'media.managed', status: 'warning', cause: c, fix: c, params: { code: 'pull_failed' } }));
        expect(t.cause, `${l} ${c}`).not.toBe('');
        expect(t.fix, `${l} ${c}`).not.toBe('');
        expect(`${t.cause} ${t.fix}`, `${l} ${c}`).not.toMatch(/\{\w+\}|\.\.\./);
      }
      for (const f of fixOnly) {
        const fix = lineText(ln({ id: 'media.managed', status: 'problem', cause: 'managed_tampered', fix: f })).fix;
        expect(fix, `${l} ${f}`).not.toBe('');
        expect(fix, `${l} ${f}`).not.toMatch(/\{\w+\}|\.\.\./);
      }
    }
  });

  it('tampered: the setting is in the updater log, undo it; "Neu anlegen" only as a last resort and never after a move', async () => {
    expect([...fixOnly]).toEqual(['managed_tampered_moved']);
    const fix = (f: string) => lineText(ln({ id: 'media.managed', status: 'problem', cause: 'managed_tampered', fix: f })).fix;
    for (const l of ['de', 'en', 'es', 'fr', 'it', 'pl', 'tr'] as const) {
      await setLocale(l);
      const recreate = trDynamic('mediaserver.status.recreate');
      expect(recreate, l).not.toBe('');
      for (const f of ['managed_tampered', 'managed_tampered_moved']) {
        expect(fix(f), `${l} ${f}`).toContain('docker update --restart unless-stopped');
        expect(fix(f), `${l} ${f}`).toContain('docker logs');
        expect(fix(f), `${l} ${f}`).toContain('Admin → ');
      }
      // the button removes the server's data: named only for a server that was not moved (after a move it would drop the adopted data)
      expect(fix('managed_tampered'), l).toContain(recreate);
      expect(fix('managed_tampered_moved'), l).not.toContain(recreate);
    }
    await setLocale('de');
    expect(fix('managed_tampered')).toContain('„Neu anlegen“ – das löscht die Daten des Servers');
  });

  it('after a move: the old container by its name (a name that is no container name reads as Jellyfin)', async () => {
    await setLocale('de');
    const cause = (source: string) => lineText(ln({ id: 'media.managed', status: 'ok', cause: 'managed_migrated', params: { source } })).cause;
    expect(cause('jellyfin-alt')).toBe('Umgezogen von „jellyfin-alt“; das alte Jellyfin ist gestoppt und bleibt für den Rückweg erhalten.');
    // any Docker container name, a dot in it too (M8); never a path or an address with a port
    expect(cause('jellyfin.old')).toContain('„jellyfin.old“');
    for (const bad of ['/srv/jellyfin', 'http://jellyfin:8096', '.hidden']) expect(cause(bad), bad).toContain('„Jellyfin“');
    // the hint for an old Jellyfin running unused never sends the admin to a shell
    const fix = lineText(ln({ id: 'media.managed', status: 'ok', cause: 'managed_migrated_running', fix: 'managed_migrated_running', params: { source: 'jellyfin' } })).fix;
    expect(fix).toContain('ungenutzt weiterlaufen');
    expect(fix).not.toMatch(/docker|stopp/i);
  });

  it('a failed job says its code as a sentence; anything else in params is not shown', () => {
    const cause = (code: string) => lineText(ln({ id: 'media.managed', status: 'warning', cause: 'managed_job_failed', fix: 'managed_job_failed', params: { code } })).cause;
    expect(cause('verify_failed')).toContain(mediaErrorText('verify_failed'));
    expect(cause('verify_failed')).not.toContain('verify_failed');
    // a code this build has no text for still names itself; a path is never shown
    expect(cause('brand_new_code')).toContain('brand_new_code');
    expect(cause('/srv/media')).not.toContain('/srv');
    expect(cause('/srv/media')).not.toMatch(/\{\w+\}/);
    // Docker Engine 26 is named where the engine is too old
    expect(lineText(ln({ id: 'media.managed', status: 'not_set_up', cause: 'managed_engine_old', fix: 'managed_engine_old' })).fix).toContain('26');
  });
});

describe('syscheck area in every language', () => {
  type Tree = Record<string, unknown>;
  const keyOrder = (o: Tree, p = ''): string[] => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !('other' in (v as Tree)) ? keyOrder(v as Tree, `${p}${k}.`) : [`${p}${k}`]));
  const areaOrder = (d: Tree) => Object.keys(d);
  it('identical key order in all seven locales, placed right after adminLive', () => {
    const ref = keyOrder(de.syscheck as Tree);
    for (const [name, d] of Object.entries({ en, es, fr, it: it_, pl, tr: tr_ })) {
      expect(keyOrder((d as Tree).syscheck as Tree), name).toEqual(ref);
      const areas = areaOrder(d as Tree);
      expect(areas[areas.indexOf('adminLive') + 1], name).toBe('syscheck');
    }
    const areas = areaOrder(de as Tree);
    expect(areas[areas.indexOf('adminLive') + 1]).toBe('syscheck');
  });
  it('no product names that must not appear, placeholder hosts only', () => {
    for (const d of [de, en, es, fr, it_, pl, tr_]) {
      const text = JSON.stringify((d as Tree).syscheck);
      expect(text).not.toMatch(/netflix|seerr/i);
      for (const host of text.match(/[a-z0-9-]+(\.[a-z0-9-]+)+\.[a-z]{2,}/gi) ?? []) expect(host, host).toMatch(/(^|\.)example\.com$|^192\.0\.2\./);
    }
  });
});

describe('loadSystemcheck and countLines', () => {
  afterEach(() => { vi.unstubAllGlobals(); forgetSystemcheck(); });
  it('"Jetzt prüfen" asks with refresh; placeholders are not counted', async () => {
    const res = { checkedAt: '2026-11-15T10:05:00.000Z', lines: [] };
    const f = vi.fn(async (_u: string) => ({ status: 200, ok: true, headers: { get: () => null }, text: async () => JSON.stringify(res) }));
    vi.stubGlobal('fetch', f);
    await loadSystemcheck();
    await loadSystemcheck(true);
    expect(f.mock.calls.map((c) => c[0])).toEqual(['/api/admin/systemcheck', '/api/admin/systemcheck?refresh=1']);
    const l = (status: CheckStatus, placeholder = false) => ln({ id: 'core.database', status, ...(placeholder ? { placeholder: true as const } : {}) });
    expect(countLines([l('ok'), l('ok'), l('problem'), l('warning', true)])).toEqual({ ok: 2, warning: 0, problem: 1, not_set_up: 0, unknown: 0 });
  });
});

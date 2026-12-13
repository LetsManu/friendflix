// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fmtDateTime, fmtTime, setLocale, trDynamic } from '#lib/i18n';
import { haSinceText, haStateText, haStatusLine, haStatusTone, loadHaStatus, type HaStatus } from './haStatus';

afterEach(async () => { vi.unstubAllGlobals(); await setLocale('de'); });

const tr = (k: string, p?: Record<string, string | number | null | undefined>) => trDynamic(k, p);
const SINCE = new Date(2026, 11, 13, 18, 5).toISOString();
const NOW = new Date(2026, 11, 13, 20, 0).getTime();
const st = (state: HaStatus['state'], error?: HaStatus['error']): HaStatus => ({ state, ...(error ? { error } : {}), since: SINCE });

describe('Home Assistant status line', () => {
  it('every state and error in German', () => {
    expect(haStateText(st('connected'), tr)).toBe('Verbunden');
    expect(haStateText(st('connecting'), tr)).toBe('Verbinde …');
    expect(haStateText(st('off'), tr)).toBe('Aus');
    expect(haStateText(st('error', 'unreachable'), tr)).toBe('Fehler: Broker nicht erreichbar');
    expect(haStateText(st('error', 'unauthorized'), tr)).toBe('Fehler: Anmeldung abgelehnt');
    expect(haStateText(st('error', 'invalid'), tr)).toBe('Fehler: TLS-Fehler');
    expect(haStateText(st('error', 'timeout'), tr)).toBe('Fehler: Zeitüberschreitung');
    expect(haStateText(st('error', 'unexpected'), tr)).toBe('Fehler: Unerwarteter Fehler');
  });

  it('every state and error in English', async () => {
    await setLocale('en');
    expect(haStateText(st('connected'), tr)).toBe('Connected');
    expect(haStateText(st('connecting'), tr)).toBe('Connecting …');
    expect(haStateText(st('off'), tr)).toBe('Off');
    expect(haStateText(st('error', 'unreachable'), tr)).toBe('Error: Broker unreachable');
    expect(haStateText(st('error', 'unauthorized'), tr)).toBe('Error: Sign-in refused');
    expect(haStateText(st('error', 'invalid'), tr)).toBe('Error: TLS error');
    expect(haStateText(st('error', 'timeout'), tr)).toBe('Error: Timed out');
    expect(haSinceText(SINCE, tr, NOW)).toBe(`since ${fmtTime(SINCE)}`);
  });

  it('an error without a code or with an unknown one, and an unknown state, never show a raw code', () => {
    expect(haStateText(st('error'), tr)).toBe('Fehler: Unerwarteter Fehler');
    expect(haStateText({ state: 'error', error: 'boom' as never, since: SINCE }, tr)).toBe('Fehler: Unerwarteter Fehler');
    expect(haStateText({ state: 'sleeping' as never, since: SINCE }, tr)).toBe('Aus');
  });

  it('tone per state', () => {
    expect(haStatusTone(st('connected'))).toBe('ok');
    expect(haStatusTone(st('connecting'))).toBe('info');
    expect(haStatusTone(st('error', 'timeout'))).toBe('err');
    expect(haStatusTone(st('off'))).toBe('muted');
  });

  it('"seit": the time today, date and time on an earlier day, nothing for a bad value', () => {
    expect(haSinceText(SINCE, tr, NOW)).toBe('seit 18:05');
    const before = new Date(2026, 11, 10, 9, 30).toISOString();
    expect(haSinceText(before, tr, NOW)).toBe(`seit ${fmtDateTime(before)}`);
    expect(haSinceText('kaputt', tr, NOW)).toBe('');
  });

  it('the whole line', () => {
    expect(haStatusLine(st('error', 'unauthorized'), tr, NOW)).toEqual({ tone: 'err', state: 'Fehler: Anmeldung abgelehnt', since: 'seit 18:05' });
  });

  it('reads GET /api/admin/homeassistant/status', async () => {
    const body: HaStatus = { state: 'connected', since: SINCE };
    const fetch = vi.fn(async (..._a: unknown[]) => ({ status: 200, ok: true, text: async () => JSON.stringify(body) }));
    vi.stubGlobal('fetch', fetch);
    await expect(loadHaStatus()).resolves.toEqual(body);
    expect(fetch.mock.calls[0]![0]).toBe('/api/admin/homeassistant/status');
  });
});

// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, setDeviceHa, type OwnDevice } from '#lib/api';
import { setLocale, tr } from '#lib/i18n';
import { haErrorText, haSwitchShown, overlayPending, toggleHa } from './haSwitch';

afterEach(async () => { vi.unstubAllGlobals(); await setLocale('de'); });

const dev = (id: string, ha = false): OwnDevice => ({
  id, label: 'Chrome auf Linux', name: 'Wohnzimmer TV', kind: 'web', approved: true, current: false, created_at: '2026-12-01T10:00:00Z', last_seen: '2026-12-13T09:00:00Z', ha,
});

describe('Home Assistant device switch', () => {
  it('shows only while the integration is on', () => {
    expect(haSwitchShown(true)).toBe(true);
    expect(haSwitchShown(false)).toBe(false);
    expect(haSwitchShown(undefined)).toBe(false);
  });

  it('switches at once, calls setDeviceHa and keeps the server answer', async () => {
    let list = [dev('a'), dev('b')];
    const seen: OwnDevice[][] = [];
    const put = vi.fn(async (_id: string, on: boolean) => ({ ok: true as const, ha: on }));
    const pending = new Map<string, boolean>();
    const done = toggleHa({ id: 'b', on: true, get: () => list, set: (l) => { list = l; seen.push(l); }, put, pending });
    // optimistic: before the answer the device is already on, and the value is pending
    expect(list.find((d) => d.id === 'b')!.ha).toBe(true);
    expect(pending.get('b')).toBe(true);
    await expect(done).resolves.toEqual({ ok: true });
    expect(put).toHaveBeenCalledWith('b', true);
    expect(list.map((d) => d.ha)).toEqual([false, true]);
    expect(pending.has('b')).toBe(false);
    expect(seen.length).toBe(2);
  });

  it('rolls back to the previous value on an error', async () => {
    let list = [dev('a', true)];
    const err = new ApiError(500, { error: 'boom' });
    const put = vi.fn(async () => { throw err; });
    const r = await toggleHa({ id: 'a', on: false, get: () => list, set: (l) => { list = l; }, put });
    expect(r).toEqual({ ok: false, error: err });
    expect(list[0]!.ha).toBe(true);
  });

  it('the error text: ha_off has its own, anything else the generic one', async () => {
    expect(haErrorText(new ApiError(409, { error: 'ha_off' }))).toBe('Home Assistant ist in Admin ausgeschaltet.');
    expect(haErrorText(new ApiError(404, { error: 'not_found' }))).toBe(tr('common.failed'));
    expect(haErrorText(new Error('offline'))).toBe('Das hat nicht geklappt.');
    await setLocale('en');
    expect(haErrorText(new ApiError(409, { error: 'ha_off' }))).toBe('Home Assistant is switched off in Admin.');
  });

  it('a list read during a pending switch keeps the switched value', () => {
    const fresh = [dev('a'), dev('b', true)];
    expect(overlayPending(fresh, new Map([['a', true]])).map((d) => d.ha)).toEqual([true, true]);
    expect(overlayPending(fresh, new Map())).toBe(fresh);
  });

  it('setDeviceHa: PUT /api/devices/:id/ha with { on }', async () => {
    const fetch = vi.fn(async (..._a: unknown[]) => ({ status: 200, ok: true, text: async () => JSON.stringify({ ok: true, ha: true }) }));
    vi.stubGlobal('fetch', fetch);
    await expect(setDeviceHa('dev/1', true)).resolves.toEqual({ ok: true, ha: true });
    const [url, init] = fetch.mock.calls[0]! as [string, { method: string; body: string }];
    expect(url).toBe('/api/devices/dev%2F1/ha');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ on: true });
  });
});

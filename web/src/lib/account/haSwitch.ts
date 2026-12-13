// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * /devices: the switch *An Home Assistant melden* per own device (PUT /api/devices/:id/ha). It shows only while the integration is on
 * (GET /api/devices `haEnabled`). A toggle switches at once; a failed call puts the device back to its value before and names the
 * reason (`ha_off`: the integration was switched off meanwhile; anything else: the generic sentence).
 */
import { apiCode, setDeviceHa, type OwnDevice } from '#lib/api';
import { tr as trDefault } from '#lib/i18n';

/** the switch is offered only while the Home Assistant integration is on */
export const haSwitchShown = (haEnabled: boolean | undefined): boolean => haEnabled === true;

const withHa = (list: OwnDevice[], id: string, on: boolean): OwnDevice[] => list.map((d) => (d.id === id ? { ...d, ha: on } : d));

/** a list read while switches are still on their way keeps their new values (the page re-reads the list every few seconds) */
export function overlayPending(list: OwnDevice[], pending: ReadonlyMap<string, boolean>): OwnDevice[] {
  if (!pending.size) return list;
  return list.map((d) => (pending.has(d.id) ? { ...d, ha: pending.get(d.id)! } : d));
}

/** the text of a failed toggle */
export function haErrorText(e: unknown, tr: (key: 'account.devices.haOff' | 'common.failed') => string = trDefault): string {
  return apiCode(e) === 'ha_off' ? tr('account.devices.haOff') : tr('common.failed');
}

/**
 * Switches one device optimistically: `set` gets the switched list at once and the server's answer after it; on a failure the device
 * goes back to the value it had before. `pending` (optional) holds the value while the call runs (see overlayPending).
 */
export async function toggleHa(o: {
  id: string; on: boolean; get: () => OwnDevice[]; set: (list: OwnDevice[]) => void;
  put?: typeof setDeviceHa; pending?: Map<string, boolean>;
}): Promise<{ ok: true } | { ok: false; error: unknown }> {
  const { id, on, get, set, put = setDeviceHa, pending } = o;
  const before = get().find((d) => d.id === id)?.ha ?? !on;
  pending?.set(id, on);
  set(withHa(get(), id, on));
  try {
    const r = await put(id, on);
    pending?.delete(id);
    set(withHa(get(), id, r.ha));
    return { ok: true };
  } catch (error) {
    pending?.delete(id);
    set(withHa(get(), id, before));
    return { ok: false, error };
  }
}

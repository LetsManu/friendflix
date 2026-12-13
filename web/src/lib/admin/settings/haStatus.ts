// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Admin → Einstellungen → Benachrichtigungen, card Home Assistant: the connection's status line (GET /api/admin/homeassistant/status,
 * backend homeassistant/publisher.ts HaStatus). The answer carries a state, an error code and a time only; every code becomes a short
 * text here (`settings.homeassistant.*`), an unknown one the generic error.
 */
import { api } from '#lib/api';
import { fmtDateTime, fmtTime, type TParams } from '#lib/i18n';
import type { Tone } from '#lib/ui/StatusPill.svelte';

export interface HaStatus {
  state: 'off' | 'connecting' | 'connected' | 'error';
  /** only with `error`; `invalid` = TLS */
  error?: 'unreachable' | 'unauthorized' | 'invalid' | 'timeout' | 'unexpected';
  /** when the state (or the error) began */
  since: string;
}
export type Translate = (key: string, params?: TParams) => string;

export const loadHaStatus = (): Promise<HaStatus> => api<HaStatus>('/api/admin/homeassistant/status');

const ERRORS = new Set(['unreachable', 'unauthorized', 'invalid', 'timeout', 'unexpected']);
const TONES: Record<HaStatus['state'], Tone> = { connected: 'ok', connecting: 'info', error: 'err', off: 'muted' };
const known = (s: HaStatus): HaStatus['state'] => (Object.prototype.hasOwnProperty.call(TONES, s.state) ? s.state : 'off');

/** "Verbunden", "Verbinde …", "Fehler: Broker nicht erreichbar", "Aus" */
export function haStateText(s: HaStatus, tr: Translate): string {
  const state = known(s);
  if (state !== 'error') return tr(`settings.homeassistant.state.${state}`);
  const code = s.error && ERRORS.has(s.error) ? s.error : 'unexpected';
  return tr('settings.homeassistant.state.error', { reason: tr(`settings.homeassistant.error.${code}`) });
}

export const haStatusTone = (s: HaStatus): Tone => TONES[known(s)];

/** "seit 18:05" today, "seit 10.12.2026, 09:30" on an earlier day; '' for a time that cannot be read */
export function haSinceText(iso: string, tr: Translate, now: number = Date.now()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const today = new Date(now).toDateString() === at.toDateString();
  return tr('settings.homeassistant.since', { when: today ? fmtTime(at) : fmtDateTime(at) });
}

export function haStatusLine(s: HaStatus, tr: Translate, now: number = Date.now()): { tone: Tone; state: string; since: string } {
  return { tone: haStatusTone(s), state: haStateText(s, tr), since: haSinceText(s.since, tr, now) };
}

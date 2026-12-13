// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from '../src/config.js';
import { haConn, probeHomeAssistant, type ConnectFn, type MqttLike } from '../src/homeassistant/connect.js';
import { probeConfigured } from '../src/settings/probes.js';
import { SETTINGS } from '../src/settings/registry.js';
const BOOT = { DATABASE_URL: 'postgres://x', REDIS_URL: 'redis://x', APP_ENC_KEY: 'k'.repeat(44), INTERNAL_SECRET: 'i'.repeat(20) };

const cfg = (o: Record<string, string> = {}): Config => loadConfig({ ...BOOT, HA_ENABLED: 'true', HA_MQTT_HOST: '192.0.2.10', ...o });

type Handler = (...a: unknown[]) => void;
/** a fake client; `script` runs once the probe has registered its handlers */
function fake(script: (emit: (ev: string, ...a: unknown[]) => void, published: string[]) => void): { fn: ConnectFn; ended: () => boolean; force: () => boolean | undefined; wills: unknown[] } {
  let ended = false;
  let force: boolean | undefined;
  const wills: unknown[] = [];
  const fn: ConnectFn = (_c, will) => {
    wills.push(will);
    const h = new Map<string, Handler>();
    const published: string[] = [];
    const c: MqttLike = {
      connected: true,
      publish: (t, p, o, cb) => { published.push(`${t}=${p} qos${o.qos} retain=${o.retain}`); cb?.(); },
      subscribe: () => undefined,
      unsubscribe: () => undefined,
      on: (ev, f) => { h.set(ev, f); },
      end: (f) => { ended = true; force = f; },
    };
    queueMicrotask(() => script((ev, ...a) => h.get(ev)?.(...a), published));
    return c;
  };
  return { fn, ended: () => ended, force: () => force, wills };
}

afterEach(() => vi.useRealTimers());

describe('haConn', () => {
  it('is null while disabled or without a host', () => {
    expect(haConn(loadConfig({ ...BOOT, HA_MQTT_HOST: '192.0.2.10' }))).toBeNull();
    expect(haConn(loadConfig({ ...BOOT, HA_ENABLED: 'true' }))).toBeNull();
    expect(haConn(loadConfig({ ...BOOT, HA_ENABLED: 'true', HA_MQTT_HOST: '  ' }))).toBeNull();
  });
  it('defaults the port by TLS; an explicit port wins', () => {
    expect(haConn(cfg())).toMatchObject({ host: '192.0.2.10', port: 1883, tls: false, prefix: 'homeassistant' });
    expect(haConn(cfg({ HA_MQTT_TLS: 'true' }))).toMatchObject({ port: 8883, tls: true });
    expect(haConn(cfg({ HA_MQTT_PORT: '1884', HA_MQTT_TLS: 'true' }))?.port).toBe(1884);
    expect(haConn(cfg({ HA_MQTT_USER: 'anna', HA_MQTT_PASSWORD: 'geheim', HA_DISCOVERY_PREFIX: 'ha2' }))).toMatchObject({ user: 'anna', password: 'geheim', prefix: 'ha2' });
  });
  it('probeConfigured follows haConn', () => {
    expect(probeConfigured('homeassistant', cfg())).toBe(true);
    expect(probeConfigured('homeassistant', loadConfig({ ...BOOT, HA_MQTT_HOST: '192.0.2.10' }))).toBe(false);
  });
});

describe('probeHomeAssistant', () => {
  const secret = cfg({ HA_MQTT_PASSWORD: 'geheim-passwort' });
  it('connect publishes a non-retained probe message and is ok', async () => {
    let got: string[] = [];
    const f = fake((emit, published) => { emit('connect'); got = published; });
    expect(await probeHomeAssistant(secret, f.fn)).toEqual({ ok: true, code: 'ok' });
    expect(got).toEqual(['friendflix/probe=ok qos1 retain=false']); // never the status topic, never retained
    expect(f.wills).toEqual([undefined]); // no last will
    expect(f.ended()).toBe(true);
    expect(f.force()).toBe(false); // graceful end
  });
  it('a CONNACK refusal is unauthorized', async () => {
    const f = fake((emit) => emit('error', Object.assign(new Error('Connection refused: Not authorized'), { code: 5 })));
    const r = await probeHomeAssistant(secret, f.fn);
    expect(r).toEqual({ ok: false, code: 'unauthorized' });
  });
  it('maps network and TLS errors', async () => {
    const run = (code: string) => probeHomeAssistant(secret, fake((emit) => emit('error', Object.assign(new Error('x geheim-passwort'), { code }))).fn);
    for (const c of ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH']) expect(await run(c), c).toEqual({ ok: false, code: 'unreachable' });
    expect(await run('DEPTH_ZERO_SELF_SIGNED_CERT')).toEqual({ ok: false, code: 'invalid', detail: 'tls' });
    expect(await run('ERR_TLS_CERT_ALTNAME_INVALID')).toMatchObject({ code: 'invalid' });
  });
  it('a close without a connect is unreachable', async () => {
    expect(await probeHomeAssistant(secret, fake((emit) => emit('close')).fn)).toEqual({ ok: false, code: 'unreachable' });
  });
  it('no event within 5 s is a timeout', async () => {
    vi.useFakeTimers();
    const f = fake(() => undefined);
    const p = probeHomeAssistant(secret, f.fn);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await p).toEqual({ ok: false, code: 'timeout' });
    expect(f.ended()).toBe(true);
  });
  it('a throwing connect never throws and never leaks the password', async () => {
    const r = await probeHomeAssistant(secret, () => { throw new Error('bad geheim-passwort'); });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('geheim-passwort');
  });
  it('is not_set while disabled', async () => {
    expect(await probeHomeAssistant(loadConfig({ ...BOOT }), fake(() => undefined).fn)).toEqual({ ok: false, code: 'invalid', detail: 'not_set' });
  });
});

describe('registry', () => {
  it('every HA_* key is in the homeassistant group; the password is a secret without hint', () => {
    const ha = SETTINGS.filter((s) => s.key.startsWith('HA_'));
    expect(ha.map((s) => s.key)).toEqual(['HA_ENABLED', 'HA_MQTT_HOST', 'HA_MQTT_PORT', 'HA_MQTT_TLS', 'HA_MQTT_USER', 'HA_MQTT_PASSWORD', 'HA_DISCOVERY_PREFIX', 'HA_KIDS']);
    for (const s of ha) expect(s, s.key).toMatchObject({ group: 'homeassistant', probe: 'homeassistant', apply: 'live' });
    const pw = ha.find((s) => s.key === 'HA_MQTT_PASSWORD')!;
    expect(pw.secret).toBe(true);
    expect(pw.hint).toBeUndefined();
    expect(ha.find((s) => s.key === 'HA_DISCOVERY_PREFIX')).toMatchObject({ default: 'homeassistant' });
    expect(() => cfg({ HA_DISCOVERY_PREFIX: 'Bad Prefix' })).toThrow();
  });
});

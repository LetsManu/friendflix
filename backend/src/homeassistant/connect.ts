// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomBytes } from 'node:crypto';
import mqtt from 'mqtt';
import type { Config } from '../config.js';
import { fail, OK, type ProbeResult } from '../settings/probeKit.js';

/** the part of an MQTT.js client the integration uses; tests pass a fake */
export interface MqttLike {
  connected: boolean;
  publish(topic: string, payload: string, opts: { qos: 0 | 1; retain: boolean }, cb?: (e?: Error) => void): void;
  subscribe(topic: string, cb?: (e: Error | null) => void): void;
  unsubscribe(topic: string): void;
  on(ev: 'connect' | 'close' | 'error' | 'message', fn: (...a: any[]) => void): void;
  end(force?: boolean, cb?: () => void): void;
}

/** the broker the settings point at */
export interface HaConn { host: string; port: number; tls: boolean; user?: string; password?: string; prefix: string }

/** the connection settings, or null while the integration is off or has no broker host */
export function haConn(cfg: Config): HaConn | null {
  if (cfg.HA_ENABLED !== 'true' || !cfg.HA_MQTT_HOST) return null;
  const tls = cfg.HA_MQTT_TLS === 'true';
  return {
    host: cfg.HA_MQTT_HOST,
    port: cfg.HA_MQTT_PORT ?? (tls ? 8883 : 1883),
    tls,
    ...(cfg.HA_MQTT_USER ? { user: cfg.HA_MQTT_USER } : {}),
    ...(cfg.HA_MQTT_PASSWORD ? { password: cfg.HA_MQTT_PASSWORD } : {}),
    prefix: cfg.HA_DISCOVERY_PREFIX,
  };
}

export type ConnectFn = (c: HaConn, will?: { topic: string; payload: string }) => MqttLike;

/** MQTT.js connect with the last will retained; no automatic reconnect (the publisher owns the backoff) */
export const connectMqtt: ConnectFn = (c, will) =>
  mqtt.connect({
    protocol: c.tls ? 'mqtts' : 'mqtt',
    host: c.host.startsWith('[') ? c.host.slice(1, -1) : c.host,
    port: c.port,
    clientId: `friendflix-${randomBytes(4).toString('hex')}`,
    ...(c.user ? { username: c.user } : {}),
    ...(c.password ? { password: c.password } : {}),
    reconnectPeriod: 0,
    connectTimeout: 5000,
    ...(will ? { will: { topic: will.topic, payload: Buffer.from(will.payload), qos: 1 as const, retain: true } } : {}),
  }) as unknown as MqttLike;

const PROBE_MS = 5000;
const NETWORK = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EAI_AGAIN']);

export type MqttErrorCode = 'unreachable' | 'unauthorized' | 'timeout' | 'invalid';
/** An error of the client as a short code (`invalid` = TLS); only its `code`, never the message (it can quote the connect options). */
export function mqttErrorCode(e: unknown): MqttErrorCode {
  const code = (e as { code?: unknown } | null)?.code;
  if (code === 4 || code === 5) return 'unauthorized';
  if (typeof code === 'string') {
    if (NETWORK.has(code)) return 'unreachable';
    if (code === 'ETIMEDOUT') return 'timeout';
    if (/^(ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|UNABLE_TO_|SELF_SIGNED)/.test(code)) return 'invalid';
  }
  return 'unreachable';
}

/** An error of the client as a probe result. */
function failure(e: unknown): ProbeResult {
  const code = mqttErrorCode(e);
  return code === 'invalid' ? fail('invalid', 'tls') : fail(code);
}

/** Connects without a will, publishes a non-retained `ok` to `friendflix/probe` (never the status topic) and ends gracefully. Never throws; `detail` never holds the password. */
export async function probeHomeAssistant(cfg: Config, connect: ConnectFn = connectMqtt): Promise<ProbeResult> {
  const c = haConn(cfg);
  if (!c) return fail('invalid', 'not_set');
  return new Promise<ProbeResult>((resolve) => {
    let client: MqttLike | undefined;
    let done = false;
    const finish = (r: ProbeResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { client?.end(false); } catch { /* already closed */ }
      resolve(r);
    };
    const timer = setTimeout(() => finish(fail('timeout')), PROBE_MS);
    try {
      client = connect(c);
      client.on('connect', () => {
        try {
          client!.publish('friendflix/probe', 'ok', { qos: 1, retain: false }, (e) => finish(e ? failure(e) : OK));
        } catch (e) {
          finish(failure(e));
        }
      });
      client.on('error', (e: unknown) => finish(failure(e)));
      client.on('close', () => finish(fail('unreachable')));
    } catch (e) {
      finish(failure(e));
    }
  });
}

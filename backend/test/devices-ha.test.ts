// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getLive } from '../src/live.js';
import { jfUserFor } from '../src/profiles.js';
import { playbackReport } from '../src/routes/media.js';
import type { ProfileRow } from '../src/types.js';
import { getUserById } from '../src/users.js';
import { sessionKey } from '../src/session.js';
import { encrypt, keyFromBase64 } from '../src/crypto.js';
import { ENC_KEY, makeEnv, type TestEnv } from './helpers.js';

// Home Assistant: the per-device opt-in and the kids flag on live records
const FILM = 'f1'.repeat(16);
const MS = 'b'.repeat(32);

type Sess = { cookies: Record<string, string>; csrf: string };
let env: TestEnv;
let s: Sess;
let uid = '';
let dev = '';
let pid = '';

beforeAll(async () => {
  env = await makeEnv({
    'GET /Users/[^/]+/Items/[^/]+': () => ({ json: { Id: FILM, Name: 'Saltmarsh Light', Type: 'Movie', RunTimeTicks: 28_320_000_000 } }),
    'POST /Sessions/Playing': () => ({ status: 204 }),
  });
  s = await env.login();
  const sess = JSON.parse((await env.kv.get(sessionKey(s.cookies.ff_sid!)))!) as { userId: string; deviceId: string };
  uid = sess.userId;
  dev = sess.deviceId;
  await env.pool.query('update users set jellyfin_pw_enc = $2 where id = $1', [uid, encrypt(keyFromBase64(ENC_KEY), 'pw')]); // the report calls the media server as this user
  pid = (await env.pool.query<{ id: string }>('select id from profiles where user_id = $1 and is_owner', [uid])).rows[0]!.id;
});
afterAll(() => env.close());

const call = (method: string, url: string, body?: unknown, sess: Sess = s) =>
  env.app.inject({ method: method as 'GET', url, cookies: sess.cookies, headers: { 'x-csrf-token': sess.csrf }, payload: body as object });
const ha = (on: unknown, id = dev) => call('PUT', `/api/devices/${id}/ha`, { on });
const enable = (on: boolean) => { env.ctx.cfg = { ...env.ctx.cfg, HA_ENABLED: on ? 'true' : 'false' }; };

describe('PUT /api/devices/:id/ha', () => {
  it('sets and clears the flag, GET lists it with haEnabled', async () => {
    enable(true);
    let g = (await call('GET', '/api/devices')).json();
    expect(g.haEnabled).toBe(true);
    expect(g.devices.find((d: { id: string }) => d.id === dev).ha).toBe(false);
    const on = await ha(true);
    expect(on.statusCode).toBe(200);
    expect(on.json()).toEqual({ ok: true, ha: true });
    g = (await call('GET', '/api/devices')).json();
    expect(g.devices.find((d: { id: string }) => d.id === dev).ha).toBe(true);
    expect((await env.pool.query('select ha from devices where user_id = $1 and device_id = $2', [uid, dev])).rows[0].ha).toBe(true);
    expect((await ha(false)).json()).toEqual({ ok: true, ha: false });
    expect((await env.pool.query('select ha from devices where user_id = $1 and device_id = $2', [uid, dev])).rows[0].ha).toBe(false);
    const a = await env.pool.query("select meta from audit_log where action = 'device.ha' order by id desc limit 1");
    expect(a.rows[0].meta).toEqual({ on: false });
  });

  it('another user\'s device is a 404', async () => {
    enable(true);
    const other = randomUUID();
    await env.pool.query(
      "insert into users(id, authentik_sub, email, name, role, jellyfin_user_id, jellyfin_username, jellyfin_pw_enc) values ($1, 'anna-sub', 'anna@friend.example.com', 'Anna Beispiel', 'family', $2, 'anna', $3)",
      [other, '1'.repeat(32), encrypt(keyFromBase64(ENC_KEY), 'pw')]);
    await env.pool.query("insert into devices(user_id, device_id, label, approved) values ($1, 'dev-anna-wohnzimmer', 'Wohnzimmer TV', true)", [other]);
    const r = await ha(true, 'dev-anna-wohnzimmer');
    expect(r.statusCode).toBe(404);
    expect((await env.pool.query("select ha from devices where device_id = 'dev-anna-wohnzimmer'")).rows[0].ha).toBe(false);
    expect((await ha(true, 'dev-does-not-exist-1')).statusCode).toBe(404);
  });

  it('on while the integration is off is 409 ha_off, off still works', async () => {
    enable(true);
    await ha(true);
    enable(false);
    expect((await call('GET', '/api/devices')).json().haEnabled).toBe(false);
    const r = await ha(true);
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'ha_off' });
    const off = await ha(false);
    expect(off.statusCode).toBe(200);
    expect(off.json()).toEqual({ ok: true, ha: false });
    expect((await ha('yes')).statusCode).toBe(400);
  });
});

describe('Live.kids on a portal report', () => {
  const who = async (profile: ProfileRow) => {
    const user = (await getUserById(env.ctx, uid))!;
    return { user, jfUser: jfUserFor(user, profile), profile, deviceId: dev };
  };

  it('a kids profile writes kids: true, a grown-up none', async () => {
    const owner = (await env.pool.query<ProfileRow>('select * from profiles where id = $1', [pid])).rows[0]!;
    const kidId = randomUUID();
    await env.pool.query('insert into profiles(id, user_id, name, is_owner, kids, jellyfin_user_id, jellyfin_username, jellyfin_pw_enc) values ($1, $2, $3, false, true, $4, $5, $6)', [kidId, uid, 'Mia', 'e'.repeat(32), 'mia', encrypt(keyFromBase64(ENC_KEY), 'pw')]);
    const kid = (await env.pool.query<ProfileRow>('select * from profiles where id = $1', [kidId])).rows[0]!;
    const body = (ps: string) => ({ itemId: FILM, playSessionId: ps, mediaSourceId: MS, positionTicks: 0, isPaused: false });
    expect(await playbackReport(env.ctx, 'Playing', body('ps-ha-kid-0001'), await who(kid))).toEqual({ ok: true });
    expect(await playbackReport(env.ctx, 'Playing', body('ps-ha-adult-001'), await who(owner))).toEqual({ ok: true });
    expect(await getLive(env.ctx, uid, 'ps-ha-kid-0001')).toMatchObject({ kids: true });
    const adult = await getLive(env.ctx, uid, 'ps-ha-adult-001');
    expect(adult).not.toBeNull();
    expect(adult).not.toHaveProperty('kids');
    expect(adult).not.toHaveProperty('probe');
    // a TV diagnostic probe's start marks its record, so the Home Assistant publisher never shows it
    expect(await playbackReport(env.ctx, 'Playing', { ...body('ps-ha-probe-001'), probe: true }, await who(owner))).toEqual({ ok: true });
    expect(await getLive(env.ctx, uid, 'ps-ha-probe-001')).toMatchObject({ probe: true });
  });
});

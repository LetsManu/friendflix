// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildKind, channelTag, channelUpdate, envLine, hookWithTag, isCiSha, runningChannel, versionLabel, withEnv, withTag } from '../src/channel.js';
import type { Ctx } from '../src/ctx.js';
import { makeEnv, type TestEnv } from './helpers.js';

const TAG = 'a'.repeat(40);
const MAIN = 'b'.repeat(40);
const NEWER = 'd'.repeat(40);

describe('channel logic', () => {
  it('release vs nightly vs dev: a release build is exactly the commit of tag v<version>', () => {
    expect(isCiSha(TAG)).toBe(true);
    expect(isCiSha('dev')).toBe(false);
    expect(isCiSha('abc1234')).toBe(false); // CI bakes the full sha
    expect(isCiSha(TAG.toUpperCase())).toBe(false);
    expect(buildKind(TAG, TAG)).toBe('release');
    expect(buildKind(MAIN, TAG)).toBe('nightly');
    expect(buildKind(MAIN, null)).toBe('nightly'); // the version has no tag (yet)
    expect(buildKind(MAIN, undefined)).toBeNull(); // GitHub unreachable: unknown
    expect(buildKind('dev', TAG)).toBe('dev');
    expect(buildKind('dev', undefined)).toBe('dev');
    expect([runningChannel('release'), runningChannel('nightly'), runningChannel('dev'), runningChannel(null)]).toEqual(['stable', 'nightly', null, null]);
  });

  it('version string: "-nightly · sha7" only for a nightly CI build', () => {
    expect(versionLabel('1.1.0', 'abc1234def'.padEnd(40, '0'), 'nightly')).toBe('1.1.0-nightly · abc1234');
    expect(versionLabel('1.1.0', TAG, 'release')).toBe('1.1.0');
    expect(versionLabel('1.1.0', 'dev', 'dev')).toBe('1.1.0');
    expect(versionLabel('1.1.0', MAIN, null)).toBe('1.1.0');
  });

  it('update available per channel', () => {
    // stable: only a newer release counts, commits on main never do
    expect(channelUpdate('stable', { releaseNewer: true, behind: 0 })).toBe(true);
    expect(channelUpdate('stable', { releaseNewer: false, behind: 12 })).toBe(false);
    expect(channelUpdate('stable', { releaseNewer: null, behind: 3 })).toBeNull();
    // nightly: newer commits on main than the installed sha
    expect(channelUpdate('nightly', { releaseNewer: false, behind: 3 })).toBe(true);
    expect(channelUpdate('nightly', { releaseNewer: true, behind: 0 })).toBe(false);
    expect(channelUpdate('nightly', { releaseNewer: null, behind: null })).toBeNull();
    // pinned: a different version than the installed one
    expect(channelUpdate('pinned', { releaseNewer: true, behind: 3, pinnedDiffers: false })).toBe(false);
    expect(channelUpdate('pinned', { releaseNewer: false, behind: 0, pinnedDiffers: true })).toBe(true);
    expect(channelUpdate('pinned', { releaseNewer: true, behind: 3 })).toBeNull();
    // nightly with the updater: a service's registry digest differs from what it runs; unknown falls back to commits behind
    expect(channelUpdate('nightly', { releaseNewer: null, behind: 3, digestsDiffer: false })).toBe(false);
    expect(channelUpdate('nightly', { releaseNewer: null, behind: 0, digestsDiffer: true })).toBe(true);
    expect(channelUpdate('nightly', { releaseNewer: null, behind: 3, digestsDiffer: null })).toBe(true);
    // a registry outage (unknown) never raises an update: commits behind decide
    expect(channelUpdate('nightly', { releaseNewer: null, behind: 0, digestsDiffer: null })).toBe(false);
    expect(channelUpdate('stable', { releaseNewer: false, behind: 3, digestsDiffer: true })).toBe(false);
  });

  it('the .env line per channel', () => {
    expect(envLine('stable')).toBe('FF_TAG=latest');
    expect(envLine('nightly')).toBe('FF_TAG=nightly');
    expect(envLine('pinned', '1.2.3')).toBe('FF_TAG=1.2.3');
    expect(envLine('pinned', null)).toBe('FF_TAG=latest');
  });
});

describe('admin update + /api/version with channels', () => {
  let env: TestEnv;
  let calls: string[];
  /** commit of tag v1.1.0 as GitHub answers it: null = 404, 'annotated' = a tag object that points at TAG */
  let tag: string | null | 'annotated' | 'fail';
  let behind: number;
  let release: string;
  afterEach(() => env?.close());

  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  async function setup(cfg: Record<string, unknown>) {
    env = await makeEnv({}, { ctxPatch: (c: Ctx) => { c.cfg = { ...c.cfg, APP_VERSION: '1.1.0', APP_CODENAME: 'Arancini', ...cfg }; } });
    env.ctx.fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/git/ref/tags/v1.1.0')) {
        if (tag === 'fail') return json({}, 500);
        if (tag === null) return json({ message: 'Not Found' }, 404);
        return json({ ref: 'refs/tags/v1.1.0', object: tag === 'annotated' ? { type: 'tag', sha: 'f'.repeat(40) } : { type: 'commit', sha: tag } });
      }
      if (url.endsWith(`/git/tags/${'f'.repeat(40)}`)) return json({ object: { type: 'commit', sha: TAG } });
      if (url.endsWith('/releases/latest')) return json({ tag_name: release, name: release, html_url: 'https://github.com/x/r', published_at: '2026-10-01T00:00:00Z', body: '- x', draft: false, prerelease: false });
      if (url.includes('/actions/workflows/ci.yml/runs')) return json({ workflow_runs: [{ head_sha: NEWER, updated_at: '2026-10-02T00:00:00Z', html_url: 'https://github.com/x/runs/1' }] });
      if (url.includes('/compare/')) return json({ ahead_by: behind, commits: [] });
      const commit = /\/commits\/([0-9a-f]{40})$/.exec(url)?.[1];
      if (commit) return times[commit] ? json({ sha: commit, commit: { committer: { date: times[commit] } } }) : json({ message: 'Not Found' }, 404);
      if (url === 'http://updater:7070/v1/status') return updaterStatus ? json(updaterStatus) : json({}, 500);
      return json({}, 404);
    }) as never;
    const admin = await env.login();
    return (q = '') => env.app.inject({ url: `/api/admin/update${q}`, cookies: admin.cookies }).then((r) => r.json());
  }
  /** the updater's /v1/status (UPDATER_URL set); null: it answers 500 */
  let updaterStatus: unknown;
  /** commit times as GitHub answers them (GET /repos/{repo}/commits/{sha}); missing: 404 */
  let times: Record<string, string>;
  const reset = () => { calls = []; tag = TAG; behind = 0; release = 'v1.1.0'; updaterStatus = null; times = {}; };

  it('a release build on the default stable channel: up to date while main moves on', async () => {
    reset(); behind = 4;
    const get = await setup({ GIT_SHA: TAG });
    const b = await get();
    expect(b.channel).toEqual({ selected: 'stable', version: null, running: 'stable', build: 'release', label: '1.1.0', locked: false, envLine: 'FF_TAG=latest' });
    expect(b.updateAvailable).toBe(false);
    expect(b.behind).toBe(4); // secondary info only
    expect((await env.app.inject('/api/version')).json()).toMatchObject({ build: 'release', channel: 'stable', label: '1.1.0' });
  });

  it('nightly selected on a release build: commits on main are the update, the .env line follows the selection', async () => {
    reset(); behind = 4;
    const get = await setup({ GIT_SHA: TAG, UPDATE_CHANNEL: 'nightly' });
    const b = await get();
    expect(b.channel).toMatchObject({ selected: 'nightly', running: 'stable', envLine: 'FF_TAG=nightly' });
    expect(b.updateAvailable).toBe(true);
  });

  it('a nightly build: label with the sha; stable ignores commits, a newer release is an update', async () => {
    reset(); behind = 2;
    const get = await setup({ GIT_SHA: MAIN, UPDATE_CHANNEL: 'nightly' });
    const b = await get();
    expect(b.channel).toMatchObject({ selected: 'nightly', running: 'nightly', build: 'nightly', label: '1.1.0-nightly · bbbbbbb' });
    expect(b.updateAvailable).toBe(true);
    await env.close();
    reset(); release = 'v1.2.0'; behind = 0;
    const stable = await setup({ GIT_SHA: MAIN });
    expect(await stable()).toMatchObject({ updateAvailable: true, channel: { selected: 'stable', running: 'nightly' } });
  });

  it('nightly with the updater: available iff a service\'s digest differs; unknown falls back to commits behind', async () => {
    const svc = (service: string, changed: boolean | null) => ({ service, state: 'running', health: 'healthy', sha: null, version: null, commit: null,
      digest: 'sha256:' + '1'.repeat(64), registry: changed === null ? null : 'sha256:' + (changed ? '2' : '1').repeat(64), changed });
    const status = (services: unknown[], targetTag = 'nightly') => ({ channel: 'nightly', targetTag, services });
    reset(); behind = 4;
    const get = await setup({ GIT_SHA: MAIN, UPDATE_CHANNEL: 'nightly', UPDATER_URL: 'http://updater:7070' });
    // every service runs the registry's digest: nothing to install although main moved on (docs-only commits build nothing)
    // (a new updater image is the updater's own update, bootstrap follows the backend)
    updaterStatus = status([svc('bootstrap', null), svc('backend', false), svc('web', false), svc('updater', true)]);
    expect((await get()).updateAvailable).toBe(false);
    expect(calls).toContain('http://updater:7070/v1/status');
    behind = 0;
    updaterStatus = status([svc('backend', false), svc('web', true)]);
    expect((await get('?refresh=1')).updateAvailable).toBe(true);
    // unknown (a registry outage, an updater from before digests, an updater that does not answer, another channel's tag): commits behind
    behind = 3;
    for (const u of [status([svc('backend', false), svc('web', null)]), status([{ service: 'backend', sha: 'sha-bbbbbbb' }]), null, status([svc('web', false)], 'latest')]) {
      updaterStatus = u;
      expect((await get('?refresh=1')).updateAvailable, JSON.stringify(u)).toBe(true);
    }
    // stable never goes by the digests (the updater is still asked which build is installed)
    await env.close();
    reset(); behind = 3;
    const stable = await setup({ GIT_SHA: TAG, UPDATER_URL: 'http://updater:7070' });
    updaterStatus = status([svc('web', true)]);
    expect((await stable()).updateAvailable).toBe(false);
  });

  it('nightly label and kind use the installed build', async () => {
    const svc = (service: string, commit: string) => ({ service, state: 'running', health: 'healthy', sha: null, version: null, commit, digest: null, registry: null, changed: null });
    const listing = { channel: 'nightly', targetTag: 'nightly', services: [svc('backend', MAIN), svc('gateway', MAIN), svc('web', NEWER)] };
    // the backend was carried (its image built at MAIN), web was built later at NEWER: NEWER is the build that runs
    reset(); tag = null; updaterStatus = listing; times = { [MAIN]: '2026-10-01T00:00:00Z', [NEWER]: '2026-10-02T00:00:00Z' };
    const get = await setup({ GIT_SHA: MAIN, UPDATE_CHANNEL: 'nightly', UPDATER_URL: 'http://updater:7070' });
    expect((await get()).channel).toMatchObject({ build: 'nightly', running: 'nightly', label: '1.1.0-nightly · ddddddd' });
    expect((await env.app.inject('/api/version')).json()).toMatchObject({ sha: NEWER, build: 'nightly', channel: 'nightly', label: '1.1.0-nightly · ddddddd' });
    // tag v1.1.0 points at the installed build (not at the backend's own commit): a release
    await env.close();
    reset(); tag = NEWER; updaterStatus = listing; times = { [MAIN]: '2026-10-01T00:00:00Z', [NEWER]: '2026-10-02T00:00:00Z' };
    const rel = await setup({ GIT_SHA: MAIN, UPDATER_URL: 'http://updater:7070' });
    expect((await rel()).channel).toMatchObject({ build: 'release', running: 'stable', label: '1.1.0' });
    expect((await env.app.inject('/api/version')).json()).toMatchObject({ sha: NEWER, build: 'release', label: '1.1.0' });
  });

  it('annotated tags are peeled; the tag answer is cached like the update check', async () => {
    reset(); tag = 'annotated';
    const get = await setup({ GIT_SHA: TAG });
    expect((await get()).channel.build).toBe('release');
    const tagCalls = () => calls.filter((u) => u.includes('/git/')).length;
    expect(tagCalls()).toBe(2);
    await get();
    await env.app.inject('/api/version');
    expect(tagCalls()).toBe(2);
    await get('?refresh=1');
    expect(tagCalls()).toBe(4);
  });

  it('no tag for the version: nightly; GitHub failing: unknown, the plain version, never a 500', async () => {
    reset(); tag = null;
    let get = await setup({ GIT_SHA: MAIN });
    expect((await get()).channel).toMatchObject({ build: 'nightly', running: 'nightly' });
    await env.close();
    reset(); tag = 'fail';
    get = await setup({ GIT_SHA: MAIN });
    const b = await get();
    expect(b.channel).toMatchObject({ build: null, running: null, label: '1.1.0' });
    const v = await env.app.inject('/api/version');
    expect(v.statusCode).toBe(200);
    expect(v.json()).toMatchObject({ build: null, channel: null, label: '1.1.0' });
  });

  it('a local dev build asks GitHub nothing about tags and keeps its version text', async () => {
    reset();
    const get = await setup({ GIT_SHA: 'dev' });
    expect((await get()).channel).toMatchObject({ build: 'dev', running: null, label: '1.1.0' });
    expect((await env.app.inject('/api/version')).json()).toEqual({ sha: 'dev', version: '1.1.0', codename: 'Arancini', build: 'dev', channel: null, label: '1.1.0', minAndroid: '2.0.0', authOrigin: 'https://auth.example.com' });
    expect(calls.some((u) => u.includes('/git/'))).toBe(false);
  });

  it('the switch saves UPDATE_CHANNEL through the settings', async () => {
    reset();
    const get = await setup({ GIT_SHA: TAG });
    const admin = await env.login();
    const r = await env.app.inject({ method: 'PUT', url: '/api/admin/settings', cookies: admin.cookies, headers: { 'x-csrf-token': admin.csrf }, payload: { values: { UPDATE_CHANNEL: 'nightly' } } });
    expect(r.statusCode).toBe(200);
    expect((await env.pool.query("select key from settings where key = 'UPDATE_CHANNEL'")).rowCount).toBe(1);
    const bad = await env.app.inject({ method: 'PUT', url: '/api/admin/settings', cookies: admin.cookies, headers: { 'x-csrf-token': admin.csrf }, payload: { values: { UPDATE_CHANNEL: 'latest' } } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().errors).toEqual({ UPDATE_CHANNEL: 'invalid_option' });
    void get;
  });
});

describe('channel tag for Portainer redeploys', () => {
  it('maps each channel to its image tag', () => {
    expect(channelTag('stable')).toBe('latest');
    expect(channelTag('nightly')).toBe('nightly');
    expect(channelTag('pinned', '2.4.1')).toBe('2.4.1');
    expect(channelTag('pinned', null)).toBe('latest');
  });

  it('withTag appends FF_TAG when missing and replaces it in place otherwise, leaving the rest untouched', () => {
    const base = [{ name: 'A', value: '1' }, { name: 'B', value: '2' }];
    expect(withTag(base, 'nightly')).toEqual([...base, { name: 'FF_TAG', value: 'nightly' }]);
    expect(withTag([{ name: 'FF_TAG', value: 'latest' }, ...base], '2.4.1')).toEqual([{ name: 'FF_TAG', value: '2.4.1' }, ...base]);
    expect(base).toEqual([{ name: 'A', value: '1' }, { name: 'B', value: '2' }]);
    expect(withTag([], 'latest')).toEqual([{ name: 'FF_TAG', value: 'latest' }]);
  });

  it('withEnv changes exactly the named variables: set in place or appended in order, null removes every entry; the rest as it was', () => {
    const base = [{ name: 'BIND_ADDR', value: '192.0.2.10' }, { name: 'LIVETV_RENDER_GID', value: '44' }, { name: 'FF_TAG', value: '4.0.0' }, { name: 'X', value: '1', extra: true }, 'odd', null];
    const before = JSON.stringify(base);
    const on = { LIVETV_GPU_DEVICE: '/dev/dri:/dev/dri', LIVETV_RENDER_GID: '993' };
    expect(withEnv(base, on)).toEqual([{ name: 'BIND_ADDR', value: '192.0.2.10' }, { name: 'LIVETV_RENDER_GID', value: '993' }, { name: 'FF_TAG', value: '4.0.0' }, { name: 'X', value: '1', extra: true }, 'odd', null,
      { name: 'LIVETV_GPU_DEVICE', value: '/dev/dri:/dev/dri' }]);
    const off = { LIVETV_GPU_DEVICE: null, LIVETV_RENDER_GID: null };
    expect(withEnv([...base, { name: 'LIVETV_GPU_DEVICE', value: '/dev/dri:/dev/dri' }, { name: 'LIVETV_RENDER_GID', value: '7' }], off))
      .toEqual([{ name: 'BIND_ADDR', value: '192.0.2.10' }, { name: 'FF_TAG', value: '4.0.0' }, { name: 'X', value: '1', extra: true }, 'odd', null]);
    // no FF_TAG in the stack: none is added; nothing to remove: the same list
    expect(withEnv([{ name: 'A', value: '1' }], on)).toEqual([{ name: 'A', value: '1' }, { name: 'LIVETV_GPU_DEVICE', value: '/dev/dri:/dev/dri' }, { name: 'LIVETV_RENDER_GID', value: '993' }]);
    expect(withEnv([{ name: 'A', value: '1' }], off)).toEqual([{ name: 'A', value: '1' }]);
    expect(withEnv([], { LIVETV_GPU_DEVICE: '/dev/dri:/dev/dri', LIVETV_RENDER_GID: null })).toEqual([{ name: 'LIVETV_GPU_DEVICE', value: '/dev/dri:/dev/dri' }]);
    // a name from the prototype is no change
    expect(withEnv([{ name: 'toString', value: 'x' }, { name: '__proto__', value: 'y' }], on).slice(0, 2)).toEqual([{ name: 'toString', value: 'x' }, { name: '__proto__', value: 'y' }]);
    expect(JSON.stringify(base)).toBe(before);
  });

  it('hookWithTag sets the query parameter and keeps the rest of the URL', () => {
    expect(hookWithTag('https://p.example.com/api/stacks/webhooks/abc', 'nightly')).toBe('https://p.example.com/api/stacks/webhooks/abc?FF_TAG=nightly');
    expect(hookWithTag('https://p.example.com/api/stacks/webhooks/abc?FF_TAG=latest&x=1', 'nightly')).toBe('https://p.example.com/api/stacks/webhooks/abc?FF_TAG=nightly&x=1');
  });
});

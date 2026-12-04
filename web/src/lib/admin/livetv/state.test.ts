// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdminSummary } from '../summary';
import {
  GPU_REDEPLOY_MS, detectedGpu, enableMode, errorKey, gpuDirty, gpuEnvLines, gpuKey, gpuLock, gpuNvidiaManual, gpuPreselect, gpuRedeployed, gpuRefusalKey, jobRunning, livetvJob, manualFile, navGuess, navShown, otherJobRunning, phase, rememberNav, settleAfter, settled,
  stopFailedShown, type GpuHardware, type LivetvAdminState, type LivetvGpu,
} from './state';

const base = (): LivetvAdminState => ({
  installed: false, reachable: false, version: null, wanted: false, offerHidden: false,
  updater: { available: true, stack: 'own', job: null, error: null, livetv: { state: 'absent', container: null, error: null }, gpu: { mode: 'off', chosen: false, applied: null, manual: null, error: null }, portainer: null },
  envLine: 'COMPOSE_PROFILES=livetv', benchmark: null, gpu: { jellyfin: null, livetv: null, advice: null },
});
const withUpdater = (s: LivetvAdminState, u: Partial<LivetvAdminState['updater']>): LivetvAdminState => ({ ...s, updater: { ...s.updater, ...u } });
const job = (o: Record<string, unknown> = {}) => ({
  id: 'j1', action: 'livetv-enable', state: 'running', step: 'pull', from: null, to: 'sha-abc1234', startedAt: '2026-11-12T10:00:00Z', finishedAt: null, error: null,
  steps: { pull: 'running', verify: 'pending', restart: 'pending', health: 'pending', rollback: 'skipped' }, ...o,
}) as NonNullable<LivetvAdminState['updater']['job']>;
const summary = (livetv: AdminSummary['livetv']): AdminSummary => ({ livetv } as AdminSummary);

describe('enableMode', () => {
  it('own stack with an updater goes through the updater', () => {
    expect(enableMode(base())).toBe('updater');
  });
  it('a foreign stack (Portainer) shows the Portainer line, even with an updater', () => {
    expect(enableMode(withUpdater(base(), { stack: 'foreign' }))).toBe('portainer');
    expect(enableMode(withUpdater(base(), { available: false, stack: 'foreign' }))).toBe('portainer');
  });
  it('an own stack whose updater is from before livetv (no livetv in its status): update the updater first, no button', () => {
    expect(enableMode(withUpdater(base(), { livetv: null }))).toBe('updaterOld');
    // a foreign stack or no usable updater keep their own manual lines
    expect(enableMode(withUpdater(base(), { livetv: null, stack: 'foreign' }))).toBe('portainer');
    expect(enableMode(withUpdater(base(), { livetv: null, available: false, stack: null }))).toBe('env');
  });
  it('an updater that refuses the signature or answers garbage is named, not the .env steps (1b review M7)', () => {
    expect(enableMode(withUpdater(base(), { available: false, stack: null, livetv: null, error: 'unauthorized' }))).toBe('updaterError');
    expect(enableMode(withUpdater(base(), { available: false, stack: null, livetv: null, error: 'invalid_answer' }))).toBe('updaterError');
  });
  it('no updater, or one that does not know its stack, shows the .env line', () => {
    expect(enableMode(withUpdater(base(), { available: false, stack: null }))).toBe('env');
    expect(enableMode(withUpdater(base(), { stack: null }))).toBe('env');
  });
});

describe('navShown', () => {
  it('is hidden until the summary is there', () => { expect(navShown(null)).toBe(false); });
  it('shows the optional entry until it is hidden, and the area while installed', () => {
    expect(navShown(summary({ installed: false, offerHidden: false, failedSources: 0 }))).toBe(true);
    expect(navShown(summary({ installed: false, offerHidden: true, failedSources: 0 }))).toBe(false);
    expect(navShown(summary({ installed: true, offerHidden: true, failedSources: 0 }))).toBe(true);
  });
});

describe('jobRunning / livetvJob', () => {
  it('only a running job counts', () => {
    expect(jobRunning(base())).toBe(false);
    expect(jobRunning(withUpdater(base(), { job: job() }))).toBe(true);
    expect(jobRunning(withUpdater(base(), { job: job({ state: 'succeeded' }) }))).toBe(false);
  });
  it('livetvJob ignores the jobs of updates', () => {
    expect(livetvJob(withUpdater(base(), { job: job({ action: 'update' }) }))).toBeNull();
    expect(livetvJob(withUpdater(base(), { job: job() }))?.id).toBe('j1');
  });
});

describe('phase', () => {
  it('installed wins: the area', () => { expect(phase({ ...base(), installed: true, reachable: true }, null)).toBe('area'); });
  it('a running job is "working", also while installed is still false', () => {
    expect(phase(withUpdater(base(), { job: job() }), null)).toBe('working');
  });
  it('wanted but not reachable, no job: the service is down', () => {
    expect(phase({ ...base(), wanted: true }, null)).toBe('wantedDown');
    // a Portainer stack with a crashed livetv container: turned on, not running, never the enable offer (bughunt L6)
    const portainer = withUpdater(base(), { available: false, stack: 'foreign' });
    expect(phase(withUpdater(portainer, { livetv: { state: 'absent', container: 'exited', error: null } }), null)).toBe('wantedDown');
    expect(phase(withUpdater(portainer, { livetv: { state: 'absent', container: 'running', error: null } }), null)).toBe('wantedDown');
    // no livetv container there (or an updater from before livetv): the offer, with the Portainer steps
    expect(phase(withUpdater(portainer, { livetv: { state: 'absent', container: null, error: null } }), null)).toBe('offer');
    expect(phase(withUpdater(portainer, { livetv: null }), null)).toBe('offer');
    // the own stack keeps its rule: a container left over from a disable is not "turned on"
    expect(phase(withUpdater(base(), { livetv: { state: 'disabled', container: 'exited', error: null } }), null)).toBe('offer');
  });
  it('right after a finished job the page waits for the detection instead of claiming the service is down', () => {
    expect(phase({ ...base(), wanted: true }, 'on')).toBe('settling');
  });
  it('a failed or rolled back enable is not "turned on", although the backend keeps wanted', () => {
    expect(phase(withUpdater({ ...base(), wanted: true }, { job: job({ state: 'rolled_back', error: 'unhealthy' }) }), null)).toBe('offer');
    expect(phase(withUpdater({ ...base(), wanted: true }, { job: job({ state: 'failed', error: 'pull_failed' }) }), null)).toBe('offer');
    // an older failed update job says nothing about it
    expect(phase(withUpdater({ ...base(), wanted: true }, { job: job({ action: 'update', state: 'failed' }) }), null)).toBe('wantedDown');
  });
  it('never enabled: the offer', () => { expect(phase(base(), null)).toBe('offer'); });
  it('a finished disable while detection still says installed: "stopping", never the area that says läuft (1b review I4)', () => {
    const on = { ...base(), installed: true, reachable: true };
    expect(phase(withUpdater(on, { job: job({ action: 'livetv-disable', state: 'succeeded' }) }), 'off')).toBe('stopping');
    expect(phase(on, null)).toBe('area');
    // while a job runs it is that job's view
    expect(phase(withUpdater(on, { job: job({ action: 'livetv-disable' }) }), 'off')).toBe('area');
  });
});

describe('stopFailedShown (re-review concern 4)', () => {
  const sf = (o: Partial<LivetvAdminState['updater']> = {}) => withUpdater(base(), { livetv: { state: 'stop_failed', container: 'running', error: 'unhealthy' }, ...o });
  it('shown while no job runs', () => { expect(stopFailedShown(sf())).toBe(true); });
  it('hidden while any job runs: an update stores stop_failed before its stop, for those seconds it is not true', () => {
    expect(stopFailedShown(sf({ job: job({ action: 'update' }) }))).toBe(false);
    expect(stopFailedShown(sf({ job: job({ action: 'livetv-disable' }) }))).toBe(false);
    expect(stopFailedShown(sf({ job: job({ action: 'update', state: 'succeeded' }) }))).toBe(true);
  });
  it('other states never show it', () => {
    expect(stopFailedShown(base())).toBe(false);
    expect(stopFailedShown(withUpdater(base(), { livetv: null }))).toBe(false);
  });
});

describe('settleAfter / settled (what the page waits for after a job)', () => {
  const done = (action: string, state = 'succeeded') => job({ action, state, step: null, finishedAt: '2026-11-12T10:00:20Z' });
  it('an enable waits for installed, a disable or remove for not installed, only when detection does not agree yet', () => {
    expect(settleAfter(done('livetv-enable'), false)).toBe('on');
    expect(settleAfter(done('livetv-enable'), true)).toBeNull();
    expect(settleAfter(done('livetv-disable'), true)).toBe('off');
    expect(settleAfter(done('livetv-remove'), true)).toBe('off');
    expect(settleAfter(done('livetv-disable'), false)).toBeNull();
  });
  it('a failed job, another job or none: nothing to wait for', () => {
    expect(settleAfter(done('livetv-disable', 'failed'), true)).toBeNull();
    expect(settleAfter(done('livetv-enable', 'rolled_back'), false)).toBeNull();
    expect(settleAfter(done('update'), true)).toBeNull();
    expect(settleAfter(null, true)).toBeNull();
  });
  it('the wait ends when detection agrees', () => {
    expect(settled('off', true)).toBe(false);
    expect(settled('off', false)).toBe(true);
    expect(settled('on', false)).toBe(false);
    expect(settled('on', true)).toBe(true);
    expect(settled(null, true)).toBe(true);
  });
});

describe('errorKey', () => {
  it('maps the known codes and nothing else', () => {
    for (const c of ['pull_failed', 'verify_failed', 'restart_failed', 'unhealthy', 'unexpected_image', 'config_mismatch', 'compose_config', 'remove_failed', 'rollback_failed', 'no_updater', 'foreign_stack', 'busy']) expect(errorKey(c)).toBe(c);
    // installs from before Live TV (1b review I3): each its own advice, never the generic line or "unexpected image"
    for (const c of ['updater_outdated', 'compose_outdated', 'network_missing']) expect(errorKey(c)).toBe(c);
    // M7: codes that used to fall back to "Das hat nicht geklappt."
    for (const c of ['stop_failed', 'interrupted', 'no_target', 'updater_error', 'not_found', 'unauthorized']) expect(errorKey(c)).toBe(c);
    // the digest-based updater's codes for an enable: the registry did not answer, the local tag could not be moved
    for (const c of ['registry_failed', 'tag_failed']) expect(errorKey(c)).toBe(c);
    expect(errorKey('rm -rf')).toBe('generic');
    expect(errorKey(null)).toBe('generic');
    expect(errorKey('weird_new_code')).toBe('generic');
  });
});

describe('error texts', () => {
  it('registry_failed, tag_failed and gpu_compose_lines have their own text in all seven languages', async () => {
    const { hasKey, setLocale } = await import('#lib/i18n');
    for (const l of ['de', 'en', 'es', 'fr', 'it', 'pl', 'tr']) {
      await setLocale(l);
      for (const c of ['registry_failed', 'tag_failed', 'gpu_compose_lines']) expect(hasKey(`adminLive.err.${errorKey(c)}`), `${l} ${c}`).toBe(true);
    }
    await setLocale('de');
  });
});

describe('gpuKey', () => {
  it('null advice is no advice, never "CPU only"', () => { expect(gpuKey(null)).toBeNull(); });
  it('words each advice, the both line with and without a driver', () => {
    expect(gpuKey({ level: 'info', key: 'cpuOnly' })).toBe('cpuOnly');
    expect(gpuKey({ level: 'ok', key: 'both', driver: 'iHD' })).toBe('both');
    expect(gpuKey({ level: 'ok', key: 'both' })).toBe('bothPlain');
    expect(gpuKey({ level: 'warn', key: 'needsOverlay' })).toBe('needsOverlay');
  });
});

describe('other jobs', () => {
  it('an app update running is not a livetv job: no "working", but it is named', () => {
    const s = withUpdater(base(), { job: job({ action: 'update' }) });
    expect(phase(s, null)).toBe('offer');
    expect(otherJobRunning(s)).toBe(true);
    expect(otherJobRunning(withUpdater(base(), { job: job() }))).toBe(false);
  });
});

describe('navGuess', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('remembers whether the row was shown; the first visit guesses shown', () => {
    const m = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) });
    expect(navGuess()).toBe(true);
    rememberNav(false);
    expect(navGuess()).toBe(false);
    rememberNav(true);
    expect(navGuess()).toBe(true);
  });
  it('without storage it guesses shown', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } });
    expect(navGuess()).toBe(true);
    expect(() => rememberNav(false)).not.toThrow();
  });
});

describe('the graphics unit switch', () => {
  const g = (o: Partial<LivetvGpu> = {}): LivetvGpu => ({ mode: 'off', chosen: false, applied: null, manual: null, error: null, ...o });
  const hw = (dri: boolean, nvidia: boolean): GpuHardware => ({ dri: { found: dri, vendor: dri ? 'intel' : null }, nvidia });

  it('never saved: the unit the host has is preselected (NVIDIA before a render node), else off', () => {
    expect(gpuPreselect(g(), hw(true, false))).toBe('dri');
    expect(gpuPreselect(g(), hw(true, true))).toBe('nvidia');
    expect(gpuPreselect(g(), hw(false, false))).toBe('off');
    expect(gpuPreselect(g(), null)).toBe('off');
    expect(gpuPreselect(null, hw(true, false))).toBe('dri');
    expect(gpuPreselect(null, null)).toBe('off');
  });
  it('a saved choice wins over the detection; a manual overlay over both', () => {
    expect(gpuPreselect(g({ chosen: true, mode: 'off' }), hw(true, true))).toBe('off');
    expect(gpuPreselect(g({ chosen: true, mode: 'dri' }), hw(false, true))).toBe('dri');
    expect(gpuPreselect(g({ chosen: true, mode: 'off', manual: 'nvidia' }), hw(true, false))).toBe('nvidia');
  });
  it('detectedGpu marks what the host has', () => {
    expect([detectedGpu(hw(true, false)), detectedGpu(hw(false, true)), detectedGpu(hw(true, true)), detectedGpu(hw(false, false)), detectedGpu(null)]).toEqual(['dri', 'nvidia', 'nvidia', null, null]);
  });
  it('gpuLock: a foreign stack, no updater, one from before the switch, a manual overlay; else usable', () => {
    expect(gpuLock(base())).toBeNull();
    expect(gpuLock(withUpdater(base(), { stack: 'foreign' }))).toBe('foreign');
    expect(gpuLock(withUpdater(base(), { available: false, stack: null, gpu: null }))).toBe('noUpdater');
    expect(gpuLock(withUpdater(base(), { gpu: null }))).toBe('outdated');
    expect(gpuLock(withUpdater(base(), { gpu: g({ manual: 'dri' }) }))).toBe('manual');
    expect([manualFile('dri'), manualFile('nvidia')]).toEqual(['compose.livetv-gpu.yaml', 'compose.livetv-nvidia.yaml']);
  });
  it('a livetv-gpu job keeps the area while livetv restarts, and waits for detection after it like an enable', () => {
    const running = withUpdater(base(), { job: job({ action: 'livetv-gpu' }) });
    expect(phase(running, null)).toBe('area');
    const done = withUpdater(base(), { job: job({ action: 'livetv-gpu', state: 'succeeded', finishedAt: '2026-11-12T10:01:00Z' }) });
    expect(settleAfter(livetvJob(done), false)).toBe('on');
    expect(settleAfter(livetvJob(done), true)).toBeNull();
    expect(phase(done, 'on')).toBe('area');
    expect(phase({ ...done, wanted: true }, null)).toBe('wantedDown');
    expect(errorKey('gpu_manual')).toBe('gpu_manual');
  });

  describe('in a Portainer stack', () => {
    const api = (o: Partial<LivetvGpu> = {}) => withUpdater(base(), { stack: 'foreign', portainer: 'api', gpu: g(o) });
    const hook = (o: Partial<LivetvGpu> = {}) => withUpdater(base(), { stack: 'foreign', portainer: 'webhook', gpu: g(o) });

    it('gpuLock: API or webhook set up unlocks the switch; without either it stays locked as a foreign stack', () => {
      expect(gpuLock(api())).toBeNull();
      expect(gpuLock(hook())).toBeNull();
      // a Portainer stack the updater cannot tell (stack null) but with Portainer set up
      expect(gpuLock(withUpdater(base(), { stack: null, portainer: 'api', gpu: g() }))).toBeNull();
      expect(gpuLock(withUpdater(base(), { stack: 'foreign', portainer: null }))).toBe('foreign');
      // a hand-set variable or NVIDIA set by hand: read-only
      expect(gpuLock(api({ mode: 'dri', chosen: true, manual: 'dri' }))).toBe('manual');
      expect(gpuLock(hook({ manual: 'nvidia' }))).toBe('manual');
    });
    it('shows what applies, never the detected unit as a suggestion (an admin who switched off is not nudged back)', () => {
      expect(gpuPreselect(g(), hw(true, false), true)).toBe('off');
      expect(gpuPreselect(g({ mode: 'dri' }), hw(true, false), true)).toBe('dri');
      expect(gpuPreselect(g({ mode: 'dri', chosen: true }), hw(false, true), true)).toBe('dri');
      expect(gpuPreselect(g({ manual: 'nvidia' }), hw(true, true), true)).toBe('nvidia');
      expect(gpuPreselect(null, hw(true, false), true)).toBe('off');
    });
    it('gpuDirty: only a change of the applied mode; the own stack still offers the found unit', () => {
      expect(gpuDirty(api(), 'off')).toBe(false);
      expect(gpuDirty(api(), 'dri')).toBe(true);
      expect(gpuDirty(api({ mode: 'dri', chosen: true }), 'dri')).toBe(false);
      expect(gpuDirty(api({ mode: 'dri', chosen: true }), 'off')).toBe(true);
      expect(gpuDirty(hook({ mode: 'dri' }), 'dri')).toBe(false);
      expect(gpuDirty(hook({ mode: 'dri' }), 'off')).toBe(true);
      // NVIDIA is a hand edit in Portainer: nothing to apply
      expect(gpuDirty(api(), 'nvidia')).toBe(false);
      expect([gpuNvidiaManual(api(), 'nvidia'), gpuNvidiaManual(hook(), 'nvidia'), gpuNvidiaManual(api(), 'dri'), gpuNvidiaManual(base(), 'nvidia')]).toEqual([true, true, false, false]);
      // own stack, never saved: the found unit is a suggestion to save; a locked switch never is dirty
      expect(gpuDirty(base(), 'dri')).toBe(true);
      expect(gpuDirty(base(), 'off')).toBe(false);
      expect(gpuDirty(base(), 'nvidia')).toBe(true);
      expect(gpuDirty(withUpdater(base(), { stack: 'foreign' }), 'dri')).toBe(false);
      expect(gpuDirty(api({ manual: 'dri' }), 'off')).toBe(false);
      expect(gpuDirty(withUpdater(base(), { gpu: null }), 'dri')).toBe(false);
    });
    it('webhook: the lines of a refused switch to add (or [] to remove both); any other answer is none', () => {
      expect(gpuEnvLines({ error: 'gpu_env_needed', lines: ['LIVETV_GPU_DEVICE=/dev/dri:/dev/dri', 'LIVETV_RENDER_GID=109'] })).toEqual(['LIVETV_GPU_DEVICE=/dev/dri:/dev/dri', 'LIVETV_RENDER_GID=109']);
      expect(gpuEnvLines({ error: 'gpu_env_needed', lines: [] })).toEqual([]);
      expect(gpuEnvLines({ error: 'gpu_env_needed' })).toBeNull();
      expect(gpuEnvLines({ error: 'gpu_env_needed', lines: [1] })).toBeNull();
      expect(gpuEnvLines({ error: 'busy' })).toBeNull();
      expect(gpuEnvLines(null)).toBeNull();
    });
    it('refusals: no usable render node has the card text, Portainer codes their own, the rest generic', () => {
      expect(gpuRefusalKey('gpu_missing')).toBe('adminLive.gpuSwitch.err.gpu_missing');
      expect(gpuRefusalKey('gpu_group')).toBe('adminLive.gpuSwitch.err.gpu_group');
      // gpu_manual: LIVETV_GPU_DEVICE set by hand in the stack env; gpu_compose_lines: a web-editor stack without the two GPU lines
      for (const c of ['gpu_manual_portainer', 'gpu_manual', 'gpu_compose_lines', 'portainer', 'portainer_unreachable', 'busy', 'foreign_stack']) expect(gpuRefusalKey(c)).toBe(`adminLive.err.${c}`);
      expect(gpuRefusalKey('gpu_env_needed')).toBe('adminLive.err.generic');
      expect(gpuRefusalKey(null)).toBe('adminLive.err.generic');
    });
    it('API: the area stays while Portainer recreates livetv, until it is detected with the asked unit', () => {
      expect(phase(api(), null, true)).toBe('area');
      expect(phase(api(), null)).toBe('offer');
      const on = { ...api({ mode: 'dri', chosen: true }), installed: true };
      expect(gpuRedeployed(on, 'dri')).toBe(false);
      expect(gpuRedeployed(withUpdater(on, { gpu: g({ mode: 'dri', chosen: true, applied: 'dri' }) }), 'dri')).toBe(true);
      expect(gpuRedeployed(withUpdater(on, { gpu: g({ applied: 'dri' }) }), 'off')).toBe(false);
      expect(gpuRedeployed(withUpdater(on, { gpu: g() }), 'off')).toBe(true);
      // not detected (being recreated): never done, also for off
      expect(gpuRedeployed({ ...on, installed: false, updater: { ...on.updater, gpu: g() } }, 'off')).toBe(false);
      expect(gpuRedeployed(withUpdater(on, { gpu: null }), 'off')).toBe(true);
      expect(GPU_REDEPLOY_MS).toBeGreaterThanOrEqual(30_000);
    });
  });
});

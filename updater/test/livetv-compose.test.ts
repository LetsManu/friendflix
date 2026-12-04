// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The two inert lines of the livetv service in compose.prod.yaml (LIVETV_GPU_DEVICE / LIVETV_RENDER_GID, set in a Portainer stack's
 * environment by the GPU switch): the text is pinned, and where `docker compose` exists the real rendering is checked with the
 * defaults, with the updater's generated overlay merged and with both variables set; the updater's config drift check (published
 * ports and networks only) must stay silent in all three.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { renderOverlay } from '../src/livetvGpu.js';
import { configDrift } from '../src/stack.js';

const ROOT = new URL('../../', import.meta.url).pathname;
const PROD = join(ROOT, 'compose.prod.yaml');
const text = readFileSync(PROD, 'utf8');
const livetv = text.slice(text.indexOf('\n  livetv:\n    profiles: [livetv]'), text.indexOf('\n  # Nightly pg_dump'));

const compose = (() => { try { execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const dir = mkdtempSync(join(tmpdir(), 'ff-livetv-compose-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Rendered { name?: string; networks?: unknown; services: Record<string, { devices?: { source: string; target: string }[]; group_add?: string[]; ports?: { target: number | string; published?: string | number; host_ip?: string; protocol?: string }[] }> }

function render(env: Record<string, string>, ...overlays: string[]): Rendered {
  const files = [PROD, ...overlays].flatMap((f) => ['-f', f]);
  const out = execFileSync('docker', ['compose', ...files, '--profile', 'livetv', 'config', '--format', 'json'],
    { cwd: ROOT, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env }, encoding: 'utf8' });
  return JSON.parse(out) as Rendered;
}

/** what `docker container inspect` would show for a livetv container created from this rendering */
function running(cfg: Rendered) {
  const ports: Record<string, { HostIp: string; HostPort: string }[]> = {};
  for (const p of cfg.services.livetv!.ports ?? []) (ports[`${p.target}/${p.protocol ?? 'tcp'}`] ??= []).push({ HostIp: p.host_ip ?? '', HostPort: String(p.published ?? '') });
  const nets = Object.fromEntries(Object.values((cfg.networks ?? {}) as Record<string, { name: string }>)
    .filter((n) => n.name === 'friendflix_livetv' || n.name === 'friendflix_livetv-egress').map((n) => [n.name, {}]));
  return { ports, networks: nets, project: 'friendflix' };
}

describe('compose.prod.yaml: livetv graphics unit lines', () => {
  it('the lines are exactly the design (off: /dev/null under a harmless name, an unused group)', () => {
    expect(livetv).toContain('    devices: ["${LIVETV_GPU_DEVICE:-/dev/null:/dev/ff-no-gpu}"]\n');
    expect(livetv).toContain('    group_add: ["10001", "${LIVETV_RENDER_GID:-65534}"]\n');
    expect(livetv.match(/^ {4}devices:/gm)).toHaveLength(1);
    expect(livetv.match(/^ {4}group_add:/gm)).toHaveLength(1);
  });

  it.skipIf(!compose)('renders with the defaults (no graphics unit) and the drift check stays silent', () => {
    const cfg = render({});
    expect(cfg.services.livetv!.devices).toEqual([expect.objectContaining({ source: '/dev/null', target: '/dev/ff-no-gpu' })]);
    expect(cfg.services.livetv!.group_add).toEqual(['10001', '65534']);
    expect(configDrift(cfg, 'livetv', running(cfg))).toBeNull();
  });

  it.skipIf(!compose)('renders with both variables set and the drift check stays silent', () => {
    const cfg = render({ LIVETV_GPU_DEVICE: '/dev/dri:/dev/dri', LIVETV_RENDER_GID: '105' });
    expect(cfg.services.livetv!.devices).toEqual([expect.objectContaining({ source: '/dev/dri', target: '/dev/dri' })]);
    expect(cfg.services.livetv!.group_add).toEqual(['10001', '105']);
    expect(configDrift(cfg, 'livetv', running(cfg))).toBeNull();
  });

  it.skipIf(!compose)('merges with the updater\'s generated overlay (defaults and variables set) without drift', () => {
    const overlay = join(dir, 'livetv-gpu.generated.yaml');
    writeFileSync(overlay, renderOverlay('dri', [105]));
    // a stack the updater runs never has LIVETV_RENDER_GID set (only the Portainer switch sets it); a different gid here keeps the
    // merged list free of duplicates, which some compose versions refuse after merging (items at n and m are equal)
    for (const env of [{} as Record<string, string>, { LIVETV_GPU_DEVICE: '/dev/dri:/dev/dri', LIVETV_RENDER_GID: '106' }]) {
      const cfg = render(env, overlay);
      const svc = cfg.services.livetv!;
      expect(svc.devices!.map((d) => d.source)).toContain('/dev/dri');
      expect(svc.group_add).toEqual(expect.arrayContaining(['10001', '105']));
      expect(new Set(svc.group_add).size).toBe(svc.group_add!.length);
      expect(configDrift(cfg, 'livetv', running(cfg))).toBeNull();
    }
  });

  it.skipIf(!compose)('merges with the generated /dev/dri-only overlay (a render group livetv already has) without drift', () => {
    const overlay = join(dir, 'livetv-gpu.devices-only.yaml');
    writeFileSync(overlay, renderOverlay('dri', []));
    const cfg = render({}, overlay);
    expect(cfg.services.livetv!.devices!.map((d) => d.source)).toContain('/dev/dri');
    expect(cfg.services.livetv!.group_add).toEqual(['10001', '65534']);
    expect(configDrift(cfg, 'livetv', running(cfg))).toBeNull();
  });

  it.skipIf(!compose)('merges with the manual overlay compose.livetv-gpu.yaml', () => {
    const cfg = render({ RENDER_GID: '105' }, join(ROOT, 'compose.livetv-gpu.yaml'));
    expect(cfg.services.livetv!.devices!.map((d) => d.source)).toContain('/dev/dri');
    expect(cfg.services.livetv!.group_add).toContain('105');
    expect(configDrift(cfg, 'livetv', running(cfg))).toBeNull();
  });
});

// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { EnvChange } from '../channel.js';
import type { LivetvGpuMode } from '../updater.js';

/** Spec §4.4: advice, never a blocker. The page words it (adminLive.gpu.<key>); `driver` fills the "both" line. */
export type GpuAdvice = { level: 'warn' | 'info' | 'ok'; key: 'needsOverlay' | 'needsRenderGid' | 'needsNvidia' | 'cpuOnly' | 'both'; driver?: string };

/**
 * Compares the media server's hardware acceleration with the devices livetv really has (1b review I5: never its compiled-in encoder
 * list, which names nvenc, qsv and vaapi on every host), rows in the order of the spec table: the media server uses the GPU (qsv /
 * vaapi) and livetv has no /dev/dri render node; a node livetv may not read; nvenc without /dev/nvidiactl (the NVIDIA overlay);
 * no GPU at all; otherwise both use it.
 */
export function gpuAdvice(jfHwAccel: string | null, sys: { gpu: { devices: string[]; readable: boolean; driver: string | null; nvidia: boolean } }): GpuAdvice {
  const hw = jfHwAccel?.toLowerCase() ?? null;
  const dri = hw === 'qsv' || hw === 'vaapi';
  if (dri && sys.gpu.devices.length === 0) return { level: 'warn', key: 'needsOverlay' };
  // a device the container may not read matters wherever the media server wants a GPU (not for none, and nvenc does not use /dev/dri)
  if (hw !== null && hw !== 'none' && hw !== 'nvenc' && sys.gpu.devices.length > 0 && !sys.gpu.readable) return { level: 'warn', key: 'needsRenderGid' };
  if (hw === 'nvenc' && !sys.gpu.nvidia) return { level: 'warn', key: 'needsNvidia' };
  if (hw === null || hw === 'none') return { level: 'info', key: 'cpuOnly' };
  // a GPU type livetv has no overlay for (amf, v4l2m2m, rkmpp, videotoolbox ...): with no device at all it runs on the processor,
  // which is what the info row says; claiming "both use the GPU" would be wrong
  if (!dri && hw !== 'nvenc' && sys.gpu.devices.length === 0 && !sys.gpu.nvidia) return { level: 'info', key: 'cpuOnly' };
  // the line names the GPU both use: for nvenc that is NVIDIA, even when livetv also has an Intel / AMD render node (whose driver,
  // e.g. i915, is what gpu.driver reports then)
  const driver = hw === 'nvenc' ? 'nvidia' : sys.gpu.driver;
  return { level: 'ok', key: 'both', ...(driver ? { driver } : {}) };
}

// ---- the switch in a Portainer stack (updater.ts setLivetvGpu): two stack variables instead of the updater's overlay ----

/** the stack variables compose.prod.yaml reads for livetv's graphics unit; the only two FriendFlix ever writes into a stack env */
export const GPU_DEVICE_VAR = 'LIVETV_GPU_DEVICE';
export const RENDER_GID_VAR = 'LIVETV_RENDER_GID';
export const GPU_VARS = [GPU_DEVICE_VAR, RENDER_GID_VAR] as const;
/** the only value written for the device: the host's /dev/dri */
export const GPU_DEVICE = '/dev/dri:/dev/dri';
/**
 * the groups compose.prod.yaml already gives livetv (`group_add: ["10001", "${LIVETV_RENDER_GID:-65534}"]`): compose refuses the same id
 * twice, so a render group of one of these is never written (the variable stays unset, livetv has that group anyway)
 */
export const BASE_GIDS: readonly number[] = [10001, 65534];
/** a render node as the updater's `gpu` helper names it */
export const RENDER_NODE = /^renderD[0-9]{1,4}$/;

/**
 * The render group for the switch from the `gpu` helper's `dri` list: the group of the first render node that has a usable one (1 to
 * 65535; 0 is root's). gpu_missing: no render node at all; gpu_group: render nodes of group 0 only. Never leaves the backend.
 */
export function renderGid(dri: unknown): number | 'gpu_missing' | 'gpu_group' {
  const nodes = (Array.isArray(dri) ? dri : []).filter((d) => typeof (d as { node?: unknown } | null)?.node === 'string' && RENDER_NODE.test((d as { node: string }).node));
  if (!nodes.length) return 'gpu_missing';
  const gid = nodes.map((d) => (d as { gid?: unknown }).gid).find((g): g is number => Number.isInteger(g) && (g as number) >= 1 && (g as number) <= 65535);
  return gid ?? 'gpu_group';
}

/** the stack variables for a choice: dri sets the device and the render group (unset for one of BASE_GIDS); off removes both */
export function gpuVars(mode: 'off' | 'dri', gid?: number): EnvChange {
  if (mode === 'off') return { [GPU_DEVICE_VAR]: null, [RENDER_GID_VAR]: null };
  return { [GPU_DEVICE_VAR]: GPU_DEVICE, [RENDER_GID_VAR]: gid !== undefined && !BASE_GIDS.includes(gid) ? String(gid) : null };
}

/**
 * A graphics unit set by hand in the stack env: LIVETV_GPU_DEVICE with a value other than the switch's own (empty counts as unset, as
 * compose's `:-` reads it). The switch never overwrites it (gpu_manual).
 */
export function gpuHandSet(env: readonly unknown[]): boolean {
  return env.some((e) => {
    const { name, value } = (e && typeof e === 'object' ? e : {}) as { name?: unknown; value?: unknown };
    return name === GPU_DEVICE_VAR && typeof value === 'string' && value !== '' && value !== GPU_DEVICE;
  });
}

/**
 * Whether a compose file has compose.prod.yaml's GPU lines on livetv (`${LIVETV_GPU_DEVICE:-…}`): a stack from Portainer's web editor
 * (or a copy of the file from before them) without them would redeploy unchanged (gpu_compose_lines)
 */
export const hasGpuLines = (compose: string): boolean => /\$\{LIVETV_GPU_DEVICE[:}]/.test(compose);

/** the `NAME=value` lines of the variables a choice sets (to add by hand in Portainer); off sets none */
export const gpuLines = (vars: EnvChange): string[] => Object.entries(vars).flatMap(([k, v]) => (typeof v === 'string' ? [`${k}=${v}`] : []));

/** the switch as the card shows it in a Portainer stack: the LivetvGpu shape; `portainer`: the stack env could not be read */
export interface PortainerGpu { mode: LivetvGpuMode; chosen: boolean; applied: 'dri' | 'nvidia' | null; manual: 'dri' | 'nvidia' | null; error: 'portainer' | null }

/**
 * The card's view in a Portainer stack. `vars`: the two variables read from the stack env (API mode; null = Portainer gave no stack;
 * undefined = webhook mode, nothing to read). The choice: dri when LIVETV_GPU_DEVICE is /dev/dri:/dev/dri, any other value of it is a
 * hand edit (manual dri, the switch read-only), unset or empty (compose's `:-`) is off; chosen = one of the two names is not empty.
 * `sys`: livetv's own report (null = not installed / no answer): a render node there = applied dri; the NVIDIA devices = an NVIDIA
 * hand edit (manual nvidia: the switch never sets NVIDIA in a Portainer stack). Never a value, a gid or a path.
 */
export function portainerGpu(vars: Readonly<Record<string, string>> | null | undefined, sys: { gpu: { devices: readonly string[]; nvidia: boolean } } | null): PortainerGpu {
  const got = sys?.gpu.devices.length ? 'dri' : null;
  const dev = vars?.[GPU_DEVICE_VAR] || undefined;
  const manual = dev !== undefined && dev !== GPU_DEVICE ? 'dri' : sys?.gpu.nvidia ? 'nvidia' : null;
  const applied = manual ? null : got;
  if (vars === undefined) return { mode: got ? 'dri' : 'off', chosen: false, applied, manual, error: null };
  if (vars === null) return { mode: got ? 'dri' : 'off', chosen: false, applied, manual, error: 'portainer' };
  return { mode: dev !== undefined ? 'dri' : 'off', chosen: GPU_VARS.some((n) => !!vars[n]), applied, manual, error: null };
}

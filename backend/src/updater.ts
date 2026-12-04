// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, createHmac, randomBytes, scryptSync } from 'node:crypto';
import { portainerFailedAlert, updateFailedAlert, updateStartFailedAlert, type StartFailReason } from './adminAlerts.js';
import { audit } from './audit.js';
import type { Ctx } from './ctx.js';
import { gpuLines, gpuVars, renderGid } from './livetv/gpu.js';
import { mediaOp, parseMediaStatus, type MediaStatus } from './mediaserver/client.js';
import { portainerMode, portainerSetup, redeployViaPortainer, updateInfo, type UpdateInfo } from './updates.js';

/**
 * Client of the updater container (updater/, on by default since 2.0, off with compose.no-updater.yaml; docs/security.md "Updater"). The backend never
 * gets the Docker socket: it can only ask the updater for six fixed actions (status, channel, update, rollback, self-update, and
 * livetv enable / disable / remove), each request HMAC-signed with a key derived from INTERNAL_SECRET (timestamp + nonce; the updater refuses replays and anything outside 60 s). Signing must match
 * updater/src/protocol.ts byte for byte (test-vectors/updater-hmac.json).
 */
const KEY_LABEL = 'friendflix-updater/v1';
const STREAM_SALT = 'friendflix-updater-stream/v1';
/** what an audit entry names: the three jobs of Admin -> Update, and livetv (enable / disable / remove, spec §4.2) */
export type UpdaterAction = 'update' | 'rollback' | 'self-update' | 'livetv';
/** the jobs POST /api/admin/updater/:action starts (livetv has its own routes and body) */
export type UpdateJobAction = Exclude<UpdaterAction, 'livetv'>;
export const UPDATER_ACTIONS: readonly UpdateJobAction[] = ['update', 'rollback', 'self-update'];
/** the action of a job as the updater reports it */
export const MEDIA_JOB_ACTIONS = ['mediaserver-apply', 'mediaserver-finish', 'mediaserver-start', 'mediaserver-stop', 'mediaserver-restart', 'mediaserver-update', 'mediaserver-hdr-test', 'mediaserver-backup', 'mediaserver-restore', 'mediaserver-remove', 'mediaserver-recover', 'mediaserver-migrate', 'mediaserver-source'] as const;
export type MediaJobAction = (typeof MEDIA_JOB_ACTIONS)[number];
/** livetv-gpu: livetv recreated with the graphics unit chosen in Admin → Live-TV (updater/src/job.ts setLivetvGpu) */
export type UpdaterJobAction = UpdateJobAction | 'livetv-enable' | 'livetv-disable' | 'livetv-remove' | 'livetv-gpu' | MediaJobAction;
const JOB_ACTIONS: readonly UpdaterJobAction[] = [...UPDATER_ACTIONS, 'livetv-enable', 'livetv-disable', 'livetv-remove', 'livetv-gpu', ...MEDIA_JOB_ACTIONS];
/** the optional livetv service: the body of POST /v1/livetv (the updater refuses anything else, updater/src/policy.ts parseLivetvBody) */
export type LivetvOp = { op: 'enable' } | { op: 'disable' } | { op: 'remove'; data: boolean };
const LIVETV_ERRORS = ['pull_failed', 'unexpected_image', 'config_mismatch', 'compose_config', 'compose_outdated', 'verify_failed', 'restart_failed', 'unhealthy'] as const;
export type LivetvError = (typeof LIVETV_ERRORS)[number];
/** the graphics unit of livetv (updater/src/livetvGpu.ts): off, Intel / AMD (/dev/dri), NVIDIA */
export const LIVETV_GPU_MODES = ['off', 'dri', 'nvidia'] as const;
export type LivetvGpuMode = (typeof LIVETV_GPU_MODES)[number];
/** why the chosen graphics unit is not used (updater/src/livetvGpu.ts LIVETV_GPU_ERRORS) */
export const LIVETV_GPU_ERRORS = ['gpu_missing', 'gpu_group', 'nvidia_missing', 'gpu_unusable', 'overlay_invalid'] as const;
export type LivetvGpuError = (typeof LIVETV_GPU_ERRORS)[number];
/**
 * the livetv graphics unit as the updater reports it: the choice (chosen = the admin saved one), what livetv's last start got from
 * the generated overlay, a manual overlay in the compose files that wins, and why the choice is not used
 */
export interface LivetvGpu { mode: LivetvGpuMode; chosen: boolean; applied: 'dri' | 'nvidia' | null; manual: 'dri' | 'nvidia' | null; error: LivetvGpuError | null }
const STEP_NAMES = ['pull', 'verify', 'restart', 'health', 'rollback'] as const;
const STEP_STATES = ['pending', 'running', 'ok', 'failed', 'skipped'] as const;
/** the steps of a media job (updater/src/mediaserver/types.ts MEDIA_STEPS), also the media phase of an update job */
export const MEDIA_STEPS = ['check', 'pull', 'verify', 'snapshot', 'create', 'start', 'health', 'rollback', 'copy_bulk', 'stop_source', 'copy', 'adopt'] as const;
export type MediaStep = (typeof MEDIA_STEPS)[number];
export type StepState = (typeof STEP_STATES)[number];
/** succeeded_mediaserver_failed: an update that succeeded, whose media server phase failed (and was rolled back on its own) */
const JOB_STATES = ['running', 'succeeded', 'failed', 'rolled_back', 'succeeded_mediaserver_failed'] as const;
const TAG_RE = /^(latest|nightly|[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}|sha-[0-9a-f]{7})$/;
/** the services an update compares and reports (updater/src/state.ts DIGEST_SERVICES; bootstrap follows backend) and what it did to each */
export const REPORT_SERVICES = ['backend', 'gateway', 'web', 'livetv'] as const;
const SERVICE_RESULTS = ['updated', 'unchanged'] as const;
type ServiceResult = (typeof SERVICE_RESULTS)[number];
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

export function updaterKey(secret: string): Buffer {
  return createHmac('sha256', secret).update(KEY_LABEL).digest();
}

export function signUpdater(key: Buffer, method: string, path: string, body = '', ts = String(Date.now()), nonce = randomBytes(16).toString('hex')): Record<string, string> {
  const canonical = [method.toUpperCase(), path, ts, nonce, createHash('sha256').update(body).digest('hex')].join('\n');
  return { 'x-ff-updater-ts': ts, 'x-ff-updater-nonce': nonce, 'x-ff-updater-signature': `v1=${createHmac('sha256', key).update(canonical).digest('hex')}` };
}

/**
 * What the two media server backup streams sign in place of the body: a scrypt derivation of the `x-ff-backup-passphrase` header
 * as sent (hex), never a fast hash of it. Must match updater/src/protocol.ts streamBinding (test-vectors/updater-hmac.json).
 */
export function streamBinding(passphraseHeader: string): string {
  return scryptSync(passphraseHeader, STREAM_SALT, 32, { N: 2 ** 14, r: 8, p: 1 }).toString('hex');
}

export interface UpdaterJob {
  id: string; action: UpdaterJobAction; state: (typeof JOB_STATES)[number]; step: (typeof STEP_NAMES)[number] | null;
  steps: Record<(typeof STEP_NAMES)[number], (typeof STEP_STATES)[number]>; from: string | null; to: string;
  startedAt: string; finishedAt: string | null; error: string | null;
  /** a media job (and the media phase of an update): its own steps; null for every other job and an updater from before the media server */
  media: { step: MediaStep | null; steps: Record<MediaStep, StepState> } | null;
  /**
   * per service what an update or rollback did: updated (a new container) or unchanged; null until the job got that far, for the
   * other jobs and an updater from before digests
   */
  services: Partial<Record<(typeof REPORT_SERVICES)[number], ServiceResult>> | null;
}
/**
 * what a service runs (updater/src/server.ts ServiceView): `sha` the sha-<7> of its image commit, `version` the backend's,
 * `commit` that commit, `digest` the own digest of its image, `registry` the digest of the channel's tag in the registry,
 * `changed` whether they differ (null unless both are known; an updater from before digests: all null)
 */
export interface UpdaterService {
  service: string; state: string; health: string; sha: string | null; version: string | null;
  commit: string | null; digest: string | null; registry: string | null; changed: boolean | null;
}
export interface UpdaterStatus {
  updater: { version: string | null; sha: string | null };
  channel: 'stable' | 'nightly' | 'pinned'; version: string | null; targetTag: string | null;
  current: string | null; previous: string | null; busy: boolean; job: UpdaterJob | null; log: string[];
  services: UpdaterService[];
  /** whether a rollback has something to go back to (recorded digests or a legacy sha tag); null = an updater from before it (read `previous`) */
  rollback: { available: boolean } | null;
  /**
   * whose stack it is (updater/src/stack.ts): own = started from the updater's project directory; foreign = another tool started
   * it (Portainer): the updater refuses to recreate it, an update goes through Portainer. null = unknown / an older updater.
   */
  stack: 'own' | 'foreign' | null;
  /** why: own, working_dir (started from another directory), portainer, no_labels; null = unknown */
  stackReason: 'own' | 'working_dir' | 'portainer' | 'no_labels' | null;
  /** the directory compose recorded on the backend container, and the one the updater looks at (host paths, admin only) */
  stackDir: string | null;
  projectDir: string | null;
  /**
   * the optional livetv service as the updater sees it: enabled (it started it), disabled (container removed), absent (never
   * enabled, or removed with its image), stop_failed (disabled by a job that could not stop its container; the next job stops it);
   * container running / exited / none; error: why an update or rollback disabled it on its own (its image missing, not resolving
   * as expected or unverified for that build, it did not start or get healthy). null = an updater from before livetv.
   */
  livetv: { state: 'enabled' | 'disabled' | 'absent' | 'stop_failed'; container: 'running' | 'exited' | null; error: LivetvError | null; /** null = an updater from before the switch */ gpu: LivetvGpu | null } | null;
  /** the managed media server as the updater sees it (client.ts parseMediaStatus); null = an updater from before it */
  mediaserver: MediaStatus | null;
}
export type UpdaterView = { present: false } | { present: true; error: 'unauthorized' | 'invalid_answer' } | { present: true; status: UpdaterStatus };

const pick = <T extends string>(v: unknown, list: readonly T[]): T | null => (typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : null);
const tagOrNull = (v: unknown): string | null => (typeof v === 'string' && TAG_RE.test(v) ? v : null);
const short = (v: unknown, re: RegExp): string | null => (typeof v === 'string' && re.test(v) ? v : null);
const ISO = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;
const PATH_RE = /^\/[A-Za-z0-9._/ -]{0,250}$/;

function parseJob(raw: unknown): UpdaterJob | null {
  if (!raw || typeof raw !== 'object') return null;
  const j = raw as Record<string, unknown>;
  const action = pick(j.action, JOB_ACTIONS), state = pick(j.state, JOB_STATES), to = tagOrNull(j.to);
  if (typeof j.id !== 'string' || !/^[0-9a-f]{16}$/.test(j.id) || !action || !state || !to) return null;
  const steps = Object.fromEntries(STEP_NAMES.map((s) => [s, pick((j.steps as Record<string, unknown> | undefined)?.[s], STEP_STATES) ?? 'pending'])) as UpdaterJob['steps'];
  return {
    id: j.id, action, state, step: pick(j.step, STEP_NAMES), steps, from: tagOrNull(j.from), to,
    startedAt: short(j.startedAt, ISO) ?? '', finishedAt: short(j.finishedAt, ISO), error: short(j.error, /^[a-z_]{1,40}$/),
    media: parseJobMedia(j.media), services: parseJobServices(j.services),
  };
}

/** only the known services, each updated or unchanged */
function parseJobServices(raw: unknown): UpdaterJob['services'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  return Object.fromEntries(REPORT_SERVICES.flatMap((k) => { const v = pick(r[k], SERVICE_RESULTS); return v ? [[k, v]] : []; }));
}

function parseService(raw: unknown): UpdaterService | null {
  const x = (raw ?? {}) as Record<string, unknown>;
  const service = short(x.service, /^[a-z-]{1,20}$/);
  if (!service) return null;
  const digest = short(x.digest, DIGEST_RE), registry = short(x.registry, DIGEST_RE);
  return {
    service, state: short(x.state, /^[a-z]{1,20}$/) ?? 'unknown', health: short(x.health, /^[a-z]{0,20}$/) ?? '', sha: tagOrNull(x.sha), version: short(x.version, /^\d+\.\d+\.\d+$/),
    // changed stands only on two digests that passed: anything else is unknown, never "the same"
    commit: short(x.commit, /^[0-9a-f]{40}$/), digest, registry, changed: digest && registry && typeof x.changed === 'boolean' ? x.changed : null,
  };
}

function parseJobMedia(raw: unknown): UpdaterJob['media'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  const steps = (m.steps && typeof m.steps === 'object' ? m.steps : {}) as Record<string, unknown>;
  return { step: pick(m.step, MEDIA_STEPS), steps: Object.fromEntries(MEDIA_STEPS.map((k) => [k, pick(steps[k], STEP_STATES) ?? 'pending'])) as Record<MediaStep, StepState> };
}

/** Only known fields with checked values reach the browser (the updater is a separate container: its answer is input too). */
export function parseStatus(raw: unknown): UpdaterStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const channel = pick(o.channel, ['stable', 'nightly', 'pinned'] as const);
  if (!channel) return null;
  const u = (o.updater ?? {}) as Record<string, unknown>;
  return {
    updater: { version: short(u.version, /^\d+\.\d+\.\d+$/), sha: short(u.sha, /^[0-9a-f]{40}$/) },
    channel, version: short(o.version, /^\d+\.\d+\.\d+$/), targetTag: tagOrNull(o.targetTag),
    current: tagOrNull(o.current), previous: tagOrNull(o.previous), busy: o.busy === true, job: parseJob(o.job),
    log: Array.isArray(o.log) ? o.log.filter((l): l is string => typeof l === 'string').slice(-30).map((l) => l.slice(0, 300)) : [],
    services: Array.isArray(o.services) ? o.services.slice(0, 10).flatMap((s) => { const v = parseService(s); return v ? [v] : []; }) : [],
    rollback: o.rollback && typeof o.rollback === 'object' && typeof (o.rollback as { available?: unknown }).available === 'boolean' ? { available: (o.rollback as { available: boolean }).available } : null,
    stack: pick(o.stack, ['own', 'foreign'] as const),
    stackReason: pick(o.stackReason, ['own', 'working_dir', 'portainer', 'no_labels'] as const),
    stackDir: short(o.stackDir, PATH_RE), projectDir: short(o.projectDir, PATH_RE),
    livetv: parseLivetv(o.livetv),
    mediaserver: parseMediaStatus(o.mediaserver),
  };
}

function parseLivetv(raw: unknown): UpdaterStatus['livetv'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const l = raw as Record<string, unknown>;
  return { state: pick(l.state, ['enabled', 'disabled', 'absent', 'stop_failed'] as const) ?? 'absent', container: pick(l.container, ['running', 'exited'] as const), error: pick(l.error, LIVETV_ERRORS), gpu: parseLivetvGpu(l.gpu) };
}

/** the livetv graphics unit of a status or a switch answer; null when it is not one (an updater from before the switch) */
export function parseLivetvGpu(raw: unknown): LivetvGpu | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const g = raw as Record<string, unknown>;
  const mode = pick(g.mode, LIVETV_GPU_MODES);
  if (!mode) return null;
  const kinds = ['dri', 'nvidia'] as const;
  return { mode, chosen: g.chosen === true, applied: pick(g.applied, kinds), manual: pick(g.manual, kinds), error: pick(g.error, LIVETV_GPU_ERRORS) };
}

export type Answer = { status: number; json: unknown } | null;

/** one signed request; null = the updater is not there (profile off, DNS, refused, timeout) */
export async function updaterCall(ctx: Ctx, method: 'GET' | 'POST', path: string, body = '', timeoutMs = 5_000): Promise<Answer> {
  const base = ctx.cfg.UPDATER_URL;
  if (!base) return null;
  const headers: Record<string, string> = signUpdater(updaterKey(ctx.cfg.INTERNAL_SECRET), method, path, body);
  if (body) headers['content-type'] = 'application/json';
  try {
    const r = await ctx.fetchImpl(`${base}${path}`, { method, headers, body: method === 'POST' ? body : undefined, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    return { status: r.status, json: await r.json().catch(() => null) };
  } catch {
    return null;
  }
}

/** an absent updater is remembered briefly (each Admin -> Update load would otherwise wait for a DNS failure) */
const absentUntil = new WeakMap<object, number>();
const ABSENT_MS = 30_000;

export async function updaterView(ctx: Ctx): Promise<UpdaterView> {
  if (!ctx.cfg.UPDATER_URL) return { present: false };
  if ((absentUntil.get(ctx) ?? 0) > Date.now()) return { present: false };
  const r = await updaterCall(ctx, 'GET', '/v1/status');
  if (!r) { absentUntil.set(ctx, Date.now() + ABSENT_MS); return { present: false }; }
  absentUntil.delete(ctx);
  if (r.status === 401) return { present: true, error: 'unauthorized' };
  const status = r.status === 200 ? parseStatus(r.json) : null;
  if (!status) return { present: true, error: 'invalid_answer' };
  await reconcileAudit(ctx, status).catch(() => undefined);
  return { present: true, status };
}

/** sends the channel setting to the updater (pinned without a version is not sent: the updater would have nothing to install) */
export async function syncChannel(ctx: Ctx): Promise<boolean> {
  const channel = ctx.cfg.UPDATE_CHANNEL;
  if (channel === 'pinned' && !ctx.cfg.UPDATE_VERSION) return false;
  const body = JSON.stringify(channel === 'pinned' ? { channel, version: ctx.cfg.UPDATE_VERSION } : { channel });
  const r = await updaterCall(ctx, 'POST', '/v1/channel', body);
  return r?.status === 200;
}

/** `portainer`: the stack is Portainer's, the update was handed to Portainer (webhook / API redeploy) instead of the updater */
export type StartResult = { ok: true; job: UpdaterJob } | { ok: true; portainer: 'webhook' | 'api' }
  | { ok: false; status: number; error: string; portainer?: { status: number | null; step: string; code?: string } };
export const PENDING = 'updater:pending:';

/**
 * Starts a job and audits it (who, from -> to); the result is audited once the job is finished (reconcileAudit, from the next
 * status read: the job usually restarts this very backend). `actor` null = the automatic update.
 */
/**
 * Whether the updater must not run jobs on this stack: it says the stack is foreign, or Portainer is set up and the updater does
 * not confirm the stack as its own (an updater from before the stack field cannot refuse itself: on a Portainer stack it would
 * recreate the services without Portainer's variables). Plain compose installs without Portainer keep the updater as before.
 */
export function portainerStack(ctx: Ctx, s: UpdaterStatus): boolean {
  // Portainer set up only in part (some PORTAINER_* API setting) counts too: the admin is setting up the Portainer way, and an
  // updater that cannot tell the stack (one from before the label check) would only fail with compose_config on it
  return s.stack === 'foreign' || (s.stack !== 'own' && (portainerMode(ctx) !== null || portainerSetup(ctx).missing.length > 0));
}

export async function startJob(ctx: Ctx, action: UpdateJobAction, actor: string | null): Promise<StartResult> {
  // A stack another tool started (Portainer) is never recreated by the updater (it would lose that tool's variables, e.g.
  // BIND_ADDR): an update goes through Portainer when it is set up, anything else is refused up front.
  const pre = await updaterView(ctx);
  if ('status' in pre && portainerStack(ctx, pre.status)) {
    const mode = action === 'update' ? portainerMode(ctx) : null;
    if (!mode) return { ok: false, status: 409, error: 'foreign_stack' };
    const r = await redeployViaPortainer(ctx, actor, mode, undefined, { updater: pre.status.services.length > 0 });
    if (!r.ok && r.error === 'busy') return { ok: false, status: 409, error: 'busy' };
    // the redeploy could not be recorded (store busy or down): nothing was sent, try again in a moment
    if (!r.ok && r.error === 'unavailable') return { ok: false, status: 503, error: 'busy' };
    if (!r.ok) return { ok: false, status: 502, error: r.error, portainer: { status: r.status, step: r.step, ...(r.code ? { code: r.code } : {}) } };
    return { ok: true, portainer: mode };
  }
  if (action !== 'rollback' && !(await syncChannel(ctx))) {
    // an updater that is there but refuses the channel would install the wrong tag: stop here
    const v = await updaterView(ctx);
    if (!v.present) return { ok: false, status: 409, error: 'not_available' };
    if ('status' in v && v.status.busy) return { ok: false, status: 409, error: 'busy' };
    if (ctx.cfg.UPDATE_CHANNEL === 'pinned' && !ctx.cfg.UPDATE_VERSION) return { ok: false, status: 409, error: 'no_target' };
    return { ok: false, status: 502, error: 'channel_sync_failed' };
  }
  const r = await updaterCall(ctx, 'POST', `/v1/${action}`);
  const job = startedJob(r, action);
  if (!job.ok) return job;
  const meta = { action, from: job.job.from, to: job.job.to, ...(actor ? {} : { auto: true }) };
  await ctx.kv.set(`${PENDING}${job.job.id}`, JSON.stringify({ actor, ...meta }), 7 * 86_400).catch(() => undefined);
  await audit(ctx, actor, 'system.updater_start', undefined, meta);
  return job;
}

/** the job of a 202 answer for `action`; the updater's refusal otherwise (409 for busy / no target, 502 for anything else) */
export function startedJob(r: Answer, action: UpdaterJobAction): { ok: true; job: UpdaterJob } | { ok: false; status: number; error: string } {
  if (!r) return { ok: false, status: 409, error: 'not_available' };
  const job = r.status === 202 ? parseJob((r.json as { job?: unknown } | null)?.job) : null;
  if (job && job.action === action) return { ok: true, job };
  const err = (!job && short((r.json as { error?: unknown } | null)?.error, /^[a-z_]{1,40}$/)) || 'updater_error';
  return { ok: false, status: r.status === 409 || r.status === 400 ? 409 : 502, error: err };
}

/** the signed body: exactly the op, keys in a fixed order (nothing else a caller passes rides along); null when it is not one */
function livetvBody(op: LivetvOp | null | undefined): string | null {
  if (!op || typeof op !== 'object') return null;
  if (op.op === 'enable' || op.op === 'disable') return JSON.stringify({ op: op.op });
  if (op.op === 'remove' && typeof op.data === 'boolean') return JSON.stringify({ op: 'remove', data: op.data });
  return null;
}

/**
 * Enables, disables or removes the optional livetv service through the updater (POST /v1/livetv, spec §4.2) and audits it like
 * startJob (start now, result from the next status read). A foreign (Portainer) stack is refused up front: the updater would
 * refuse it too, and Portainer cannot start a single profile service, so the page shows the manual steps instead. An updater
 * from before livetv (its status has no `livetv`, or it answers the route 404) is `updater_outdated`: the admin updates the
 * updater first (1b review I3). `view`: the status the caller already read (one signed status read per request).
 */
export async function startLivetvJob(ctx: Ctx, op: LivetvOp, actor: string, view?: UpdaterView): Promise<StartResult> {
  const body = livetvBody(op);
  if (!body) return { ok: false, status: 400, error: 'invalid' };
  const pre = view ?? await updaterView(ctx);
  if ('status' in pre && portainerStack(ctx, pre.status)) return { ok: false, status: 409, error: 'foreign_stack' };
  if ('status' in pre && pre.status.livetv === null) return { ok: false, status: 409, error: 'updater_outdated' };
  const action = `livetv-${op.op}` as const;
  const r = await updaterCall(ctx, 'POST', '/v1/livetv', body);
  if (r?.status === 404) return { ok: false, status: 409, error: 'updater_outdated' };
  const job = startedJob(r, action);
  if (!job.ok) return job;
  const meta = { action, ...(op.op === 'remove' ? { data: op.data } : {}), from: job.job.from, to: job.job.to };
  await ctx.kv.set(`${PENDING}${job.job.id}`, JSON.stringify({ actor, action: 'livetv' satisfies UpdaterAction, op: op.op }), 7 * 86_400).catch(() => undefined);
  await audit(ctx, actor, 'system.updater_start', undefined, meta);
  return job;
}

/**
 * `job`: the updater's switch (null = stored, livetv not running); `redeploy`: a Portainer stack, its env changed and the redeploy
 * started. A refusal may carry `lines` (gpu_env_needed: the variables to add by hand) or Portainer's failure (`portainer`: as
 * Admin -> Update shows it, never a URL or Portainer's text).
 */
export type GpuSwitchResult = { ok: true; job: UpdaterJob | null; gpu: LivetvGpu } | { ok: true; redeploy: true; gpu: LivetvGpu }
  | { ok: false; status: number; error: string; lines?: string[]; portainer?: { status: number | null; step: string; code?: string } };

/**
 * The graphics unit of livetv (Admin → Live-TV → Einstellungen) through the updater (POST /v1/livetv {op: 'gpu', mode}): stored there
 * (the updater needs it at every start of livetv, also after its own restart), and while livetv is enabled a `livetv-gpu` job recreates
 * it (audited like startLivetvJob). A Portainer stack goes through Portainer instead (livetvGpuPortainer); an updater from before the
 * switch is refused up front; a manual overlay in the compose files answers `gpu_manual`.
 */
export async function setLivetvGpu(ctx: Ctx, mode: LivetvGpuMode, actor: string, view?: UpdaterView): Promise<GpuSwitchResult> {
  if (!(LIVETV_GPU_MODES as readonly string[]).includes(mode)) return { ok: false, status: 400, error: 'invalid' };
  const pre = view ?? await updaterView(ctx);
  if (!pre.present) return { ok: false, status: 409, error: 'no_updater' };
  if (!('status' in pre)) return { ok: false, status: 502, error: pre.error === 'unauthorized' ? 'unauthorized' : 'updater_error' };
  if (portainerStack(ctx, pre.status)) return livetvGpuPortainer(ctx, mode, actor, pre.status);
  if (!pre.status.livetv?.gpu) return { ok: false, status: 409, error: 'updater_outdated' };
  const r = await updaterCall(ctx, 'POST', '/v1/livetv', JSON.stringify({ op: 'gpu', mode }));
  if (!r) return { ok: false, status: 409, error: 'no_updater' };
  if (r.status === 404) return { ok: false, status: 409, error: 'updater_outdated' };
  const gpu = parseLivetvGpu((r.json as { gpu?: unknown } | null)?.gpu);
  if (r.status === 200 && gpu) return { ok: true, job: null, gpu };
  if (r.status === 202 && gpu) {
    const job = startedJob(r, 'livetv-gpu');
    if (!job.ok) return job;
    await ctx.kv.set(`${PENDING}${job.job.id}`, JSON.stringify({ actor, action: 'livetv' satisfies UpdaterAction, op: 'gpu' }), 7 * 86_400).catch(() => undefined);
    await audit(ctx, actor, 'system.updater_start', undefined, { action: 'livetv-gpu', mode, from: job.job.from, to: job.job.to });
    return { ok: true, job: job.job, gpu };
  }
  const err = short((r.json as { error?: unknown } | null)?.error, /^[a-z_]{1,40}$/) || 'updater_error';
  return { ok: false, status: r.status === 409 || r.status === 400 ? 409 : 502, error: err };
}

/**
 * The switch in a Portainer stack: compose.prod.yaml takes livetv's graphics unit from two stack variables (livetv/gpu.ts), which the
 * updater cannot set (it never recreates a Portainer stack). NVIDIA stays a hand edit in Portainer (gpu_manual_portainer). dri needs a
 * render node the updater's `gpu` helper finds (gpu_missing / gpu_group before anything is sent). With the API the stack env goes back
 * with exactly those two names changed and Portainer redeploys it (the single redeploy slot: busy; FF_TAG and every other variable as
 * they are, no image pulled; a hand-set LIVETV_GPU_DEVICE answers gpu_manual and a web-editor stack without the two GPU lines
 * gpu_compose_lines, both before the redeploy); a webhook cannot set variables, so the answer is the lines to add by hand
 * (gpu_env_needed; nothing sent, no slot taken). Neither set up: foreign_stack as before.
 */
async function livetvGpuPortainer(ctx: Ctx, mode: LivetvGpuMode, actor: string, s: UpdaterStatus): Promise<GpuSwitchResult> {
  const via = portainerMode(ctx);
  if (!via) return { ok: false, status: 409, error: 'foreign_stack' };
  if (mode === 'nvidia') return { ok: false, status: 409, error: 'gpu_manual_portainer' };
  let gid: number | undefined;
  if (mode === 'dri') {
    const r = await mediaOp(ctx, { op: 'gpu' });
    if (!r) return { ok: false, status: 409, error: 'no_updater' };
    if (r.status !== 200) return { ok: false, status: 502, error: 'updater_error' };
    const g = renderGid((r.json as { dri?: unknown } | null)?.dri);
    if (typeof g === 'string') return { ok: false, status: 409, error: g };
    gid = g;
  }
  const vars = gpuVars(mode, gid);
  if (via === 'webhook') return { ok: false, status: 409, error: 'gpu_env_needed', lines: gpuLines(vars) };
  const r = await redeployViaPortainer(ctx, actor, 'api', undefined, { updater: s.services.length > 0, env: { vars, audit: { action: 'livetv.gpu', meta: { mode } } } });
  if (!r.ok && r.error === 'busy') return { ok: false, status: 409, error: 'busy' };
  // the redeploy could not be recorded (store busy or down): nothing was sent, try again in a moment
  if (!r.ok && r.error === 'unavailable') return { ok: false, status: 503, error: 'busy' };
  // a hand-set LIVETV_GPU_DEVICE in the stack env, or a web-editor compose file without the two GPU lines: nothing was sent
  if (!r.ok && (r.error === 'gpu_manual' || r.error === 'gpu_compose_lines')) return { ok: false, status: 409, error: r.error };
  if (!r.ok) return { ok: false, status: 502, error: r.error, portainer: { status: r.status, step: r.step, ...(r.code ? { code: r.code } : {}) } };
  // as the card reads it back from the stack env (livetv/gpu.ts portainerGpu): chosen = a variable is set; applied once livetv reports it
  return { ok: true, redeploy: true, gpu: { mode, chosen: mode !== 'off', applied: null, manual: null, error: null } };
}

/**
 * the result audit of a finished job, exactly once (the pending entry is taken atomically); a failed or rolled-back update also alerts the
 * admins (adminAlerts.ts; its failure never undoes the audit)
 */
export async function reconcileAudit(ctx: Ctx, s: UpdaterStatus): Promise<void> {
  const j = s.job;
  if (!j || j.state === 'running') return;
  const raw = await ctx.kv.take(`${PENDING}${j.id}`);
  if (!raw) return;
  const p = JSON.parse(raw) as { actor: string | null; action: UpdaterAction | 'mediaserver'; auto?: true };
  if (p.action === 'mediaserver') {
    // a managed media server job: no update alert, its own audit (a code, never server output)
    await audit(ctx, p.actor, 'mediaserver.result', undefined, { action: j.action, result: j.state, error: j.error });
    return;
  }
  await audit(ctx, p.actor, 'system.updater_result', undefined, { action: j.action, from: j.from, to: j.to, result: j.state, error: j.error, ...(p.auto ? { auto: true } : {}) });
  await updateFailedAlert(ctx, j).catch(() => 0);
}

/** HH:MM of `now` in the server's time zone (TZ) */
const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const WINDOW_MIN = 30;
/** an updater that does not answer is told from this minute of the window on (it may only be restarting at the window's start) */
const ABSENT_ALERT_MIN = 10;

export type TickLog = { warn(o: object, m: string): void };

/** the window could not start a newer version: alert the admins (adminAlerts.ts; once per version and day, nothing when up to date) */
async function startFailed(ctx: Ctx, reason: StartFailReason, now: Date, log?: TickLog): Promise<void> {
  await updateStartFailedAlert(ctx, reason, now).catch(() => log?.warn({ code: 'alert_failed' }, 'update start failed alert not sent'));
}

/** what a Portainer redeploy would bring on the selected channel (one automatic attempt per target) */
function portainerTarget(i: UpdateInfo): string | null {
  const t = i.channel.selected === 'nightly' ? i.latest?.sha : i.channel.selected === 'pinned' ? i.channel.version : i.release?.version;
  return t ? `${i.channel.selected}:${t}` : null;
}

/**
 * AUTO_UPDATE=nightly-window: once a day in the 30 minutes from AUTO_UPDATE_TIME, the same update job as the button (actor
 * null). One start per day across all backend instances (kv lock). Also finishes the result audit of earlier jobs. A foreign
 * (Portainer) stack is never handed to the updater: with Portainer set up, a newer version is redeployed through it once.
 * When a newer version waits but cannot be started (the updater unreachable or refusing, a Portainer stack without Portainer
 * set up, the start throwing), the admins get the failed-update alert, once per version and day.
 */
export async function autoUpdateTick(ctx: Ctx, now = new Date(), log?: TickLog): Promise<'off' | 'outside' | 'done' | 'absent' | 'busy' | 'started' | 'failed' | 'foreign' | 'current'> {
  if ((await ctx.kv.keys(PENDING).catch(() => [])).length) await updaterView(ctx).catch(() => undefined);
  if (ctx.cfg.AUTO_UPDATE !== 'nightly-window' || !ctx.cfg.UPDATER_URL) return 'off';
  const diff = (minutes(hhmm(now)) - minutes(ctx.cfg.AUTO_UPDATE_TIME) + 1440) % 1440;
  if (diff >= WINDOW_MIN) return 'outside';
  const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  if (await ctx.kv.get(`updater:auto:${day}`)) return 'done';
  const v = await updaterView(ctx);
  if (!v.present || !('status' in v)) {
    // tried again every tick of the window; a tick from its 10th minute on that still finds no usable updater tells the admins
    if (diff >= ABSENT_ALERT_MIN) await startFailed(ctx, !v.present ? 'unreachable' : v.error === 'unauthorized' ? 'refused' : 'error', now, log);
    return 'absent';
  }
  if (v.status.busy) return 'busy';
  if (!(await ctx.kv.setnx(`updater:auto:${day}`, '1', 2 * 86_400))) return 'done';
  try {
    if (portainerStack(ctx, v.status)) {
      // Portainer's stack: without Portainer set up nothing can install it (Admin -> Update says so, the admins are told once a day
      // while a newer version waits); with it, a newer version on the selected channel is redeployed through Portainer (one attempt
      // per night through the day lock above; a version that was redeployed is not redeployed again, a failed attempt is logged,
      // audited and tried again the next night)
      const mode = portainerMode(ctx);
      if (!mode) {
        await startFailed(ctx, 'portainer', now, log);
        return 'foreign';
      }
      const info = await updateInfo(ctx, true);
      const target = info.updateAvailable === true ? portainerTarget(info) : null;
      if (!target) return 'current';
      const doneKey = `updater:portainer:${target}`;
      if (await ctx.kv.get(doneKey)) return 'done';
      const r = await redeployViaPortainer(ctx, null, mode, info, { updater: v.status.services.length > 0 });
      if (!r.ok && (r.error === 'busy' || r.error === 'unavailable')) return 'busy';
      if (!r.ok) {
        log?.warn({ mode, step: r.step, status: r.status, ...(r.code ? { code: r.code } : {}) }, 'automatic update through Portainer failed');
        await portainerFailedAlert(ctx, target, now).catch(() => log?.warn({ code: 'alert_failed' }, 'update failed alert not sent'));
        return 'failed';
      }
      // Portainer has the redeploy from here on: a store failure noting it is logged, never "could not start" (it only means the
      // next night may redeploy the same version again)
      await ctx.kv.set(doneKey, '1', 90 * 86_400).catch(() => log?.warn({ code: 'done_not_saved' }, 'automatic update through Portainer: the redeployed version was not noted'));
      return 'started';
    }
    // startJob throws only before the updater accepted the job (after the 202 it catches its own store / audit failures)
    const r = await startJob(ctx, 'update', null);
    if (r.ok) return 'started';
    // busy: another job (one an admin started) came first, not a failure of the window. Anything else: nothing was started tonight;
    // the admins are told when a newer version waits (a job that started and fails later is reconcileAudit's alert)
    if (r.error === 'busy') return 'failed';
    let reason: StartFailReason = r.error === 'not_available' ? 'unreachable' : 'refused';
    if (r.error === 'not_available') {
      // no answer to the start (the status read just before worked): the updater may have accepted the job and only its answer got
      // lost (timeout). Its status tells: a running update job is tonight's start; an updater that answers but runs nothing had
      // an error while starting; one that does not answer any more is unreachable
      const after = await updaterView(ctx);
      const j = 'status' in after && after.status.busy ? after.status.job : null;
      if (j?.action === 'update' && j.state === 'running') {
        log?.warn({ code: 'start_answer_lost' }, 'automatic update started, its answer was lost');
        // recorded as startJob would have (an admin's own start that came first keeps its entry): audited, its result reconciled
        const meta = { action: j.action, from: j.from, to: j.to, auto: true };
        if (await ctx.kv.setnx(`${PENDING}${j.id}`, JSON.stringify({ actor: null, ...meta }), 7 * 86_400).catch(() => false)) {
          await audit(ctx, null, 'system.updater_start', undefined, meta);
        }
        return 'started';
      }
      if (after.present) reason = 'error';
    }
    log?.warn({ code: r.error }, 'automatic update could not start');
    await startFailed(ctx, reason, now, log);
    return 'failed';
  } catch (e) {
    // a throw before the updater or Portainer accepted anything (the caller logs the error itself)
    await startFailed(ctx, 'error', now, log);
    throw e;
  }
}

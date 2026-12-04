// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFile } from 'node:child_process';
import { FILE_RE } from './config.js';
import { manualGpu, type LivetvGpuKind } from './livetvGpu.js';
import { FF_SERVICES, IMAGE_OF, LIVETV_SERVICE, SELF_SERVICE, cosignIdentity, expectedImage, imageRepo, isOwnDigestRef, isTag, pinnedRef } from './policy.js';
import { classifyStack, configDrift, networkName, renderedNetworks, runningNetworks, type StackInfo, type StackOrigin } from './stack.js';

/** The only two programs the updater starts, never through a shell. */
export type Program = 'docker' | 'cosign';
export interface RunResult { code: number; stdout: string; stderr: string }
export type Runner = (program: Program, args: readonly string[], opts: { env: Record<string, string>; timeoutMs: number }) => Promise<RunResult>;

/** execFile without a shell; the child gets only the environment passed in (never the updater's own, which holds the secret). */
export const execRunner: Runner = (program, args, opts) => new Promise((resolve) => {
  execFile(program, [...args], { env: opts.env, timeout: opts.timeoutMs, maxBuffer: 8 * 1024 * 1024, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
    const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
    resolve({ code, stdout: String(stdout), stderr: String(stderr) });
  });
});

export interface ComposeSettings {
  /** the stack's directory, mounted read-only at the same path as on the host (relative bind paths must resolve the same) */
  projectDir: string;
  /** compose files inside projectDir (plain file names, checked in config.ts); with autoFiles the fallback */
  files: readonly string[];
  /** take the files the running stack was started with (the backend container's compose labels), see refreshFiles */
  autoFiles?: boolean;
  /** optional explicit project name (else the file's `name:`) */
  projectName?: string;
  /** owner/repo whose CI signs the images */
  repo: string;
  dockerHost: string;
  /** whether the optional livetv service is enabled (the updater's state): every compose command then adds `--profile livetv` */
  livetv?: () => boolean;
  /**
   * the generated GPU overlay of livetv (livetvGpu.ts): its absolute path in the state directory when one is to be used, already read
   * back against its template; null = none. Added as the last `-f` of the commands that render or start livetv, never while the
   * compose files name a manual overlay (compose.livetv-gpu.yaml / compose.livetv-nvidia.yaml: those win).
   */
  livetvGpu?: () => string | null;
  /**
   * the updater's own container (HOSTNAME: Docker sets it to the container id). Only used to tell whose stack it is when the
   * compose files cannot be read: on a Portainer stack the bind of `.` is an empty directory on the host (Portainer keeps the
   * files in its own volume), so `compose ps` fails there and the stack would stay "unknown".
   */
  self?: string;
}

export type ServiceState = { service: string; name: string; state: string; health: string };
/** an image's registry digests and its image commit (FF_IMAGE_COMMIT; GIT_SHA on images from before it; 40 hex or null) */
export type ImageInfo = { repoDigests: string[]; commit: string | null; version: string | null };
/** what a service's container runs, with the container id */
export type Running = ImageInfo & { container: string };
export type LivetvContainer = ServiceState & { image: string | null };

const MIN = 60_000;
/** the services that must sit on the internal `livetv` network for the backend to reach livetv (spec §3.1) */
const LIVETV_PEERS = ['backend', 'gateway'] as const;
/** the services `compose ps` reports (anything else in the project, e.g. the database, is left out) */
const PS_SERVICES: readonly string[] = [...FF_SERVICES, SELF_SERVICE, LIVETV_SERVICE];
const PROJECT_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
/** the livetv cache volume as compose names it (<project>_livetv-cache); the only volume the updater ever removes */
const CACHE_VOLUME_RE = /^[a-z0-9][a-z0-9_-]{0,62}_livetv-cache$/;
const IMAGE_ID_RE = /^sha256:[0-9a-f]{64}$/;
const CONTAINER_ID_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const TAG_REF_RE = /^[a-z0-9][a-z0-9./_-]{0,200}:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

/** stop / rm take only the livetv service: the FriendFlix services are recreated, never stopped */
function onlyLivetv(services: readonly string[]): void {
  if (!services.length || !services.every((s) => s === LIVETV_SERVICE)) throw new Error('invalid service');
}

/** The fixed command lines. Every argument is a constant, a validated tag or a value read back from Docker itself. */
export class Docker {
  private active: readonly string[];
  /** the files the stack was last started with, as the last look at its labels found them (null: not read yet, or not ours) */
  private recorded: readonly string[] | null = null;
  constructor(private readonly s: ComposeSettings, private readonly run: Runner) { this.active = s.files; }

  /**
   * the manual GPU overlay the stack's compose files name (compose.livetv-gpu.yaml: dri, compose.livetv-nvidia.yaml: nvidia), from
   * the files the last job or status read settled on; null = none (the switch in Admin → Live-TV applies)
   */
  manualGpu(): LivetvGpuKind | null {
    return manualGpu(this.recorded ?? this.active);
  }

  /** the compose files the next commands use */
  get files(): readonly string[] { return this.active; }
  /** owner/repo whose images this Docker pulls, tags and verifies */
  get repo(): string { return this.s.repo; }

  /**
   * Whose stack runs here, from the backend container's compose labels (stack.ts classifyStack): own = started from projectDir,
   * else foreign (another working directory such as Portainer's /data/compose/<id>, Portainer labels, no labels, no backend
   * container in this project). Throws compose_config when compose cannot even list the containers.
   */
  async origin(): Promise<StackOrigin & { labels: Record<string, unknown> | null }> {
    const rows = await this.psRows(this.s.files); // the configured files find the same project's containers
    if (rows === null) {
      // the files are not readable here. A Portainer stack is the usual reason (its files live in Portainer's volume, the bind
      // of `.` is an empty host directory): tell it from the labels alone, so the page and the backend take the Portainer way
      // instead of a job that can only fail with compose_config. Our own stack with unreadable files stays compose_config.
      const o = await this.originFromLabels();
      if (!o || o.stack === 'own') throw new StepError('compose_config');
      return o;
    }
    const st = rows.find((p) => p.service === 'backend');
    const labels = st ? await this.labels(st.name) : null;
    const o = classifyStack(labels, this.s.projectDir);
    if (o.stack === 'own') this.recorded = (this.s.autoFiles ? this.filesOf(labels) : null) ?? this.s.files;
    return { ...o, labels };
  }

  /**
   * Whose stack it is without the compose files: the compose project on the updater's own container, then that project's
   * backend container (never a one-off) and its labels. null when any of it cannot be read. A working directory under
   * Portainer's /data/compose/ counts as Portainer here even when it equals projectDir (the files are not there to read).
   */
  private async originFromLabels(): Promise<(StackOrigin & { labels: Record<string, unknown> | null }) | null> {
    const name = (await this.labelRows())?.find((r) => r.service === 'backend')?.name;
    const labels = name ? await this.labels(name) : null;
    if (!labels) return null;
    const o = classifyStack(labels, this.s.projectDir);
    if (o.stack === 'own' && o.workingDir && /^\/data\/compose\/[^/]+/.test(o.workingDir)) return { stack: 'foreign', manager: 'portainer', reason: 'portainer', workingDir: o.workingDir, labels };
    return { ...o, labels };
  }

  /** the compose project on the updater's own container (HOSTNAME); null when it cannot be read */
  private async ownProject(): Promise<string | null> {
    const self = this.s.self;
    if (!self || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(self)) return null;
    const project = (await this.labels(self))?.['com.docker.compose.project'];
    return typeof project === 'string' && PROJECT_RE.test(project) ? project : null;
  }

  /**
   * The FriendFlix containers of the updater's own compose project from their labels alone (`docker ps`, read-only, no compose
   * files; never a one-off), with the health docker ps prints in the status. null when Docker or the project cannot be read.
   */
  private async labelRows(): Promise<ServiceState[] | null> {
    const project = await this.ownProject();
    if (!project) return null;
    const r = await this.run('docker', ['ps', '--all', '--format', '{{.Label "com.docker.compose.service"}}\t{{.Names}}\t{{.State}}\t{{.Status}}',
      '--filter', `label=com.docker.compose.project=${project}`, '--filter', 'label=com.docker.compose.oneoff=False'], { env: this.env(), timeoutMs: MIN });
    if (r.code !== 0) return null;
    return r.stdout.split('\n').map((l) => l.trim().split('\t')).filter((x) => x.length === 4 && PS_SERVICES.includes(x[0]!) && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(x[1]!))
      .map(([service, name, state, status]) => ({ service: service!, name: name!, state: /^[a-z]{1,20}$/.test(state!) ? state! : 'unknown',
        health: /\(healthy\)/.test(status!) ? 'healthy' : /\(unhealthy\)/.test(status!) ? 'unhealthy' : /\(health: starting\)/.test(status!) ? 'starting' : '' }));
  }

  /**
   * What runs, for the status page only: `compose ps`, else (the compose files are not readable here, e.g. a Portainer stack)
   * the containers of the updater's own project by their labels, so the page can follow a redeploy Portainer runs. Jobs never
   * use this: they work from the compose files or not at all.
   */
  async psView(): Promise<ServiceState[]> {
    return (await this.psRows(this.active)) ?? (await this.labelRows()) ?? [];
  }

  /** own / foreign and why, for the status (null = could not tell: compose or Docker did not answer) */
  async stackInfo(): Promise<StackInfo | null> {
    try {
      const o = await this.origin();
      return { stack: o.stack, reason: o.reason, workingDir: o.workingDir, projectDir: this.s.projectDir };
    } catch { return null; }
  }

  /**
   * Refuses a foreign stack (StepError foreign_stack, before anything else runs), then settles on the compose files. Without
   * UPDATER_COMPOSE_FILES: the files the stack was last brought up with, as compose recorded them on the backend container
   * (label com.docker.compose.project.config_files). So a stack started with compose.plex.yaml, compose.secrets.yaml or any
   * other override is recreated with the same files. Every entry must be a plain file name directly in the project directory;
   * anything else (a path, more than 8 files) falls back to the configured list.
   */
  async refreshFiles(): Promise<readonly string[]> {
    const o = await this.origin();
    if (o.stack === 'foreign') throw new StepError('foreign_stack', o.reason);
    this.active = (this.s.autoFiles ? this.filesOf(o.labels) : null) ?? this.s.files;
    return this.active;
  }

  /** the compose file names a container was created with (validated, see refreshFiles); null when they do not qualify */
  async startedWith(container: string): Promise<string[] | null> {
    return this.filesOf(await this.labels(container));
  }

  /** a container's labels; null when it cannot be read */
  private async labels(container: string): Promise<Record<string, unknown> | null> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(container)) return null;
    const r = await this.run('docker', ['container', 'inspect', '--format', '{{json .Config.Labels}}', container], { env: this.env(), timeoutMs: MIN });
    if (r.code !== 0) return null;
    try {
      const v = JSON.parse(r.stdout.trim()) as unknown;
      return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
    } catch { return null; }
  }

  private filesOf(labels: Record<string, unknown> | null): string[] | null {
    const dir = labels?.['com.docker.compose.project.working_dir'], files = labels?.['com.docker.compose.project.config_files'];
    if (dir !== this.s.projectDir || typeof files !== 'string') return null;
    const names = files.split(',').map((f) => f.trim()).filter(Boolean).map((f) => (f.startsWith(`${this.s.projectDir}/`) ? f.slice(this.s.projectDir.length + 1) : ''));
    if (!names.length || names.length > 8 || new Set(names).size !== names.length || !names.every((n) => FILE_RE.test(n))) return null;
    return names;
  }

  /**
   * The child environment: Docker endpoint, a writable config dir, the tag compose interpolates, PWD = the stack directory
   * (compose.prod.yaml mounts it at ${PWD}, so the updater's own definition renders the same as on the host), nothing else.
   */
  env(tag?: string): Record<string, string> {
    if (tag !== undefined && !isTag(tag)) throw new Error('invalid tag');
    return {
      PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp', PWD: this.s.projectDir, DOCKER_HOST: this.s.dockerHost, DOCKER_CONFIG: '/tmp/.docker',
      ...(tag ? { FF_TAG: tag } : {}),
    };
  }

  /**
   * `livetv`: add the livetv profile. Unset: while livetv is enabled (s.livetv). A command that names the livetv service sets it
   * (an enable runs before the state says enabled; compose renders and starts a profile's service only with its profile).
   * `gpu`: the command renders or starts livetv (`config`, `up` naming it): the generated GPU overlay follows the files when one is
   * set and the files name no manual overlay. Never on a listing, stop or remove (those do not need it, and compose files from before
   * livetv would make the overlay's lone service fail them).
   */
  private compose(tag: string | undefined, args: readonly string[], timeoutMs: number, o: { files?: readonly string[]; livetv?: boolean; gpu?: boolean } = {}): Promise<RunResult> {
    const files = o.files ?? this.active;
    const livetv = o.livetv || this.s.livetv?.() === true;
    const overlay = o.gpu ? this.gpuOverlay(files) : null;
    const base = ['compose', '--project-directory', this.s.projectDir, ...files.flatMap((f) => ['-f', `${this.s.projectDir}/${f}`]), ...(overlay ? ['-f', overlay] : []),
      ...(this.s.projectName ? ['-p', this.s.projectName] : []), '--profile', 'updater', ...(livetv ? ['--profile', LIVETV_SERVICE] : []), '--ansi', 'never'];
    return this.run('docker', [...base, ...args], { env: this.env(tag), timeoutMs });
  }

  /** the generated overlay's path for these files: none while they name a manual overlay; only an absolute path outside the project */
  private gpuOverlay(files: readonly string[]): string | null {
    if (manualGpu(files)) return null;
    const p = this.s.livetvGpu?.() ?? null;
    return p && /^\/[A-Za-z0-9._/-]{1,250}\.yaml$/.test(p) && !p.split('/').includes('..') && !p.startsWith(`${this.s.projectDir}/`) ? p : null;
  }

  private static names(services: readonly string[]): { livetv: boolean; gpu: boolean } {
    const livetv = services.includes(LIVETV_SERVICE);
    return { livetv, gpu: livetv };
  }

  /** `compose config --format json` with the livetv profile when `services` names it; compose_config when it fails */
  private async rendered(tag: string, services: readonly string[]): Promise<{ name?: unknown; networks?: unknown; services?: Record<string, { image?: unknown; environment?: unknown }> }> {
    const r = await this.compose(tag, ['config', '--format', 'json'], MIN, Docker.names(services));
    if (r.code !== 0) throw new StepError('compose_config');
    try { return JSON.parse(r.stdout); } catch { throw new StepError('compose_config'); }
  }

  /**
   * the image each service would run with `tag`; throws unless every one is exactly ghcr.io/<owner>/<repo>-<image>:<tag>.
   * livetv missing from the files altogether is `compose_outdated` (compose files from before Live TV), not an unexpected image.
   */
  async images(tag: string, services: readonly string[]): Promise<Record<string, string>> {
    await this.refreshFiles();
    const cfg = await this.rendered(tag, services);
    const out: Record<string, string> = {};
    for (const svc of services) {
      if (svc === LIVETV_SERVICE && !cfg.services?.[svc]) throw new StepError('compose_outdated', 'livetv no_service');
      const image = cfg.services?.[svc]?.image;
      if (typeof image !== 'string' || image !== expectedImage(this.s.repo, svc, tag)) throw new StepError('unexpected_image');
      out[svc] = image;
    }
    // A stack on Plex is only Plex through compose.plex.yaml (MEDIA_SERVER=plex). When the compose files the updater was given
    // would recreate the backend with another media server than the one its container runs now (UPDATER_COMPOSE_FILES without
    // compose.plex.yaml), nothing is pulled or restarted.
    for (const svc of services.filter((s) => s === 'backend' || s === 'gateway')) {
      const now = await this.existingMediaServer(svc);
      if (now !== null && now !== mediaServerOf(envEntries(cfg.services?.[svc]?.environment))) throw new StepError('media_server_mismatch');
    }
    // Recreating must not change what the stack publishes or where it is attached: the compose files plus .env the updater sees
    // have to render the same ports and networks as the containers run with now (they differ when the stack was started with
    // other variables, e.g. BIND_ADDR from a shell or a stack manager). Nothing is pulled or restarted otherwise.
    // Backend and gateway may newly join the internal `livetv` network (compose files refreshed to 1b without `up -d`): the
    // recreate attaches them, which is what Live TV needs.
    const ps = await this.ps();
    for (const svc of services) {
      const st = ps.find((p) => p.service === svc);
      const now = st ? await this.runningConfig(st.name) : null;
      const drift = now ? configDrift(cfg, svc, now, (LIVETV_PEERS as readonly string[]).includes(svc) ? [LIVETV_SERVICE] : []) : null;
      if (drift) throw new StepError('config_mismatch', `${svc} ${drift}`);
    }
    return out;
  }

  /**
   * Before livetv starts (enable): backend and gateway must already sit on the `livetv` network the files define, else livetv
   * would run where nobody reaches it. compose_outdated when the files do not put them there (or define no livetv network),
   * network_missing when the running containers are not attached yet (the files were refreshed without `docker compose up -d`).
   * A container that cannot be read is not judged here (the health step still tells).
   */
  async livetvNetwork(tag: string): Promise<void> {
    const cfg = await this.rendered(tag, [LIVETV_SERVICE]);
    const ps = await this.ps();
    for (const svc of LIVETV_PEERS) {
      const st = ps.find((p) => p.service === svc);
      const now = st ? await this.runningConfig(st.name) : null;
      const project = now?.project ?? null;
      const net = networkName(cfg, LIVETV_SERVICE, project);
      const rendered = renderedNetworks(cfg.services?.[svc], cfg.networks, typeof cfg.name === 'string' && cfg.name ? cfg.name : project);
      if (!net || !(cfg.networks as Record<string, unknown> | undefined)?.[LIVETV_SERVICE] || (rendered && !rendered.includes(net))) throw new StepError('compose_outdated', `${svc} no_livetv_network`);
      const running = now ? runningNetworks(now.networks) : null;
      if (running && !running.includes(net)) throw new StepError('network_missing', `${svc} not_attached`);
    }
  }

  /** published ports, networks and compose project of an existing container (any state; null when it cannot be read) */
  async runningConfig(container: string): Promise<{ ports: unknown; networks: unknown; project: string | null } | null> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(container)) return null;
    const r = await this.run('docker', ['container', 'inspect', '--format', '{{json .HostConfig.PortBindings}}\t{{json .NetworkSettings.Networks}}\t{{json .Config.Labels}}', container],
      { env: this.env(), timeoutMs: MIN });
    if (r.code !== 0) return null;
    const [ports, networks, labels] = r.stdout.trim().split('\t');
    try {
      const l = JSON.parse(labels ?? 'null') as Record<string, unknown> | null;
      const project = l?.['com.docker.compose.project'];
      return { ports: JSON.parse(ports ?? 'null'), networks: JSON.parse(networks ?? 'null'), project: typeof project === 'string' ? project : null };
    } catch { return null; }
  }

  /** MEDIA_SERVER of the service's existing container (any state; null when there is none or it cannot be read) */
  async existingMediaServer(service: string): Promise<string | null> {
    const st = (await this.ps()).find((p) => p.service === service);
    if (!st || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(st.name)) return null;
    const r = await this.run('docker', ['container', 'inspect', '--format', '{{json .Config.Env}}', st.name], { env: this.env(), timeoutMs: MIN });
    if (r.code !== 0) return null;
    try {
      const e = JSON.parse(r.stdout.trim()) as unknown;
      if (!Array.isArray(e)) return null;
      return mediaServerOf(e.filter((x): x is string => typeof x === 'string').map((v) => [v.slice(0, Math.max(0, v.indexOf('='))), v.slice(v.indexOf('=') + 1)]));
    } catch { return null; }
  }

  /** recreates exactly these services from the images already pulled and verified (`--pull never`: no second, unverified pull) */
  async up(tag: string, services: readonly string[]): Promise<void> {
    const r = await this.compose(tag, ['up', '-d', '--no-deps', '--pull', 'never', ...services], 10 * MIN, Docker.names(services));
    if (r.code !== 0) throw new StepError('restart_failed');
  }

  /**
   * Self-update: a one-shot sibling container of the updater service (same definition, the new image) recreates the updater;
   * the running updater cannot do it itself because compose stops it halfway through.
   */
  async spawnSelfUpdate(tag: string): Promise<void> {
    await this.refreshFiles();
    const r = await this.compose(tag, ['run', '-d', '--rm', '--no-deps', '--pull', 'never', '-e', `FF_TAG=${tag}`, SELF_SERVICE, 'node', 'updater/dist/selfUpdate.js'], 2 * MIN);
    if (r.code !== 0) throw new StepError('restart_failed');
  }

  async ps(): Promise<ServiceState[]> {
    return (await this.psRows(this.active)) ?? [];
  }

  /**
   * null when compose fails. No service names on the command line: compose refuses a name the files do not define, and compose
   * files from before livetv have none. With the livetv profile, so its container is listed whether or not it is enabled (a
   * read-only listing); everything but the FriendFlix services, the updater and livetv is dropped here.
   */
  private async psRows(files: readonly string[]): Promise<ServiceState[] | null> {
    return (await this.psAll(files))?.filter((x) => !x.oneoff).map(({ oneoff: _, ...x }) => x) ?? null;
  }

  /** every row with whether it is a one-off container (`compose run`, label com.docker.compose.oneoff=True); null when compose fails */
  private async psAll(files: readonly string[]): Promise<Array<ServiceState & { oneoff: boolean }> | null> {
    const r = await this.compose(undefined, ['ps', '--all', '--format', 'json'], MIN, { files, livetv: true });
    if (r.code !== 0) return null;
    // compose prints one JSON object per line (older versions: one array)
    const rows: Array<Record<string, unknown>> = [];
    for (const line of r.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
      try { const v = JSON.parse(line); rows.push(...(Array.isArray(v) ? v : [v])); } catch { /* ignore */ }
    }
    return rows.map((x) => ({ service: String(x.Service ?? ''), name: String(x.Name ?? ''), state: String(x.State ?? ''), health: String(x.Health ?? ''), oneoff: oneoff(x.Labels) }))
      .filter((x) => PS_SERVICES.includes(x.service));
  }

  /**
   * the livetv service container (any state; never a one-off `compose run livetv` container) and the image id it runs; null when
   * there is none. Throws compose_config when compose cannot list the containers (no answer is not "no container").
   */
  async livetvContainer(): Promise<LivetvContainer | null> {
    const rows = await this.psRows(this.active);
    if (rows === null) throw new StepError('compose_config');
    const st = rows.find((p) => p.service === LIVETV_SERVICE);
    return st ? { ...st, image: await this.containerImage(st.name) } : null;
  }

  /** `compose stop livetv` (only livetv; refuses a foreign stack first, like every job) */
  async stop(services: readonly string[]): Promise<void> {
    onlyLivetv(services);
    await this.refreshFiles();
    const r = await this.compose(undefined, ['stop', ...services], 2 * MIN, { livetv: true });
    if (r.code !== 0) throw new StepError('stop_failed');
  }

  /** `compose rm -f livetv` (a stopped container; only livetv) */
  async rm(services: readonly string[]): Promise<void> {
    onlyLivetv(services);
    const r = await this.compose(undefined, ['rm', '-f', ...services], MIN, { livetv: true });
    if (r.code !== 0) throw new StepError('remove_failed');
  }

  /** this repository's livetv image with `tag` */
  livetvImage(tag: string): string {
    return expectedImage(this.s.repo, LIVETV_SERVICE, tag);
  }

  /** ghcr.io/<owner>/<repo>-livetv (no tag) */
  private livetvRepo(): string {
    return imageRepo(this.livetvImage('latest'));
  }

  /** every local tag of exactly the livetv repository (each row checked again: equal repository, never a prefix) */
  async livetvTags(): Promise<string[]> {
    const repo = this.livetvRepo();
    const r = await this.run('docker', ['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}', repo], { env: this.env(), timeoutMs: MIN });
    if (r.code !== 0) throw new StepError('remove_failed');
    return [...new Set(r.stdout.split('\n').map((l) => l.trim()).filter((t) => TAG_REF_RE.test(t) && imageRepo(t) === repo))];
  }

  /** remove: every local livetv tag, then the given image ids (what livetv ran; each removed only when it is livetv's alone) */
  async removeLivetvImages(ids: readonly string[]): Promise<void> {
    const tags = await this.livetvTags();
    if (tags.length) await this.rmImages(tags);
    for (const id of ids) await this.imageRm(id);
  }

  /**
   * `docker image rm` of a livetv image, never another one: `ref` is this repository's livetv image with a valid tag, or an image
   * id (what the livetv container ran), removed through its tags only when every tag is a livetv one (an image that also carries
   * another repository's tag is left alone). An image that is not there is fine. Never forced: an image a container still uses stays.
   */
  async imageRm(ref: string): Promise<void> {
    const repo = this.livetvRepo();
    let refs: string[];
    if (IMAGE_ID_RE.test(ref)) {
      const tags = await this.repoTags(ref);
      if (tags === null || !tags.every((t) => TAG_REF_RE.test(t) && imageRepo(t) === repo)) return;
      refs = tags.length ? tags : [ref];
    } else {
      if (imageRepo(ref) !== repo || !isTag(ref.slice(ref.lastIndexOf(':') + 1))) throw new Error('invalid image');
      refs = [ref];
    }
    await this.rmImages(refs);
  }

  /**
   * `docker image rm`, one reference per call (never forced): a reference that is not there is fine, one that is in use or fails
   * otherwise is remove_failed (several references in one call would hide that behind another's "No such image")
   */
  private async rmImages(refs: readonly string[]): Promise<void> {
    let failed = false;
    for (const ref of refs) {
      const r = await this.run('docker', ['image', 'rm', ref], { env: this.env(), timeoutMs: 2 * MIN });
      if (r.code !== 0 && !/no such image/i.test(r.stderr)) failed = true;
    }
    if (failed) throw new StepError('remove_failed');
  }

  /** the tags of a local image; null when it is not there or cannot be read */
  private async repoTags(id: string): Promise<string[] | null> {
    const r = await this.run('docker', ['image', 'inspect', '--format', '{{json .RepoTags}}', id], { env: this.env(), timeoutMs: MIN });
    if (r.code !== 0) return null;
    try {
      const v = JSON.parse(r.stdout.trim()) as unknown;
      return Array.isArray(v) ? v.map(String) : [];
    } catch { return null; }
  }

  /** the livetv cache volume of this stack: <project>_livetv-cache, the project from the backend container's compose label */
  async cacheVolume(): Promise<string | null> {
    const p = (await this.origin()).labels?.['com.docker.compose.project'];
    return typeof p === 'string' && PROJECT_RE.test(p) ? `${p}_livetv-cache` : null;
  }

  /** `docker volume rm` of the livetv cache volume only (never the recordings or any other volume); a missing volume is fine */
  async volumeRm(name: string): Promise<void> {
    if (!CACHE_VOLUME_RE.test(name)) throw new Error('invalid volume');
    const r = await this.run('docker', ['volume', 'rm', name], { env: this.env(), timeoutMs: MIN });
    if (r.code !== 0 && !/no such volume/i.test(r.stderr)) throw new StepError('remove_failed');
  }

  /**
   * what an image (a tag, a digest ref or the id a container runs) is: its registry digests, the image commit (FF_IMAGE_COMMIT,
   * else GIT_SHA for an image from before it; null unless 40 hex, e.g. `dev` locally) and APP_VERSION
   */
  async imageInfo(ref: string): Promise<ImageInfo | null> {
    if (!/^[a-z0-9][a-z0-9./:@_-]{0,250}$/.test(ref)) return null;
    const r = await this.run('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}\t{{json .Config.Env}}', ref], { env: this.env(), timeoutMs: MIN });
    if (r.code !== 0) return null;
    const [digests, env] = r.stdout.trim().split('\t');
    try {
      const d = JSON.parse(digests ?? '[]') as unknown, e = JSON.parse(env ?? '[]') as unknown;
      const vars = Array.isArray(e) ? e.filter((x): x is string => typeof x === 'string') : [];
      const get = (k: string) => vars.find((v) => v.startsWith(`${k}=`))?.slice(k.length + 1) || null;
      const commit = get('FF_IMAGE_COMMIT') ?? get('GIT_SHA');
      return { repoDigests: Array.isArray(d) ? d.filter((x): x is string => typeof x === 'string') : [], commit: commit && COMMIT_RE.test(commit) ? commit : null, version: get('APP_VERSION') };
    } catch { return null; }
  }

  /** the image id a container runs */
  async containerImage(container: string): Promise<string | null> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(container)) return null;
    const r = await this.run('docker', ['container', 'inspect', '--format', '{{.Image}}', container], { env: this.env(), timeoutMs: MIN });
    const id = r.stdout.trim();
    return r.code === 0 && /^sha256:[0-9a-f]{64}$/.test(id) ? id : null;
  }

  /** what a service runs now: its running container's id and that container's image (digests, image commit) */
  async running(service: string): Promise<Running | null> {
    const st = (await this.ps()).find((p) => p.service === service && p.state === 'running');
    if (!st || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(st.name)) return null;
    const r = await this.run('docker', ['container', 'inspect', '--format', '{{.Id}}\t{{.Image}}', st.name], { env: this.env(), timeoutMs: MIN });
    const [container, id] = r.stdout.trim().split('\t');
    if (r.code !== 0 || !CONTAINER_ID_RE.test(container ?? '') || !IMAGE_ID_RE.test(id ?? '')) return null;
    const info = await this.imageInfo(id!);
    return info ? { ...info, container: container! } : null;
  }

  /** the service whose image `ref` is, pinned to a digest of this repository (bootstrap and backend share one); null for anything else */
  private ownDigestService(ref: string): string | null {
    return Object.keys(IMAGE_OF).find((svc) => isOwnDigestRef(this.s.repo, svc, ref)) ?? null;
  }

  /** `docker pull` of one of this repository's images by digest (never a tag: what is pulled is what was compared and is verified) */
  async pullDigest(ref: string): Promise<void> {
    if (!this.ownDigestService(ref)) throw new Error('invalid image');
    const r = await this.run('docker', ['pull', '--quiet', ref], { env: this.env(), timeoutMs: 10 * MIN });
    if (r.code !== 0) throw new StepError('pull_failed');
  }

  /**
   * `docker image tag <ref> <image>`: the local tag compose runs (`image` = this repository's image of the same service with a
   * valid tag) now names the pulled digest. Anything else, e.g. a backend digest tagged as web, is refused before any command.
   */
  async tag(ref: string, image: string): Promise<void> {
    const svc = this.ownDigestService(ref);
    const t = image.slice(image.lastIndexOf(':') + 1);
    if (!svc || !isTag(t) || image !== expectedImage(this.s.repo, svc, t)) throw new Error('invalid image');
    const r = await this.run('docker', ['image', 'tag', ref, image], { env: this.env(), timeoutMs: MIN });
    if (r.code !== 0) throw new StepError('tag_failed');
  }

  /**
   * cosign keyless verification of one of this repository's images by digest against its publish workflow; anything but an own
   * digest ref of a FriendFlix service is false without a command. false on any failure.
   */
  async verify(ref: string): Promise<boolean> {
    return this.ownDigestService(ref) ? this.cosign(ref) : false;
  }

  /**
   * verify for a local image named by tag or digest ref: the digest it carries (pinnedRef: that repository, a sha256 digest the
   * image really has), never a tag. Not limited to IMAGE_OF: the media server's pinned image is verified here too. For the callers
   * that hold such a name: the media server's backend image and its pinned image (the update job verifies digest refs: verify).
   */
  async verifyPulled(image: string): Promise<boolean> {
    const info = await this.imageInfo(image);
    const ref = info ? pinnedRef(image, info.repoDigests) : null;
    return ref ? this.cosign(ref) : false;
  }

  /** `cosign verify` of a digest ref against this repository's publish workflow identity; the callers check the ref */
  private async cosign(ref: string): Promise<boolean> {
    const id = cosignIdentity(this.s.repo);
    const r = await this.run('cosign', ['verify', '--certificate-identity-regexp', id.identityRegexp, '--certificate-oidc-issuer', id.issuer, ref],
      { env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp' }, timeoutMs: 2 * MIN });
    return r.code === 0;
  }
}

/** compose ps prints Labels as "k=v,k=v" (some versions: a map) */
function oneoff(labels: unknown): boolean {
  if (typeof labels === 'string') return /(^|,)com\.docker\.compose\.oneoff=True(,|$)/.test(labels);
  return !!labels && typeof labels === 'object' && (labels as Record<string, unknown>)['com.docker.compose.oneoff'] === 'True';
}

/** compose renders `environment` as a map (older versions: a list of KEY=value) */
function envEntries(env: unknown): Array<[string, string]> {
  if (Array.isArray(env)) return env.filter((x): x is string => typeof x === 'string' && x.includes('=')).map((v) => [v.slice(0, v.indexOf('=')), v.slice(v.indexOf('=') + 1)]);
  if (env && typeof env === 'object') return Object.entries(env as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'string' ? v : '']);
  return [];
}

/** the media server kind an environment selects (the backend's and gateway's rule: unset or empty = jellyfin, case and spaces ignored) */
export function mediaServerOf(entries: ReadonlyArray<readonly [string, string]>): string {
  const v = entries.find(([k]) => k === 'MEDIA_SERVER')?.[1]?.trim().toLowerCase();
  return v || 'jellyfin';
}

/** a step failure with a fixed code (the only thing that reaches the log, the state file and the backend) */
export class StepError extends Error {
  /** `detail`: a fixed hint for the job log (a service name and a constant word, never command output) */
  constructor(readonly code: string, readonly detail?: string) { super(code); }
}

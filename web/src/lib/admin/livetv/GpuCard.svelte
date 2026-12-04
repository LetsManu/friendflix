<!-- SPDX-FileCopyrightText: 2026 Manuel Weißböck -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script lang="ts">
  /**
   * Admin → Live-TV → Einstellungen, *Grafikeinheit für Live-TV*: Aus / Intel · AMD (VA-API, QSV through /dev/dri) / NVIDIA, instead of
   * a compose file the admin adds by hand. The updater stores the choice and writes the compose overlay itself (render groups found
   * automatically); while Live TV runs a save recreates it (a `livetv-gpu` job the page follows). Never saved: the option the host has is
   * preselected and marked "Erkannt". A manual overlay in the compose files wins: the switch is read-only ("über die Compose-Datei
   * gesetzt"), as without an own-stack updater (then the guide's manual way). `#setting-LIVETV_GPU` is the Systemcheck's deep-link
   * target. Nothing moves: the three rows, the mark and the status line keep their space; motion is opacity only.
   */
  import { createEventDispatcher, onMount } from 'svelte';
  import { api, ApiError } from '#lib/api';
  import Icon from '#lib/Icon.svelte';
  import Rich from '#lib/i18n/Rich.svelte';
  import AdminCard from '#lib/adminContent/AdminCard.svelte';
  import { docsHref } from '#lib/admin/syscheck';
  import { t, tr } from '#lib/i18n';
  import { busyKeys, runAction } from '#lib/ui/action';
  import Button from '#lib/ui/Button.svelte';
  import { toast } from '#lib/ui/toast';
  import {
    GPU_MODES, GPU_SETTING, detectedGpu, errorKey, gpuLock, gpuPreselect, jobRunning, livetvJob, manualFile,
    type GpuHardware, type GpuMode, type LivetvAdminState, type LivetvGpu, type LivetvJob,
  } from './state';

  export let s: LivetvAdminState;
  const dispatch = createEventDispatcher<{ saved: { gpu: LivetvGpu; job: LivetvJob | null } }>();

  let hw: GpuHardware | null = null;
  /** what the admin picked; null = not touched (the preselection shows) */
  let picked: GpuMode | null = null;
  let saved = false, savedTimer: ReturnType<typeof setTimeout> | undefined;

  $: g = s.updater.gpu;
  $: lock = gpuLock(s);
  $: detected = detectedGpu(hw);
  $: choice = picked ?? gpuPreselect(g, hw);
  $: job = livetvJob(s);
  $: applying = job?.action === 'livetv-gpu' && job.state === 'running';
  $: failed = job?.action === 'livetv-gpu' && (job.state === 'failed' || job.state === 'rolled_back') ? job.error : null;
  $: busy = jobRunning(s) || $busyKeys.has('ltv:gpu');
  // never saved and a unit found: the preselection is a suggestion to save; otherwise what differs from the stored choice
  $: dirty = !lock && !!g && (choice !== g.mode || (!g.chosen && choice !== 'off'));
  $: status = statusOf(lock, g, applying, failed, $t);

  function statusOf(l: typeof lock, v: LivetvGpu | null, running: boolean, jobError: string | null, _tr: unknown): { tone: 'ok' | 'warn' | 'info'; text: string } | null {
    if (running) return { tone: 'info', text: tr('adminLive.gpuSwitch.applying') };
    if (l || !v) return null;
    if (jobError) return { tone: 'warn', text: tr(`adminLive.err.${errorKey(jobError)}` as 'adminLive.err.generic') };
    if (v.error) return { tone: 'warn', text: tr(`adminLive.gpuSwitch.err.${v.error}` as 'adminLive.gpuSwitch.err.gpu_missing') };
    if (v.applied) return { tone: 'ok', text: tr(`adminLive.gpuSwitch.applied.${v.applied}` as 'adminLive.gpuSwitch.applied.dri') };
    if (v.chosen && v.mode !== 'off' && s.updater.livetv?.state !== 'enabled') return { tone: 'info', text: tr('adminLive.gpuSwitch.nextStart') };
    return null;
  }

  onMount(() => {
    api<GpuHardware>('/api/admin/livetv/gpu').then((v) => (hw = v)).catch(() => {});
    return () => clearTimeout(savedTimer);
  });

  const refusal = (e: unknown): string => {
    if (e instanceof ApiError && e.status === 429) return tr('adminLive.err.tooSoon');
    const code = e instanceof ApiError ? (e.body as { error?: unknown } | null)?.error : null;
    return tr(`adminLive.err.${errorKey(typeof code === 'string' ? code : null)}` as 'adminLive.err.generic');
  };

  async function save() {
    const mode = choice;
    const r = await runAction({ key: 'ltv:gpu', run: () => api<{ gpu: LivetvGpu; job: LivetvJob | null }>('/api/admin/livetv/gpu', { method: 'POST', body: { mode } }), error: false });
    if (r.ok && r.value) {
      picked = null;
      dispatch('saved', r.value);
      if (!r.value.job) {
        toast.success(tr('adminLive.gpuSwitch.saved'));
        saved = true; clearTimeout(savedTimer); savedTimer = setTimeout(() => (saved = false), 2200);
      }
    } else if (!r.skipped) toast.error(refusal(r.error));
  }

  const docs = docsHref('livetv.md#gpu');
</script>

<AdminCard title={$t('adminLive.gpuSwitch.title')} description={$t('adminLive.gpuSwitch.hint')}>
  <form novalidate on:submit|preventDefault={save}>
    <fieldset class="modes" id="setting-{GPU_SETTING}" disabled={!!lock || busy} aria-describedby="ltv-gpu-status">
      <legend class="sr-only">{$t('adminLive.gpuSwitch.title')}</legend>
      {#each GPU_MODES as m (m)}
        <label class="mode" class:off={!!lock || busy} data-gpu-mode={m}>
          <input type="radio" name="ltv-gpu" value={m} checked={choice === m} on:change={() => (picked = m)} />
          <span class="mt">
            <span class="head"><b>{$t(`adminLive.gpuSwitch.${m}`)}</b><span class="mark" class:on={m !== 'off' && detected === m} aria-hidden={!(m !== 'off' && detected === m)}>{$t('adminLive.gpuSwitch.detected')}</span></span>
            <span class="muted">{$t(`adminLive.gpuSwitch.${m}Hint`)}</span>
          </span>
        </label>
      {/each}
    </fieldset>

    <div class="status" id="ltv-gpu-status" aria-live="polite">
      {#if lock === 'manual' && g?.manual}
        <p class="note" data-gpu-lock="manual"><Icon name="info" size={18} /><span><Rich key="adminLive.gpuSwitch.manual" params={{ file: manualFile(g.manual) }} /></span></p>
      {:else if lock}
        <p class="note" data-gpu-lock={lock}><Icon name="info" size={18} /><span>{$t(`adminLive.gpuSwitch.lock.${lock}` as 'adminLive.gpuSwitch.lock.noUpdater')}</span></p>
      {:else if status}
        <p class="note" data-tone={status.tone}><Icon name={status.tone === 'warn' ? 'alert' : status.tone === 'ok' ? 'check' : 'clock'} size={18} /><span>{status.text}</span></p>
      {/if}
    </div>

    <div class="foot">
      {#if lock}
        <Button variant="ghost" icon="info" href={docs} target="_blank" rel="noopener noreferrer">{$t('adminLive.gpuSwitch.docs')}</Button>
      {:else}
        <Button type="submit" icon="check" pending={$busyKeys.has('ltv:gpu') || applying} disabled={busy || (!dirty && !saved)} done={saved && !dirty}>{$t('adminLive.gpuSwitch.save')}</Button>
      {/if}
    </div>
  </form>
</AdminCard>

<style>
  form { display: grid; gap: .5rem; }
  .modes { display: grid; gap: .3rem; margin: 0; padding: 0; border: 0; min-width: 0; position: relative; border-radius: 12px; }
  .mode { display: flex; align-items: flex-start; gap: .7rem; min-height: 44px; padding: .5rem .6rem; border-radius: 12px; cursor: pointer; }
  .mode:hover:not(.off) { background: rgba(255, 255, 255, .04); }
  .mode input { flex: none; width: 20px; height: 20px; margin: .15rem 0 0; }
  .mode.off { cursor: not-allowed; }
  .mode.off .mt { opacity: .7; }
  .mt { display: grid; gap: .1rem; min-width: 0; }
  .head { display: flex; flex-wrap: wrap; align-items: center; gap: .2rem .5rem; }
  .muted { color: var(--mut); font-size: .88rem; overflow-wrap: anywhere; }
  /* the "Erkannt" mark keeps its space on every row: it only fades in (opacity) when the host has that unit */
  .mark { font-size: .75rem; font-weight: 600; padding: .05rem .5rem; border-radius: 999px; background: var(--tone-ok, rgba(52, 199, 89, .18)); opacity: 0; transition: opacity .2s ease; }
  .mark.on { opacity: 1; }
  @media (prefers-reduced-motion: reduce) { .mark { transition: none; } }
  /* the deep-link highlight (highlight.ts), as on a settings row: an overlay that fades in and out */
  .modes:global([data-flash])::after {
    content: ''; position: absolute; inset: 0; z-index: -1; border-radius: 12px; pointer-events: none;
    background: var(--tone-info); box-shadow: inset 0 0 0 2px rgb(84, 185, 197);
    opacity: 0; animation: gpuflash 2.4s ease-in-out both;
  }
  .modes:global([data-flash='static'])::after { animation: none; opacity: 1; }
  @keyframes gpuflash { 0% { opacity: 0; } 15% { opacity: 1; } 65% { opacity: 1; } 100% { opacity: 0; } }
  @media (prefers-reduced-motion: reduce) { .modes:global([data-flash])::after { animation: none; opacity: 1; } }
  /* the status line holds two lines whether or not it says anything: a save, a job or the poll never pushes the button down */
  .status { min-height: 2.9em; display: flex; align-items: flex-start; }
  .note { display: flex; align-items: flex-start; gap: .5rem; margin: 0; line-height: 1.45; overflow-wrap: anywhere; }
  .note :global(svg) { flex: none; margin-top: .1rem; }
  .note[data-tone='warn'] { color: var(--warn, #f5c451); }
  .foot { display: flex; justify-content: flex-end; align-items: center; flex-wrap: wrap; gap: .6rem; padding-top: .8rem; border-top: 1px solid var(--line); }
</style>

<!-- SPDX-FileCopyrightText: 2026 Manuel Weißböck -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script lang="ts">
  /**
   * The top of the Home Assistant card (Admin → Einstellungen → Benachrichtigungen): the connection's status line
   * (GET /api/admin/homeassistant/status) as a pill and "seit <time>". It is read on mount, every 10 s while the page is visible
   * (lib/adminContent/poll: no ticks while hidden, one read on coming back) and whenever `reload` changes (the page bumps it after
   * the group was saved). The page renders the card only while its tab is the active one, so leaving the tab stops the polling.
   * The line keeps its height whether it shows text or not: nothing in the card moves when the first answer arrives.
   */
  import { onMount } from 'svelte';
  import { poll } from '#lib/adminContent/poll';
  import { t, type TKey, type TParams } from '#lib/i18n';
  import StatusPill from '#lib/ui/StatusPill.svelte';
  import { haStatusLine, loadHaStatus, type HaStatus } from './haStatus';

  /** bumped by the page after the homeassistant group was saved: the status is read again */
  export let reload = 0;

  const EVERY_MS = 10_000;
  let status: HaStatus | null = null;
  /** the first read failed (there is no earlier line to keep) */
  let failed = false;
  let seq = 0;

  /** `_after`: only there so a change of `reload` runs it again */
  async function refresh(_after?: number): Promise<void> {
    const mine = ++seq;
    try {
      const s = await loadHaStatus();
      if (mine === seq) { status = s; failed = false; }
    } catch {
      if (mine === seq && status === null) failed = true;
    }
  }
  $: void refresh(reload);
  onMount(() => poll(() => refresh(), EVERY_MS));

  $: tx = (key: string, params?: TParams) => $t(key as TKey, params);
  $: line = status ? haStatusLine(status, tx) : null;
</script>

<p class="ha" data-testid="ha-status">
  <span class="sr-only">{$t('settings.homeassistant.label')}:</span>
  {#if line}
    <StatusPill tone={line.tone} label={line.state} />
    {#if line.since}<span class="since">{line.since}</span>{/if}
  {:else if failed}
    <span class="since">{$t('settings.homeassistant.statusFailed')}</span>
  {/if}
</p>

<style>
  /* the line keeps one pill's height (two rows on a phone, where the time wraps under the pill) */
  .ha { position: relative; display: flex; flex-wrap: wrap; align-items: center; gap: .3rem .6rem; margin: 0 0 .6rem; min-height: 1.9rem; min-width: 0; }
  .since { color: var(--mut); font-size: .9rem; overflow-wrap: anywhere; }
  @media (max-width: 720px) { .ha { min-height: 3.6rem; align-content: flex-start; } }
</style>

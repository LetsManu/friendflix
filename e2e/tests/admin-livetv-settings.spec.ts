// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Page } from '@playwright/test';
import type { MockState } from '../mocks/api.js';
import { expect, test } from '../fixtures.js';

// Admin → Live-TV → Einstellungen (/admin/livetv?tab=settings) and the pointer on Admin → Einstellungen: the four LIVETV_* settings
// are edited through the settings API of the settings page, the SRT ports are read-only, and the settings page lists no livetv group.
const setting = (page: Page, name: string) => page.getByRole('group', { name, exact: true });
const install = (api: MockState) => { Object.assign(api.admin.livetv, { installed: true, wanted: true, ltState: 'enabled' }); };

test.describe('admin: Live-TV, Einstellungen (desktop)', () => {
  test.use({ allowedConsole: /status of 400/ });
  test.beforeEach(({ api }) => { api.asAdmin = true; install(api); });

  test('the tab follows Live-Status and shows the four settings and the ports read-only', async ({ page }) => {
    await page.goto('/admin/livetv?tab=settings');
    const tabs = page.getByRole('tablist', { name: 'Live-TV-Bereiche' }).getByRole('tab');
    await expect(tabs).toHaveText(['Quellen', 'Kanäle', 'Gruppen & Rechte', 'Programmführer', 'Live-Status', 'Aufnahmen', 'Einstellungen']);
    await expect(page.getByRole('tab', { name: 'Einstellungen' })).toHaveAttribute('aria-selected', 'true');
    for (const n of ['Encoder für Live-TV', 'Adresse für gesendete Streams', 'Rückspulpuffer für Live-TV (Minuten)']) await expect(setting(page, n)).toBeVisible();
    await expect(page.getByRole('group', { name: /Bitrate/ })).toBeVisible();
    await expect(page.locator('[data-srt-ports]')).toHaveText('UDP 9000–9009');
    await expect(page.getByText('Ports und Freigabe stehen in der Compose-Datei (LIVETV_SRT_PORTS, LIVETV_SRT_BIND); in Portainer als Umgebungsvariablen des Stacks.')).toBeVisible();
    await expect(page.locator('[data-srt-ports]').locator('xpath=ancestor::section').getByRole('textbox')).toHaveCount(0);
  });

  test('saving LIVETV_DVR_MINUTES sends the same PUT as the settings page', async ({ page, api }) => {
    await page.goto('/admin/livetv?tab=settings');
    const dvr = setting(page, 'Rückspulpuffer für Live-TV (Minuten)');
    await dvr.getByRole('spinbutton').fill('45');
    await page.getByRole('button', { name: 'Speichern' }).click();
    await expect(page.getByRole('region', { name: 'Hinweise' }).getByText('Gespeichert')).toBeVisible();
    expect(api.settings.puts).toEqual([{ values: { LIVETV_DVR_MINUTES: 45 } }]);
    await expect(dvr.getByRole('spinbutton')).toHaveValue('45');
  });

  test('an invalid SRT host shows the invalid_host copy', async ({ page, api }) => {
    api.settings.saveErrors = { LIVETV_SRT_HOST: 'invalid_host' };
    await page.goto('/admin/livetv?tab=settings');
    const host = setting(page, 'Adresse für gesendete Streams');
    await host.getByRole('textbox').fill('https://x.example.com:9000');
    await page.getByRole('button', { name: 'Speichern' }).click();
    await expect(host.getByText('Nur ein Hostname oder eine IP-Adresse, ohne Schema und Port.')).toBeVisible();
    expect(api.settings.puts).toEqual([{ values: { LIVETV_SRT_HOST: 'https://x.example.com:9000' } }]);
  });

  test('?setting=LIVETV_ENCODER on /admin/livetv?tab=settings highlights it', async ({ page }) => {
    await page.goto('/admin/livetv?tab=settings&setting=LIVETV_ENCODER');
    const row = page.locator('#setting-LIVETV_ENCODER');
    await expect(row).toHaveAttribute('data-flash', 'static');
    await expect(row).toBeInViewport();
    await expect(row.getByRole('combobox')).toBeFocused();
    await expect(page).toHaveURL(/\/admin\/livetv\?tab=settings$/);
    await expect(page.getByRole('tab', { name: 'Einstellungen' })).toHaveAttribute('aria-selected', 'true');
  });

  test('Admin → Einstellungen lists no Live-TV group, only the link, while Live TV is installed', async ({ page }) => {
    await page.goto('/admin/settings');
    await expect(page.getByRole('group', { name: 'Öffentliche Adresse' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'Live-TV', exact: true })).toHaveCount(0);
    await expect(page.getByRole('group', { name: 'Encoder für Live-TV' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Live-TV-Einstellungen findest du jetzt unter Live-TV.' })).toHaveAttribute('href', '/admin/livetv?tab=settings');
  });

  test('without Live TV the settings page shows no link', async ({ page, api }) => {
    api.admin.livetv.installed = false;
    await page.goto('/admin/settings');
    await expect(page.getByRole('group', { name: 'Öffentliche Adresse' })).toBeVisible();
    await expect(page.getByRole('link', { name: /Live-TV-Einstellungen/ })).toHaveCount(0);
  });
});

// The graphics unit of Live TV as a switch (Einstellungen): the updater writes the compose overlay, nothing is typed into a file.
test.describe('admin: Live-TV, Grafikeinheit für Live-TV', () => {
  test.beforeEach(({ api }) => { api.asAdmin = true; install(api); });
  const unit = (page: Page) => page.getByRole('group', { name: 'Grafikeinheit für Live-TV' });
  const radio = (page: Page, name: RegExp) => unit(page).getByRole('radio', { name });
  const statusLine = (page: Page) => page.locator('#ltv-gpu-status');

  test('the unit the host has is preselected and marked; Übernehmen recreates Live TV, the area stays and nothing moves', async ({ page, api }) => {
    api.admin.livetv.gpuHw = { dri: { found: true, vendor: 'intel' }, nvidia: false };
    await page.goto('/admin/livetv?tab=settings');
    await expect(radio(page, /^Aus/)).toBeVisible();
    await expect(radio(page, /^Intel · AMD/)).toBeChecked();
    await expect(unit(page).locator('[data-gpu-mode="dri"] .mark')).toHaveClass(/\bon\b/);
    await expect(unit(page).locator('[data-gpu-mode="nvidia"] .mark')).not.toHaveClass(/\bon\b/);
    await expect(unit(page)).toContainText('VA-API und QSV über /dev/dri. Die Gruppe für den Zugriff wird automatisch gefunden.');
    // every row is a 44 px target
    for (const m of ['off', 'dri', 'nvidia']) expect((await unit(page).locator(`[data-gpu-mode="${m}"]`).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const save = page.getByRole('button', { name: 'Übernehmen' });
    const y0 = (await save.boundingBox())!.y;
    await save.click();
    await expect(statusLine(page)).toHaveText('Live-TV startet mit der neuen Grafikeinheit neu …');
    expect((await save.boundingBox())!.y).toBe(y0);
    expect(api.admin.livetv.gpuPosts).toEqual(['dri']);
    await expect(statusLine(page)).toHaveText('Live-TV nutzt die Grafikeinheit (Intel · AMD).', { timeout: 15_000 });
    expect((await save.boundingBox())!.y).toBe(y0);
    await expect(page.getByRole('tab', { name: 'Einstellungen' })).toHaveAttribute('aria-selected', 'true');
    await expect(radio(page, /^Intel · AMD/)).toBeChecked();
    await expect(save).toBeDisabled();
  });

  test('why the chosen unit is not used is said in words; switching it off is one click', async ({ page, api }) => {
    api.admin.livetv.gpu = { mode: 'dri', chosen: true, applied: null, manual: null, error: 'gpu_missing' };
    await page.goto('/admin/livetv?tab=settings');
    await expect(statusLine(page)).toHaveText('Unter /dev/dri ist keine Grafikeinheit: Live-TV läuft ohne sie, auf dem Prozessor.');
    await expect(radio(page, /^Intel · AMD/)).toBeChecked();
    const save = page.getByRole('button', { name: 'Übernehmen' });
    await expect(save).toBeDisabled();
    await radio(page, /^Aus/).check();
    await expect(save).toBeEnabled();
    await save.click();
    await expect(statusLine(page)).toHaveText('', { timeout: 15_000 });
    expect(api.admin.livetv.gpuPosts).toEqual(['off']);
    expect(api.admin.livetv.gpu).toMatchObject({ mode: 'off', chosen: true, applied: null, error: null });
  });

  test('a manual overlay in the compose file wins: read-only, the file named, the guide offered', async ({ page, api }) => {
    api.admin.livetv.gpu = { mode: 'off', chosen: false, applied: null, manual: 'nvidia', error: null };
    await page.goto('/admin/livetv?tab=settings');
    await expect(radio(page, /^NVIDIA/)).toBeChecked();
    for (const r of [/^Aus/, /^Intel · AMD/, /^NVIDIA/]) await expect(radio(page, r)).toBeDisabled();
    await expect(statusLine(page)).toHaveText('Über die Compose-Datei gesetzt (compose.livetv-nvidia.yaml). Ändern lässt es sich nur dort.');
    await expect(page.getByRole('button', { name: 'Übernehmen' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Anleitung' })).toHaveAttribute('href', /docs\/livetv\.md#gpu$/);
    expect(api.admin.livetv.gpuPosts).toEqual([]);
  });

  test('an updater from before the switch: read-only with the way forward', async ({ page, api }) => {
    api.admin.livetv.gpu = null;
    await page.goto('/admin/livetv?tab=settings');
    await expect(statusLine(page)).toHaveText('Dieser Updater kennt den Schalter noch nicht. Aktualisiere ihn zuerst (Admin → Update → „Updater aktualisieren“).');
    await expect(radio(page, /^Aus/)).toBeDisabled();
  });

  test.describe('refused', () => {
    test.use({ allowedConsole: /status of 409/ });
    test('a refused save says why in a toast and keeps the choice', async ({ page, api }) => {
      api.admin.livetv.gpuHw = { dri: { found: false, vendor: null }, nvidia: true };
      api.admin.livetv.refuse = { status: 409, error: 'busy' };
      await page.goto('/admin/livetv?tab=settings');
      await expect(radio(page, /^NVIDIA/)).toBeChecked();
      await page.getByRole('button', { name: 'Übernehmen' }).click();
      await expect(page.getByRole('region', { name: 'Hinweise' }).getByText('Der Updater ist gerade beschäftigt. Versuch es gleich noch einmal.')).toBeVisible();
      await expect(radio(page, /^NVIDIA/)).toBeChecked();
      expect(api.admin.livetv.gpuPosts).toEqual(['nvidia']);
    });
  });

  test('?setting=LIVETV_GPU (the Systemcheck\'s "Zur Einstellung") highlights the switch', async ({ page }) => {
    await page.goto('/admin/livetv?tab=settings&setting=LIVETV_GPU');
    const row = page.locator('#setting-LIVETV_GPU');
    await expect(row).toHaveAttribute('data-flash', 'static');
    await expect(row).toBeInViewport();
    await expect(radio(page, /^Aus/)).toBeFocused();
    await expect(page).toHaveURL(/\/admin\/livetv\?tab=settings$/);
  });
});

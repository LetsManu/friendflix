// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures.js';
import { done, installLogin, loginState, password } from '../mocks/login.js';
import { linkMediaJob, mediaStatus, MOVE_SOURCE, movableMedia, movedMedia, runningMedia, type MediaMock } from '../mocks/admin.js';
import { updaterState } from '../mocks/updater.js';

// Admin → Einstellungen → Medienserver (Task 17): the three choices, the base folder with its code, the folder browser, the first run's
// progress (nothing above it moves), the reasons a choice is disabled, removing with data, the encrypted download and the log.
const card = (page: Page) => page.getByRole('region', { name: 'Medienserver', exact: true });
const addressCard = (page: Page) => page.getByRole('heading', { level: 2, name: 'Mediaserver', exact: true });
const choices = (page: Page) => card(page).getByRole('radiogroup', { name: 'Art des Medienservers' });
/** a box in page coordinates (the page may scroll between two reads) */
const box = (l: ReturnType<Page['locator']>) => l.evaluate((el) => {
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.x + scrollX), y: Math.round(r.y + scrollY), w: Math.round(r.width), h: Math.round(r.height) };
});

/** the flow every viewport runs: choose managed Jellyfin, confirm the base, pick two folders, set up */
async function setUpManagedJellyfin(page: Page, ms: MediaMock): Promise<void> {
  const c = card(page);
  const head = c.getByRole('heading', { level: 2, name: 'Medienserver' });
  const seg = choices(page);
  await expect(seg.getByRole('radio', { name: 'Bestehender Jellyfin/Plex (Adresse)' })).toHaveAttribute('aria-checked', 'true');
  await expect(addressCard(page)).toBeVisible();
  const at = { head: await box(head), seg: await box(seg) };

  await seg.getByRole('radio', { name: 'Jellyfin (offiziell, verwaltet)' }).click();
  await expect(seg.getByRole('radio', { name: 'Jellyfin (offiziell, verwaltet)' })).toHaveAttribute('aria-checked', 'true');
  // Ferrofin carries *Test* while it is a trial
  await expect(seg.getByRole('radio', { name: /Ferrofin \(eigener\)/ })).toContainText('Test');

  await c.getByLabel('Pfad auf dem Server').fill('/srv/media');
  await c.getByRole('button', { name: 'Code anfordern' }).click();
  // the code step: the countdown and where the updater wrote the line
  await expect(c.getByTestId('media-code-countdown')).toHaveText(/^Gültig noch (30:00|29:[0-5]\d)$/);
  await expect(c.getByTestId('media-code-hint')).toContainText('docker compose logs updater | grep "media folder"');
  await expect(c.getByTestId('media-code-hint')).toContainText('Portainer → Containers → updater → Logs');
  const count = await box(c.getByTestId('media-code-countdown'));
  // a first path can be changed while its code is pending
  await expect(c.getByRole('button', { name: 'Abbrechen' })).toBeVisible();
  // a new code that is refused (the updater's limit) keeps the pending code, its countdown and the hint
  ms.refuse = { status: 429, error: 'rate_limited' };
  await c.getByRole('button', { name: 'Neuen Code anfordern' }).click();
  await expect(c.getByRole('alert').filter({ hasText: 'Zu oft hintereinander.' })).toBeVisible();
  await expect(c.getByLabel('Code aus dem Protokoll')).toBeVisible();
  await expect(c.getByTestId('media-code-hint')).toBeVisible();
  expect(await box(c.getByTestId('media-code-countdown'))).toEqual(count);
  await c.getByLabel('Code aus dem Protokoll').fill('ZZZZ-ZZZZ-ZZZZ');
  await c.getByRole('button', { name: 'Bestätigen' }).click();
  await expect(c.getByRole('alert').filter({ hasText: 'Der Code stimmt nicht.' })).toBeVisible();
  // the refusal had its room: the countdown did not move
  expect(await box(c.getByTestId('media-code-countdown'))).toEqual(count);
  await c.getByLabel('Code aus dem Protokoll').fill('abcd-efgh-jkmn');
  await c.getByRole('button', { name: 'Bestätigen' }).click();
  await expect(c.getByTestId('media-base-path')).toHaveText('/srv/media');

  // the browser: one level at a time, a symlink shown but not selectable, an unreadable folder marked
  const list = c.getByTestId('media-browser');
  await expect(list.locator('[data-entry="Verknüpfung"]')).toContainText('Verknüpfung, nicht wählbar');
  await expect(list.locator('[data-entry="Verknüpfung"]').getByRole('button')).toHaveCount(0);
  await expect(list.locator('[data-entry="Privat"]')).toContainText('nicht lesbar');
  await list.locator('[data-entry="Serien"]').getByRole('button', { name: 'Wählen' }).click();
  await list.getByRole('button', { name: 'Filme öffnen' }).click();
  await expect(c.getByRole('navigation', { name: 'Ordner unter dem Basisordner' })).toContainText('Filme');
  await list.locator('[data-entry="Klassiker"]').getByRole('button', { name: 'Wählen' }).click();
  const serien = c.locator('[data-row="Serien"]');
  await expect(serien.getByLabel('Name der Bibliothek')).toHaveValue('Serien');
  await serien.getByLabel('Art').selectOption('tvshows');
  await expect(c.locator('[data-row="Filme/Klassiker"]').getByLabel('Name der Bibliothek')).toHaveValue('Klassiker');
  await expect(c.getByTestId('media-gpu-found')).toContainText('Intel (renderD128)');
  expect({ head: await box(head), seg: await box(seg) }).toEqual(at);

  await c.getByRole('button', { name: 'Einrichten' }).click();
  const progress = c.getByTestId('media-setup');
  await expect(progress.locator('li[data-step="applying"]')).toHaveAttribute('data-state', /running|done/);
  // the job's steps come through the shared step list
  await expect(c.getByTestId('media-job').locator('li[data-step="media-check"]')).toBeVisible();
  // the progress advances through the first run's steps; nothing above it moves meanwhile
  const go = c.getByTestId('media-apply');
  const above = { head: await box(head), seg: await box(seg), base: await box(c.getByTestId('media-base-path')), go: await box(go) };
  const seen = new Set<string>();
  await expect.poll(async () => {
    seen.add((await progress.getAttribute('data-setup')) ?? '');
    expect({ head: await box(head), seg: await box(seg), base: await box(c.getByTestId('media-base-path')), go: await box(go) }).toEqual(above);
    return seen.has('done');
  }, { timeout: 40_000, intervals: [300] }).toBe(true);
  expect(seen.has('first_run') || seen.has('libraries')).toBe(true);
  await expect(progress.locator('li[data-state="done"]')).toHaveCount(6);
  await expect(progress).toContainText('Der Medienserver ist eingerichtet.');
  await expect(c.getByTestId('media-job')).toHaveAttribute('data-job-state', 'succeeded', { timeout: 15_000 });

  const apply = ms.calls.find((x) => x.p.endsWith('/apply'));
  expect(apply?.body).toEqual({
    kind: 'jellyfin', folders: [{ rel: 'Serien', name: 'Serien', type: 'tvshows' }, { rel: 'Filme/Klassiker', name: 'Klassiker', type: 'movies' }],
    uid: 1000, gid: 1000, gpu: 'dri', mediaGid: null, egress: true,
  });
  // managed now: the address card is gone, the actions fit the running server
  await expect(addressCard(page)).toHaveCount(0);
  await expect(c.getByTestId('media-actions').getByRole('button', { name: 'Stoppen' })).toBeVisible();
}

test.describe('admin: Medienserver card (desktop)', () => {
  // a wrong base code is a mocked 409 the browser logs
  test.use({ allowedConsole: /status of (409|429)/ });
  test.beforeEach(({ api }) => { api.asAdmin = true; });

  test('choose managed Jellyfin, confirm the base with the code, pick two folders, set up', async ({ page, api }) => {
    const ms = api.admin.media;
    Object.assign(ms, { offer: { managed: true, reason: null }, kinds: { ferrofin: true, jellyfin: true }, status: mediaStatus(), setupSeq: ['first_run', 'libraries', 'done'] });
    api.updater = { ...updaterState(true), downPolls: 0 };
    linkMediaJob(api.updater, ms);
    await page.goto('/admin/settings?tab=media');
    await setUpManagedJellyfin(page, ms);
    // *Aktualisieren* is not offered while the image matches the pin
    await expect(card(page).getByTestId('media-actions').getByRole('button', { name: 'Aktualisieren' })).toHaveCount(0);
  });

  test('disabled choices say why', async ({ page, api }) => {
    const ms = api.admin.media;
    Object.assign(ms, { offer: { managed: false, reason: 'ids_in_use' }, kinds: { ferrofin: true, jellyfin: true }, status: mediaStatus() });
    await page.goto('/admin/settings?tab=media');
    const seg = choices(page);
    await expect(seg.getByRole('radio', { name: 'Jellyfin (offiziell, verwaltet)' })).toBeDisabled();
    await expect(seg.getByRole('radio', { name: /Ferrofin \(eigener\)/ })).toBeDisabled();
    await expect(seg.getByRole('radio', { name: 'Bestehender Jellyfin/Plex (Adresse)' })).toBeEnabled();
    await expect(card(page).getByTestId('media-reasons')).toContainText('ein neuer verwalteter Server ginge nur als Umzug von Jellyfin');
    ms.offer = { managed: false, reason: 'plex' };
    await page.reload();
    await expect(card(page).getByTestId('media-reasons')).toContainText('Wechsel von Plex: kommt mit Stufe 4');
    await expect(choices(page).getByRole('radio', { name: 'Jellyfin (offiziell, verwaltet)' })).toBeDisabled();
    // a build without a Ferrofin image: only that choice is off, with its reason
    Object.assign(ms, { offer: { managed: true, reason: null }, kinds: { ferrofin: false, jellyfin: true } });
    await page.reload();
    await expect(choices(page).getByRole('radio', { name: /Ferrofin \(eigener\)/ })).toBeDisabled();
    await expect(choices(page).getByRole('radio', { name: 'Jellyfin (offiziell, verwaltet)' })).toBeEnabled();
    await expect(card(page).getByTestId('media-reasons')).toContainText('Für diesen FriendFlix-Stand gibt es kein Image dieses Servers.');
  });

  test('remove with data asks for the kind\'s name', async ({ page, api }) => {
    const ms = api.admin.media;
    runningMedia(ms);
    await page.goto('/admin/settings?tab=media');
    const c = card(page);
    await expect(choices(page).getByRole('radio', { name: 'Jellyfin (offiziell, verwaltet)' })).toHaveAttribute('aria-checked', 'true');
    await expect(c.getByTestId('media-status')).toContainText('läuft');
    await expect(addressCard(page)).toHaveCount(0);
    await c.getByTestId('media-actions').getByRole('button', { name: 'Entfernen' }).click();
    const dlg = page.getByRole('alertdialog', { name: 'Medienserver entfernen?' });
    await expect(dlg).toContainText('die Adresse deines Servers musst du dort wieder eintragen');
    const remove = dlg.getByRole('button', { name: 'Entfernen' });
    await expect(remove).toBeEnabled();
    const height = (await dlg.boundingBox())!.height;
    await dlg.getByRole('switch', { name: 'Daten löschen' }).click();
    // the typed confirmation had its room: the dialog keeps its height
    expect((await dlg.boundingBox())!.height).toBe(height);
    await expect(remove).toBeDisabled();
    const typed = dlg.getByLabel('Zur Bestätigung „Jellyfin“ eintippen');
    await typed.fill('Ferrofin');
    await expect(remove).toBeDisabled();
    await typed.fill('jellyfin');
    await expect(remove).toBeEnabled();
    await remove.click();
    await expect(dlg).toHaveCount(0);
    expect(ms.calls.filter((x) => x.p.endsWith('/action')).map((x) => x.body)).toEqual([{ op: 'remove', data: true }]);
    // FriendFlix switched to the existing server: the external choice and the address card
    await expect(choices(page).getByRole('radio', { name: 'Bestehender Jellyfin/Plex (Adresse)' })).toHaveAttribute('aria-checked', 'true');
    await expect(addressCard(page)).toBeVisible();
  });

  test('download asks for the passphrase twice', async ({ page, api }) => {
    runningMedia(api.admin.media);
    // the fallback path (a Blob link): Chromium's save picker would open a native dialog
    await page.addInitScript(() => { Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true }); });
    let header: string | undefined;
    page.on('request', (r) => { if (r.url().includes('/backups/') && r.url().endsWith('/download')) header = r.headers()['x-ff-backup-passphrase']; });
    await page.goto('/admin/settings?tab=media');
    const backups = card(page).getByTestId('media-backups');
    await backups.locator('[data-backup="jellyfin-20261117-0300-10.11.0"]').getByRole('button', { name: 'Herunterladen' }).click();
    const dlg = page.getByRole('dialog', { name: 'Sicherung herunterladen' });
    await expect(dlg).toContainText('age');
    const go = dlg.getByRole('button', { name: 'Herunterladen' });
    await dlg.getByLabel('Passphrase (mindestens 12 Zeichen)').fill('zu kurz');
    await dlg.getByLabel('Passphrase wiederholen').fill('zu kurz');
    const at = await box(go);
    await go.click();
    await expect(dlg).toContainText('Mindestens 12 Zeichen.');
    // the error lines had their room: the button did not move
    expect(await box(go)).toEqual(at);
    await dlg.getByLabel('Passphrase (mindestens 12 Zeichen)').fill('Ein langer Satz eins');
    await dlg.getByLabel('Passphrase wiederholen').fill('Ein langer Satz zwei');
    await go.click();
    await expect(dlg).toContainText('Die beiden Eingaben stimmen nicht überein.');
    expect(await box(go)).toEqual(at);
    for (const f of await dlg.locator('input[type=password]').all()) await expect(f).toHaveAttribute('autocomplete', 'off');
    expect(header).toBeUndefined();
    await dlg.getByLabel('Passphrase wiederholen').fill('Ein langer Satz eins');
    const download = page.waitForEvent('download');
    await go.click();
    expect((await download).suggestedFilename()).toBe('jellyfin-20261117-0300-10.11.0.tar.gz.age');
    await expect(dlg).toHaveCount(0);
    expect(header).toBe(Buffer.from('Ein langer Satz eins', 'utf8').toString('base64url'));
  });

  test('deleting a kept library counts its references first, then the row is gone', async ({ page, api }) => {
    const ms = api.admin.media;
    runningMedia(ms);
    ms.managed.libraries.push({ slug: 'alt', name: 'Alt', type: 'mixed', rel: 'Alt', created: true });
    ms.libraries = [{ slug: 'alt', name: 'Alt', type: 'mixed', rel: 'Alt', created: true, references: { lists: 2, resume: 3, recordings: 1 } }];
    await page.goto('/admin/settings?tab=media');
    const c = card(page);
    const kept = c.locator('ul.kept li').filter({ hasText: 'Alt' });
    await expect(kept).toHaveCount(1);
    await kept.getByRole('button', { name: 'Bibliothek löschen' }).click();
    const dlg = page.getByRole('alertdialog', { name: 'Bibliothek „Alt“ löschen?' });
    await expect(dlg).toContainText('2 Listeneinträge, 3 Fortsetzungspunkte und 1 Aufnahmen');
    await dlg.getByRole('button', { name: 'Bibliothek löschen' }).click();
    // the card reads the view again: the kept row is gone, nothing can be deleted twice
    await expect(kept).toHaveCount(0);
    expect(ms.calls.filter((x) => x.m === 'DELETE').map((x) => x.p)).toEqual(['/api/admin/mediaserver/libraries/alt']);
  });

  test('log dialog shows redacted lines and copies them', async ({ page, api, context }) => {
    runningMedia(api.admin.media);
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/admin/settings?tab=media');
    await card(page).getByTestId('media-actions').getByRole('button', { name: 'Protokoll' }).click();
    const dlg = page.getByRole('dialog', { name: 'Protokoll' });
    const log = dlg.getByTestId('media-log');
    await expect(log).toContainText('GET /Items?api_key=… 200');
    await expect(log).toContainText('Startup complete');
    expect(api.admin.media.calls.find((x) => x.p.endsWith('/logs'))?.body).toEqual({ tail: 300 });
    await dlg.getByRole('button', { name: 'Kopieren' }).click();
    await expect(page.getByRole('region', { name: 'Hinweise' })).toContainText('Protokoll kopiert.');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(api.admin.media.logs.join('\n'));
    await dlg.getByRole('button', { name: 'Schließen' }).click();
    await expect(dlg).toHaveCount(0);
  });
});

// Stage 2: the move from the existing Jellyfin to the managed Ferrofin (the sheet: scan, summary, steps) and the way back.
test.describe('admin: Medienserver, the move from Jellyfin (desktop)', () => {
  test.use({ allowedConsole: /status of (401|409|429)/ });
  test.beforeEach(({ api }) => { api.asAdmin = true; });
  const sheet = (page: Page) => page.getByRole('dialog', { name: /zu Ferrofin/ });

  test('one candidate: its scan, the summary, the steps, done; nothing in the sheet jumps', async ({ page, api }) => {
    test.setTimeout(60_000);
    const ms = api.admin.media;
    movableMedia(ms);
    ms.scanReads = 2;
    await page.goto('/admin/settings?tab=media');
    const c = card(page);
    // the reason line became the button
    await expect(c.getByTestId('media-reasons')).not.toContainText('kommt mit Stufe 2');
    await c.getByRole('button', { name: 'Von Jellyfin umziehen' }).click();
    const dlg = sheet(page);
    const acts = dlg.getByTestId('move-actions');
    await expect(acts).toBeVisible();
    const at = await box(acts);
    // the only candidate is scanned on its own; the summary takes the room the scan line had
    await expect(dlg.getByTestId('move-stage')).toContainText('„jellyfin“');
    const sum = dlg.getByTestId('move-summary');
    await expect(sum).toBeVisible({ timeout: 15_000 });
    await expect(dlg.getByRole('heading', { level: 2 })).toHaveText('Umzug von „jellyfin“ (gefunden) zu Ferrofin');
    await expect(sum).toContainText('/movies, /tv → gleich in Ferrofin');
    await expect(sum).toContainText('38 GB (ohne Trickplay)');
    await expect(sum).toContainText('Plugins „Open Subtitles“ und „Fanart“');
    // the whole copy at a fixed rate: an upper bound, and it says so
    await expect(sum).toContainText(/bis zu etwa \d+ Minuten\. Laufende Wiedergaben brechen ab\./);
    // the move runs as the user the old Jellyfin ran as
    await expect(sum.getByTestId('move-user')).toHaveText(/Benutzer\s*Läuft als Benutzer 1000:1001 wie dein Jellyfin/);
    await expect(sum).toContainText('Wunsch-Dienst');
    await expect(sum).toContainText('wird auf Ferrofin umgestellt.');
    await expect(sum).toContainText('Altes Jellyfin');
    await expect(sum).toContainText('wird danach gestoppt, bleibt für den Rückweg erhalten.');
    await expect(sum).toContainText('jederzeit mit einem Klick. Was auf Ferrofin geschaut wird, bleibt dort.');
    expect(await box(acts)).toEqual(at);
    await sum.getByRole('switch', { name: 'Trickplay mitnehmen (+12 GB)' }).click();
    await expect(sum).toContainText('50 GB (mit Trickplay)');
    expect(await box(acts)).toEqual(at);

    await acts.getByRole('button', { name: 'Umziehen' }).click();
    const steps = dlg.getByTestId('move-steps');
    await expect(steps.locator('li')).toHaveCount(11);
    await expect(steps.locator('li[data-step="copy_bulk"]')).toContainText('Daten kopieren');
    expect(await box(acts)).toEqual(at);
    const seen = new Set<string>();
    await expect.poll(async () => {
      seen.add((await steps.getAttribute('data-phase')) ?? '');
      expect(await box(acts)).toEqual(at);
      return seen.has('done');
    }, { timeout: 40_000, intervals: [300] }).toBe(true);
    expect(seen.has('copying')).toBe(true);
    await expect(steps.locator('li[data-state="done"]')).toHaveCount(11);
    await expect(dlg.getByTestId('move-result')).toContainText('Umgezogen.');
    expect(ms.calls.filter((x) => x.p.endsWith('/move/scan')).map((x) => x.body)).toEqual([{}, { source: MOVE_SOURCE }]);
    expect(ms.calls.find((x) => x.p.endsWith('/move'))?.body).toEqual({ source: MOVE_SOURCE, trickplay: true });

    await acts.getByRole('button', { name: 'Schließen' }).click();
    await expect(dlg).toHaveCount(0);
    const moved = c.getByTestId('media-moved');
    await expect(moved).toContainText('Umgezogen von „jellyfin“ am');
    await expect(moved).toContainText('Altes Jellyfin ist gestoppt und bleibt für den Rückweg erhalten');
    await expect(moved.getByRole('button', { name: 'Zurück zu Jellyfin' })).toBeVisible();
  });

  test('several candidates: the one FriendFlix uses is chosen, another server cannot be', async ({ page, api }) => {
    const ms = api.admin.media;
    movableMedia(ms);
    ms.candidates = [
      { id: 'b'.repeat(64), name: 'jellyfin-alt', image: 'lscr.io/linuxserver/jellyfin:10.10.7', state: 'exited', matches: false },
      { id: MOVE_SOURCE, name: 'jellyfin', image: 'jellyfin/jellyfin:10.11.0', state: 'running', matches: true },
      { id: 'c'.repeat(64), name: 'jellyfin-test', image: 'jellyfin/jellyfin:10.11.0', state: 'running', matches: null },
    ];
    await page.goto('/admin/settings?tab=media');
    await card(page).getByRole('button', { name: 'Von Jellyfin umziehen' }).click();
    const dlg = sheet(page);
    const pick = dlg.getByRole('radiogroup', { name: 'Welches Jellyfin nutzt FriendFlix?' });
    await expect(pick.getByRole('radio')).toHaveCount(3);
    await expect(pick.getByRole('radio', { name: /jellyfin-alt/ })).toBeDisabled();
    await expect(pick.getByRole('radio', { name: /^jellyfin\b(?!-)/ })).toBeChecked();
    await expect(pick).toContainText('nutzt FriendFlix gerade');
    // nothing is scanned before the choice
    expect(ms.calls.filter((x) => x.p.endsWith('/move/scan')).map((x) => x.body)).toEqual([{}]);
    await pick.getByRole('radio', { name: /jellyfin-test/ }).check();
    await pick.getByRole('radio', { name: /^jellyfin\b(?!-)/ }).check();
    // no request service set up: the summary does not name one; a Jellyfin that ran as root: the fallback user, with the hint
    ms.move.requests = false;
    ms.moveUser = { uid: 1000, gid: 1000, fromSource: false };
    await dlg.getByRole('button', { name: 'Prüfen' }).click();
    await expect(dlg.getByTestId('move-summary')).toBeVisible({ timeout: 15_000 });
    await expect(dlg.getByTestId('move-summary')).not.toContainText('Wunsch-Dienst');
    await expect(dlg.getByTestId('move-user')).toContainText('Läuft als Benutzer 1000:1000: Dein Jellyfin lief als root oder mit unbekanntem Benutzer.');
    await expect(dlg.getByTestId('move-user')).toContainText('in Admin unter „Benutzer“ die passende Gruppe ein.');
    expect(ms.calls.filter((x) => x.p.endsWith('/move/scan')).map((x) => x.body)).toEqual([{}, { source: MOVE_SOURCE }]);
    // Abbrechen closes the sheet, nothing moved
    await dlg.getByTestId('move-actions').getByRole('button', { name: 'Abbrechen' }).click();
    await expect(dlg).toHaveCount(0);
    expect(ms.calls.some((x) => x.p.endsWith('/move'))).toBe(false);
  });

  test('media outside the base: the container paths and Basisordner ändern', async ({ page, api }) => {
    const ms = api.admin.media;
    movableMedia(ms);
    ms.scanFail = { error: 'source_outside_base', outside: ['/data/movies', '/data/tv'] };
    await page.goto('/admin/settings?tab=media');
    await card(page).getByRole('button', { name: 'Von Jellyfin umziehen' }).click();
    const dlg = sheet(page);
    const stage = dlg.getByTestId('move-stage');
    await expect(stage).toContainText('nicht unter dem Basisordner', { timeout: 15_000 });
    await expect(stage.getByRole('listitem')).toHaveText(['/data/movies', '/data/tv']);
    await stage.getByRole('button', { name: 'Basisordner ändern' }).click();
    // the base folder's own form, ready for a new path
    await expect(stage.getByLabel('Pfad auf dem Server')).toHaveValue('/srv/media');
    await expect(stage.getByRole('button', { name: 'Code anfordern' })).toBeVisible();
  });

  test('abort while copying: the old Jellyfin runs again, nothing changed', async ({ page, api }) => {
    const ms = api.admin.media;
    movableMedia(ms);
    ms.move.scan = { source: MOVE_SOURCE, state: 'done', result: { ...ms.scanResult }, at: new Date().toISOString() };
    await page.goto('/admin/settings?tab=media');
    await card(page).getByRole('button', { name: 'Von Jellyfin umziehen' }).click();
    const dlg = sheet(page);
    // a fresh scan of the same container is reused
    await expect(dlg.getByTestId('move-summary')).toBeVisible();
    await dlg.getByTestId('move-actions').getByRole('button', { name: 'Umziehen' }).click();
    await dlg.getByTestId('move-actions').getByRole('button', { name: 'Umzug abbrechen' }).click();
    const ask = page.getByRole('alertdialog', { name: 'Umzug abbrechen?' });
    await ask.getByRole('button', { name: 'Umzug abbrechen' }).click();
    await expect(dlg.getByTestId('move-result')).toContainText('Der Umzug wurde abgebrochen. Dein Jellyfin läuft wieder.', { timeout: 15_000 });
    expect(ms.calls.filter((x) => x.p.endsWith('/move/abort'))).toHaveLength(1);
    expect(ms.calls.filter((x) => x.p.endsWith('/move/scan')).map((x) => x.body)).toEqual([{}]);
  });

  test('the way back: its warning first, then Jellyfin again and Erneut umziehen; the request service warning names the manual step', async ({ page, api }) => {
    const ms = api.admin.media;
    movedMedia(ms);
    ms.move.requestsWarning = true;
    ms.backRequestsWarning = false;
    // a profile whose user Jellyfin had deleted before the move
    ms.move.state = { ...ms.move.state, deadLinks: 1 };
    await page.goto('/admin/settings?tab=media');
    const c = card(page);
    const moved = c.getByTestId('media-moved');
    await expect(moved).toContainText('Umgezogen von „jellyfin“ am 24. November 2026');
    await expect(moved.getByTestId('media-dead-links')).toHaveText('1 verknüpftes Profil hatte schon in Jellyfin keinen Benutzer mehr (dort gelöscht). Es kann dort wie hier nicht abspielen, bis du es neu verknüpfst.');
    const warn = c.getByTestId('media-requests-warning');
    await expect(warn).toContainText('„mediaserver“');
    await expect(warn).toContainText('8096');
    // the stage 1 switch back to the saved address is not offered after a move
    await choices(page).getByRole('radio', { name: 'Bestehender Jellyfin/Plex (Adresse)' }).click();
    await expect(c.getByRole('button', { name: /Zurück zu http/ })).toHaveCount(0);
    await moved.getByRole('button', { name: 'Zurück zu Jellyfin' }).click();
    const ask = page.getByRole('alertdialog', { name: 'Zurück zu Jellyfin?' });
    await expect(ask).toContainText('Was seit dem Umzug auf Ferrofin geschaut wurde, ist in Jellyfin nicht drin.');
    await ask.getByRole('button', { name: 'Zurück zu Jellyfin' }).click();
    expect(ms.calls.filter((x) => x.p.endsWith('/back'))).toHaveLength(1);
    // the way back runs in the background; the card follows it to the external server and offers the move again
    await expect(c.getByRole('button', { name: 'Erneut umziehen' })).toBeVisible({ timeout: 20_000 });
    await expect(choices(page).getByRole('radio', { name: 'Bestehender Jellyfin/Plex (Adresse)' })).toHaveAttribute('aria-checked', 'true');
    await expect(c.getByTestId('media-moved')).toHaveCount(0);
    await expect(c.getByTestId('media-requests-warning')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Hinweise' })).toContainText('FriendFlix nutzt wieder dein Jellyfin.');
  });

  test('the way back refused: its reason, FriendFlix stays on Ferrofin; a gone Jellyfin offers the address', async ({ page, api }) => {
    const ms = api.admin.media;
    movedMedia(ms);
    ms.backFail = 'jellyfin_unreachable';
    await page.goto('/admin/settings?tab=media');
    const c = card(page);
    const moved = c.getByTestId('media-moved');
    await moved.getByRole('button', { name: 'Zurück zu Jellyfin' }).click();
    await page.getByRole('alertdialog', { name: 'Zurück zu Jellyfin?' }).getByRole('button', { name: 'Zurück zu Jellyfin' }).click();
    await expect(moved.getByRole('alert')).toContainText('Dein Jellyfin antwortet nicht');
    // the old container is gone: the stage 1 way (an address) instead
    ms.move.sourceState = 'missing';
    await page.reload();
    await expect(c.getByTestId('media-moved')).toContainText('Das alte Jellyfin gibt es nicht mehr.');
    // the button is the stage 1 switch now, under its own name
    await expect(c.getByTestId('media-moved').getByRole('button', { name: 'Zurück zu Jellyfin' })).toHaveCount(0);
    await c.getByTestId('media-moved').getByRole('button', { name: 'Zum bestehenden Server wechseln' }).click();
    await page.getByRole('alertdialog', { name: 'Zu einem bestehenden Server wechseln?' }).getByRole('button', { name: 'Zum bestehenden Server wechseln' }).click();
    await expect.poll(() => ms.calls.filter((x) => x.p.endsWith('/mode')).map((x) => x.body)).toEqual([{ mode: 'external', restore: false }]);
  });

  test('the way back asks for a fresh sign-in in place and runs once more', async ({ page, api }) => {
    const ms = api.admin.media;
    movedMedia(ms);
    await installLogin(page.context(), loginState({ starts: [{ body: password('admin') }], answers: [() => ({ body: done('') })] }));
    await page.goto('/admin/settings?tab=media');
    const c = card(page);
    // the form's own GPU detection has been sent: the next write is the way back
    await expect.poll(() => ms.calls.some((x) => x.p.endsWith('/gpu'))).toBe(true);
    ms.refuse = { status: 401, error: 'reauth_required' };
    await c.getByTestId('media-moved').getByRole('button', { name: 'Zurück zu Jellyfin' }).click();
    await page.getByRole('alertdialog', { name: 'Zurück zu Jellyfin?' }).getByRole('button', { name: 'Zurück zu Jellyfin' }).click();
    const dlg = page.getByRole('dialog', { name: 'Erneut anmelden' });
    await dlg.getByLabel('Passwort', { exact: true }).fill('hunter2-fixture');
    await dlg.getByRole('button', { name: 'Anmelden' }).click();
    await expect(page.getByRole('region', { name: 'Hinweise' })).toContainText('FriendFlix nutzt wieder dein Jellyfin.', { timeout: 20_000 });
    // refused once, then sent again after the sign-in
    expect(ms.calls.filter((x) => x.p.endsWith('/back'))).toHaveLength(2);
    await expect(c.getByRole('button', { name: 'Erneut umziehen' })).toBeVisible();
  });

  test('after a move: the migrated folders read-only, and a GPU change applies', async ({ page, api }) => {
    const ms = api.admin.media;
    movedMedia(ms);
    api.updater = { ...updaterState(true), downPolls: 0 };
    linkMediaJob(api.updater, ms);
    await page.goto('/admin/settings?tab=media');
    const c = card(page);
    await expect(choices(page).getByRole('radio', { name: /Ferrofin \(eigener\)/ })).toHaveAttribute('aria-checked', 'true');
    // the moved server stays Ferrofin: the other kind is off, with its reason
    await expect(choices(page).getByRole('radio', { name: 'Jellyfin (offiziell, verwaltet)' })).toBeDisabled();
    await expect(c.getByTestId('media-reasons')).toContainText('Nach dem Umzug bleibt der Server Ferrofin.');
    const mig = c.getByTestId('media-migrated');
    await expect(mig.locator('li')).toHaveCount(2);
    await expect(mig.locator('[data-migrated="/movies"]')).toContainText('aus Jellyfin übernommen');
    await expect(mig.locator('[data-migrated="/tv"]')).toContainText('/tv');
    // no field, no remove button: they are Jellyfin's own libraries
    await expect(mig.getByRole('button')).toHaveCount(0);
    await expect(mig.getByRole('textbox')).toHaveCount(0);
    await expect(c.getByText('Noch kein Ordner gewählt.')).toHaveCount(0);
    await c.getByRole('radiogroup', { name: 'Hardware-Beschleunigung' }).getByRole('radio', { name: 'Intel/AMD (VA-API/QSV)' }).click();
    await c.getByTestId('media-apply').click();
    await expect(c.getByTestId('media-job')).toHaveAttribute('data-job-state', 'succeeded', { timeout: 20_000 });
    await expect(c.getByTestId('media-apply-error')).toHaveText('');
    expect(ms.calls.filter((x) => x.p.endsWith('/apply')).map((x) => x.body)).toEqual([
      { kind: 'ferrofin', folders: [], uid: 1000, gid: 1000, gpu: 'dri', mediaGid: null, egress: true },
    ]);
    // the recorded folders stay, the new GPU is deployed
    await expect(mig.locator('li')).toHaveCount(2);
    expect(ms.status.desired).toMatchObject({ gpu: 'dri', migrated: true, folders: [{ target: '/movies', migrated: true }, { target: '/tv', migrated: true }] });
  });

  test('a way back tried again after one that failed: followed to its end, told once', async ({ page, api }) => {
    const ms = api.admin.media;
    movedMedia(ms);
    ms.move.state = { ...ms.move.state, back: 'failed', backError: 'jellyfin_unreachable' };
    await page.goto('/admin/settings?tab=media');
    const moved = card(page).getByTestId('media-moved');
    await expect(moved.getByRole('alert')).toContainText('Dein Jellyfin antwortet nicht');
    await moved.getByRole('button', { name: 'Zurück zu Jellyfin' }).click();
    await page.getByRole('alertdialog', { name: 'Zurück zu Jellyfin?' }).getByRole('button', { name: 'Zurück zu Jellyfin' }).click();
    // the earlier attempt's failure still in the view does not end this one
    await expect(page.getByRole('region', { name: 'Hinweise' })).toContainText('FriendFlix nutzt wieder dein Jellyfin.', { timeout: 20_000 });
    await expect(card(page).getByRole('button', { name: 'Erneut umziehen' })).toBeVisible();
  });

  test('a poll sent before the way back started, answered after it, never ends that way back (its earlier failure)', async ({ page, api }) => {
    test.setTimeout(45_000);
    const ms = api.admin.media;
    movedMedia(ms);
    ms.move.state = { ...ms.move.state, back: 'failed', backError: 'jellyfin_unreachable' };
    await page.goto('/admin/settings?tab=media');
    const moved = card(page).getByTestId('media-moved');
    await expect(moved.getByRole('alert')).toContainText('Dein Jellyfin antwortet nicht');
    // the view as it is now (the earlier attempt failed): what a slow poll would still bring
    const stale = await page.evaluate(() => fetch('/api/admin/mediaserver').then((r) => r.text()));
    let released!: () => void;
    const backDone = new Promise<void>((r) => { released = r; });
    let held = false, staleSent = false;
    // POST /back answers only after the card's next poll went out; that poll is answered after the 202, with the old view
    await page.route('**/api/admin/mediaserver/back', async (route) => {
      held = true;
      await new Promise((r) => setTimeout(r, 2_600));
      await route.fallback();
      setTimeout(released, 50);
    });
    await page.route('**/api/admin/mediaserver', async (route) => {
      if (route.request().method() !== 'GET' || !held || staleSent) return route.fallback();
      staleSent = true;
      await backDone;
      await new Promise((r) => setTimeout(r, 300));
      await route.fulfill({ status: 200, contentType: 'application/json', body: stale });
    });
    await moved.getByRole('button', { name: 'Zurück zu Jellyfin' }).click();
    await page.getByRole('alertdialog', { name: 'Zurück zu Jellyfin?' }).getByRole('button', { name: 'Zurück zu Jellyfin' }).click();
    await expect.poll(() => staleSent, { timeout: 10_000 }).toBe(true);
    // followed to its end and told once, never ended by the stale answer
    await expect(page.getByRole('region', { name: 'Hinweise' })).toContainText('FriendFlix nutzt wieder dein Jellyfin.', { timeout: 20_000 });
    await expect(card(page).getByRole('button', { name: 'Erneut umziehen' })).toBeVisible();
  });

  test('the sheet opened again while its scan runs follows that scan (no second one)', async ({ page, api }) => {
    const ms = api.admin.media;
    movableMedia(ms);
    ms.scanReads = 4;
    await page.goto('/admin/settings?tab=media');
    const c = card(page);
    await c.getByRole('button', { name: 'Von Jellyfin umziehen' }).click();
    const dlg = sheet(page);
    await expect(dlg.getByTestId('move-stage')).toHaveAttribute('data-stage', 'scanning');
    await dlg.getByTestId('move-actions').getByRole('button', { name: 'Abbrechen' }).click();
    await expect(dlg).toHaveCount(0);
    await c.getByRole('button', { name: 'Von Jellyfin umziehen' }).click();
    await expect(dlg.getByTestId('move-summary')).toBeVisible({ timeout: 20_000 });
    expect(ms.calls.filter((x) => x.p.endsWith('/move/scan')).map((x) => x.body)).toEqual([{}, { source: MOVE_SOURCE }]);
  });

  test('after a move: a folder that overlaps a migrated one is named at once and never sent; a free one applies', async ({ page, api }) => {
    const ms = api.admin.media;
    movedMedia(ms);
    await page.goto('/admin/settings?tab=media');
    const c = card(page);
    const list = c.getByTestId('media-browser');
    await list.locator('[data-entry="Filme"]').getByRole('button', { name: 'Wählen' }).click();
    await expect(c.locator('[data-row="Filme"]')).toContainText('Dieser Ordner ist schon aus Jellyfin übernommen.');
    await list.getByRole('button', { name: 'Serien öffnen' }).click();
    await list.locator('[data-entry="Animation"]').getByRole('button', { name: 'Wählen' }).click();
    await expect(c.locator('[data-row="Serien/Animation"]')).toContainText('überschneidet sich mit einem aus Jellyfin übernommenen');
    await c.getByTestId('media-apply').click();
    await expect(c.getByTestId('media-apply-error')).toContainText('Dieser Ordner ist schon aus Jellyfin übernommen.');
    expect(ms.calls.filter((x) => x.p.endsWith('/apply'))).toEqual([]);
    await c.getByRole('button', { name: 'Filme entfernen' }).click();
    await c.getByRole('button', { name: 'Animation entfernen' }).click();
    await c.getByRole('navigation', { name: 'Ordner unter dem Basisordner' }).getByRole('button', { name: 'Basisordner' }).click();
    await list.locator('[data-entry="Musik"]').getByRole('button', { name: 'Wählen' }).click();
    await c.getByTestId('media-apply').click();
    await expect.poll(() => ms.calls.filter((x) => x.p.endsWith('/apply')).map((x) => x.body.folders)).toEqual([[{ rel: 'Musik', name: 'Musik', type: 'movies' }]]);
  });

  test('after a move of the whole base: its row says so and no folder can be added', async ({ page, api }) => {
    const ms = api.admin.media;
    movedMedia(ms);
    ms.status.desired.folders = [{ rel: '', target: '/media', migrated: true }];
    await page.goto('/admin/settings?tab=media');
    const c = card(page);
    await expect(c.getByTestId('media-migrated').locator('[data-migrated="/media"]')).toContainText('der ganze Basisordner, aus Jellyfin übernommen');
    await expect(c.getByTestId('media-browser-note')).toHaveText('Der ganze Basisordner ist schon übernommen – neue Ordner darin sind in Ferrofin schon sichtbar.');
    await expect(c.getByTestId('media-browser').locator('[data-entry="Musik"]')).toBeVisible();
    await expect(c.getByTestId('media-browser').getByRole('button', { name: 'Wählen' })).toHaveCount(0);
  });
  test('a moved server: no Entfernen and no stage 1 switch while the old Jellyfin is there; a backup from before the move does not restore', async ({ page, api }) => {
    const ms = api.admin.media;
    movedMedia(ms);
    ms.status.backups = [
      { id: 'ferrofin-20261124-0900-1.4.0', kind: 'ferrofin', upstream: '1.4.0', at: '2026-11-24T09:00:00.000Z', tag: 'auto', size: 1_048_576 },
      { id: 'ferrofin-20261124-1200-1.5.0', kind: 'ferrofin', upstream: '1.5.0', at: '2026-11-24T12:00:00.000Z', tag: 'manual', size: 1_048_576 },
    ];
    await page.goto('/admin/settings?tab=media');
    const c = card(page);
    const actions = c.getByTestId('media-actions');
    await expect(actions.getByRole('button', { name: 'Stoppen' })).toBeVisible();
    await expect(actions.getByRole('button', { name: 'Entfernen' })).toHaveCount(0);
    // the backup from before the move says why it does not restore; the one after it does
    const old = c.locator('[data-backup="ferrofin-20261124-0900-1.4.0"]');
    await expect(old).toContainText('vor dem Umzug: nicht wiederherstellbar');
    await expect(old.getByRole('button', { name: 'Wiederherstellen' })).toHaveCount(0);
    await expect(old.getByRole('button', { name: 'Herunterladen' })).toBeVisible();
    await expect(c.locator('[data-backup="ferrofin-20261124-1200-1.5.0"]').getByRole('button', { name: 'Wiederherstellen' })).toBeVisible();
    // the external choice points to the way back instead of a switch
    await choices(page).getByRole('radio', { name: 'Bestehender Jellyfin/Plex (Adresse)' }).click();
    await expect(c.getByTestId('media-way-back-only')).toHaveText('Nach dem Umzug geht es oben mit „Zurück zu Jellyfin“ zurück: Dabei startet dein altes Jellyfin wieder.');
    await expect(c.getByRole('button', { name: 'Zum bestehenden Server wechseln' })).toHaveCount(0);
    await expect(c.getByTestId('media-moved').getByRole('button', { name: 'Zurück zu Jellyfin' })).toBeVisible();
    // the old container gone: Entfernen and the switch are back
    ms.move.sourceState = 'missing';
    await page.reload();
    await expect(c.getByTestId('media-actions').getByRole('button', { name: 'Entfernen' })).toBeVisible();
    await choices(page).getByRole('radio', { name: 'Bestehender Jellyfin/Plex (Adresse)' }).click();
    await expect(c.getByTestId('media-way-back-only')).toHaveCount(0);
    await expect(c.locator('.ext').getByRole('button', { name: 'Zum bestehenden Server wechseln' })).toBeVisible();
    expect(ms.calls.filter((x) => x.p.endsWith('/action') || x.p.endsWith('/mode'))).toEqual([]);
  });

  test('an aborted move\'s copy is removed with Entfernen, its data switch on', async ({ page, api }) => {
    const ms = api.admin.media;
    movableMedia(ms);
    ms.status.moveCopy = true;
    ms.move = { ...ms.move, state: { phase: 'failed', error: 'move_aborted', jobId: '0123456789abcd07', startedAt: '2026-11-24T09:50:00.000Z', step: null, abort: false, failedIn: 'copying' } };
    await page.goto('/admin/settings?tab=media');
    const c = card(page);
    await c.getByTestId('media-remove-external').click();
    const dlg = page.getByRole('alertdialog', { name: 'Medienserver entfernen?' });
    await expect(dlg).toContainText('Die Daten eines abgebrochenen Umzugs (die Kopie deines Jellyfin) werden gelöscht.');
    const data = dlg.getByRole('switch', { name: 'Daten löschen' });
    await expect(data).toHaveAttribute('aria-checked', 'true');
    await expect(data).toBeDisabled();
    const remove = dlg.getByRole('button', { name: 'Entfernen' });
    await expect(remove).toBeDisabled();
    await dlg.getByLabel('Zur Bestätigung „Ferrofin“ eintippen').fill('Ferrofin');
    await remove.click();
    await expect(dlg).toHaveCount(0);
    expect(ms.calls.filter((x) => x.p.endsWith('/action')).map((x) => x.body)).toEqual([{ op: 'remove', data: true }]);
    await expect(c.getByTestId('media-remove-external')).toHaveCount(0);
  });
});

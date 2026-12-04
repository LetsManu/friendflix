// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from '../fixtures.js';
import { SERVER_IDS, result, syscheckHealthy, syscheckOk, syscheckTroubled, syscheckTroubledEncoder, syscheckWith, type MockLine } from '../mocks/syscheck.js';
import { browserLinesHoldStill, gateSyscheck, listHoldsNothingBelow } from './syscheck-helpers.js';

/** the catalogue in display order (backend/src/syscheck/types.ts CHECK_IDS) */
const CATALOGUE = [
  'core.publicUrl', 'core.database', 'core.redis', 'core.redisPersistence', 'core.gateway', 'core.disk.downloads', 'core.disk.previews', 'core.disk.database', 'core.env', 'core.mail',
  'signin.oidc', 'signin.authentik', 'signin.flows', 'signin.issuerHost', 'signin.passkeys', 'signin.mail',
  'media.server', 'media.managed', 'media.requests', 'media.tmdb', 'media.omdb', 'media.playback', 'media.encoder',
  'livetv.container', 'livetv.encoder', 'livetv.sources', 'livetv.guides',
  'updates.updater', 'updates.path', 'updates.portainer',
  'proxy.forwardedProto', 'proxy.peer', 'proxy.websocket', 'proxy.buffering', 'proxy.upload', 'proxy.headers',
];

test.describe('Systemcheck on Admin → Status', () => {
  test.beforeEach(({ api }) => {
    api.asAdmin = true;
    api.syscheck.result = syscheckTroubled();
  });

  test('shows six groups and every catalogue line in order', async ({ page, api }) => {
    let release!: () => void;
    api.syscheck.probes.hold = new Promise((r) => { release = r; }); // the browser checks wait: their lines count as not checked
    await page.goto('/admin/status');
    const sc = page.locator('#systemcheck');
    await expect(sc.getByRole('heading', { level: 2, name: 'Systemcheck' })).toBeVisible();
    await expect(sc.getByRole('group')).toHaveCount(6);
    await expect(sc.getByRole('group').locator('h3')).toHaveText(['Grundlagen', 'Anmeldung', 'Medien', 'Live-TV', 'Updates', 'Reverse Proxy']);
    await expect(sc.locator('li[data-id][data-status="problem"]')).toHaveCount(2);
    expect(await sc.locator('li[data-id]').evaluateAll((els) => els.map((e) => e.getAttribute('data-id')))).toEqual(CATALOGUE);
    // lines the server does not answer yet are "Nicht geprüft", never empty or raw
    await expect(sc.locator('li[data-id="updates.path"]')).toContainText('Nicht geprüft');
    await expect(sc).not.toContainText(/core\.|signin\.|\{|undefined/);
    // the counts: problems first, every pill with icon + word
    await expect(sc.locator('.counts')).toContainText('2 Probleme');
    await expect(sc.locator('.counts')).toContainText('1 Warnung');
    // the pills count what the list shows, the lines without a result included
    await expect(sc.locator('.counts')).toContainText('13 nicht geprüft');
    for (const pill of await sc.locator('.pill').all()) await expect(pill.locator('svg')).toHaveCount(1);
    // once the browser checks are back, three of their four lines are counted (the upload waits for a Live-TV answer)
    release();
    await expect(sc.locator('li[data-id="proxy.headers"][data-status="ok"]')).toHaveCount(1);
    await expect(sc.locator('.counts')).toContainText('10 nicht geprüft');
  });

  test('browser lines show wird geprüft… then their result', async ({ page, api }) => {
    let release!: () => void;
    api.syscheck.probes.hold = new Promise((r) => { release = r; });
    api.syscheck.result = result([...syscheckOk().lines, { id: 'livetv.container', status: 'ok' }]);
    await page.goto('/admin/status');
    const sc = page.locator('#systemcheck');
    await expect(sc.locator('li[data-id="core.database"] .pill.ok')).toBeVisible();
    for (const id of ['proxy.websocket', 'proxy.buffering', 'proxy.upload']) await expect(sc.locator(`li[data-id="${id}"]`)).toContainText('wird geprüft…');
    // the headers are read from the page itself (no probe to hold): it may already be back
    const before = (await sc.boundingBox())!;
    release();
    for (const id of ['proxy.websocket', 'proxy.buffering', 'proxy.upload', 'proxy.headers']) await expect(sc.locator(`li[data-id="${id}"] .pill.ok`)).toHaveText('In Ordnung');
    await expect(sc).not.toContainText('wird geprüft…');
    // ok lines are compact rows like the running ones: the list keeps its height
    expect(Math.abs((await sc.boundingBox())!.height - before.height)).toBeLessThanOrEqual(1);
    expect(api.syscheck.probes).toMatchObject({ drips: 1, uploads: 1, sockets: 1 });
  });

  test('without Live TV the upload line is not set up at once and nothing is uploaded', async ({ page, api }) => {
    api.syscheck.result = result([...syscheckOk().lines, { id: 'livetv.container', status: 'not_set_up', cause: 'livetv_not_set', fix: 'livetv_not_set', href: '/admin/livetv' }]);
    await page.goto('/admin/status');
    const up = page.locator('#systemcheck li[data-id="proxy.upload"]');
    await expect(up.locator('.pill.muted')).toHaveText('Nicht eingerichtet');
    await expect(up).toContainText('Wird nur mit Live-TV geprüft');
    await expect(page.locator('#systemcheck li[data-id="proxy.headers"] .pill.ok')).toBeVisible();
    expect(api.syscheck.probes.uploads).toBe(0);
  });

  test('a remembered answer that did not know Live TV: once the fresh one says installed, the upload is checked without Jetzt prüfen', async ({ page, api }) => {
    await page.goto('/admin/status'); // remembers an answer without a Live-TV line
    await expect(page.locator('#systemcheck li[data-id="proxy.headers"] .pill.ok')).toBeVisible();
    expect(api.syscheck.probes.uploads).toBe(0);
    api.syscheck.result = result([...syscheckOk().lines, { id: 'livetv.container', status: 'ok' }]);
    await page.reload();
    const up = page.locator('#systemcheck li[data-id="proxy.upload"]');
    await expect(up.locator('.pill.ok')).toHaveText('In Ordnung');
    // a pass says what it proved: 2 MB, not the full limit
    await expect(up).toContainText('Upload-Grenze (nur mit 2 MB geprüft)');
    expect(api.syscheck.probes.uploads).toBe(1);
  });

  test('a remembered answer with Live TV that the fresh one no longer has: the upload line ends not set up', async ({ page, api }) => {
    api.syscheck.result = result([...syscheckOk().lines, { id: 'livetv.container', status: 'ok' }]);
    await page.goto('/admin/status');
    const up = page.locator('#systemcheck li[data-id="proxy.upload"]');
    await expect(up.locator('.pill.ok')).toBeVisible();
    api.syscheck.result = result([...syscheckOk().lines, { id: 'livetv.container', status: 'not_set_up', cause: 'livetv_not_set', fix: 'livetv_not_set', href: '/admin/livetv' }]);
    const release = await gateSyscheck(page);
    await page.reload();
    await expect(page.locator('#systemcheck li[data-id="core.database"] .pill.ok')).toBeVisible(); // the remembered answer
    release();
    await expect(up.locator('.pill.muted')).toHaveText('Nicht eingerichtet');
    await page.waitForLoadState('networkidle');
    await expect(up.locator('.pill.muted')).toHaveText('Nicht eingerichtet');
  });

  test.describe('upload limit', () => {
    test.use({ allowedConsole: /status of 413/ });
    test('a mocked 413 on the probe upload shows the upload warning with the Anleitung link', async ({ page, api }) => {
      api.syscheck.result = result([...syscheckOk().lines, { id: 'livetv.container', status: 'ok' }]);
      api.syscheck.probes.uploadStatus = 413;
      await page.goto('/admin/status');
      const up = page.locator('#systemcheck li[data-id="proxy.upload"]');
      await expect(up.locator('.pill.warn')).toHaveText('Warnung');
      await expect(up).toContainText('Der Proxy lässt nur kleine Uploads durch');
      await expect(up).toContainText('bis 300 MB');
      const docs = up.getByRole('link', { name: /Anleitung/ });
      await expect(docs).toHaveAttribute('href', 'https://github.com/LetsManu/friendflix/blob/main/docs/setup.md#6-nginx-proxy-manager-portal-proxy-host');
      await expect(docs).toHaveAttribute('target', '_blank');
      await expect(page.locator('#systemcheck .counts')).toContainText('1 Warnung');
    });
  });

  test('a proxy that buffers /media/ shows the buffering warning', async ({ page, api }) => {
    api.syscheck.probes.dripDelayMs = 1_600; // the whole answer at once, after the pause
    await page.goto('/admin/status');
    const buf = page.locator('#systemcheck li[data-id="proxy.buffering"]');
    await expect(buf.locator('.pill.warn')).toHaveText('Warnung', { timeout: 10_000 });
    await expect(buf).toContainText('Der Proxy puffert Videos');
  });

  test('a problem line shows cause, fix and Zur Einstellung linking to the setting', async ({ page }) => {
    await page.goto('/admin/status');
    const line = page.locator('#systemcheck li[data-id="signin.authentik"]');
    await expect(line.locator('.pill.err')).toHaveText('Problem');
    await expect(line).toContainText('Authentik-API');
    await expect(line).toContainText('Authentik lehnt das Dienst-Token ab.');
    await expect(line).toContainText('Ein neues Dienst-Token eintragen');
    await expect(line.getByRole('link', { name: 'Zur Einstellung' })).toHaveAttribute('href', '/admin/settings?setting=AUTHENTIK_API_TOKEN');
    // an ok line is one compact row without actions
    const ok = page.locator('#systemcheck li[data-id="core.database"]');
    await expect(ok.locator('.pill.ok')).toHaveText('In Ordnung');
    await expect(ok.getByRole('link')).toHaveCount(0);
  });

  test('Zur Einstellung opens the setting on its tab, in view and highlighted', async ({ page }) => {
    await page.goto('/admin/status');
    await page.locator('#systemcheck li[data-id="signin.authentik"]').getByRole('link', { name: 'Zur Einstellung' }).click();
    await expect(page).toHaveURL(/\/admin\/settings\?tab=signin$/);
    await expect(page.getByRole('tab', { name: 'Anmeldung' })).toHaveAttribute('aria-selected', 'true');
    const row = page.locator('#setting-AUTHENTIK_API_TOKEN');
    await expect(row).toHaveAttribute('data-flash', 'static');
    await expect(row).toBeInViewport();
  });

  /** every Stage-1 line ok plus one Live-TV encoder line (syscheckWith keeps the Stage-1 ids only) */
  const withEncoder = (l: MockLine) => result([...SERVER_IDS.map((id) => ({ id, status: 'ok' as const })), l]);

  test('the Live-TV GPU warning leads to the switch ("Zur Einstellung"), never to a COMPOSE_FILE edit', async ({ page, api }) => {
    Object.assign(api.admin.livetv, { installed: true, wanted: true, ltState: 'enabled' });
    api.syscheck.result = withEncoder({ id: 'livetv.encoder', status: 'warning', cause: 'gpu_needs_overlay', fix: 'gpu_needs_overlay', settingKey: 'LIVETV_GPU', settingGroup: 'livetv', docs: 'livetv.md#gpu' });
    await page.goto('/admin/status');
    const line = page.locator('#systemcheck li[data-id="livetv.encoder"]');
    await expect(line).toContainText('Der Medienserver nutzt die Grafikeinheit, Live-TV noch nicht');
    await expect(line).toContainText('Unter Live-TV → Einstellungen die Grafikeinheit für Live-TV einschalten.');
    await expect(line).not.toContainText('COMPOSE_FILE');
    const link = line.getByRole('link', { name: 'Zur Einstellung' });
    await expect(link).toHaveAttribute('href', '/admin/livetv?tab=settings&setting=LIVETV_GPU');
    await link.click();
    await expect(page).toHaveURL(/\/admin\/livetv\?tab=settings$/);
    await expect(page.locator('#setting-LIVETV_GPU')).toHaveAttribute('data-flash', 'static');
  });

  test('the chosen Live-TV GPU that is not used: the updater\'s reason, and the way to the switch', async ({ page, api }) => {
    api.syscheck.result = withEncoder({ id: 'livetv.encoder', status: 'warning', cause: 'gpu_switch_nvidia', fix: 'gpu_switch', settingKey: 'LIVETV_GPU', settingGroup: 'livetv', docs: 'livetv.md#gpu' });
    await page.goto('/admin/status');
    const line = page.locator('#systemcheck li[data-id="livetv.encoder"]');
    await expect(line).toContainText('Für Live-TV ist NVIDIA gewählt, aber Docker hat kein NVIDIA Container Toolkit');
    await expect(line).toContainText('Unter Live-TV → Einstellungen die Grafikeinheit prüfen und noch einmal übernehmen (siehe Anleitung).');
    await expect(line.getByRole('link', { name: 'Zur Einstellung' })).toHaveAttribute('href', '/admin/livetv?tab=settings&setting=LIVETV_GPU');
  });

  test('a setting from the environment says so; docs open the guide in a new tab', async ({ page, api }) => {
    api.syscheck.result = syscheckWith([
      { id: 'core.publicUrl', status: 'warning', cause: 'public_url_http', fix: 'public_url_http', settingKey: 'PUBLIC_URL', settingGroup: 'general', locked: true },
      { id: 'core.env', status: 'warning', cause: 'removed_env', fix: 'removed_env', params: { n: 2 }, docs: 'operations.md' },
    ]);
    await page.goto('/admin/status');
    const pub = page.locator('#systemcheck li[data-id="core.publicUrl"]');
    await expect(pub).toContainText('PUBLIC_URL steht in der .env');
    await expect(pub.getByRole('link', { name: 'Zur Einstellung' })).toHaveAttribute('href', '/admin/settings?setting=PUBLIC_URL');
    const docs = page.locator('#systemcheck li[data-id="core.env"]').getByRole('link', { name: /Anleitung/ });
    await expect(docs).toHaveAttribute('href', 'https://github.com/LetsManu/friendflix/blob/main/docs/operations.md');
    await expect(docs).toHaveAttribute('target', '_blank');
    await expect(docs).toHaveAttribute('rel', /noopener/);
  });

  test('a not_set_up line is neutral and has no red pill', async ({ page }) => {
    await page.goto('/admin/status');
    const line = page.locator('#systemcheck li[data-id="media.requests"]');
    await expect(line.locator('.pill.muted')).toHaveText('Nicht eingerichtet');
    await expect(line.locator('.pill.err, .pill.warn')).toHaveCount(0);
    await expect(line).toContainText('Kein Wunsch-Dienst eingerichtet.');
    await expect(line.getByRole('link', { name: 'Zur Einstellung' })).toHaveAttribute('href', '/admin/settings?setting=REQUESTS_URL');
  });

  test('Jetzt prüfen sends refresh=1, shows the new state and time, and reloads the banner', async ({ page, api }) => {
    api.syscheck.result = syscheckTroubled('2026-11-14T08:05:00.000Z');
    await page.goto('/admin/status');
    const sc = page.locator('#systemcheck');
    await expect(sc.locator('li[data-id="media.server"] .pill.err')).toBeVisible();
    const before = await sc.locator('.at').innerText();
    api.syscheck.refreshed = syscheckOk('2026-11-14T09:47:00.000Z');
    const bannerCalls = api.admin.bannerCalls;
    await sc.getByRole('button', { name: 'Jetzt prüfen' }).click();
    await expect(sc.locator('li[data-id="media.server"] .pill.ok')).toBeVisible();
    await expect(sc.locator('.at')).not.toHaveText(before);
    await expect(sc.locator('.counts')).toContainText('0 Probleme');
    await expect(sc.locator('.counts .pill.err')).toHaveCount(0);
    expect(api.syscheck.calls.filter((q) => q === '?refresh=1')).toHaveLength(1);
    await expect.poll(() => api.admin.bannerCalls).toBeGreaterThan(bannerCalls);
  });

  test.describe('rate limit', () => {
    test.use({ allowedConsole: /status of 429/ });
    test('429 keeps the list and shows the toast', async ({ page, api }) => {
      await page.goto('/admin/status');
      const sc = page.locator('#systemcheck');
      await expect(sc.locator('li[data-id="signin.authentik"] .pill.err')).toBeVisible();
      api.syscheck.refreshStatus = 429;
      await sc.getByRole('button', { name: 'Jetzt prüfen' }).click();
      await expect(page.getByRole('region', { name: 'Hinweise' }).getByText('Zu oft geprüft: bitte in einer Minute noch einmal.')).toBeVisible();
      await expect(sc.locator('li[data-id="signin.authentik"] .pill.err')).toBeVisible();
      await expect(sc.locator('li[data-id]')).toHaveCount(CATALOGUE.length);
    });
  });

  test('skeleton and loaded list have the same height (healthy install, HEVC row held from the start)', async ({ page, api }) => {
    api.syscheck.result = syscheckHealthy();
    const release = await gateSyscheck(page);
    await page.goto('/admin/status');
    const sc = page.locator('#systemcheck');
    await expect(sc.locator('li[data-id] .skeleton').first()).toBeVisible();
    await expect(sc.locator('li[data-id]')).toHaveCount(CATALOGUE.length);
    const before = (await sc.boundingBox())!;
    release();
    await expect(sc.locator('li[data-id="core.database"] .pill.ok')).toBeVisible();
    await expect(sc.locator('li[data-id="media.encoder"]').getByRole('button', { name: 'HEVC jetzt prüfen' })).toBeVisible();
    await expect(sc.locator('li[data-id] .skeleton')).toHaveCount(0);
    const after = (await sc.boundingBox())!;
    expect(Math.abs(after.height - before.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(1);
  });

  test('cold load with problems and the HEVC row: nothing below the list renders before it, then the disks never move', async ({ page, api }) => {
    api.syscheck.result = syscheckTroubledEncoder();
    await listHoldsNothingBelow(page);
  });

  test('a second visit shows the last answer at once and revalidates without moving anything', async ({ page, api }) => {
    api.syscheck.result = syscheckTroubledEncoder();
    await page.goto('/admin');
    await expect(page.getByRole('region', { name: 'Systemzustand' }).getByRole('link', { name: /Systemcheck/ })).toContainText('2 Probleme');
    const release = await gateSyscheck(page);
    await page.getByRole('region', { name: 'Systemzustand' }).getByRole('link', { name: /Systemcheck/ }).click();
    const sc = page.locator('#systemcheck');
    // still waiting for the server: the remembered answer is on screen, the cards below too
    await expect(sc.locator('li[data-id="signin.authentik"] .pill.err')).toBeVisible();
    const disks = page.getByRole('region', { name: 'Speicher' });
    await expect(disks.getByRole('listitem').first()).toBeVisible();
    const top = (await disks.boundingBox())!.y;
    release();
    await expect.poll(() => api.syscheck.calls.length).toBe(2);
    await page.waitForLoadState('networkidle');
    expect(Math.abs((await disks.boundingBox())!.y - top)).toBeLessThanOrEqual(1);
  });

  test('a failing browser line (proxy headers) never pushes the cards below down: cold, and on the next visit', async ({ page }) => {
    await browserLinesHoldStill(page);
  });

  test('every encoder advice says what is wrong and how to fix it', async ({ page, api }) => {
    api.syscheck.result = syscheckTroubledEncoder();
    await page.goto('/admin/status');
    const enc = page.locator('#systemcheck li[data-id="media.encoder"]');
    await expect(enc).toContainText('Der HEVC-Test hat kein HEVC-Video geliefert.');
    await expect(enc.locator('.adv li')).toHaveCount(2);
    await expect(enc.locator('.adv li').nth(0)).toContainText('Tone-Mapping ist aus');
    await expect(enc.locator('.adv li').nth(0)).toContainText('„Tone-Mapping aktivieren“ einschalten');
    await expect(enc.locator('.adv li').nth(1)).toContainText('Dave750');
  });

  test('Details of a sign-in line scrolls to the sign-in card (#login)', async ({ page }) => {
    await page.goto('/admin/status');
    const details = page.locator('#systemcheck li[data-id="signin.flows"]').getByRole('link', { name: 'Details' });
    await expect(details).toHaveAttribute('href', '/admin/status#login');
    await expect(page.locator('#systemcheck li[data-id="signin.flows"]')).toContainText('Der Ablauf „Passwort vergessen“ fehlt bei Authentik.');
    await expect(page.locator('#systemcheck li[data-id="signin.flows"]')).toContainText('Dazu 1 weiterer Hinweis auf der Anmelde-Karte.');
    await details.click();
    await expect(page).toHaveURL(/\/admin\/status#login$/);
    await expect(page.getByRole('region', { name: 'Anmeldung', exact: true })).toBeInViewport();
  });

  test.describe('load failure', () => {
    test.use({ allowedConsole: /status of 500/ });
    test('a failing first load says so, keeps the rows and retries', async ({ page, api }) => {
      api.syscheck.status = 500;
      await page.goto('/admin/status');
      const sc = page.locator('#systemcheck');
      const alert = sc.getByRole('alert');
      await expect(alert).toContainText('Der Systemcheck konnte nicht geladen werden.');
      await expect(sc.locator('li[data-id]')).toHaveCount(CATALOGUE.length);
      api.syscheck.status = null;
      await alert.getByRole('button', { name: 'Erneut versuchen' }).click();
      await expect(sc.locator('li[data-id="signin.authentik"] .pill.err')).toBeVisible();
      await expect(alert).toBeHidden();
    });
  });

  test.describe('a failing poll', () => {
    test.use({ allowedConsole: /status of 500/ });
    test('keeps the list and says "Stand von …" in the same place: nothing moves', async ({ page, api }) => {
      await page.clock.install();
      await page.goto('/admin/status');
      const sc = page.locator('#systemcheck');
      await expect(sc.locator('li[data-id="signin.authentik"] .pill.err')).toBeVisible();
      // both texts share one cell (the longer sets its width); only one is visible
      const now = sc.locator('.at > span').filter({ hasText: 'geprüft um' });
      const old = sc.locator('.at > .stale');
      await expect(now).toBeVisible();
      await expect(old).toBeHidden();
      const head = (await sc.locator('.sh').boundingBox())!;
      const list = (await sc.locator('.groups').boundingBox())!;
      api.syscheck.status = 500;
      await page.clock.fastForward('00:31');
      await expect(old).toBeVisible();
      await expect(old).toContainText(/^Stand von \d{2}:\d{2} \(veraltet\)$/);
      await expect(now).toBeHidden();
      await expect(sc.locator('li[data-id="signin.authentik"] .pill.err')).toBeVisible();
      expect((await sc.locator('.sh').boundingBox())!.height).toBeCloseTo(head.height, 0);
      expect((await sc.locator('.groups').boundingBox())!.y).toBeCloseTo(list.y, 0);
      // the next good answer drops the hint again
      api.syscheck.status = null;
      await page.clock.fastForward('00:31');
      await expect(old).toBeHidden();
      await expect(now).toBeVisible();
    });
  });

  test('page HTML never shows a secret-looking value or an internal host', async ({ page }) => {
    await page.goto('/admin/status');
    await expect(page.locator('#systemcheck li[data-id="media.server"] .pill.err')).toBeVisible();
    const html = await page.locator('#systemcheck').innerHTML();
    expect(html).not.toMatch(/http:\/\/|jellyfin:8096|sekret/);
  });
});

test.describe('Systemcheck summary on the admin overview', () => {
  test.beforeEach(({ api }) => { api.asAdmin = true; });

  test('overview shows "2 Probleme" first in the strip and links to /admin/status#systemcheck', async ({ page, api }) => {
    api.syscheck.result = syscheckTroubled();
    await page.goto('/admin');
    const strip = page.getByRole('region', { name: 'Systemzustand' });
    const item = strip.getByRole('link', { name: /Systemcheck/ });
    await expect(item).toContainText('2 Probleme');
    await expect(item.locator('.pill.err svg')).toHaveCount(1);
    await expect(item).toHaveAttribute('href', '/admin/status#systemcheck');
    await expect(strip.getByRole('listitem').first()).toContainText('Systemcheck');
    // never a fresh run from the overview: the cached answer only
    expect(api.syscheck.calls).toEqual(['']);
    await item.click();
    await expect(page).toHaveURL(/\/admin\/status#systemcheck$/);
    await expect(page.locator('#systemcheck')).toBeInViewport();
  });

  test('warnings only → "1 Warnung"; only not_set_up lines → "Alles in Ordnung"', async ({ page, api }) => {
    api.syscheck.result = syscheckWith([{ id: 'media.requests', status: 'warning', cause: 'requests_down', fix: 'requests_down', settingKey: 'REQUESTS_URL' }]);
    await page.goto('/admin');
    const item = page.getByRole('region', { name: 'Systemzustand' }).getByRole('link', { name: /Systemcheck/ });
    await expect(item.locator('.pill.warn')).toHaveText('1 Warnung');
    api.syscheck.result = syscheckWith([
      { id: 'media.requests', status: 'not_set_up', cause: 'requests_not_set', fix: 'requests_not_set', settingKey: 'REQUESTS_URL' },
      { id: 'media.tmdb', status: 'not_set_up', cause: 'source_not_set', fix: 'source_not_set', settingKey: 'TMDB_API_KEY' },
      { id: 'signin.passkeys', status: 'not_set_up', cause: 'passkeys_off', fix: 'passkeys_off', settingKey: 'PASSKEYS_IN_APP' },
    ]);
    await page.reload();
    await expect(item.locator('.pill.ok')).toHaveText('Alles in Ordnung');
  });

  test.describe('failing', () => {
    test.use({ allowedConsole: /status of 500/ });
    test('systemcheck 500 → muted "unbekannt", the other strip items still render', async ({ page, api }) => {
      api.syscheck.status = 500;
      await page.goto('/admin');
      const strip = page.getByRole('region', { name: 'Systemzustand' });
      const item = strip.getByRole('link', { name: /Systemcheck/ });
      await expect(item.locator('.pill.muted')).toHaveText('Unbekannt');
      await expect(strip.getByRole('link', { name: /Medienserver/ })).toBeVisible();
      await expect(strip.getByRole('link', { name: /Version/ })).toBeVisible();
    });
  });
});

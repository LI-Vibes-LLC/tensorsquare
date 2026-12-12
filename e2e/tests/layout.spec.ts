// Layout: on the phone, no horizontal page scroll on any captured page (tests/hc.ts PAGES), and every navigation
// destination reachable by a visible control; at both viewports, the top bar's switch between the TensorSquare and
// TensorBank apps is there and works both ways (the owner's fixed requirement). Violations fail. Results:
// e2e/out/layout-<project>.json (merged at the end).
import path from 'node:path';
import { appSwitch, expect, landed, open, openCaptured, outDir, PAGES, settle, test, writeJson } from './hc';

// The navigation's destinations (apps/web/src/destinations.ts SCREENS, and TensorBank through the apps
// switch). A redesign may regroup them, but each must stay reachable from the navigation by a visible control.
const NAV: [string, string][] = [
  ['Today', '/'],
  ['Conversations', '/conversations'],
  ['Work', '/work'],
  ['Agents', '/agents'],
  ['Connections', '/connections'],
  ['Schedules', '/schedules'],
  ['Invites', '/invites'],
  ['Roads', '/roads'],
  ['Presence', '/presence'],
  ['Publish', '/publish'],
  ['Activity', '/activity'],
  ['Setup', '/setup'],
  ['Settings', '/settings'],
  ['TensorBank', '/bank/library'],
  // TensorHall (H0), through the apps switch: the demo has it on.
  ['TensorHall', '/hall'],
];

for (const [i, p] of PAGES.entries()) {
  if (p.shotOnly) continue;
  test(`no horizontal scroll: ${p.name}`, async ({ page }, info) => {
    test.skip(info.project.name !== 'phone', 'phone layout checks only');
    test.skip(p.only === 'desktop', 'desktop only');
    await openCaptured(page, p, 'dark');
    const m = await page.evaluate(() => {
      const doc = document.scrollingElement!;
      const vw = doc.clientWidth;
      const describe = (el: Element) => {
        const label = el.getAttribute('aria-label') || el.getAttribute('role') || '';
        const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
        return `${el.tagName.toLowerCase()}${label ? `[${label}]` : ''} "${text}"`;
      };
      // For diagnosis: elements reaching past the right edge, and inner containers that scroll sideways.
      const wide: string[] = [];
      const inner: string[] = [];
      for (const el of Array.from(document.body.querySelectorAll('*'))) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.right > vw + 1 && wide.length < 12) wide.push(`${describe(el)} right=${Math.round(r.right)}`);
        const s = getComputedStyle(el);
        if ((s.overflowX === 'auto' || s.overflowX === 'scroll') && el.scrollWidth > el.clientWidth + 1 && inner.length < 12) {
          inner.push(`${describe(el)} ${el.scrollWidth}>${el.clientWidth}`);
        }
      }
      return { scrollWidth: doc.scrollWidth, clientWidth: vw, wide, innerScrollers: inner };
    });
    const ok = m.scrollWidth <= m.clientWidth + 1;
    writeJson(path.join(outDir(info, 'parts', `layout-${info.project.name}`), `scroll-${String(i).padStart(2, '0')}-${p.name}.json`), {
      check: 'no-horizontal-scroll',
      page: p.name,
      url: p.url,
      ok,
      ...m,
    });
    info.annotations.push({ type: 'layout', description: JSON.stringify({ page: p.name, ok, scrollWidth: m.scrollWidth, clientWidth: m.clientWidth }) });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    expect(m.scrollWidth, `${p.name}: the page scrolls sideways (${m.scrollWidth} > ${m.clientWidth}); reaching past the edge: ${m.wide.slice(0, 5).join('; ')}`).toBeLessThanOrEqual(
      m.clientWidth + 1,
    );
  });
}

test('main navigation reachable', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone', 'phone layout checks only');
  test.setTimeout(5 * 60_000);
  const results: { label: string; path: string; ok: boolean; via: string[]; note?: string }[] = [];
  for (const [label, dest] of NAV) {
    // Start on a page that is in the app but is not itself a destination (a credential link without its token).
    await open(page, '/enter-secret');
    // A visible link to the destination in a navigation landmark or the banner; otherwise open a collapsed toggle there
    // (the Menu, a folded section), one at a time, and look again.
    const find = () =>
      page.evaluate((d) => {
        document.querySelectorAll('[data-hc-nav]').forEach((e) => e.removeAttribute('data-hc-nav'));
        const visible = (el: Element) => {
          const r = el.getBoundingClientRect();
          const cv = (el as HTMLElement & { checkVisibility?: (o: object) => boolean }).checkVisibility;
          return r.width >= 1 && r.height >= 1 && (cv ? cv.call(el, { checkOpacity: true, checkVisibilityCSS: true }) : true);
        };
        const scopes = Array.from(document.querySelectorAll('nav, [role="navigation"], header, [role="banner"]'));
        for (const s of scopes) {
          for (const a of Array.from(s.querySelectorAll('a[href]'))) {
            if (new URL((a as HTMLAnchorElement).href).pathname === d && visible(a)) {
              a.setAttribute('data-hc-nav', 'link');
              return { link: true, toggle: null as string | null };
            }
          }
        }
        for (const s of scopes) {
          for (const b of Array.from(s.querySelectorAll('[aria-expanded="false"]'))) {
            if (visible(b) && !b.hasAttribute('data-hc-tried')) {
              b.setAttribute('data-hc-nav', 'toggle');
              b.setAttribute('data-hc-tried', '1');
              return { link: false, toggle: (b.getAttribute('aria-label') || b.textContent || '').trim() };
            }
          }
        }
        return { link: false, toggle: null };
      }, dest);
    const via: string[] = [];
    let ok = false;
    let note: string | undefined;
    for (let step = 0; step < 6; step++) {
      const f = await find();
      if (f.link) {
        try {
          await page.locator('[data-hc-nav="link"]').click({ timeout: 5000 });
          // TensorBank is another app: a full page load.
          if (dest.startsWith('/bank')) await page.waitForURL((u) => u.pathname === dest, { timeout: 15_000 }).catch(() => undefined);
          await settle(page, 150);
          ok = new URL(page.url()).pathname === dest;
          if (!ok) note = `the link went to ${new URL(page.url()).pathname}`;
        } catch (e) {
          note = `the link could not be clicked: ${String(e).split('\n')[0]}`;
        }
        break;
      }
      if (!f.toggle) {
        note = 'no visible control';
        break;
      }
      via.push(f.toggle);
      await page.locator('[data-hc-nav="toggle"]').click({ timeout: 5000 });
      await settle(page, 150);
    }
    results.push({ label, path: dest, ok, via, ...(note ? { note } : {}) });
  }
  const failed = results.filter((r) => !r.ok);
  writeJson(path.join(outDir(info, 'parts', `layout-${info.project.name}`), 'nav-reachable.json'), { check: 'nav-reachable', ok: !failed.length, results });
  info.annotations.push({ type: 'layout', description: JSON.stringify({ check: 'nav-reachable', ok: !failed.length, failed: failed.map((f) => f.label) }) });
  expect(failed, 'navigation destinations without a visible control').toEqual([]);
});

// The owner's fixed requirement: the top bar keeps its switch between the two apps. From the Square: the switch is a
// navigation landmark named Apps, visible, with both apps, the Square marked current; TensorBank opens TensorBank (its own
// screen, a full page load); from there the same switch, with TensorBank marked current, brings the Square back.
test('app switch present and working', async ({ page }, info) => {
  const steps: { step: string; ok: boolean; detail?: string }[] = [];
  const check = (step: string, ok: boolean, detail?: string) => steps.push({ step, ok, ...(detail ? { detail } : {}) });
  const current = async () => ((await appSwitch(page).locator('[aria-current]').first().textContent().catch(() => null)) ?? '').replace(/\s+/g, ' ').trim() || null;
  await open(page, '/agents');
  const sw = appSwitch(page);
  check('the switch shows on a Square screen', await sw.isVisible().catch(() => false));
  check('it offers TensorSquare', await sw.getByRole('link', { name: /TensorSquare/ }).isVisible().catch(() => false));
  check('it offers TensorBank', await sw.getByRole('link', { name: /TensorBank/ }).isVisible().catch(() => false));
  check('TensorSquare is marked current', /TensorSquare/.test((await current()) ?? ''), `current: ${await current()}`);
  try {
    await sw.getByRole('link', { name: /TensorBank/ }).click({ timeout: 5000 });
    await page.waitForURL(/\/bank(\/|$)/, { timeout: 20_000 });
    await landed(page);
    check('TensorBank opens TensorBank', new URL(page.url()).pathname.startsWith('/bank'), new URL(page.url()).pathname);
    check('the switch shows in TensorBank', await appSwitch(page).isVisible().catch(() => false));
    check('TensorBank is marked current there', /TensorBank/.test((await current()) ?? ''), `current: ${await current()}`);
    await appSwitch(page).getByRole('link', { name: /TensorSquare/ }).click({ timeout: 5000 });
    await page.waitForURL((u) => !u.pathname.startsWith('/bank'), { timeout: 20_000 });
    await landed(page);
    check('TensorSquare brings the Square back', !new URL(page.url()).pathname.startsWith('/bank'), new URL(page.url()).pathname + new URL(page.url()).search);
  } catch (e) {
    check('switching', false, String((e as Error).message).split('\n')[0]);
  }
  const ok = steps.every((s) => s.ok);
  writeJson(path.join(outDir(info, 'parts', `layout-${info.project.name}`), 'app-switch.json'), { check: 'app-switch', ok, steps });
  info.annotations.push({ type: 'layout', description: JSON.stringify({ check: 'app-switch', ok }) });
  expect(steps.filter((s) => !s.ok), 'the app switch').toEqual([]);
});

// TensorHall (H0), AC-H02: with the Hall on, the top bar shows three apps in order (TensorSquare, TensorBank, TensorHall:
// the owner's fixed order, "Square | Bank | Hall"); switching between the Square and the Hall is a move within one app (no page load), the
// browser tab says which; the Hall goes back to its last screen; and TensorBank's own top bar shows the same three, its
// Hall link a full page load back to where the Hall was left.
test('AC-H02: three apps in order, the Hall keeps its last route, TensorBank shows the same three', async ({ page }, info) => {
  const steps: { step: string; ok: boolean; detail?: string }[] = [];
  const check = (step: string, ok: boolean, detail?: string) => steps.push({ step, ok, ...(detail ? { detail } : {}) });
  const names = async () => (await appSwitch(page).getByRole('link').allTextContents()).map((t) => t.replace(/\s+/g, ' ').trim());
  const path = () => new URL(page.url()).pathname;
  try {
    await open(page, '/agents');
    check('three apps, in order, in the Square', JSON.stringify(await names()) === JSON.stringify(['TensorSquare', 'TensorBank', 'TensorHall']), JSON.stringify(await names()));
    await page.evaluate(() => ((window as unknown as { __hcSameDocument: number }).__hcSameDocument = 1));
    await appSwitch(page).getByRole('link', { name: /TensorHall/ }).click({ timeout: 5000 });
    await page.waitForURL((u) => u.pathname === '/hall', { timeout: 10_000 });
    await settle(page, 200);
    check('TensorHall opens its Overview', path() === '/hall', path());
    check('a move within the app, not a page load', (await page.evaluate(() => (window as unknown as { __hcSameDocument?: number }).__hcSameDocument)) === 1);
    check('the browser tab says TensorHall', (await page.title()) === 'TensorHall', await page.title());
    check('TensorHall is marked current', /TensorHall/.test((await appSwitch(page).locator('[aria-current="page"]').textContent()) ?? ''));
    // On the phone, Settings is on the Hall's Menu (integration 4): open it first.
    const hallNav = page.getByRole('navigation', { name: 'TensorHall' });
    const hallSettings = hallNav.getByRole('link', { name: /^Settings/ }).first();
    if (!(await hallSettings.isVisible())) await hallNav.getByRole('button', { name: 'Menu' }).click({ timeout: 5000 });
    await hallSettings.click({ timeout: 5000 });
    await page.waitForURL((u) => u.pathname === '/hall/settings', { timeout: 10_000 });
    await settle(page, 200);
    await appSwitch(page).getByRole('link', { name: /TensorSquare/ }).click({ timeout: 5000 });
    await page.waitForURL((u) => !u.pathname.startsWith('/hall'), { timeout: 10_000 });
    await settle(page, 200);
    check('TensorSquare brings the Square back where it was', path() === '/agents', path());
    check('the browser tab says TensorSquare again', (await page.title()) === 'TensorSquare', await page.title());
    await appSwitch(page).getByRole('link', { name: /TensorHall/ }).click({ timeout: 5000 });
    await page.waitForURL((u) => u.pathname.startsWith('/hall'), { timeout: 10_000 });
    check('the Hall remembers its last route', path() === '/hall/settings', path());
    // TensorBank's own top bar.
    await appSwitch(page).getByRole('link', { name: /TensorBank/ }).click({ timeout: 5000 });
    await page.waitForURL(/\/bank(\/|$)/, { timeout: 20_000 });
    await landed(page);
    await expect(appSwitch(page).getByRole('link')).toHaveCount(3, { timeout: 10_000 });
    check('three apps, in order, in TensorBank', JSON.stringify(await names()) === JSON.stringify(['TensorSquare', 'TensorBank', 'TensorHall']), JSON.stringify(await names()));
    const hallHref = await appSwitch(page).getByRole('link', { name: /TensorHall/ }).getAttribute('href');
    check('TensorBank’s TensorHall link goes back to where the Hall was', hallHref === '/hall/settings', String(hallHref));
    await appSwitch(page).getByRole('link', { name: /TensorHall/ }).click({ timeout: 5000 });
    await page.waitForURL((u) => u.pathname === '/hall/settings', { timeout: 20_000 });
    await landed(page);
    check('from TensorBank, TensorHall opens', path() === '/hall/settings', path());
  } catch (e) {
    check('switching', false, String((e as Error).message).split('\n')[0]);
  }
  const ok = steps.every((s) => s.ok);
  writeJson(path_(info, 'hall-apps.json'), { check: 'AC-H02', ok, steps });
  info.annotations.push({ type: 'layout', description: JSON.stringify({ check: 'AC-H02', ok }) });
  expect(steps.filter((s) => !s.ok), 'the three apps').toEqual([]);
});

// AC-H41 (the brand kit's rule): TensorHall's mark carries no badge, dot or checkmark, anywhere it is drawn: the apps
// switch (in the Square, in the Hall, in TensorBank) and the Hall's own rail. The mark is exactly the kit's three paths, and
// nothing is drawn on or beside it (no other element, no ::before or ::after content).
test('AC-H41: the Hall mark carries no badge, dot or check', async ({ page }, info) => {
  const found: { where: string; ok: boolean; detail: string }[] = [];
  const inspect = async (where: string, link: import('@playwright/test').Locator) => {
    await link.waitFor({ state: 'visible', timeout: 10_000 });
    const shape = await link.evaluate((a) => {
      const svg = a.querySelector('svg');
      const pseudo = (el: Element) => ['::before', '::after'].map((p) => getComputedStyle(el, p).content).filter((c) => c !== 'none' && c !== 'normal');
      return {
        children: Array.from(a.children).map((c) => c.tagName.toLowerCase()),
        svgKids: svg ? Array.from(svg.children).map((c) => c.tagName.toLowerCase()) : [],
        filter: svg ? getComputedStyle(svg).filter : '',
        text: (a.textContent ?? '').replace(/\s+/g, ' ').trim(),
        pseudo: [...pseudo(a), ...(svg ? pseudo(svg) : []), ...Array.from(a.children).flatMap((c) => pseudo(c))],
        busy: a.querySelectorAll('[class*="badge"], [class*="dot"], [class*="check"], [class*="count"]').length,
      };
    });
    const ok = JSON.stringify(shape.children) === JSON.stringify(['svg', 'span']) && JSON.stringify(shape.svgKids) === JSON.stringify(['path', 'path', 'path']) && shape.text === 'TensorHall' && shape.pseudo.length === 0 && shape.busy === 0 && shape.filter === 'none';
    found.push({ where, ok, detail: JSON.stringify(shape) });
  };
  for (const url of ['/', '/hall', '/hall/settings', '/bank/library']) {
    await open(page, url);
    await inspect(`apps switch on ${url}`, appSwitch(page).getByRole('link', { name: /TensorHall/ }));
  }
  if (info.project.name === 'desktop') {
    await open(page, '/hall');
    await inspect('the Hall rail’s name', page.getByRole('navigation', { name: 'TensorHall' }).locator('.brand'));
  }
  const ok = found.every((f) => f.ok);
  writeJson(path_(info, 'hall-mark.json'), { check: 'AC-H41', ok, found });
  info.annotations.push({ type: 'layout', description: JSON.stringify({ check: 'AC-H41', ok }) });
  expect(found.filter((f) => !f.ok), 'the Hall mark, plain').toEqual([]);
});

const path_ = (info: import('@playwright/test').TestInfo, file: string) => path.join(outDir(info, 'parts', `layout-${info.project.name}`), file);

// TensorHall H1, AC-H08: the map's list shows every line the canvas draws (message lines, memory and helper lines), by
// id, at both viewports; axe passes on both views (a11y.spec.ts, the captured hall-map and hall-map-list pages).
test('AC-H08: the Hall map’s list shows every line its canvas shows', async ({ page }, info) => {
  const ids = async (sel: string) => (await page.locator(sel).evaluateAll((els) => els.map((e) => e.getAttribute('data-edge-id') ?? ''))).sort();
  // Each view's lines are read once they have drawn (the page can settle before its data has arrived).
  await open(page, '/hall/map?view=map&window=30d');
  // Each view read only once it has drawn its lines (integration 2: on a loaded VPS the phone read the list before its
  // rows arrived and compared an empty list with the canvas).
  await page.locator('svg.see-canvas [data-edge-id]').first().waitFor({ state: 'attached', timeout: 15_000 });
  const canvas = await ids('svg.see-canvas [data-edge-id]');
  await open(page, '/hall/map?view=list&window=30d');
  await page.locator('.see-list tr[data-edge-id]').first().waitFor({ state: 'attached', timeout: 15_000 });
  await expect.poll(async () => (await ids('.see-list tr[data-edge-id]')).length, { timeout: 15_000 }).toBe(canvas.length);
  const list = await ids('.see-list tr[data-edge-id]');
  const ok = canvas.length > 3 && JSON.stringify(canvas) === JSON.stringify(list);
  writeJson(path_(info, 'hall-map-list.json'), { check: 'AC-H08', ok, canvas, list });
  info.annotations.push({ type: 'layout', description: JSON.stringify({ check: 'AC-H08', ok, lines: canvas.length }) });
  expect(canvas.length, 'lines on the canvas').toBeGreaterThan(3);
  expect(list, 'the list’s rows are the canvas’s lines').toEqual(canvas);
});

// TensorHall integration 4: on the phone the Hall's tab bar is Overview, Map, Bench, Suggestions and Menu;
// Menu opens the Hall's screens (Plans, Experiments and Settings among them), and a screen on the Menu marks Menu.
test('Hall phone tab bar: Overview, Map, Bench, Suggestions, Menu', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone', 'phone layout checks only');
  await open(page, '/hall');
  const bar = page.locator('nav.hall-rail .tabbar');
  await bar.waitFor({ state: 'visible', timeout: 15_000 });
  const labels = (await bar.locator('.tabbar-item span').allTextContents()).map((t) => t.trim());
  writeJson(path.join(outDir(info, 'parts', `layout-${info.project.name}`), 'hall-tabbar.json'), { check: 'hall-tabbar', labels });
  expect(labels).toEqual(['Overview', 'Map', 'Bench', 'Suggestions', 'Menu']);
  const menu = bar.getByRole('button', { name: 'Menu' });
  await menu.click();
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  const screens = page.locator('#nav-drawer').getByRole('link');
  for (const name of ['Plans', 'Experiments', 'Settings']) await expect(screens.filter({ hasText: name }).first()).toBeVisible();
  await screens.filter({ hasText: 'Plans' }).first().click();
  await page.waitForURL(/\/hall\/plans/);
  await expect(bar.getByRole('button', { name: 'Menu' })).toHaveClass(/active/);
});

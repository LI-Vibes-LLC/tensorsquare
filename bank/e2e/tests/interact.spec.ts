// Interaction evidence for the judges (pilot 2): keyboard walk, palette by keyboard and where each choice lands, More /
// Menu and Customize opened and closed with Escape, hover tooltips, and the accessibility tree of the navigation and the
// palette. Dark theme only. Never fails on content (only when a page doesn't load): every step records what it saw, or
// the error, in out/interact/<project>.json and .md, with screenshots in out/shots/<project>-ix-<name>-dark.png.
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { open, openPalette, outDir, settle, signalVisible, themed, typeQuery, writeJson } from './hc';
import { TASKS } from './tasks';

type Rec = Record<string, unknown>;

/** What has keyboard focus: role, accessible name (approximate), whether a focus indicator shows, its landmark. */
async function focusInfo(page: Page): Promise<Rec> {
  return page.evaluate(() => {
    const a = document.activeElement as HTMLElement | null;
    if (!a || a === document.body) return { role: 'body (nothing focused)' };
    const lb = a.getAttribute('aria-labelledby');
    const byId = lb ? lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ') : '';
    const name = (a.getAttribute('aria-label') || byId || a.textContent || (a as HTMLInputElement).placeholder || a.getAttribute('title') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90);
    const implicit: Record<string, string> = { A: 'link', BUTTON: 'button', INPUT: 'textbox', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button' };
    const role = a.getAttribute('role') || implicit[a.tagName] || a.tagName.toLowerCase();
    const cs = getComputedStyle(a);
    const ring = (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) || (!!cs.boxShadow && cs.boxShadow !== 'none');
    const lm = a.closest('dialog,[role=dialog],nav,[role=navigation],main,[role=main],header,[role=banner],aside,[role=complementary]');
    const landmark = lm ? `${lm.getAttribute('role') || lm.tagName.toLowerCase()}${lm.getAttribute('aria-label') ? ` "${lm.getAttribute('aria-label')}"` : ''}` : '';
    const r = a.getBoundingClientRect();
    return { role, name, focusVisible: a.matches(':focus-visible'), indicator: ring, landmark, onScreen: r.bottom > 0 && r.top < innerHeight && r.width > 0 };
  });
}

function shot(page: Page, info: TestInfo, name: string): Promise<Buffer> {
  return page.screenshot({ path: path.join(outDir(info, 'shots'), `${info.project.name}-ix-${name}-dark.png`), animations: 'disabled', caret: 'hide' });
}

/** Runs a step; records its result or its error, never throws. */
async function step(log: Rec[], what: string, fn: () => Promise<Rec>): Promise<void> {
  try {
    log.push({ step: what, ...(await fn()) });
  } catch (e) {
    log.push({ step: what, error: String((e as Error).message ?? e).split('\n')[0].slice(0, 200) });
  }
}

/** JSON for tools, Markdown (one line per step) for the judges. */
function save(info: TestInfo, part: string, log: Rec[]): void {
  const d = outDir(info, 'interact');
  writeJson(path.join(d, `${info.project.name}-${part}.json`), log);
  const cell = (v: unknown): string =>
    v && typeof v === 'object' ? Object.entries(v as Rec).map(([k, x]) => `${k}: ${cell(x)}`).join('; ') : String(v);
  const lines = log.map((r) => `- **${r.step}**: ${Object.entries(r).filter(([k]) => k !== 'step').map(([k, v]) => `${k} = ${cell(v)}`).join(' · ')}`);
  fs.writeFileSync(path.join(d, `${info.project.name}-${part}.md`), `# ${part} (${info.project.name})\n\n${lines.join('\n')}\n`);
}

async function openMore(page: Page): Promise<string> {
  const t = page.getByRole('navigation').getByRole('button', { expanded: false }).first();
  const name = ((await t.getAttribute('aria-label')) || (await t.textContent()) || '').replace(/\s+/g, ' ').trim();
  // Marks the toggle so the Escape step can check this one, not every expanded toggle (open sections count too).
  await t.evaluate((e) => e.setAttribute('data-hc-more', ''));
  await t.click();
  await settle(page, 150, 2000);
  return name;
}

test('ix keyboard walk', async ({ page }, info) => {
  const log: Rec[] = [];
  await open(page, themed('/', 'dark'));
  const stops = info.project.name === 'phone' ? 20 : 30;
  for (let i = 1; i <= stops; i++) {
    await page.keyboard.press('Tab');
    await page.waitForTimeout(60);
    await step(log, `Tab ${i}`, () => focusInfo(page));
    if ([1, 2, 6, 12].includes(i)) await shot(page, info, `tab-${String(i).padStart(2, '0')}`);
  }
  save(info, 'keyboard', log);
});

test('ix palette by keyboard', async ({ page }, info) => {
  const log: Rec[] = [];
  await open(page, themed('/', 'dark'));
  await step(log, 'Ctrl+K: focus', async () => (await openPalette(page), focusInfo(page)));
  await step(log, 'type "webhook", ArrowDown', async () => {
    await typeQuery(page, 'webhook');
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(100);
    const active = await page.evaluate(() => {
      const a = document.activeElement;
      const id = a?.getAttribute('aria-activedescendant');
      const el = id ? document.getElementById(id) : document.querySelector('[role=option][aria-selected=true]');
      return el ? (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) : '(no active option announced)';
    });
    await shot(page, info, 'palette-arrow');
    return { activeOption: active, focus: await focusInfo(page) };
  });
  await step(log, 'Enter', async () => {
    await page.keyboard.press('Enter');
    await settle(page, 250);
    await shot(page, info, 'palette-enter');
    return { url: new URL(page.url()).pathname + new URL(page.url()).search, focus: await focusInfo(page) };
  });
  await step(log, 'Ctrl+K then Escape: where focus returns', async () => {
    await openPalette(page);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    return { paletteClosed: (await page.getByRole('option').filter({ visible: true }).count()) === 0, focus: await focusInfo(page) };
  });
  save(info, 'palette', log);
});

test('ix palette choice lands', async ({ page }, info) => {
  test.setTimeout(300_000);
  const log: Rec[] = [];
  for (const t of TASKS) {
    await step(log, `task ${t.n} "${t.queries[0]}" + Enter`, async () => {
      await open(page, themed('/', 'dark'));
      await openPalette(page);
      await typeQuery(page, t.queries[0]);
      await page.keyboard.press('Enter');
      await settle(page, 250);
      await shot(page, info, `lands-${t.id}`);
      const h1 = ((await page.getByRole('heading', { level: 1 }).first().textContent().catch(() => '')) ?? '').trim();
      return { url: new URL(page.url()).pathname + new URL(page.url()).search, h1, destinationShown: await signalVisible(page, t.signal), focus: await focusInfo(page) };
    });
  }
  save(info, 'lands', log);
});

test('ix more and customize', async ({ page }, info) => {
  const log: Rec[] = [];
  await open(page, themed('/', 'dark'));
  await step(log, 'open the first collapsed navigation toggle', async () => {
    const name = await openMore(page);
    await shot(page, info, 'more-open');
    return { toggle: name, focus: await focusInfo(page) };
  });
  await step(log, 'Escape', async () => {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    const marked = page.locator('[data-hc-more]');
    const closed = (await marked.count())
      ? (await marked.first().getAttribute('aria-expanded')) !== 'true'
      : (await page.getByRole('navigation').getByRole('button', { expanded: true }).count()) === 0;
    return { closed, focus: await focusInfo(page) };
  });
  await step(log, 'Customize sidebar', async () => {
    let btn = page.getByRole('button', { name: /customi[sz]e/i }).filter({ visible: true }).first();
    if (!(await btn.isVisible().catch(() => false))) {
      await openMore(page).catch(() => '');
      btn = page.getByRole('button', { name: /customi[sz]e/i }).filter({ visible: true }).first();
    }
    if (!(await btn.isVisible().catch(() => false))) return { found: false };
    const label = ((await btn.getAttribute('aria-label')) || (await btn.textContent()) || '').trim();
    await btn.click();
    await settle(page, 200, 2000);
    const dialog = page.getByRole('dialog').filter({ visible: true }).first();
    const dname = (await dialog.getAttribute('aria-label').catch(() => null)) ?? '';
    await shot(page, info, 'customize');
    const inside = await focusInfo(page);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    return { found: true, button: label, dialogLabel: dname, dialogOpen: await dialog.isVisible().catch(() => false) || 'closed', focusInDialog: inside, focusAfterEscape: await focusInfo(page) };
  });
  save(info, 'more-customize', log);
});

test('ix hover tooltips', async ({ page }, info) => {
  test.skip(info.project.name === 'phone', 'no hover on a phone');
  const log: Rec[] = [];
  const hover = async (where: string, url: string, pick: (p: Page) => Locator, name: string) =>
    step(log, where, async () => {
      await open(page, themed(url, 'dark'));
      const el = pick(page);
      await el.hover();
      await page.waitForTimeout(900);
      await shot(page, info, name);
      const tip = page.getByRole('tooltip').filter({ visible: true }).first();
      const tipText = (await tip.isVisible().catch(() => false)) ? ((await tip.textContent()) ?? '').replace(/\s+/g, ' ').trim() : null;
      const title = await el.evaluate((e) => (e.closest('[title]') as HTMLElement | null)?.title ?? null);
      return { element: ((await el.textContent()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 60), tooltip: tipText, titleAttribute: title };
    });
  await hover('hover a sidebar link (4th)', '/', (p) => p.getByRole('navigation').first().getByRole('link').nth(3), 'hover-sidebar');
  await hover('hover an Operations tab (3rd)', '/operations', (p) => p.getByRole('tab').nth(2), 'hover-tab');
  save(info, 'hover', log);
});

test('ix accessibility tree', async ({ page }, info) => {
  const parts: string[] = [];
  const snap = async (title: string, fn: () => Promise<string>) => {
    try {
      parts.push(`### ${title}\n\n\`\`\`yaml\n${(await fn()).split('\n').slice(0, 160).join('\n')}\n\`\`\``);
    } catch (e) {
      parts.push(`### ${title}\n\n(error: ${String((e as Error).message).split('\n')[0]})`);
    }
  };
  await open(page, themed('/', 'dark'));
  if (info.project.name === 'phone') await openMore(page).catch(() => '');
  await snap('Navigation landmarks on Today', async () => {
    const navs = page.getByRole('navigation');
    const out: string[] = [];
    for (let i = 0; i < (await navs.count()); i++) if (await navs.nth(i).isVisible()) out.push(await navs.nth(i).ariaSnapshot());
    return out.join('\n# ---\n');
  });
  await open(page, themed('/', 'dark'));
  await openPalette(page);
  await typeQuery(page, 'webhook');
  await snap('Palette with "webhook"', async () => {
    const dialog = page.getByRole('dialog').filter({ visible: true }).first();
    return (await dialog.isVisible().catch(() => false)) ? dialog.ariaSnapshot() : page.getByRole('listbox').filter({ visible: true }).first().ariaSnapshot();
  });
  await open(page, themed('/operations', 'dark'));
  await snap('Operations tab list', () => page.getByRole('tablist').first().ariaSnapshot());
  const d = outDir(info, 'interact');
  fs.writeFileSync(path.join(d, `${info.project.name}-aria.md`), `# Accessibility tree (${info.project.name})\n\n${parts.join('\n\n')}\n`);
});

// Asserted, not only recorded (CQ417-3): the palette is a real modal (QC417-6). Tab and Shift+Tab stay inside it, Escape
// closes it from any of its controls, no key pressed in it reaches the screen's shortcuts (a window listener counts
// them; Ctrl+K, which closes it, is the one that does), and closing it gives focus back to what had it.
test('ix palette modal (asserts)', async ({ page }) => {
  await open(page, themed('/', 'dark'));
  await page.evaluate(() => {
    const w = window as unknown as { hcKeys: string[] };
    w.hcKeys = [];
    window.addEventListener('keydown', (e) => w.hcKeys.push(e.key));
  });
  const keys = () => page.evaluate(() => (window as unknown as { hcKeys: string[] }).hcKeys.splice(0));
  const inDialog = () => page.evaluate(() => !!document.activeElement?.closest('[role=dialog][aria-modal=true]'));
  const trigger = page.locator('.palette-trigger').filter({ visible: true }).first();
  const hasTrigger = await trigger.isVisible().catch(() => false);
  if (hasTrigger) await trigger.focus();
  await keys();
  await openPalette(page);
  await keys(); // Ctrl+K itself
  for (const k of ['Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
    await page.keyboard.press(k);
    expect(await inDialog(), `focus stays in the palette after ${k}`).toBe(true);
  }
  // On the results list: keys a screen uses (Review's x, the Library's j/k) go nowhere else.
  await page.locator('#palette-list').focus();
  for (const k of ['x', 'c', 'j', 'ArrowDown', 'ArrowUp']) await page.keyboard.press(k);
  expect(await keys(), 'no palette key reaches the screen').toEqual([]);
  // Escape on the Close button closes it, and focus goes back.
  await page.locator('.palette-close').focus();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Search or jump to' })).toHaveCount(0);
  expect(await keys(), 'Escape stays with the palette').toEqual([]);
  if (hasTrigger) expect(await trigger.evaluate((e) => e === document.activeElement), 'focus returns to the opener').toBe(true);
  // Ctrl+K reaches the app (it toggles the palette) from inside it.
  await openPalette(page);
  await keys();
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('dialog', { name: 'Search or jump to' })).toHaveCount(0);
});

/** Counts the record changes the page asks for (review, merge), answering each with an error so nothing changes. */
async function countChanges(page: Page): Promise<() => number> {
  let n = 0;
  await page.route(
    (u) => /^\/api\/records\/[^/]+\/(review|merge)$/.test(u.pathname),
    (r) => {
      if (r.request().method() !== 'POST') return r.continue();
      n++;
      return r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'conflict', message: 'Held by the test.' }) });
    },
  );
  return () => n;
}

// Asserted (QC418-1): Review's shortcuts never act on the record behind a dialog. With Customize navigation open, c, x,
// d and m send nothing; once it has closed, x does (the shortcut works, so the check above means something).
test('ix review keys behind a dialog (asserts)', async ({ page }) => {
  await open(page, themed('/review?lane=ai', 'dark'));
  const changes = await countChanges(page);
  await expect(page.getByRole('button', { name: 'Reject' }).first()).toBeVisible();
  let btn = page.getByRole('button', { name: /customi[sz]e/i }).filter({ visible: true }).first();
  if (!(await btn.isVisible().catch(() => false))) {
    await openMore(page).catch(() => '');
    btn = page.getByRole('button', { name: /customi[sz]e/i }).filter({ visible: true }).first();
  }
  await btn.click();
  const dialog = page.getByRole('dialog', { name: /customi[sz]e/i });
  await expect(dialog).toBeVisible();
  // On the dialog's title (where it opens), then on a button inside it.
  for (const k of ['c', 'x', 'd', 'm']) await page.keyboard.press(k);
  await dialog.getByRole('button').last().focus();
  for (const k of ['c', 'x', 'd', 'm']) await page.keyboard.press(k);
  await page.waitForTimeout(300);
  expect(changes(), 'no record change from keys pressed in the dialog').toBe(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  if (await page.locator('dialog[open]').count()) await page.keyboard.press('Escape');
  await page.keyboard.press('Escape'); // the phone's Menu, if open
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('x');
  await expect.poll(changes, { message: 'x rejects the focused record once no dialog is open' }).toBe(1);
});

// Asserted (QC418-3): a lane opened from another shows only its own records. Its request fails here: the error shows,
// and the previous lane's records (and their buttons) are gone.
test('ix review lane change (asserts)', async ({ page }) => {
  await open(page, themed('/review?lane=ai', 'dark'));
  await expect(page.getByRole('button', { name: 'Reject' }).first()).toBeVisible();
  await page.route(
    (u) => u.pathname === '/api/review' && u.searchParams.get('lane') === 'sources',
    (r) => r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'internal', message: 'Held by the test.' }) }),
  );
  await page.getByRole('tab', { name: /^Sources/ }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Held by the test.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reject' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Confirm' })).toHaveCount(0);
});

// Asserted (QC419-1): the phone's Menu is modal, as dialogs are. With it open over Review, c, x, d and m send nothing,
// whether pressed on its first tile or after Tab has moved through it, and focus never reaches the content under it;
// once it has closed, x does (the shortcut works, so the check above means something).
test('ix review keys behind the phone Menu (asserts)', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone', 'The Menu is the phone’s');
  await open(page, themed('/review?lane=ai', 'dark'));
  const changes = await countChanges(page);
  await expect(page.getByRole('button', { name: 'Reject' }).first()).toBeVisible();
  const menu = page.locator('.tabbar').getByRole('button', { name: /^Menu/ });
  await menu.click();
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  const inMain = () => page.evaluate(() => !!document.activeElement?.closest('#main'));
  for (const k of ['c', 'x', 'd', 'm']) await page.keyboard.press(k);
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    expect(await inMain(), `focus stays out of the covered content after Tab ${i + 1}`).toBe(false);
    for (const k of ['c', 'x', 'd', 'm']) await page.keyboard.press(k);
  }
  await page.waitForTimeout(300);
  expect(changes(), 'no record change from keys pressed in the Menu').toBe(0);
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('x');
  await expect.poll(changes, { message: 'x rejects the focused record once the Menu has closed' }).toBe(1);
});

// Asserted (QC419-2): the Library lists, and acts on, only the answer to the search and filters shown. With every record
// ticked, a search whose request fails shows its error, and the earlier search's records, ticks and bulk actions are gone.
test('ix library search change (asserts)', async ({ page }) => {
  await open(page, themed('/library?select=all', 'dark'));
  await expect(page.locator('.result-row').first()).toBeVisible();
  await expect(page.getByRole('toolbar', { name: 'Actions on selected records' })).toBeVisible();
  await page.route(
    (u) => u.pathname === '/api/records' && u.searchParams.get('q') === 'zzqheld',
    (r) => r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'internal', message: 'Held by the test.' }) }),
  );
  await page.getByRole('searchbox', { name: 'Search records' }).fill('zzqheld');
  await expect(page.getByRole('alert').filter({ hasText: 'Held by the test.' })).toBeVisible();
  await expect(page.locator('.result-row')).toHaveCount(0);
  await expect(page.getByRole('toolbar', { name: 'Actions on selected records' })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: /^Select all/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Show more/ })).toHaveCount(0);
});

// Asserted (QC418-6, QC418-7): the palette searches records as the Library does (filters taken out of the words), and a
// failed search is said even when the same search found records before.
test('ix palette record search (asserts)', async ({ page }) => {
  await open(page, themed('/', 'dark'));
  const asked: URL[] = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname === '/api/records') asked.push(u);
  });
  await openPalette(page);
  await typeQuery(page, 'tag:zzqtag launch');
  await expect.poll(() => asked.length).toBeGreaterThan(0);
  const last = asked[asked.length - 1]!;
  expect({ q: last.searchParams.get('q'), tag: last.searchParams.get('tag'), lifecycle: last.searchParams.get('lifecycle'), prefix: last.searchParams.get('prefix') }).toEqual({
    q: 'launch',
    tag: 'zzqtag',
    lifecycle: 'all',
    prefix: '1',
  });
  await page.keyboard.press('Escape');
  // A search that answers, then the same search failing after the palette is opened again.
  await openPalette(page);
  await typeQuery(page, 'webhook');
  await expect(page.getByText(/couldn.t be searched/)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.route(
    (u) => u.pathname === '/api/records',
    (r) => r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'internal', message: 'Held by the test.' }) }),
  );
  await openPalette(page);
  await typeQuery(page, 'webhook');
  await expect(page.getByText(/couldn.t be searched/).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' }).first()).toBeVisible();
});

// Asserted (QC418-8): the palette groups and labels screens by the owner's arrangement. Here People is added to Daily and
// Review taken out of it (it folds into Keep track).
test('ix palette sections follow Customize (asserts)', async ({ page }) => {
  await page.route(
    (u) => u.pathname === '/api/ui/sidebar',
    (r) =>
      r.request().method() === 'GET'
        ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sidebar: { order: ['/', '/ask', '/library', '/review', '/operations', '/people', '/-pins'], hidden: ['/review'] } }) })
        : r.continue(),
  );
  await open(page, themed('/', 'dark'));
  await openPalette(page);
  const group = (name: RegExp) => page.getByRole('listbox').getByRole('group', { name });
  await expect(group(/^Daily/).getByRole('option', { name: /^People\b/ })).toHaveCount(1);
  await expect(group(/^Daily/).getByRole('option', { name: /^Review\b/ })).toHaveCount(0);
  await expect(group(/^Keep track/).getByRole('option', { name: /^Review\b/ })).toHaveCount(1);
  await typeQuery(page, 'people');
  await expect(page.getByRole('option', { name: /^Open: People\b/ }).first()).toContainText('Daily section');
});

// Asserted (QC420-1): on a phone, the palette opened from the top bar closes the Menu it shows over, and a place chosen in
// it on the screen already shown (another Operations tab: only the query changes) is not left under the Menu. Back, from
// an open Menu, closes it too.
test('ix palette over the phone Menu (asserts)', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone', 'The Menu is the phone’s');
  await open(page, themed('/operations?tab=queue', 'dark'));
  const menu = page.locator('.tabbar').getByRole('button', { name: /^Menu/ });
  const covered = () => page.locator('#main').evaluate((m) => (m as HTMLElement).inert);
  await menu.click();
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  await page.locator('.topbar-search').click();
  await expect(page.getByRole('dialog', { name: 'Search or jump to' })).toBeVisible();
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  await typeQuery(page, 'workers');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/operations\?(.+&)?tab=workers\b/);
  await expect(page.getByRole('dialog', { name: 'Search or jump to' })).toHaveCount(0);
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  expect(await covered(), 'the screen is not under the Menu').toBe(false);
  // Back to the queue tab (the same screen) with the Menu open.
  await menu.click();
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  await page.goBack();
  await expect(page).toHaveURL(/\/operations\?(.+&)?tab=queue\b/);
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  expect(await covered(), 'the screen is not under the Menu after Back').toBe(false);
});

// Asserted (QC420-2): Maintenance lists, pages and acts on only the answer to the filter shown. While another filter's
// request is on its way, and after it fails, the earlier filter's items, actions and Show more are gone.
test('ix maintenance filter change (asserts)', async ({ page }) => {
  await open(page, themed('/review?lane=upkeep', 'dark'));
  await expect(page.locator('.upkeep-item').first()).toBeVisible();
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route(
    (u) => u.pathname === '/api/upkeep' && u.searchParams.get('kind') === 'stale',
    async (r) => {
      await held;
      await r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'internal', message: 'Held by the test.' }) });
    },
  );
  await page.locator('.upkeep .chip-row').getByRole('button', { name: /^Out of date/ }).click();
  await expect(page.locator('.upkeep-item')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Show more/ })).toHaveCount(0);
  release();
  await expect(page.getByRole('alert').filter({ hasText: 'Held by the test.' })).toBeVisible();
  await expect(page.locator('.upkeep-item')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^(Refresh|Ask again|Show more)$/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Resolve in Contradictions' })).toHaveCount(0);
});

// Asserted (QC421-1): one page of Maintenance at a time. A row action that fails (Ask again on a question already
// queued: 409) while a page is on its way leaves Show more busy, so the same page is never asked for twice, and the list
// ends with each item once.
test('ix maintenance paging during an action (asserts)', async ({ page }) => {
  const item = (i: number, kind: 'unanswered' | 'unreviewed') => ({
    kind,
    record_id: kind === 'unanswered' ? null : `rec_qc421_${i}`,
    work_id: kind === 'unanswered' ? `wrk_qc421_${i}` : null,
    title: `QC421 item ${i}`,
    project: null,
    type: null,
    reason: kind === 'unanswered' ? 'Asked, never answered' : 'Not reviewed yet',
    since: '2026-11-01T00:00:00.000Z',
    dependents: { records: 0, briefs: 0, other: 0 },
    score: 10 - i,
  });
  const counts = { conflict: 0, broken: 0, stale: 0, unanswered: 1, expired: 0, unreviewed: 3 };
  const pageOf = (items: unknown[]) => JSON.stringify({ items, total: 4, counts, truncated: false });
  const asked: string[] = [];
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route(
    (u) => u.pathname === '/api/upkeep',
    async (r) => {
      const offset = new URL(r.request().url()).searchParams.get('offset');
      if (!offset) return r.fulfill({ status: 200, contentType: 'application/json', body: pageOf([item(0, 'unanswered'), item(1, 'unreviewed')]) });
      asked.push(offset);
      await held;
      await r.fulfill({ status: 200, contentType: 'application/json', body: pageOf([item(2, 'unreviewed'), item(3, 'unreviewed')]) });
    },
  );
  await page.route(
    (u) => u.pathname === '/api/upkeep/ask-again',
    (r) => r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'conflict', message: 'Already queued.' }) }),
  );
  await open(page, themed('/review?lane=upkeep', 'dark'));
  await expect(page.locator('.upkeep-item')).toHaveCount(2);
  const showMore = page.getByRole('button', { name: /^Show more/ });
  await showMore.click();
  await expect.poll(() => asked.length).toBe(1);
  await page.getByRole('button', { name: 'Ask again' }).click();
  await expect(page.getByText('Already queued.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Ask again' })).toBeEnabled();
  await expect(showMore, 'the page asked for is still on its way').toBeDisabled();
  release();
  await expect(page.locator('.upkeep-item')).toHaveCount(4);
  const titles = await page.locator('.upkeep-item').allTextContents();
  expect(new Set(titles.map((t) => /QC421 item \d/.exec(t)?.[0])).size).toBe(4);
  await expect(showMore).toHaveCount(0);
  expect(asked).toEqual(['2']);
});

// Asserted (QC420-4): a phone tab bar chosen in Customize shows at once, even when this browser can't keep it (its storage
// refuses the write): the sidebar is saved, the tab bar changes, and the owner is told it lasts until a reload.
test('ix tab bar without storage (asserts)', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone', 'The tab bar is the phone’s');
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (this: Storage, k: string, v: string) {
      if (k === 'tb.tabbar') throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      return set.call(this, k, v);
    };
  });
  // The sidebar's save answers as the server would, without changing the demo's (other tests read it).
  let puts = 0;
  await page.route(
    (u) => u.pathname === '/api/ui/sidebar',
    (r) => {
      if (r.request().method() !== 'PUT') return r.continue();
      puts++;
      const body = r.request().postDataJSON() as { sidebar: unknown };
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sidebar: body.sidebar }) });
    },
  );
  await open(page, themed('/', 'dark'));
  const tabbar = page.locator('.tabbar');
  await expect(tabbar.getByRole('link', { name: /^People/ })).toHaveCount(0);
  await tabbar.getByRole('button', { name: /^Menu/ }).click();
  await page.getByRole('button', { name: /customi[sz]e/i }).filter({ visible: true }).first().click();
  const dialog = page.getByRole('dialog', { name: /customi[sz]e/i });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('combobox', { name: 'Tab bar, place 4' }).selectOption('/people');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(puts).toBe(1);
  await expect(tabbar.getByRole('link', { name: /^People/ })).toHaveCount(1);
  await expect(page.getByText(/couldn.t keep it: it lasts until the page is reloaded/)).toBeVisible();
});

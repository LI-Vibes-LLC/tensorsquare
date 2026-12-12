// Interaction evidence for the judges (TensorBank's pilot 2 evidence, ported): keyboard walk, palette by keyboard and
// where each choice lands, the first collapsed navigation toggle and Customize navigation opened and closed with Escape,
// hover tooltips, and the accessibility tree of the navigation and the palette. Dark theme only. The evidence tests never
// fail on content (only when a page doesn't load): every step records what it saw, or the error, in
// out/interact/<project>-<part>.json and .md, with screenshots in out/shots/<project>-ix-<name>-dark.png.
// Then assertions ("(asserts)" in the title), which do fail: the palette is a real modal; Today's keys (a approve, e edit,
// x reject) never act behind the palette or a dialog; Ctrl+K never opens over a dialog; the phone's Menu makes the page
// under it inert.
import { type Locator, type Page, type TestInfo } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { expect, focusInfo, landed, open, openPalette, outDir, settle, signalVisible, test, themed, typeQuery, writeJson } from './hc';
import { TASKS } from './tasks';

type Rec = Record<string, unknown>;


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

/** Opens the first collapsed toggle in the navigation (a folded section on wide screens, the Menu on a phone). */
async function openMore(page: Page): Promise<string> {
  const t = page.getByRole('navigation').getByRole('button', { expanded: false }).first();
  const name = ((await t.getAttribute('aria-label')) || (await t.textContent()) || '').replace(/\s+/g, ' ').trim();
  // Marks the toggle so the Escape step can check this one, not every expanded toggle (open sections count too).
  await t.evaluate((e) => e.setAttribute('data-hc-more', ''));
  await t.click();
  await settle(page, 150, 2000);
  return name;
}

/** The phone's Menu button (the tab bar's last tab). */
const menuButton = (page: Page) => page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: /^Menu/ });

/** Customize navigation's button, visible now: the sidebar's, or (after opening the Menu) the phone Menu's. */
async function customizeButton(page: Page): Promise<Locator> {
  let btn = page.getByRole('button', { name: /customi[sz]e/i }).filter({ visible: true }).first();
  if (!(await btn.isVisible().catch(() => false))) {
    await menuButton(page).click();
    await settle(page, 150, 2000);
    btn = page.getByRole('button', { name: /customi[sz]e/i }).filter({ visible: true }).first();
  }
  return btn;
}

test('ix keyboard walk', async ({ page }, info) => {
  const log: Rec[] = [];
  await open(page, themed('/', 'dark'));
  await step(log, 'Start (focus as the page opens)', () => focusInfo(page));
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
  await step(log, 'type "google", ArrowDown', async () => {
    await typeQuery(page, 'google');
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
    // A dialog the choice opened (Add a connection) is closed first: Ctrl+K never opens over a dialog.
    if (await page.locator('dialog[open]').count()) {
      await page.keyboard.press('Escape');
      await page.waitForTimeout(150);
    }
    const before = await focusInfo(page);
    await openPalette(page);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    return { focusBefore: before, paletteClosed: (await page.getByRole('option').filter({ visible: true }).count()) === 0, focus: await focusInfo(page) };
  });
  save(info, 'palette', log);
});

test('ix palette choice lands', async ({ page }, info) => {
  test.setTimeout(600_000);
  const log: Rec[] = [];
  for (const t of TASKS) {
    await step(log, `task ${t.n} "${t.queries[0]}" + Enter`, async () => {
      await open(page, themed('/', 'dark'));
      await openPalette(page);
      await typeQuery(page, t.queries[0]);
      const first = ((await page.getByRole('option').filter({ visible: true }).first().textContent().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
      await page.keyboard.press('Enter');
      // A TensorBank result is another app (a full page load).
      await page.waitForTimeout(150);
      await landed(page, 250);
      await page.waitForTimeout(300);
      await shot(page, info, `lands-${t.id}`);
      const h1 = ((await page.getByRole('heading', { level: 1 }).first().textContent().catch(() => '')) ?? '').trim();
      const dialog = await page.evaluate(() => document.querySelector('dialog[open]')?.getAttribute('aria-label') ?? null);
      return { firstOption: first, url: new URL(page.url()).pathname + new URL(page.url()).search, h1, dialog, destinationShown: await signalVisible(page, t.signal), focus: await focusInfo(page) };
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
  await step(log, 'Customize navigation', async () => {
    const btn = await customizeButton(page);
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
    return {
      found: true,
      button: label,
      dialogLabel: dname,
      dialogOpen: (await dialog.isVisible().catch(() => false)) || 'closed',
      focusInDialog: inside,
      focusAfterEscape: await focusInfo(page),
      menuStillOpen: info.project.name === 'phone' ? (await menuButton(page).getAttribute('aria-expanded')) === 'true' : 'n/a',
    };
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
      const describedBy = await el.evaluate((e) => {
        const ids = (e.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
        return ids.map((id) => (document.getElementById(id)?.textContent ?? '').replace(/\s+/g, ' ').trim()).join(' | ') || null;
      });
      return { element: ((await el.textContent()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 60), tooltip: tipText, titleAttribute: title, describedBy };
    });
  const main = (p: Page) => p.getByRole('navigation', { name: 'Main' });
  await hover('hover a sidebar link (Agents)', '/', (p) => main(p).getByRole('link', { name: /^Agents\b/ }).first(), 'hover-sidebar');
  await hover('hover a section heading (Admin, folded)', '/', (p) => main(p).getByRole('button', { name: /^Admin\b/ }).first(), 'hover-section');
  await hover('hover Customize navigation', '/', (p) => main(p).getByRole('button', { name: /customi[sz]e/i }).first(), 'hover-customize');
  await hover('hover the theme button (top bar)', '/', (p) => p.getByRole('button', { name: /theme/i }).first(), 'hover-topbar');
  save(info, 'hover', log);
});

test('ix accessibility tree', async ({ page }, info) => {
  const parts: string[] = [];
  const snap = async (title: string, fn: () => Promise<string>) => {
    try {
      parts.push(`### ${title}\n\n\`\`\`yaml\n${(await fn()).split('\n').slice(0, 200).join('\n')}\n\`\`\``);
    } catch (e) {
      parts.push(`### ${title}\n\n(error: ${String((e as Error).message).split('\n')[0]})`);
    }
  };
  await open(page, themed('/', 'dark'));
  if (info.project.name === 'phone') await menuButton(page).click().catch(() => undefined);
  await settle(page, 150, 2000);
  await snap(info.project.name === 'phone' ? 'Navigation landmarks on Today (Menu open)' : 'Navigation landmarks on Today', async () => {
    const navs = page.getByRole('navigation');
    const out: string[] = [];
    for (let i = 0; i < (await navs.count()); i++) if (await navs.nth(i).isVisible()) out.push(await navs.nth(i).ariaSnapshot());
    return out.join('\n# ---\n');
  });
  await open(page, themed('/', 'dark'));
  await openPalette(page);
  await snap('Palette, nothing typed', () => page.getByRole('dialog', { name: 'Search or jump to' }).ariaSnapshot());
  await typeQuery(page, 'google');
  await snap('Palette with "google"', () => page.getByRole('dialog', { name: 'Search or jump to' }).ariaSnapshot());
  await open(page, themed('/invites?tab=requests', 'dark'));
  await snap('Invites tab list', () => page.getByRole('tablist').first().ariaSnapshot());
  const d = outDir(info, 'interact');
  fs.writeFileSync(path.join(d, `${info.project.name}-aria.md`), `# Accessibility tree (${info.project.name})\n\n${parts.join('\n\n')}\n`);
});

// ---- Assertions --------------------------------------------------------------------------------------------------------

// Asserted: the palette is a real modal. Tab and Shift+Tab stay inside it, no key pressed in it reaches the screen's
// shortcuts (a window listener counts them; Ctrl+K, which closes it, is the one that does), Escape closes it from any of
// its controls, and closing it gives focus back to what had it.
test('ix palette modal (asserts)', async ({ page }) => {
  await open(page, themed('/', 'dark'));
  await page.evaluate(() => {
    const w = window as unknown as { hcKeys: string[] };
    w.hcKeys = [];
    window.addEventListener('keydown', (e) => w.hcKeys.push(e.key));
  });
  const keys = () => page.evaluate(() => (window as unknown as { hcKeys: string[] }).hcKeys.splice(0));
  const inDialog = () => page.evaluate(() => !!document.activeElement?.closest('[role=dialog][aria-modal=true]'));
  const trigger = page.getByRole('button', { name: 'Search or jump to' }).filter({ visible: true }).first();
  const hasTrigger = await trigger.isVisible().catch(() => false);
  if (hasTrigger) await trigger.focus();
  await keys();
  await openPalette(page);
  await keys(); // Ctrl+K itself
  const palette = page.getByRole('dialog', { name: 'Search or jump to' });
  for (const k of ['Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
    await page.keyboard.press(k);
    expect(await inDialog(), `focus stays in the palette after ${k}`).toBe(true);
  }
  // On the results list: Today's keys (a, e, x) and the list's own go nowhere else.
  await palette.getByRole('listbox').focus();
  for (const k of ['a', 'e', 'x', 'ArrowDown', 'ArrowUp']) await page.keyboard.press(k);
  expect(await keys(), 'no palette key reaches the screen').toEqual([]);
  // Escape on the Close button closes it, and focus goes back.
  await palette.getByRole('button', { name: 'Close' }).focus();
  await page.keyboard.press('Escape');
  await expect(palette).toHaveCount(0);
  expect(await keys(), 'Escape stays with the palette').toEqual([]);
  if (hasTrigger) expect(await trigger.evaluate((e) => e === document.activeElement), 'focus returns to the opener').toBe(true);
  // Ctrl+K reaches the app (it toggles the palette) from inside it.
  await openPalette(page);
  await keys();
  await page.keyboard.press('Control+k');
  await expect(palette).toHaveCount(0);
});

/** Counts the held messages the page approves or stops, answering each with an error so nothing changes in the demo. */
async function countHeldActions(page: Page): Promise<() => number> {
  let n = 0;
  await page.route(
    (u) => /^\/api\/v1\/held\/[^/]+\/(release|reject)$/.test(u.pathname),
    (r) => {
      if (r.request().method() !== 'POST') return r.fallback();
      n++;
      return r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'CONFLICT', message: 'Held by the test.' }) });
    },
  );
  return () => n;
}

/** Today's first held message, and whether it has opened its editor (e) or its reason to stop it (x). */
const heldCard = (page: Page) => page.getByRole('region', { name: 'Held messages' }).getByRole('article').first();
const cardOpened = async (page: Page) => (await heldCard(page).getByRole('textbox').count()) > 0;

// Asserted: Today's keys (a approve, e edit, x reject the focused held message) do nothing while the palette or a dialog
// (Customize navigation) is open, whether pressed in its field, on its list or on one of its buttons; once it has closed,
// e on the held message opens its editor (the keys work, so the checks above mean something; e changes nothing).
test('ix today keys behind the palette and a dialog (asserts)', async ({ page }) => {
  const acted = await countHeldActions(page);
  await open(page, themed('/', 'dark'));
  await expect(page.getByRole('heading', { name: 'Held messages' })).toBeVisible();
  const card = heldCard(page);
  await expect(card).toBeVisible();
  // The palette, opened from the held message.
  await card.focus();
  await openPalette(page);
  for (const k of ['a', 'e', 'x']) await page.keyboard.press(k);
  await page.getByRole('dialog', { name: 'Search or jump to' }).getByRole('listbox').focus();
  for (const k of ['a', 'e', 'x']) await page.keyboard.press(k);
  await page.waitForTimeout(300);
  expect(acted(), 'no held message approved or stopped from the palette').toBe(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Search or jump to' })).toHaveCount(0);
  expect(await cardOpened(page), 'the held message opened nothing behind the palette').toBe(false);
  // Customize navigation (a dialog), on its title as it opens, then on one of its buttons.
  const btn = await customizeButton(page);
  await btn.click();
  const dialog = page.getByRole('dialog', { name: /customi[sz]e/i });
  await expect(dialog).toBeVisible();
  for (const k of ['a', 'e', 'x']) await page.keyboard.press(k);
  await dialog.getByRole('button').last().focus();
  for (const k of ['a', 'e', 'x']) await page.keyboard.press(k);
  await page.waitForTimeout(300);
  expect(acted(), 'no held message approved or stopped from the dialog').toBe(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  if ((await menuButton(page).getAttribute('aria-expanded').catch(() => null)) === 'true') await page.keyboard.press('Escape');
  expect(await cardOpened(page), 'the held message opened nothing behind the dialog').toBe(false);
  // Nothing modal now: e on the held message opens its editor.
  await card.focus();
  await page.keyboard.press('e');
  await expect.poll(() => cardOpened(page), { message: 'e opens the held message’s editor once nothing modal is open' }).toBe(true);
  expect(acted()).toBe(0);
});

// Asserted: Ctrl+K never opens the palette over a dialog (everything outside it is inert); once the dialog has closed, it
// does.
test('ix ctrl+k over a dialog (asserts)', async ({ page }) => {
  await open(page, themed('/', 'dark'));
  const btn = await customizeButton(page);
  await btn.click();
  const dialog = page.getByRole('dialog', { name: /customi[sz]e/i });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(300);
  await expect(page.getByRole('dialog', { name: 'Search or jump to' })).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  if ((await menuButton(page).getAttribute('aria-expanded').catch(() => null)) === 'true') await page.keyboard.press('Escape');
  await openPalette(page);
  await expect(page.getByRole('dialog', { name: 'Search or jump to' })).toBeVisible();
});

// Asserted: the phone's Menu is modal, as dialogs are. With it open over Today, the content under it is inert, focus never
// reaches it however far Tab goes, and Today's keys send nothing; Escape closes it, gives focus back to Menu and the page
// back to the owner.
test('ix phone menu makes the page inert (asserts)', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone', 'The Menu is the phone’s');
  const acted = await countHeldActions(page);
  await open(page, themed('/', 'dark'));
  await expect(heldCard(page)).toBeVisible();
  const menu = menuButton(page);
  const covered = () => page.evaluate(() => !!(document.getElementById('main') as HTMLElement | null)?.inert);
  const inMain = () => page.evaluate(() => !!document.activeElement?.closest('#main'));
  await menu.click();
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  expect(await covered(), 'the page under the Menu is inert').toBe(true);
  for (const k of ['a', 'e', 'x']) await page.keyboard.press(k);
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    expect(await inMain(), `focus stays out of the covered page after Tab ${i + 1}`).toBe(false);
    for (const k of ['a', 'e', 'x']) await page.keyboard.press(k);
  }
  await page.waitForTimeout(300);
  expect(acted(), 'no held message approved or stopped from the Menu').toBe(0);
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  expect(await covered(), 'the page is not inert once the Menu has closed').toBe(false);
  expect(await menu.evaluate((e) => e === document.activeElement), 'focus returns to Menu').toBe(true);
  expect(await cardOpened(page), 'the held message opened nothing behind the Menu').toBe(false);
});

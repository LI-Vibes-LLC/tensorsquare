// Shared helpers for the hill-climb specs. Everything here finds things by role, accessible name or visible text,
// never by CSS class, so the checks survive a redesign.
import type { Locator, Page, TestInfo } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

/** e2e/out/<sub...>, created on demand. */
export function outDir(info: TestInfo, ...sub: string[]): string {
  const d = path.resolve(info.project.testDir, '..', 'out', ...sub);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

// ---- Settling: wait until the page has no requests in flight for a short quiet spell. -------------------------------

const TRACKED = new Set(['document', 'fetch', 'xhr', 'script', 'stylesheet']);
const trackers = new WeakMap<Page, { inflight: Set<unknown>; last: number }>();

function track(page: Page): { inflight: Set<unknown>; last: number } {
  let s = trackers.get(page);
  if (s) return s;
  const state = { inflight: new Set<unknown>(), last: Date.now() };
  trackers.set(page, state);
  page.on('request', (r) => {
    if (!TRACKED.has(r.resourceType())) return;
    state.inflight.add(r);
    state.last = Date.now();
  });
  const done = (r: unknown) => {
    if (state.inflight.delete(r)) state.last = Date.now();
  };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  // A navigation abandons whatever the old document had in flight.
  page.on('framenavigated', (f) => {
    if (f === page.mainFrame()) state.inflight.clear();
  });
  return state;
}

/** Waits until no document/script/API request has been in flight for quietMs (at most maxMs). */
export async function settle(page: Page, quietMs = 200, maxMs = 6000): Promise<void> {
  const s = track(page);
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    if (s.inflight.size === 0 && Date.now() - s.last >= quietMs) return;
    await page.waitForTimeout(25);
  }
}

/** Opens a path and waits for the app shell's main landmark; throws if the page doesn't load. */
export async function open(page: Page, url: string, opts: { maxSettleMs?: number } = {}): Promise<void> {
  track(page);
  const res = await page.goto(url, { waitUntil: 'domcontentloaded' });
  if (!res) throw new Error(`${url}: no response`);
  if (res.status() >= 400) throw new Error(`${url}: HTTP ${res.status()}`);
  await page.getByRole('main').first().waitFor({ state: 'visible', timeout: 20_000 });
  await settle(page, 200, opts.maxSettleMs ?? 6000);
}

/** Adds ?theme=dark|light (the app's forced-theme parameter) to a path. */
export function themed(url: string, theme: 'dark' | 'light'): string {
  return `${url}${url.includes('?') ? '&' : '?'}theme=${theme}`;
}

// ---- Command palette -------------------------------------------------------------------------------------------------

/** Ctrl+K, then waits until a text field has focus (the palette's input). */
export async function openPalette(page: Page): Promise<void> {
  await page.keyboard.press('Control+k');
  await page.waitForFunction(
    () => {
      const a = document.activeElement as HTMLElement | null;
      if (!a) return false;
      const role = a.getAttribute('role');
      return a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || role === 'combobox' || role === 'searchbox' || role === 'textbox';
    },
    undefined,
    { timeout: 5000 },
  );
}

export async function typeQuery(page: Page, q: string): Promise<void> {
  await page.keyboard.type(q, { delay: 10 });
  // Debounced search: let the debounce fire and the answer arrive.
  await page.waitForTimeout(250);
  await settle(page, 250);
}

/** The palette's results: ARIA options (the combobox/listbox pattern). */
export function paletteOptions(page: Page): Locator {
  return page.getByRole('option').filter({ visible: true });
}

export async function optionLabels(page: Page): Promise<string[]> {
  return (await paletteOptions(page).allTextContents()).map((t) => t.replace(/\s+/g, ' ').trim());
}

// ---- Destination signals ---------------------------------------------------------------------------------------------

/** Alternatives; each alternative is a set of locators that must all be visible. */
export type Signal = (page: Page) => Locator[][];

export async function signalVisible(page: Page, signal: Signal): Promise<boolean> {
  for (const all of signal(page)) {
    let ok = true;
    for (const loc of all) {
      if (!(await loc.filter({ visible: true }).first().isVisible().catch(() => false))) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

/** Makes an inner scroll container's full height visible (the app scrolls its main column, not the page). */
export async function expandToContent(page: Page, cap = 9000): Promise<void> {
  const extra = await page.evaluate(() => {
    let best = 0;
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('*'))) {
      const oy = getComputedStyle(el).overflowY;
      if (oy !== 'auto' && oy !== 'scroll') continue;
      best = Math.max(best, el.scrollHeight - el.clientHeight);
    }
    const doc = document.scrollingElement!;
    return Math.max(best, doc.scrollHeight - doc.clientHeight);
  });
  const vp = page.viewportSize();
  if (!vp || extra <= 0) return;
  await page.setViewportSize({ width: vp.width, height: Math.min(cap, vp.height + extra) });
  await settle(page, 150, 2000);
}

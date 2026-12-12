// Breadth-first click explorer and palette ranker for the frozen tasks.
//
// Clicks considered (the brief): links inside the main navigation landmark, any visible role=tab, and buttons with
// aria-expanded inside a navigation landmark. A state is the URL (minus ?theme) plus the selected tabs and the expanded
// navigation toggles; each state is reached by replaying its clicks from the start page, so the depth reported is a real
// click count. Links whose target URL was already seen are not clicked again (an <a href> goes where it says).
import type { Page } from '@playwright/test';
import { open, openPalette, optionLabels, paletteOptions, settle, signalVisible, typeQuery, type Signal } from './hc';

interface Action {
  idx: number;
  kind: 'link' | 'tab' | 'toggle';
  name: string;
  href: string | null;
  selected: boolean;
  key: string;
}

/** Tags the clickable candidates with data-hc-action and describes them. */
async function actions(page: Page): Promise<Action[]> {
  return page.evaluate(() => {
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return false;
      const cv = (el as HTMLElement & { checkVisibility?: (o: object) => boolean }).checkVisibility;
      return cv ? cv.call(el, { checkOpacity: true, checkVisibilityCSS: true }) : true;
    };
    const nameOf = (el: Element) => {
      const lb = el.getAttribute('aria-labelledby');
      const byId = lb ? lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ') : '';
      return (el.getAttribute('aria-label') || byId || el.textContent || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
    };
    document.querySelectorAll('[data-hc-action]').forEach((e) => e.removeAttribute('data-hc-action'));
    const navs = Array.from(document.querySelectorAll('nav, [role="navigation"]'));
    const main = navs.find((n) => /\b(main|primary)\b/i.test(n.getAttribute('aria-label') ?? '')) ?? navs[0];
    const out: { idx: number; kind: 'link' | 'tab' | 'toggle'; name: string; href: string | null; selected: boolean; key: string }[] = [];
    const keys = new Set<string>();
    const add = (el: Element, kind: 'link' | 'tab' | 'toggle') => {
      if (!visible(el) || el.hasAttribute('data-hc-action')) return;
      const name = nameOf(el);
      const href = kind === 'link' ? (el as HTMLAnchorElement).href || null : null;
      const key = `${kind}|${name}|${href ?? ''}`;
      if (keys.has(key)) return;
      keys.add(key);
      el.setAttribute('data-hc-action', String(out.length));
      const selected = kind === 'tab' ? el.getAttribute('aria-selected') === 'true' : false;
      out.push({ idx: out.length, kind, name, href, selected, key });
    };
    if (main) main.querySelectorAll('a[href], [role="link"]').forEach((e) => add(e, 'link'));
    document.querySelectorAll('[role="tab"]').forEach((e) => add(e, 'tab'));
    for (const n of navs) n.querySelectorAll('button[aria-expanded], [role="button"][aria-expanded]').forEach((e) => add(e, 'toggle'));
    return out;
  });
}

function normUrl(href: string): string {
  const u = new URL(href);
  u.searchParams.delete('theme');
  u.searchParams.sort();
  const q = u.searchParams.toString();
  return `${u.origin}${u.pathname}${q ? `?${q}` : ''}`;
}

async function stateKey(page: Page): Promise<{ key: string; url: string }> {
  const s = await page.evaluate(() => {
    const names = (sel: string, root: ParentNode = document) =>
      Array.from(root.querySelectorAll(sel))
        .map((e) => (e.getAttribute('aria-label') || e.textContent || '').replace(/\s+/g, ' ').trim())
        .sort();
    const navs = Array.from(document.querySelectorAll('nav, [role="navigation"]'));
    return {
      href: location.href,
      tabs: names('[role="tab"][aria-selected="true"]'),
      expanded: navs.flatMap((n) => names('[aria-expanded="true"]', n)).sort(),
    };
  });
  const url = normUrl(s.href);
  return { url, key: `${url} | tabs:${s.tabs.join(',')} | open:${s.expanded.join(',')}` };
}

async function clickByKey(page: Page, key: string): Promise<boolean> {
  const acts = await actions(page);
  const a = acts.find((x) => x.key === key);
  if (!a) return false;
  try {
    await page.locator(`[data-hc-action="${a.idx}"]`).click({ timeout: 5000 });
  } catch {
    return false;
  }
  await settle(page, 150);
  return true;
}

/** This origin's localStorage and sessionStorage, as plain entries. */
interface SavedStorage {
  local: [string, string][];
  session: [string, string][];
}

async function captureStorage(page: Page): Promise<SavedStorage> {
  return page.evaluate(() => {
    const all = (s: Storage) => Array.from({ length: s.length }, (_, i) => s.key(i)!).map((k): [string, string] => [k, s.getItem(k) ?? '']);
    return { local: all(localStorage), session: all(sessionStorage) };
  });
}

/**
 * Replays a node's clicks from the start page with the storage the exploration began with (sidebar folds are remembered
 * in localStorage, so a branch explored earlier must not change where a later replay starts), then checks that the
 * replay reached that node's state: a node it can't reach again is skipped rather than explored from somewhere else.
 */
async function replay(page: Page, start: string, path: Action[], baseline: SavedStorage, expectKey: string): Promise<boolean> {
  await page.evaluate((b) => {
    localStorage.clear();
    sessionStorage.clear();
    for (const [k, v] of b.local) localStorage.setItem(k, v);
    for (const [k, v] of b.session) sessionStorage.setItem(k, v);
  }, baseline);
  await open(page, start);
  for (const a of path) if (!(await clickByKey(page, a.key))) return false;
  return (await stateKey(page)).key === expectKey;
}

export interface ExploreResult {
  minClicks: number | null;
  path: string[] | null;
  clicksMade: number;
  statesSeen: number;
  truncated: boolean;
  ms: number;
}

export async function explore(page: Page, start: string, signal: Signal, opts: { maxDepth?: number; budgetMs?: number } = {}): Promise<ExploreResult> {
  const maxDepth = opts.maxDepth ?? 4;
  const budget = opts.budgetMs ?? 8 * 60_000;
  const t0 = Date.now();
  let clicksMade = 0;
  const done = (minClicks: number | null, path: Action[] | null, truncated = false): ExploreResult => ({
    minClicks,
    path: path ? path.map((a) => `${a.kind}: ${a.name}`) : null,
    clicksMade,
    statesSeen: seen.size,
    truncated,
    ms: Date.now() - t0,
  });

  await open(page, start);
  const baseline = await captureStorage(page);
  const first = await stateKey(page);
  const seen = new Set([first.key]);
  const seenUrls = new Set([first.url]);
  if (await signalVisible(page, signal)) return done(0, []);
  let frontier: { path: Action[]; key: string }[] = [{ path: [], key: first.key }];

  for (let depth = 1; depth <= maxDepth; depth++) {
    const next: typeof frontier = [];
    for (const node of frontier) {
      if (!(await replay(page, start, node.path, baseline, node.key))) continue;
      let atNode = true;
      for (const a of await actions(page)) {
        if (a.kind === 'tab' && a.selected) continue;
        if (a.kind === 'link') {
          if (!a.href) continue;
          if (new URL(a.href).origin !== new URL(page.url()).origin) continue;
          if (seenUrls.has(normUrl(a.href))) continue;
        }
        if (Date.now() - t0 > budget) return done(null, null, true);
        if (!atNode && !(await replay(page, start, node.path, baseline, node.key))) break;
        const clicked = await clickByKey(page, a.key);
        clicksMade++;
        const now = await stateKey(page);
        atNode = now.key === node.key;
        if (!clicked || seen.has(now.key)) continue;
        seen.add(now.key);
        seenUrls.add(now.url);
        const path = [...node.path, a];
        if (await signalVisible(page, signal)) return done(depth, path);
        if (depth < maxDepth) next.push({ path, key: now.key });
      }
    }
    frontier = next;
    if (!frontier.length) break;
  }
  return done(null, null);
}

export interface PaletteResult {
  query: string;
  rank: number | null;
  options: string[];
}

/** Ctrl+K from the start page, type the query, choose result 1, 2, … until one leads to the destination. */
export async function paletteRank(page: Page, query: string, signal: Signal, maxOptions = 10): Promise<PaletteResult> {
  const prepare = async () => {
    await open(page, '/');
    await openPalette(page);
    await typeQuery(page, query);
  };
  await prepare();
  const options = await optionLabels(page);
  for (let r = 1; r <= Math.min(options.length, maxOptions); r++) {
    if (r > 1) await prepare();
    const opts = paletteOptions(page);
    if ((await opts.count()) < r) break;
    try {
      await opts.nth(r - 1).click({ timeout: 5000 });
    } catch {
      continue;
    }
    await settle(page, 200);
    if (await signalVisible(page, signal)) return { query, rank: r, options };
  }
  return { query, rank: null, options };
}

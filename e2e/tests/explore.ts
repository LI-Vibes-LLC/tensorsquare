// Breadth-first click explorer and palette ranker for the frozen tasks.
//
// Clicks considered: links inside any navigation landmark or the banner (the sidebar, the phone's tab bar and Menu, the
// top bar's app switch, breadcrumbs), any visible role=tab, buttons with aria-expanded inside a navigation landmark, and,
// from the start page only (Today), the links in its main content: Today's signposts ("Needs you"), which is navigation
// from Today. (The first hill climb counted only the main navigation landmark's links; its Today never needed a
// signpost.) Links into TensorBank (/bank) are followed only for a task whose destination is there. A state is the URL
// (minus ?theme) plus the selected tabs and the expanded navigation toggles; each state is reached by replaying its clicks
// from the start page, so the depth reported is a real click count. Links whose target URL was already seen are not
// clicked again (an <a href> goes where it says).
import type { Page } from '@playwright/test';
import { landed, open, openPalette, optionLabels, paletteOptions, settle, signalVisible, typeQuery, type Signal } from './hc';

interface Action {
  idx: number;
  kind: 'link' | 'tab' | 'toggle';
  name: string;
  href: string | null;
  selected: boolean;
  key: string;
  /** A link in the start page's main content (a signpost). */
  content: boolean;
}

/** Tags the clickable candidates with data-hc-action and describes them. */
async function actions(page: Page, withContent: boolean): Promise<Action[]> {
  return page.evaluate((withContent) => {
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
    const banners = Array.from(document.querySelectorAll('header, [role="banner"]'));
    const out: { idx: number; kind: 'link' | 'tab' | 'toggle'; name: string; href: string | null; selected: boolean; key: string; content: boolean }[] = [];
    const keys = new Set<string>();
    const modal = document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]');
    const add = (el: Element, kind: 'link' | 'tab' | 'toggle', content = false) => {
      if (!visible(el) || el.hasAttribute('data-hc-action')) return;
      // Nothing behind a modal (a dialog, or the page under the phone's Menu) can be clicked: it isn't offered.
      if (el.closest('[inert]') || (modal && !modal.contains(el))) return;
      const name = nameOf(el);
      const href = kind === 'link' ? (el as HTMLAnchorElement).href || null : null;
      const key = `${kind}|${name}|${href ?? ''}`;
      if (keys.has(key)) return;
      keys.add(key);
      el.setAttribute('data-hc-action', String(out.length));
      const selected = kind === 'tab' ? el.getAttribute('aria-selected') === 'true' : false;
      out.push({ idx: out.length, kind, name, href, selected, key, content });
    };
    for (const n of [...navs, ...banners]) n.querySelectorAll('a[href], [role="link"]').forEach((e) => add(e, 'link'));
    document.querySelectorAll('[role="tab"]').forEach((e) => add(e, 'tab'));
    // Folds and menus; not Customize navigation (a dialog that changes the arrangement, not a way somewhere).
    for (const n of navs)
      n.querySelectorAll('button[aria-expanded], [role="button"][aria-expanded]').forEach((e) => {
        if (/customi[sz]e/i.test(nameOf(e))) return;
        add(e, 'toggle');
      });
    if (withContent) {
      const main = document.querySelector('main, [role="main"]');
      if (main) main.querySelectorAll('a[href]').forEach((e) => add(e, 'link', true));
    }
    return out;
  }, withContent);
}

function normUrl(href: string): string {
  const u = new URL(href);
  u.searchParams.delete('theme');
  u.searchParams.sort();
  const q = u.searchParams.toString();
  return `${u.origin}${u.pathname}${q ? `?${q}` : ''}`;
}

const isBank = (href: string) => /^\/bank(\/|$)/.test(new URL(href).pathname);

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

async function clickByKey(page: Page, key: string, withContent: boolean): Promise<boolean> {
  const acts = await actions(page, withContent);
  const a = acts.find((x) => x.key === key);
  if (!a) return false;
  const before = page.url();
  const el = page.locator(`[data-hc-action="${a.idx}"]`);
  try {
    await el.click({ timeout: 5000 });
  } catch {
    // Once more with it in the middle of the screen (the phone's tab bar can cover a row near the bottom).
    try {
      await el.evaluate((e) => e.scrollIntoView({ block: 'center' }));
      await el.click({ timeout: 5000 });
    } catch {
      return false;
    }
  }
  // Into or out of TensorBank: another app, a full page load.
  if (a.href && isBank(a.href) !== isBank(before)) await landed(page, 150);
  else await settle(page, 150);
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
 * Where a node is reached from: the address its last link led to (a link goes where it says, so opening that address is
 * the same as clicking every link on the way), then the tabs and toggles clicked after it.
 */
interface Entry {
  url: string;
  rest: Action[];
}

/**
 * Replays a node from its entry with the storage the exploration began with (sidebar folds are remembered in
 * localStorage, so a branch explored earlier must not change where a later replay starts), then checks that the replay
 * reached that node's state: a node it can't reach again is skipped rather than explored from somewhere else.
 */
async function replay(page: Page, start: string, node: { path: Action[]; entry: Entry }, baseline: SavedStorage, expectKey: string): Promise<boolean> {
  const restore = () =>
    page.evaluate((b) => {
      localStorage.clear();
      sessionStorage.clear();
      for (const [k, v] of b.local) localStorage.setItem(k, v);
      for (const [k, v] of b.session) sessionStorage.setItem(k, v);
    }, baseline);
  // Fast: from the entry's address.
  await restore();
  await open(page, node.entry.url);
  let ok = true;
  for (const a of node.entry.rest) if (!(await clickByKey(page, a.key, false))) ok = false;
  if (ok && (await stateKey(page)).key === expectKey) return true;
  // Not the same state that way (a fold opened before the link, say): every click again from the start page.
  if (node.entry.url === start && node.entry.rest.length === node.path.length) return false;
  await restore();
  await open(page, start);
  for (const [i, a] of node.path.entries()) if (!(await clickByKey(page, a.key, i === 0))) return false;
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

export async function explore(page: Page, start: string, signal: Signal, opts: { maxDepth?: number; budgetMs?: number; bank?: boolean } = {}): Promise<ExploreResult> {
  const maxDepth = opts.maxDepth ?? 4;
  const budget = opts.budgetMs ?? 8 * 60_000;
  const t0 = Date.now();
  let clicksMade = 0;
  const done = (minClicks: number | null, path: Action[] | null, truncated = false): ExploreResult => ({
    minClicks,
    path: path ? path.map((a) => `${a.content ? 'signpost' : a.kind}: ${a.name}`) : null,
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
  let frontier: { path: Action[]; key: string; entry: Entry }[] = [{ path: [], key: first.key, entry: { url: start, rest: [] } }];

  for (let depth = 1; depth <= maxDepth; depth++) {
    const next: typeof frontier = [];
    for (const node of frontier) {
      if (!(await replay(page, start, node, baseline, node.key))) continue;
      let atNode = true;
      // The start page's signposts are offered there only (depth 1).
      const withContent = node.path.length === 0;
      for (const a of await actions(page, withContent)) {
        if (a.kind === 'tab' && a.selected) continue;
        if (a.kind === 'link') {
          if (!a.href) continue;
          if (new URL(a.href).origin !== new URL(page.url()).origin) continue;
          if (isBank(a.href) && !opts.bank) continue;
          if (seenUrls.has(normUrl(a.href))) continue;
        }
        if (Date.now() - t0 > budget) return done(null, null, true);
        if (!atNode && !(await replay(page, start, node, baseline, node.key))) break;
        const clicked = await clickByKey(page, a.key, withContent);
        clicksMade++;
        const now = await stateKey(page);
        atNode = now.key === node.key;
        if (!clicked || seen.has(now.key)) continue;
        seen.add(now.key);
        seenUrls.add(now.url);
        const path = [...node.path, a];
        if (await signalVisible(page, signal)) return done(depth, path);
        // A new page may still be drawing what it loaded: looked at once more.
        if (now.url !== node.entry.url) {
          await page.waitForTimeout(400);
          if (await signalVisible(page, signal)) return done(depth, path);
        }
        if (depth < maxDepth) next.push({ path, key: now.key, entry: a.kind === 'link' ? { url: now.url, rest: [] } : { url: node.entry.url, rest: [...node.entry.rest, a] } });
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
    // A TensorBank result is another app: a full page load.
    await page.waitForTimeout(150);
    await landed(page, 200);
    if (await signalVisible(page, signal)) return { query, rank: r, options };
  }
  return { query, rank: null, options };
}

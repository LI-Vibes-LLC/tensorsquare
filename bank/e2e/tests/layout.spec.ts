// Phone layout: no horizontal page scroll on the key pages, and every main-navigation destination is reachable by a
// visible control. Violations fail. Results: e2e/out/layout-phone.json (merged at the end).
import { expect, test } from '@playwright/test';
import path from 'node:path';
import { open, openPalette, outDir, settle, writeJson } from './hc';

const PAGES = [
  { name: 'today', url: '/' },
  { name: 'operations', url: '/operations' },
  { name: 'operations-workers', url: '/operations?tab=workers' },
  { name: 'docpress', url: '/docpress' },
  { name: 'library', url: '/library' },
  { name: 'palette-open', url: '/', palette: true },
];

// The sidebar's destinations at v0.7.0 (apps/web/src/App.tsx NAV). A redesign may regroup them, but each must stay
// reachable from the navigation by a visible control.
const NAV: [string, string][] = [
  ['Today', '/'],
  ['Ask', '/ask'],
  ['Library', '/library'],
  ['Review', '/review'],
  ['Commitments', '/commitments'],
  ['People', '/people'],
  ['Voice', '/voice'],
  ['Watching', '/watching'],
  ['Import', '/import'],
  ['Sources', '/sources'],
  ['Doc Press', '/docpress'],
  ['Graph', '/graph'],
  ['Projects', '/projects'],
  ['Connections', '/connections'],
  ['Agents', '/agents'],
  ['Access', '/access'],
  ['Overview', '/overview'],
  ['Operations', '/operations'],
  ['Settings', '/settings'],
];

test.beforeEach(({}, info) => {
  test.skip(info.project.name !== 'phone', 'phone layout checks only');
});

for (const [i, p] of PAGES.entries()) {
  test(`no horizontal scroll: ${p.name}`, async ({ page }, info) => {
    await open(page, p.url);
    if (p.palette) await openPalette(page);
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
    writeJson(path.join(outDir(info, 'parts', `layout-${info.project.name}`), `scroll-${i}-${p.name}.json`), {
      check: 'no-horizontal-scroll',
      page: p.name,
      url: p.url,
      ok,
      ...m,
    });
    info.annotations.push({ type: 'layout', description: JSON.stringify({ page: p.name, ok, scrollWidth: m.scrollWidth, clientWidth: m.clientWidth }) });
    expect(m.scrollWidth, `${p.name}: the page scrolls sideways (${m.scrollWidth} > ${m.clientWidth}); reaching past the edge: ${m.wide.slice(0, 5).join('; ')}`).toBeLessThanOrEqual(
      m.clientWidth + 1,
    );
  });
}

test('main navigation reachable', async ({ page }, info) => {
  test.setTimeout(5 * 60_000);
  const results: { label: string; path: string; ok: boolean; via: string[]; note?: string }[] = [];
  for (const [label, dest] of NAV) {
    // Start on a page that is not itself a destination.
    await open(page, '/operations?tab=system');
    // A visible link to the destination in a navigation landmark or the banner; otherwise open a collapsed toggle there
    // (More, a menu button), one at a time, and look again.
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

// Screenshots for the judging packet (no visual assertions): e2e/out/shots/<project>-<name>-<theme>.png, both themes
// through ?theme=dark|light, animations off. The app scrolls its main column, so "full" shots grow the viewport to
// the content's height first.
import { test, type Page } from '@playwright/test';
import path from 'node:path';
import { expandToContent, open, openPalette, outDir, settle, themed, typeQuery } from './hc';

interface Shot {
  name: string;
  url: string;
  full?: boolean;
  sidebar?: 'hold' | 'fail';
  act?: (page: Page) => Promise<void>;
}

/** Opens the first collapsed toggle in the navigation (More) that can be opened. A shell whose sections all start open,
 * while its saved arrangement loads or after it failed (Customize unavailable), has none: the shot shows it as it is. */
async function openMore(page: Page): Promise<void> {
  const t = page.getByRole('navigation').getByRole('button', { expanded: false, disabled: false }).first();
  if (!(await t.count())) return;
  await t.click();
  await settle(page, 150, 2000);
}

const SHOTS: Shot[] = [
  { name: 'today', url: '/', full: true },
  { name: 'sidebar-more-open', url: '/', act: openMore },
  { name: 'palette-open', url: '/', act: openPalette },
  { name: 'palette-query', url: '/', act: async (p) => (await openPalette(p), await typeQuery(p, 'webhook')) },
  { name: 'palette-empty', url: '/', act: async (p) => (await openPalette(p), await typeQuery(p, 'zzqx')) },
  { name: 'operations', url: '/operations', full: true },
  { name: 'operations-workers', url: '/operations?tab=workers', full: true },
  { name: 'docpress', url: '/docpress', full: true },
  { name: 'library', url: '/library', full: true },
  // The sidebar arrangement (GET /api/ui/sidebar) still loading, and failed; More shows the state.
  { name: 'sidebar-loading', url: '/', sidebar: 'hold', act: openMore },
  { name: 'sidebar-failed', url: '/', sidebar: 'fail', act: openMore },
];

for (const theme of ['dark', 'light'] as const) {
  for (const s of SHOTS) {
    test(`shot ${s.name} ${theme}`, async ({ page }, info) => {
      if (s.sidebar === 'hold') {
        // Never answered while the shot is taken.
        await page.route('**/api/ui/sidebar', () => new Promise<void>(() => {}));
      } else if (s.sidebar === 'fail') {
        await page.route('**/api/ui/sidebar', (route) =>
          route.request().method() === 'GET'
            ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'demo: sidebar failed to load' }) })
            : route.continue(),
        );
      }
      await open(page, themed(s.url, theme), { maxSettleMs: s.sidebar === 'hold' ? 1500 : 6000 });
      if (s.act) await s.act(page);
      if (s.full) await expandToContent(page);
      await page.screenshot({
        path: path.join(outDir(info, 'shots'), `${info.project.name}-${s.name}-${theme}.png`),
        fullPage: !!s.full,
        animations: 'disabled',
        caret: 'hide',
      });
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    });
  }
}

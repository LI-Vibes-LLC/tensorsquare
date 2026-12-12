// Screenshots for the judging packet (no visual assertions): e2e/out/shots/<project>-<name>-<theme>.png for every captured
// page (tests/hc.ts PAGES), both themes through ?theme=dark|light, animations off. The app scrolls its main column, so
// "full" shots grow the viewport to the content's height first (at most 9000 px). A page that rendered no text fails.
import path from 'node:path';
import { expandToContent, expect, openCaptured, outDir, PAGES, test } from './hc';

for (const theme of ['dark', 'light'] as const) {
  for (const s of PAGES) {
    test(`shot ${s.name} ${theme}`, async ({ page }, info) => {
      test.skip(!!s.only && s.only !== info.project.name, `${s.only} only`);
      await openCaptured(page, s, theme);
      // A page that rendered nothing (the app crashed) is not evidence of anything: it fails, never a blank shot.
      const text = await page.evaluate(() => document.body.innerText.trim().length);
      expect(text, `${s.name}: the page rendered no text`).toBeGreaterThan(20);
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

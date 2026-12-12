// axe-core (WCAG 2.0/2.1 A and AA) on every captured page (tests/hc.ts PAGES: the same states the screenshots show, the
// palette, the Menu, Customize and the loading, empty and failed states among them), at both viewports. Violations never
// fail the test (the hill climb compares counts by rule and page); a page that doesn't load does. Results:
// e2e/out/axe-<project>.json (merged at the end).
import AxeBuilder from '@axe-core/playwright';
import path from 'node:path';
import { openCaptured, outDir, PAGES, test, writeJson } from './hc';

const IMPACTS = ['critical', 'serious', 'moderate', 'minor'] as const;

for (const [i, p] of PAGES.entries()) {
  if (p.shotOnly) continue;
  test(`axe ${p.name}`, async ({ page }, info) => {
    test.skip(!!p.only && p.only !== info.project.name, `${p.only} only`);
    await openCaptured(page, p, 'dark');
    const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    const rules: Record<string, number> = {};
    const nodes: Record<string, number> = {};
    for (const impact of IMPACTS) {
      const vs = r.violations.filter((v) => v.impact === impact);
      rules[impact] = vs.length;
      nodes[impact] = vs.reduce((n, v) => n + v.nodes.length, 0);
    }
    const violations = r.violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      helpUrl: v.helpUrl,
      nodes: v.nodes.map((n) => ({ target: n.target, summary: n.failureSummary, html: n.html.slice(0, 300) })),
    }));
    writeJson(path.join(outDir(info, 'parts', `axe-${info.project.name}`), `${String(i).padStart(2, '0')}-${p.name}.json`), { page: p.name, url: p.url, rules, nodes, violations });
    info.annotations.push({
      type: 'axe',
      description: JSON.stringify({ page: p.name, serious: rules.serious, critical: rules.critical, seriousNodes: nodes.serious, criticalNodes: nodes.critical }),
    });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
}

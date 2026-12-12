// After the run: merge the per-test parts (e2e/out/parts/<kind>-<project>/*.json) into e2e/out/<kind>-<project>.json,
// and write e2e/out/summary.json and summary.md with the numbers the hill climb compares.
import fs from 'node:fs';
import path from 'node:path';

const OUT = path.resolve(__dirname, 'out');

function readParts(dir: string): any[] {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
}

export default function teardown(): void {
  const partsRoot = path.join(OUT, 'parts');
  if (!fs.existsSync(partsRoot)) return;
  const summary: Record<string, any> = { generatedAt: new Date().toISOString(), baseURL: process.env.TB_E2E_URL ?? 'http://127.0.0.1:7499' };
  const md: string[] = ['# Hill-climb run summary', '', `Generated ${summary.generatedAt} against ${summary.baseURL}.`, ''];

  for (const dir of fs.readdirSync(partsRoot).sort()) {
    const m = /^(tasks|axe|layout)-(.+)$/.exec(dir);
    if (!m) continue;
    const [, kind, project] = m;
    const parts = readParts(path.join(partsRoot, dir));
    if (kind === 'tasks') {
      fs.writeFileSync(path.join(OUT, `tasks-${project}.json`), JSON.stringify({ project, tasks: parts }, null, 2) + '\n');
      summary[`tasks-${project}`] = parts.map((t) => ({ n: t.n, task: t.task, paletteBestRank: t.paletteBestRank, minClicks: t.minClicks, pass: t.pass }));
      md.push(`## Tasks (${project})`, '', '| # | Task | Palette ranks | Best rank | Min clicks | Pass |', '|---|---|---|---|---|---|');
      for (const t of parts) {
        const ranks = t.palette.map((p: any) => `${p.query}: ${p.rank ?? '-'}`).join('; ');
        md.push(`| ${t.n} | ${t.title} | ${ranks} | ${t.paletteBestRank ?? '-'} | ${t.minClicks ?? '-'} | ${t.pass ? 'pass' : 'FAIL'} |`);
      }
      md.push('');
    } else if (kind === 'axe') {
      fs.writeFileSync(path.join(OUT, `axe-${project}.json`), JSON.stringify({ project, pages: parts }, null, 2) + '\n');
      summary[`axe-${project}`] = parts.map((p) => ({ page: p.page, rules: p.rules, nodes: p.nodes }));
      md.push(`## axe, WCAG 2.1 A/AA (${project})`, '', '| Page | Critical rules (nodes) | Serious rules (nodes) | Moderate | Minor |', '|---|---|---|---|---|');
      for (const p of parts) {
        md.push(`| ${p.page} | ${p.rules.critical} (${p.nodes.critical}) | ${p.rules.serious} (${p.nodes.serious}) | ${p.rules.moderate} | ${p.rules.minor} |`);
      }
      md.push('');
    } else {
      fs.writeFileSync(path.join(OUT, `layout-${project}.json`), JSON.stringify({ project, checks: parts }, null, 2) + '\n');
      summary[`layout-${project}`] = parts.map((p) =>
        p.check === 'nav-reachable'
          ? { check: p.check, ok: p.ok, failed: p.results.filter((r: any) => !r.ok).map((r: any) => r.label) }
          : { check: p.check, page: p.page, ok: p.ok, scrollWidth: p.scrollWidth, clientWidth: p.clientWidth },
      );
      md.push(`## Layout (${project})`, '');
      for (const p of parts) {
        if (p.check === 'nav-reachable') {
          const bad = p.results.filter((r: any) => !r.ok).map((r: any) => `${r.label} (${r.note ?? ''})`);
          md.push(`- Navigation reachable: ${p.ok ? 'yes' : `NO: ${bad.join(', ')}`}`);
        } else {
          md.push(`- ${p.page}: ${p.ok ? 'no sideways scroll' : `SCROLLS SIDEWAYS (${p.scrollWidth} > ${p.clientWidth})`}`);
        }
      }
      md.push('');
    }
  }
  const shots = path.join(OUT, 'shots');
  if (fs.existsSync(shots)) {
    summary.shots = fs.readdirSync(shots).filter((f) => f.endsWith('.png')).sort();
    md.push(`## Screenshots`, '', `${summary.shots.length} files in shots/.`, '');
  }
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  fs.writeFileSync(path.join(OUT, 'summary.md'), md.join('\n'));
}

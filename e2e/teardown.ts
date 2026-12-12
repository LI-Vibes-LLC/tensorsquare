// After each pass (e2e/hc-verify.sh runs two: main, then flows): merge the per-test parts (e2e/out/parts/<kind>-<project>/
// *.json) into e2e/out/<kind>-<project>.json, and write e2e/out/summary.json and summary.md with the numbers the hill climb
// compares: the task table (palette ranks and clicks, both recorded), axe counts (serious and critical by rule and page),
// the layout results (sideways scroll, reachability, the app switch), the flows, and the screenshot list. Harness v2 adds,
// after those and as evidence only: touch targets (parts/targets-phone -> targets-phone.json), the phone flows
// d-h (evidenceOnly, in a table of their own: the original Flows table keeps the eleven gated ones), the keyboard-only
// flows, the app-switch round trips and the ARIA form snapshots.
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
  const summary: Record<string, any> = { generatedAt: new Date().toISOString(), baseURL: process.env.TS_E2E_URL ?? 'http://127.0.0.1:7610' };
  const md: string[] = ['# Hill-climb run summary', '', `Generated ${summary.generatedAt} against ${summary.baseURL}.`, ''];
  // Harness v2: sections added after the original ones, so those keep their order.
  const extra: string[] = [];

  for (const dir of fs.readdirSync(partsRoot).sort()) {
    const m = /^(tasks|axe|layout|targets)-(.+)$/.exec(dir);
    if (!m) continue;
    const [, kind, project] = m;
    const parts = readParts(path.join(partsRoot, dir));
    if (kind === 'targets') {
      // Harness v2, evidence only: touch-target sizes (tests/targets.spec.ts).
      fs.writeFileSync(path.join(OUT, `targets-${project}.json`), JSON.stringify({ project, pages: parts }, null, 2) + '\n');
      const ok = parts.filter((p) => !p.error);
      summary[`targets-${project}`] = parts.map((p) => (p.error ? { page: p.page, error: p.error } : { page: p.page, targets: p.targets, under24: p.under24, under24NotExempt: p.under24NotExempt, under44: p.under44 }));
      const sum = (k: string) => ok.reduce((n, p) => n + (p[k] as number), 0);
      extra.push(`## Touch targets (${project})`, '');
      extra.push(
        'Evidence only, not a gate. Every tappable element on each captured page (dark), its hit area as rendered (bounding box; a checkbox or radio with its label) in CSS px. “< 24” fails WCAG 2.2 AA 2.5.8’s minimum unless exempt: a link inline in a sentence, or one with room around it (a 24 px circle centred on it meets no other target). “< 44” is under the comfortable size (2.5.5 AAA, Apple’s 44 pt). Each page’s elements under 44 px, with names, sizes and positions: targets-phone.json.',
        '',
      );
      extra.push(`${ok.length} pages; ${sum('targets')} targets; ${sum('under24')} smaller than 24×24 (${sum('under24Inline')} inline links, ${sum('under24SpacingOk')} with room around them, ${sum('under24NotExempt')} not exempt); ${sum('under44')} smaller than 44×44.`, '');
      extra.push('| Page | Targets | < 24 | < 24, inline links | < 24, room around | < 24, not exempt | < 44 | Smallest not exempt (name, w×h) |', '|---|---|---|---|---|---|---|---|');
      for (const p of parts) {
        if (p.error) {
          extra.push(`| ${p.page} | (error: ${String(p.error).replace(/\|/g, '/')}) | | | | | | |`);
          continue;
        }
        const worst = (p.small as any[])
          .filter((t) => (t.w < 24 || t.h < 24) && !t.inline && !t.spacingOk)
          .slice(0, 3)
          .map((t) => `${t.role} “${String(t.name || '(no name)').slice(0, 30).replace(/\|/g, '/')}” ${t.w}×${t.h}`)
          .join('; ');
        // None not exempt: the smallest there are, with what they are (an exempt one under 24, or one under 44).
        const kind = (t: any) => (t.w < 24 || t.h < 24 ? (t.inline ? '< 24, inline' : '< 24, room around') : '< 44');
        const worst44 = worst || (p.small as any[]).slice(0, 2).map((t) => `(${kind(t)}) ${t.role} “${String(t.name || '(no name)').slice(0, 30).replace(/\|/g, '/')}” ${t.w}×${t.h}`).join('; ');
        extra.push(`| ${p.page} | ${p.targets} | ${p.under24} | ${p.under24Inline} | ${p.under24SpacingOk} | ${p.under24NotExempt} | ${p.under44} | ${worst44 || '-'} |`);
      }
      extra.push('');
    } else if (kind === 'tasks') {
      fs.writeFileSync(path.join(OUT, `tasks-${project}.json`), JSON.stringify({ project, tasks: parts }, null, 2) + '\n');
      summary[`tasks-${project}`] = parts.map((t) => ({ n: t.n, task: t.task, paletteBestRank: t.paletteBestRank, minClicks: t.minClicks, passByClicks: t.passByClicks, passByPalette: t.passByPalette, pass: t.pass }));
      md.push(`## Tasks (${project})`, '', 'Pass: at most 4 clicks from Today, or a palette rank of 1-3 for at least one word. Both are recorded.', '');
      md.push('| # | Task | Palette ranks | Best rank | Min clicks | Click path | Pass |', '|---|---|---|---|---|---|---|');
      for (const t of parts) {
        const ranks = t.palette.map((p: any) => `${p.query}: ${p.rank ?? '-'}`).join('; ');
        const by = t.pass ? [t.passByClicks ? 'clicks' : '', t.passByPalette ? 'palette' : ''].filter(Boolean).join(' + ') : '';
        md.push(`| ${t.n} | ${t.title} | ${ranks} | ${t.paletteBestRank ?? '-'} | ${t.minClicks ?? '-'} | ${t.clickPath ? t.clickPath.join(' → ') || '(on Today)' : (t.explorer?.truncated ? 'out of time' : '-')} | ${t.pass ? `pass (${by})` : 'FAIL'} |`);
      }
      md.push('');
    } else if (kind === 'axe') {
      fs.writeFileSync(path.join(OUT, `axe-${project}.json`), JSON.stringify({ project, pages: parts }, null, 2) + '\n');
      summary[`axe-${project}`] = parts.map((p) => ({ page: p.page, rules: p.rules, nodes: p.nodes, serious: p.violations.filter((v: any) => v.impact === 'serious' || v.impact === 'critical').map((v: any) => `${v.id} (${v.impact}, ${v.nodes.length})`) }));
      const sc = parts.reduce((n, p) => n + p.rules.serious + p.rules.critical, 0);
      md.push(`## axe, WCAG 2.1 A/AA (${project})`, '', `${parts.length} pages; ${sc} serious or critical rule violations in all.`, '');
      md.push('| Page | Critical rules (nodes) | Serious rules (nodes) | Moderate | Minor | Serious and critical, by rule |', '|---|---|---|---|---|---|');
      for (const p of parts) {
        const rules = p.violations.filter((v: any) => v.impact === 'serious' || v.impact === 'critical').map((v: any) => `${v.id} (${v.nodes.length})`).join(', ');
        md.push(`| ${p.page} | ${p.rules.critical} (${p.nodes.critical}) | ${p.rules.serious} (${p.nodes.serious}) | ${p.rules.moderate} | ${p.rules.minor} | ${rules || '-'} |`);
      }
      md.push('');
    } else {
      fs.writeFileSync(path.join(OUT, `layout-${project}.json`), JSON.stringify({ project, checks: parts }, null, 2) + '\n');
      summary[`layout-${project}`] = parts.map((p) =>
        p.check === 'nav-reachable'
          ? { check: p.check, ok: p.ok, failed: p.results.filter((r: any) => !r.ok).map((r: any) => r.label) }
          : p.check === 'app-switch'
            ? { check: p.check, ok: p.ok, failed: p.steps.filter((s: any) => !s.ok).map((s: any) => s.step) }
            : { check: p.check, page: p.page, ok: p.ok, scrollWidth: p.scrollWidth, clientWidth: p.clientWidth },
      );
      md.push(`## Layout (${project})`, '');
      const scroll = parts.filter((p) => p.check === 'no-horizontal-scroll');
      if (scroll.length) md.push(`- No sideways scroll at 390 px: ${scroll.every((p) => p.ok) ? `yes, on all ${scroll.length} pages` : `NO on ${scroll.filter((p) => !p.ok).length} of ${scroll.length}`}`);
      for (const p of parts) {
        if (p.check === 'nav-reachable') {
          const bad = p.results.filter((r: any) => !r.ok).map((r: any) => `${r.label} (${r.note ?? ''})`);
          md.push(`- Navigation reachable: ${p.ok ? `yes (${p.results.length} destinations)` : `NO: ${bad.join(', ')}`}`);
        } else if (p.check === 'app-switch') {
          md.push(`- Top bar app switch (TensorSquare ⇄ TensorBank): ${p.ok ? 'present and working both ways' : `NO: ${p.steps.filter((s: any) => !s.ok).map((s: any) => `${s.step}${s.detail ? ` (${s.detail})` : ''}`).join('; ')}`}`);
        } else if (!p.ok) {
          md.push(`  - ${p.page}: SCROLLS SIDEWAYS (${p.scrollWidth} > ${p.clientWidth})`);
        }
      }
      md.push('');
    }
  }
  const interact = path.join(OUT, 'interact');
  if (fs.existsSync(interact)) {
    // The gated flows (desktop a-h, phone a-c) in the original table; harness v2's evidence-only flows (the phone's d-h)
    // in a table of their own after it.
    const all = fs
      .readdirSync(interact)
      .filter((f) => /-flow-.+\.json$/.test(f))
      .sort()
      .map((f) => JSON.parse(fs.readFileSync(path.join(interact, f), 'utf8')));
    const flows = all.filter((j) => !j.evidenceOnly);
    const evidence = all.filter((j) => j.evidenceOnly);
    if (flows.length) {
      md.push('## Flows', '', '| Viewport | Flow | Steps | Completed |', '|---|---|---|---|');
      summary.flows = flows.map((j) => {
        const err = j.steps.find((s: any) => s.error);
        md.push(`| ${j.project} | ${j.title} | ${j.steps.length} | ${err ? `NO: step ${err.n}, ${err.error}` : 'yes'} |`);
        return { project: j.project, flow: j.flow, steps: j.steps.length, completed: !err };
      });
      md.push('', 'Each flow’s steps: interact/<viewport>-flow-<id>.md; its screenshots: shots/<viewport>-flow-<id>-<step>.png.', '');
      const light = flows.flatMap((j) => j.steps.filter((s: any) => s.shotLight).map((s: any) => s.shotLight as string));
      if (light.length) md.push(`Each desktop flow’s last screen in the light theme too (harness v2): ${light.length} shots, shots/<viewport>-flow-<id>-<step>-light.png (named on the flow’s last step).`, '');
    }
    if (evidence.length) {
      extra.push('## Flows on the phone, d-h (evidence only, not gated)', '', 'The desktop’s flows d-h done at the phone’s size (harness v2). Not part of gate 8.', '');
      extra.push('| Viewport | Flow | Steps | Completed |', '|---|---|---|---|');
      summary.evidenceFlows = evidence.map((j) => {
        const err = j.steps.find((s: any) => s.error);
        extra.push(`| ${j.project} | ${j.title} | ${j.steps.length} | ${err ? `no: step ${err.n}, ${String(err.error).replace(/\|/g, '/')}` : 'yes'} |`);
        return { project: j.project, flow: j.flow, steps: j.steps.length, completed: !err };
      });
      extra.push('', 'Steps: interact/flows-phone-flow-<id>.md; screenshots: shots/flows-phone-flow-<id>-<step>.png.', '');
    }
    // Harness v2: keyboard-only flows (tests/keyboard-flows.spec.ts) and the app-switch round trips (tests/evidence.spec.ts).
    const kf = path.join(interact, 'desktop-keyboard-flows.json');
    if (fs.existsSync(kf)) {
      const ks = JSON.parse(fs.readFileSync(kf, 'utf8')) as any[];
      extra.push('## Keyboard-only flows (desktop, evidence only)', '');
      summary.keyboardFlows = ks.map((k) => {
        const keys = (k.keys as any[]).filter((l) => !String(l.key).startsWith('('));
        const stops = keys.filter((l) => !String(l.focus?.role ?? '').startsWith('body'));
        const noRing = stops.filter((l) => l.focus?.ring === false).length;
        extra.push(`- Flow ${k.flow}, ${k.title}: completed ${k.completed ? 'yes' : 'no'}${k.result ? ` (${k.result})` : ''}; ${keys.length} keys; ${noRing} of ${stops.length} focus stops without a visible ring.`);
        return { flow: k.flow, completed: k.completed, keys: keys.length, focusStopsWithoutRing: noRing };
      });
      extra.push('', 'Each key and where focus went: interact/desktop-keyboard-flows.md; screenshots: shots/desktop-ix-kbd-flow-<a|b>-<nn>-dark.png.', '');
    }
    const trips = fs.readdirSync(interact).filter((f) => /-roundtrip\.json$/.test(f)).sort();
    if (trips.length) {
      extra.push('## App-switch round trip (evidence only)', '');
      for (const f of trips) {
        const log = JSON.parse(fs.readFileSync(path.join(interact, f), 'utf8')) as any[];
        // Each step's part (A-D: the "part" lines before it).
        let part = '';
        const steps = log.map((r) => ((part = r.part ? String(r.part)[0] : part), { ...r, sect: part }));
        const back = (s: string) => steps.find((r) => r.sect === s && /TensorSquare \(back\)/.test(r.step ?? ''));
        const [a, b, c] = [back('A'), back('B'), back('C')];
        const again = steps.find((r) => r.sect === 'A' && /TensorBank again/.test(r.step ?? ''));
        const reopened = steps.find((r) => r.sect === 'D' && /^Escape, then open “Ask an agent” again/.test(r.step ?? ''));
        const tripped = steps.find((r) => r.sect === 'D' && /TensorSquare \(back\), open “Ask an agent” again/.test(r.step ?? ''));
        const reached = steps.find((r) => r.sect === 'D' && /With it open/.test(r.step ?? ''));
        const bits = [
          a ? `back from TensorBank to the scrolled feed: landed on \`${a.at ?? '?'}\`, ${a.error ? `error: ${a.error}` : a.scrolled}` : 'the feed round trip did not run (see the file)',
          again ? `TensorBank again: the record ${again.error ? `(error: ${again.error})` : again.sameRecordInAddress ? 'is still open' : 'is not open'}` : '',
          b ? `the chosen tab after the round trip: ${b.error ? `error: ${b.error}` : `${b.selectedTab} (\`${b.at}\`)`}` : '',
          c ? `Today’s unsaved answer kept: ${c.error ? `error: ${c.error}` : c.draftKept}` : '',
          reached ? `the app switch with “Ask an agent” open: ${reached.error ? `error: ${reached.error}` : String(reached.reached).split(':')[0]}` : '',
          reopened ? `“Ask an agent” draft kept after Escape and opening it again: ${reopened.error ? `error: ${reopened.error}` : reopened.draftKept}` : '',
          tripped ? `and after Escape, TensorBank and back: ${tripped.error ? `error: ${tripped.error}` : tripped.draftKept}` : '',
        ].filter(Boolean);
        extra.push(`- ${f.replace(/-roundtrip\.json$/, '')}: ${bits.join('; ')}.`);
      }
      extra.push('', 'Each step: interact/<viewport>-roundtrip.md; screenshots: shots/<viewport>-ix-roundtrip-<nn>-dark.png.', '');
    }
    const forms = fs.readdirSync(interact).filter((f) => /-aria-forms\.md$/.test(f)).sort();
    if (forms.length) extra.push('## Accessibility tree of the key forms (evidence only)', '', `${forms.map((f) => `interact/${f}`).join(', ')}: consent-new, bank-agent-policy, settings-helper, publish-preview, card-open.`, '');
  }
  md.push(...extra);
  const shots = path.join(OUT, 'shots');
  if (fs.existsSync(shots)) {
    summary.shots = fs.readdirSync(shots).filter((f) => f.endsWith('.png')).sort();
    md.push(`## Screenshots`, '', `${summary.shots.length} files in shots/.`, '');
  }
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  fs.writeFileSync(path.join(OUT, 'summary.md'), md.join('\n'));
}

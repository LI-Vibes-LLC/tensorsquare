// The task checks (tests/tasks.ts). For each task: (a) palette: Ctrl+K, each query, the rank of the first result that
// leads to the destination; (b) clicks: the fewest clicks from / (links in the navigation and the banner, tabs, navigation
// toggles, and Today's own signposts as the first click: tests/explore.ts) after which the destination shows, up to 4. A
// task passes if it takes at most 4 clicks or a query ranks it 1 to 3. Both are recorded.
// Results: annotations on each test, e2e/out/parts/tasks-<project>/<n>.json, merged into e2e/out/tasks-<project>.json.
import { expect, outDir, test, writeJson } from './hc';
import path from 'node:path';
import { explore, paletteRank, type PaletteResult } from './explore';
import { TASKS } from './tasks';

const MAX_CLICKS = 4;
const MAX_RANK = 3;

for (const task of TASKS) {
  test(`task ${task.n}: ${task.title}`, async ({ page }, info) => {
    test.setTimeout(15 * 60_000);
    const palette: PaletteResult[] = [];
    for (const q of task.queries) palette.push(await paletteRank(page, q, task.signal));
    const ranks = palette.map((p) => p.rank).filter((r): r is number => r !== null);
    const bestRank = ranks.length ? Math.min(...ranks) : null;
    const clicks = await explore(page, '/', task.signal, { maxDepth: MAX_CLICKS, bank: !!task.bank, budgetMs: 7 * 60_000 });
    const byClicks = clicks.minClicks !== null && clicks.minClicks <= MAX_CLICKS;
    const byPalette = bestRank !== null && bestRank <= MAX_RANK;
    const result = {
      n: task.n,
      task: task.id,
      title: task.title,
      destination: task.destination,
      place: task.place,
      project: info.project.name,
      palette: palette.map((p) => ({ query: p.query, rank: p.rank, options: p.options })),
      paletteBestRank: bestRank,
      minClicks: clicks.minClicks,
      clickPath: clicks.path,
      explorer: { clicksMade: clicks.clicksMade, statesSeen: clicks.statesSeen, truncated: clicks.truncated, ms: clicks.ms },
      passByClicks: byClicks,
      passByPalette: byPalette,
      pass: byClicks || byPalette,
    };
    info.annotations.push(
      { type: 'palette', description: JSON.stringify(palette.map((p) => ({ query: p.query, rank: p.rank }))) },
      { type: 'clicks', description: JSON.stringify({ minClicks: clicks.minClicks, path: clicks.path }) },
      { type: 'task-result', description: JSON.stringify({ task: task.id, paletteBestRank: bestRank, minClicks: clicks.minClicks, pass: result.pass }) },
    );
    writeJson(path.join(outDir(info, 'parts', `tasks-${info.project.name}`), `${task.n}.json`), result);
    expect(result.pass, `${task.title}: palette best rank ${bestRank ?? 'none'}, min clicks ${clicks.minClicks ?? 'none'}`).toBe(true);
  });
}

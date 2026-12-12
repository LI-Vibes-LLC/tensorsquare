import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string) => fs.readFileSync(path.join(repo, p), 'utf8');
const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;

/** A shell function's definition from a script ("name() {" to the "}" that closes it at the line's start). */
function fn(text: string, name: string): string {
  const got = new RegExp(`\\n${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`).exec(text)?.[0];
  if (!got) throw new Error(`${name} not found`);
  return got;
}

describe('QC421', () => {
  it('QC421-1: Maintenance asks for one page at a time, guarded apart from the row actions', () => {
    const lane = read('apps/web/src/components/UpkeepLane.tsx');
    const load = lane.slice(lane.indexOf('const loadMore = async'), lane.indexOf('const act = async'));
    // A page already on its way for this answer: asked again, nothing is sent.
    expect(load).toMatch(/const gen = generation\.current;\n\s+if \(paging\.current\?\.gen === gen\) return;\n\s+const mine = \{ gen \};\n\s+paging\.current = mine;/);
    // Let go only by the request holding it.
    expect(load).toMatch(/finally \{\n\s+if \(paging\.current === mine\) \{\n\s+paging\.current = null;\n\s+setPagingShown\(false\);/);
    expect(load).not.toContain('setBusy');
    // Show more is busy from the page guard, never from a row action's busy.
    expect(lane).toMatch(/busy=\{pagingShown\} onClick=\{\(\) => void loadMore\(\)\}/);
    expect(lane).not.toContain("busy === 'more'");
    // A row action clears only its own busy.
    const act = lane.slice(lane.indexOf('const act = async'), lane.indexOf('const counts ='));
    expect(act).toContain("setBusy((b) => (b === key ? '' : b));");
    // A new answer drops the guard with the pages (its own pages start again from its items).
    expect(lane).toMatch(/useEffect\(\(\) => \{\n\s+generation\.current\+\+;\n\s+paging\.current = null;\n\s+setPagingShown\(false\);\n\s+setMore\(\[\]\);\n\s+\}, \[data\]\);/);
    // And the delayed page overlapping a failed row action, in the browser.
    expect(read('e2e/tests/interact.spec.ts')).toContain("test('ix maintenance paging during an action (asserts)'");
  });

  it('QC421-2: start reuses, and verify accepts, a demo only while apps/*/dist still holds its build', () => {
    const hc = read('e2e/hc.sh');
    expect(fn(hc, 'built_as')).toContain('"$root/$pkg/dist/.hc-built"');
    // The early return needs the stamps too; build_if_needed builds on the same check.
    expect(hc).toContain('if [[ "$id" == "$root $fp" ]] && alive && built_as "$fp"; then\n        echo "already running');
    expect(fn(hc, 'build_if_needed')).toContain('if ! built_as "$fp"; then');
    // status says so too.
    expect(hc).toContain('if [[ "$id" == "$root $fp" ]] && ! built_as "$fp"; then');
    // verify refuses a dist that isn't the demo's build, before the tests run.
    const verify = read('e2e/hc-verify.sh');
    const check = verify.indexOf('"$real/$pkg/dist/.hc-built"');
    expect(check).toBeGreaterThan(verify.indexOf('/__hc/id'));
    expect(check).toBeLessThan(verify.indexOf('" run --rm'));
  });

  // A to B to A on two ports of one worktree: A started on 7501, B started on 7502 (rebuilding the shared dist), the
  // sources synced back to A. 7501's demo still names A, but the dist is B's: start no longer takes it as running, and
  // verify refuses it, until A is built again.
  it.runIf(hasBash)('QC421-2: A, then B on another port, then A again: the dist stamps decide, in start and in verify', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qc421-dist-'));
    const hc = read('e2e/hc.sh');
    const verify = read('e2e/hc-verify.sh');
    const loop = /\nfor pkg in apps\/server apps\/web; do\n[\s\S]*?\ndone\n/.exec(verify)?.[0];
    expect(loop).toBeDefined();
    const fpA = 'a'.repeat(32);
    const fpB = 'b'.repeat(32);
    // What a build of these sources leaves (build_if_needed): both stamps.
    const build = (fp: string) => {
      for (const pkg of ['apps/server', 'apps/web']) {
        fs.mkdirSync(path.join(root, pkg, 'dist'), { recursive: true });
        fs.writeFileSync(path.join(root, pkg, 'dist', '.hc-built'), `${fp}\n`);
      }
    };
    const startReuses = (fp: string) => spawnSync('bash', ['-c', `set -euo pipefail\nroot="$1"\n${fn(hc, 'built_as')}\nbuilt_as "$2"`, 'hc', root, fp]).status === 0;
    const verifyAccepts = (fp: string) => {
      const out = spawnSync('bash', ['-c', `set -euo pipefail\nas_tb() { "$@"; }\nreal="$1"; want="$1 $2"; port=7501\n${loop}`, 'verify', root, fp], { encoding: 'utf8' });
      if (out.status !== 0) expect(out.stderr).toContain('is not the build the demo on 7501 was started from');
      return out.status === 0;
    };
    try {
      expect(startReuses(fpA), 'no build yet').toBe(false);
      expect(verifyAccepts(fpA)).toBe(false);
      build(fpA); // A starts on 7501
      expect(startReuses(fpA)).toBe(true);
      expect(verifyAccepts(fpA)).toBe(true);
      build(fpB); // B starts on 7502, rebuilding the dist 7501 serves
      expect(startReuses(fpB)).toBe(true);
      expect(verifyAccepts(fpB)).toBe(true);
      // Synced back to A: 7501's demo still names A, but serves B's pages.
      expect(startReuses(fpA), 'start restarts 7501 rather than calling it running').toBe(false);
      expect(verifyAccepts(fpA), 'verify refuses A against B’s dist').toBe(false);
      // One stamp of A, the other of B (a build cut short): still not A's.
      fs.writeFileSync(path.join(root, 'apps/web/dist/.hc-built'), `${fpA}\n`);
      expect(startReuses(fpA)).toBe(false);
      expect(verifyAccepts(fpA)).toBe(false);
      build(fpA); // 7501 started again, from a new build of A
      expect(startReuses(fpA)).toBe(true);
      expect(verifyAccepts(fpA)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('QC421-3: the guide says Today stays in Daily, first as shipped, and can be moved', () => {
    const guide = read('docs/admin-gui.md').replace(/\s+/g, ' ');
    expect(guide).not.toMatch(/Today is home and always comes first/);
    expect(guide).toMatch(/Today is home: it comes first as shipped and always stays in Daily/);
    // As Customize has it: Today's row has the arrows like every other, and no In Daily switch.
    const sidebar = read('apps/web/src/components/Sidebar.tsx');
    expect(sidebar).toContain('aria-label={`Move ${n.label} down`} disabled={i === peers.length - 1}');
    expect(sidebar).toMatch(/\{home\(n\) \? \(\n\s+<span className="sidebar-edit-fixed sidebar-edit-always">Always in Daily<\/span>/);
  });
});

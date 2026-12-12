import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildContextPack } from '../src/context.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { RELATIONS } from '../src/relations.js';
import { makeDeps } from './helpers.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string) => fs.readFileSync(path.join(repo, p), 'utf8');
const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;
const linux = process.platform === 'linux' && hasBash && spawnSync('flock', ['-h']).status === 0;

/** A shell function's definition from a script ("name() {" to the "}" that closes it at the line's start). */
function fn(text: string, name: string): string {
  const got = new RegExp(`\\n${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`).exec(text)?.[0];
  if (!got) throw new Error(`${name} not found`);
  return got;
}

type DB = ReturnType<typeof makeDeps>['db'];
const note = (db: DB, title: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: `${title}.`, originKind: 'owner', reviewState: 'confirmed' });
let edges = 0;
const rawEdge = (db: DB, s: string, d: string, rel: string) =>
  db.prepare("INSERT INTO edges (id, src_id, dst_id, rel, created_at) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00.000Z')").run(`edg_qc420_${++edges}`, s, d, rel);

describe('QC420', () => {
  it('QC420-1: the palette opens through one handler, which closes the phone Menu, and every move closes the Menu', () => {
    const app = read('apps/web/src/App.tsx');
    // setPalette(true) only inside openPalette, which closes the Menu first; the search buttons and the Menu's Search use it.
    expect(app.match(/setPalette\(true\)/g)).toHaveLength(1);
    expect(app).toMatch(/const openPalette = useCallback\(\(\) => \{\n\s+setMenu\(false\);\n\s+setPalette\(true\);/);
    expect(app.match(/onOpen=\{openPalette\}/g)).toHaveLength(2);
    expect(app).toContain('onSearch={openPalette}');
    // A move to the screen already shown (only the query changes) closes it too: the router tells of every push and Back.
    expect(app).toContain('useEffect(() => onMove(() => setMenu(false)), []);');
    const router = read('apps/web/src/router.tsx');
    expect(router).toMatch(/if \(!opts\.replace\) for \(const fn of movers\) fn\(\);/);
  });

  it('QC420-2: Maintenance lists, pages and acts on only the answer to the filter shown', () => {
    const lane = read('apps/web/src/components/UpkeepLane.tsx');
    expect(lane).toContain('const { data, error } = answerTo(q, path);');
    expect(lane).toContain('const q = useApi<UpkeepPage>(path);');
    // Nothing listed or acted on from the query itself (only the chips' counts, which are every kind's).
    expect(lane.replace('const counts = q.data?.counts;', '')).not.toMatch(/q\.data|q\.error|q\.loading/);
    // A filter change drops the pages shown and any still on their way.
    expect(lane).toMatch(/const choose = \(k: Kind \| null\) => \{\n\s+if \(k === kind\) return;\n\s+generation\.current\+\+;\n\s+setMore\(\[\]\);\n\s+setKind\(k\);/);
    expect(lane).not.toMatch(/onClick=\{\(\) => setKind/);
  });

  it('QC420-3: start, sync and verify of a worktree take its lock, before any port lock; the demo never holds it', () => {
    const hc = read('e2e/hc.sh');
    expect(fn(hc, 'lock_worktree')).toContain('/tmp/tb-hc-worktree-${1##*/}.lock');
    const take = hc.indexOf('lock_worktree "$root"');
    expect(take).toBeGreaterThan(0);
    expect(hc).toContain('if [[ "$cmd" == start ]]; then\n  lock_worktree "$root"');
    expect(take).toBeLessThan(hc.indexOf('exec 8>>"/tmp/tb-hc-$port.lock"'));
    // Before the build, and closed for the demo (which outlives start: it would hold the lock for its two hours).
    expect(take).toBeLessThan(hc.indexOf('build_if_needed "$fp"'));
    expect(hc).toMatch(/setsid node dev\/demo-admin\.mjs [^\n]*8>&- 9<&- &/);
    const verify = read('e2e/hc-verify.sh');
    expect(verify).toContain('lockfile "/tmp/tb-hc-worktree-$name.lock"');
    expect(verify.indexOf('flock -w 3600 6')).toBeLessThan(verify.indexOf('flock -s -w 900 7'));
    // (The operator's own sync script, which took the same lock, is not part of the public tree.)
  });

  // CQ420-1: the lock itself, between processes. A verify (or a sync) holding it keeps a start waiting until it lets go,
  // and a start holding it keeps a verify out.
  it.runIf(linux)('QC420-3: a start waits for the worktree lock a verify holds, and holds it against a verify', async () => {
    const hc = read('e2e/hc.sh');
    const name = `qc420-test-${process.pid}-${Date.now()}`;
    const file = `/tmp/tb-hc-worktree-${name}.lock`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qc420-lock-'));
    const marks = path.join(tmp, 'marks');
    // As hc-verify.sh takes it: the file opened only to read, locked exclusively, until the process ends.
    const verifyHolds = (signal: string) =>
      spawn('bash', ['-c', `set -euo pipefail; : >>"${file}"; exec 6<"${file}"; flock -w 30 6; : >"${signal}"; exec sleep 30`], { stdio: 'ignore' });
    const start = spawn('bash', ['-c', `set -euo pipefail\n${fn(hc, 'lock_worktree')}\nwhile [ ! -e "${tmp}/go" ]; do sleep 0.05; done\nlock_worktree /srv/tensorbank/work/${name}\necho locked >>"${marks}"\nexec sleep 30`], { stdio: 'ignore' });
    const wait = async (ok: () => boolean, ms: number) => {
      for (const t0 = Date.now(); Date.now() - t0 < ms; ) {
        if (ok()) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return ok();
    };
    let holder = verifyHolds(path.join(tmp, 'held'));
    try {
      expect(await wait(() => fs.existsSync(path.join(tmp, 'held')), 10_000), 'the verify stand-in holds the lock').toBe(true);
      fs.writeFileSync(path.join(tmp, 'go'), '');
      await new Promise((r) => setTimeout(r, 800));
      expect(fs.existsSync(marks), 'the start waits while a verify holds the lock').toBe(false);
      holder.kill('SIGKILL');
      expect(await wait(() => fs.existsSync(marks), 10_000), 'the start goes ahead once the verify ends').toBe(true);
      // Now the start holds it: a verify waits.
      holder = verifyHolds(path.join(tmp, 'held2'));
      await new Promise((r) => setTimeout(r, 800));
      expect(fs.existsSync(path.join(tmp, 'held2')), 'a verify waits while a start holds the lock').toBe(false);
      start.kill('SIGKILL');
      expect(await wait(() => fs.existsSync(path.join(tmp, 'held2')), 10_000), 'the verify goes ahead once the start ends').toBe(true);
    } finally {
      holder.kill('SIGKILL');
      start.kill('SIGKILL');
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(file, { force: true });
    }
  });

  // CQ420-3: hc.sh and hc-verify.sh hold the same fingerprint (qc418.test.ts compares the text); run, both change with any
  // changed, added or deleted input and agree throughout, and what is built (dist, node_modules) leaves them alone.
  it.runIf(hasBash && spawnSync('sha256sum', ['--version']).status === 0)('CQ420-3: both fingerprints agree, and follow every change to the inputs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qc420-fp-'));
    const scripts = ['e2e/hc.sh', 'e2e/hc-verify.sh'].map((s) => fn(read(s), 'fingerprint'));
    const prints = () =>
      scripts.map((f) => {
        const out = spawnSync('bash', ['-c', `set -euo pipefail\n${f}\nfingerprint "$1"`, 'fp', tmp], { encoding: 'utf8', timeout: 20_000 });
        expect(out.status, out.stderr).toBe(0);
        return out.stdout.trim();
      });
    const once = () => {
      const [a, b] = prints();
      expect(a).toMatch(/^[0-9a-f]{32}$/);
      expect(b, 'hc.sh and hc-verify.sh agree').toBe(a);
      return a!;
    };
    const put = (p: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(tmp, p)), { recursive: true });
      fs.writeFileSync(path.join(tmp, p), text);
    };
    try {
      put('package.json', '{}');
      put('apps/web/src/a.ts', 'a');
      put('packages/x/b.ts', 'b');
      put('dev/demo-admin.mjs', 'demo');
      const base = once();
      put('apps/web/src/a.ts', 'A');
      expect(once(), 'changed').not.toBe(base);
      put('apps/web/src/a.ts', 'a');
      expect(once(), 'changed back: by content, not time').toBe(base);
      put('apps/web/src/c.ts', 'c');
      expect(once(), 'added').not.toBe(base);
      fs.rmSync(path.join(tmp, 'apps/web/src/c.ts'));
      expect(once()).toBe(base);
      fs.rmSync(path.join(tmp, 'packages/x/b.ts'));
      expect(once(), 'deleted').not.toBe(base);
      put('packages/x/b.ts', 'b');
      put('dev/demo-admin.mjs', 'demo 2');
      expect(once(), 'the demo').not.toBe(base);
      put('dev/demo-admin.mjs', 'demo');
      put('apps/web/dist/index.js', 'built');
      put('apps/web/node_modules/m/index.js', 'installed');
      put('e2e/tests/t.ts', 'test');
      expect(once(), 'builds, installs and the tests are not inputs').toBe(base);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('QC420-4: the phone tab bar shows the choice made, whether or not this browser could keep it', () => {
    const app = read('apps/web/src/App.tsx');
    const on = app.slice(app.indexOf('const onTabBar = useCallback('), app.indexOf('[toast],', app.indexOf('const onTabBar = useCallback(')));
    expect(on).toContain('setTabBar(bar ?? PHONE_TAB_BAR);');
    expect(on).not.toContain('savedTabBar()');
    expect(on).toMatch(/if \(!saveTabBar\(bar\)\) toast\('err'/);
    expect(read('apps/web/src/destinations.ts')).toMatch(/export function saveTabBar\(bar: string\[\] \| null\): boolean/);
  });

  // CQ420-2: the links are chosen in the query (kind, then the record's own before those pointing at it, then the other
  // record's id), five at most, as they were chosen after loading them all.
  it('CQ420-2: a context pack keeps the first five links of a record in order, chosen in the query', async () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const hub = note(db, 'Launch hub');
    const o = Array.from({ length: 9 }, (_, i) => note(db, `Zeta ${i}`));
    rawEdge(db, hub, o[0]!, 'cites');
    rawEdge(db, o[1]!, hub, 'cites');
    rawEdge(db, hub, o[2]!, 'relates_to');
    rawEdge(db, hub, o[8]!, 'relates_to');
    rawEdge(db, o[3]!, hub, 'contradicts');
    rawEdge(db, hub, o[4]!, 'supersedes');
    rawEdge(db, hub, o[5]!, 'derived_from');
    rawEdge(db, o[6]!, hub, 'relates_to');
    rawEdge(db, hub, o[7]!, 'contradicts');
    const pack = await buildContextPack(db, app, { task: 'Plan the launch', query: 'launch hub' });
    const item = pack.items.find((i) => i.record_id === hub);
    expect(item).toBeDefined();
    const related = [o[2]!, o[8]!].sort();
    expect(item!.links.map((l) => [l.relation, l.record_id])).toEqual([
      ['contradicts', o[7]],
      ['contradicts', o[3]],
      ['supersedes', o[4]],
      ['related to', related[0]],
      ['related to', related[1]],
    ]);
    // Every kind of link can be chosen (none is left out by the query's list of kinds).
    const solo = note(db, 'Launch solo');
    const kinds = Object.keys(RELATIONS);
    kinds.forEach((rel, i) => rawEdge(db, solo, note(db, `Eta ${i}`), rel));
    const soloPack = await buildContextPack(db, app, { task: 'Plan the launch', query: 'launch solo' });
    const soloItem = soloPack.items.find((i) => i.record_id === solo);
    expect(soloItem!.links.map((l) => l.relation).sort()).toEqual(kinds.map((k) => RELATIONS[k as keyof typeof RELATIONS].label).sort());
  });
});

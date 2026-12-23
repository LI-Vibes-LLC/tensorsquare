// The versions that are kept here, and the press that goes back to one: what is listed, what is said before, what is written down after. Made-up versions and data only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Bank } from '../src/bank/bank.ts';
import { Db } from '../src/core/db.ts';
import { migrations } from '../src/main.ts';
import { goBack, kept, Shelf, Updates, WENT } from '../src/updates.ts';

const root = path.join(import.meta.dirname, '..'), BASH = process.env.TS_BASH ?? (process.platform === 'win32' ? null : 'bash'), VERSION = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version as string;
const FIRST = ['bank-1', 'bank-2', 'bank-3', 'connections-1', 'square-001'];
/** TensorSquare's own folder with these versions in it; the last one named is in use. */
function home(t: TestContext, versions: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'versions-')), at = (...p: string[]) => path.join(dir, ...p);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  fs.mkdirSync(at('runtime', 'node-1'), { recursive: true });
  const name = (v: string) => `${v}-000000000000`;
  for (const v of versions) {
    for (const d of ['src', 'bin']) fs.mkdirSync(at('releases', name(v), d), { recursive: true });
    fs.writeFileSync(at('releases', name(v), 'package.json'), JSON.stringify({ name: 'tensorsquare', version: v, type: 'module' }));
    fs.writeFileSync(at('releases', name(v), 'src', 'main.ts'), `export const migrations = ${JSON.stringify(FIRST.map((x) => [x, '']))};`);
    fs.writeFileSync(at('releases', name(v), 'bin', 'cli.ts'), `process.exit(process.argv[2] === 'can-read' && !process.env.TS_NO ? 0 : 4);`);
    fs.writeFileSync(at('releases', name(v), 'install.sh'), '');
    fs.writeFileSync(at('releases', name(v), 'CHANGELOG.md'), `# What changed\n\n## ${v} (1 December 2026)\n\n- Something new in ${v}.\n\n## 0.0.1 (1 November 2026)\n\n- The first one.\n`);
  }
  const put = (v: string) => { fs.rmSync(at('app'), { recursive: true, force: true }); fs.symlinkSync(at('releases', name(v)), at('app'), 'junction'); };
  put(versions.at(-1)!);
  const list = (rows: [string, number][]) => fs.writeFileSync(at('versions.list'), rows.map(([v, s]) => `releases/${name(v)} runtime/node-1 ${s}\n`).join(''));
  return { dir, at, name, put, list };
}

test('the versions that are here, the one in use first, with what was new in each; one that came before the list is known too', (t) => {
  const h = home(t, ['0.2.0-alpha.3', '0.2.0-alpha.7']);
  fs.writeFileSync(h.at('previous.release'), `app=releases/${h.name('0.2.0-alpha.3')}\nnode=runtime/node-1\n`);
  const [now, was, ...more] = kept(h.dir);
  assert.deepEqual([now!.version, now!.now, now!.can, was!.version, was!.can, was!.notes, more.length], ['0.2.0-alpha.7', true, false, '0.2.0-alpha.3', true, ['Something new in 0.2.0-alpha.3.'], 0], 'all that a Square updated from alpha.3 has is enough');
  const k = home(t, ['0.2.0', '0.3.0', '0.5.0', '0.4.0']);
  k.list([['0.2.0', 100], ['0.3.0', 200], ['0.5.0', 300], ['0.4.0', 400]]);
  fs.rmSync(k.at('releases', k.name('0.2.0'), 'src'), { recursive: true });
  assert.deepEqual(kept(k.dir).map((v) => [v.version, v.now, v.can, v.at]), [['0.4.0', true, false, 400_000], ['0.5.0', false, false, 300_000], ['0.3.0', false, true, 200_000], ['0.2.0', false, false, 100_000]]);
  assert.match(kept(k.dir)[1]!.why!, /newer than the one in use/);
  assert.match(kept(k.dir)[3]!.why!, /Not all of its files/);
  // A line that is not one of ours, or a version whose folder went, is no version.
  fs.appendFileSync(k.at('versions.list'), 'releases/../../etc runtime/x 5\nreleases/0.1.0-000000000000 runtime/node-1 6\n');
  assert.equal(kept(k.dir).length, 4);
});

test('the command does each part in a process of its own: what goes, the trial on a copy, and undoing the steps', async (t) => {
  const h = home(t, ['0.2.0-alpha.3', VERSION]), data = h.at('data'), file = path.join(data, 'square.db'), old = h.at('releases', h.name('0.2.0-alpha.3'));
  h.list([['0.2.0-alpha.3', 100], [VERSION, 200]]);
  fs.mkdirSync(path.join(data, 'files'), { recursive: true });
  const cli = (args: string[], env = {}) => { const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'bin', 'cli.ts'), ...args], { encoding: 'utf8', env: { ...process.env, TS_HOME: h.dir, TS_DATA: data, TS_NO: '', ...env } }); return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() }; };
  assert.match(cli(['ways', '--json']).out, /"stays":"There is no data yet\."/);
  const db = new Db(file, migrations), bank = new Bank(db, { emit() {} } as never);
  bank.settle({ project: 'general', kind: 'rule', subject: 'Colour', statement: 'The gate is green.', because: 'It was always green.' });
  db.run("INSERT INTO files(id, owner, name, mime, bytes, sha, created_at) VALUES('f_1.png', 'pack_1', 'x', 'image/png', 1, 'x', 1)");
  db.run("INSERT INTO packs(id, app, intro, ask, created_at, updated_at) VALUES('pack_1', 'Kettle', '', '', 1, 1)");
  db.close();
  fs.writeFileSync(path.join(data, 'files', 'f_1.png'), 'x');
  const w = JSON.parse(cli(['ways', h.name('0.2.0-alpha.3'), '--json']).out);
  assert.deepEqual([w.from, w.to, w.can, w.goes], [VERSION, '0.2.0-alpha.3', true, ['One post with feedback for an app you use, with its pictures.', 'The reason beside one decision.']]);
  const said = cli(['ways']);
  assert.deepEqual([said.code, said.out], [0, `0.2.0-alpha.3 ${w.seen}`], 'the version and the name of the list go to the command, the words to the screen');
  // The installer asks whether it is still that list.
  const still = (seen: string) => cli(['ways', h.name('0.2.0-alpha.3'), '--seen', seen]).code;
  assert.deepEqual([still(w.seen), still('another'), still('')], [0, 5, 5]);
  assert.match(said.err, /has no place for this\. What goes is still in the backup[\s\S]*- The reason beside one decision\./);
  assert.match(cli(['ways', '0.1.0']).err, /Version 0\.1\.0 is not kept here/);
  assert.match(cli(['ways', VERSION]).err, /is the one in use/);
  assert.match(cli(['versions']).out, /in use since[\s\S]*Go back to it with: tensorsquare go-back 0\.2\.0-alpha\.3\n {2}- Something new in 0\.2\.0-alpha\.3\./);
  assert.match(cli(['rehearse', old, '--back']).out, /^Tried on a copy of your data first: it works/);
  const no = cli(['rehearse', old, '--back'], { TS_NO: '1' });
  assert.deepEqual([no.code, /older version could not read it after the way back\.$/.test(no.err)], [1, true], no.err);
  assert.equal(cli(['all-steps']).code, 0);
  assert.deepEqual([cli(['step-back', old]).code, cli(['all-steps']).code, fs.existsSync(path.join(data, 'files', 'f_1.png'))], [0, 4, false], 'with the pictures of what went');
  assert.match(cli(['rehearse', old]).out, /there and back/);
  assert.deepEqual(fs.readdirSync(data).filter((n) => n.startsWith('.trial')), []);
  const raw = new DatabaseSync(file, { readOnly: true });
  assert.deepEqual(raw.prepare('SELECT id FROM migrations ORDER BY id').all().map((r) => r.id), FIRST);
  raw.close();
});

test('how going back went is written down in words the older version knows, and no night brings the newer one back', { skip: !BASH }, async (t) => {
  const h = home(t, ['0.2.0', '0.3.0']), own = h.at('releases', h.name('0.3.0')), shelf = new Shelf(h.dir), say = (s: string) => fs.writeFileSync(path.join(own, 'install.sh'), s);
  h.list([['0.2.0', 100], ['0.3.0', 200]]);
  const was = process.env.PATH;
  if (process.platform === 'win32') process.env.PATH = `${path.dirname(BASH!)};${was}`;
  t.after(() => { process.env.PATH = was; });
  const go = (to = '0.2.0') => goBack({ home: h.dir, version: '0.3.0', to, own });
  say('echo "Stopped: the older one does not start." >&2; exit 1');
  assert.deepEqual([(await go()).step, shelf.state()!.back, shelf.state()!.to, shelf.state()!.why, shelf.left()], ['failed', true, '0.2.0', 'The older one does not start.', {}], 'the version that stays was not left');
  assert.match((await go('0.1.0')).why!, /not kept here/);
  say('exit 0');
  assert.match((await go()).why!, /version 0\.3\.0 is in place/, 'an installer that did nothing is not believed');
  // It is told which one, and says that the newer one was left before it begins.
  say(`grep -q 'You went back' "$TS_HOME/updates/left.json" || exit 3; [ "$1 $2" = "--back ${h.name('0.2.0')}" ] || exit 4; mkdir -p "$TS_HOME/swap" && cp -r "$TS_HOME/releases/${h.name('0.2.0')}/." "$TS_HOME/swap"; cp "$TS_HOME/swap/package.json" "$TS_HOME/app/package.json"`);
  const r = await go();
  assert.deepEqual([r.step, shelf.state()!.step, shelf.state()!.from, shelf.state()!.to, shelf.state()!.why, shelf.left()['0.3.0']!.why], ['done', 'failed', '0.2.0', '0.3.0', WENT, WENT], fs.readFileSync(h.at('updates', 'last.log'), 'utf8'));
  // As the version that runs afterwards shows it.
  const after = new Updates('0.2.0', h.dir, { how: () => 'night', changed: () => undefined }), v = after.view();
  assert.deepEqual([v.last!.ok, v.last!.back, v.last!.why, v.doing], [null, true, WENT, null]);
});

test('what goes is what was read, also when nothing can change any more: otherwise nothing is done, and it is read once more', { skip: !BASH }, async (t) => {
  // The part of the installer that changes the version, with stand-ins for everything it calls. Each writes down that it was called.
  const src = fs.readFileSync(path.join(root, 'install.sh'), 'utf8').replace(/\r/g, ''), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-')), posix = (p: string) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const fn = (n: string) => src.match(new RegExp(`^${n}\\(\\) \\{(?:[^\\n]*\\}$|[\\s\\S]*?^\\})`, 'm'))![0];
  const go = (lists: string[], seen: string) => {
    fs.rmSync(path.join(dir, 'did'), { force: true });
    fs.writeFileSync(path.join(dir, 'lists'), lists.join('\n') + '\n');
    fs.writeFileSync(path.join(dir, 'square.db'), '');
    const r = spawnSync(BASH!, ['-c', `set -euo pipefail
cd '${posix(dir)}'; did() { echo "$*" >> did; }; say() { :; }; step() { :; }; warn() { :; }; sleep() { :; }; sync() { :; }
ENDS=1 MODE=back BACK=old-1 TOOLS=releases/new prev_app=releases/new prev_node=n new_app=releases/old new_node=n prev_version=2 VERSION=1 TS_HOME="$PWD" DATA="$PWD" JOURNAL="$PWD/journal" TS_BACK_SEEN='${seen}' SWITCHING=no WAS_RUNNING=no BECAME="Nothing was changed."
newcli() { case "$1" in ways) read -r now < lists || now=none; sed -i 1d lists; did "ways"; [ "$4" = "$now" ] || return 5 ;; step-back) did step-back ;; rehearse) did rehearse ;; esac; }
cli() { did backup; echo "$PWD/b"; : > b; }; recover() { did "recover $1"; [ "$1" != back ] || echo "Nothing was done to your data."; }
service_active() { true; }; not_by_hand() { :; }; begin_switch() { did journal; }; make_idle() { did stop; }; stop_app() { :; }; stop_trial() { :; }; start_ok() { did "start $1"; }; wait_ready() { :; }; link_to() { did link; }; finish_service() { :; }; drop_new() { :; }
${src.match(/^OTHER=.*$/m)![0]}
${['die', 'as_read', 'undo_switch', 'fail', 'switch_to_new'].map(fn).join('\n')}
switch_to_new`], { encoding: 'utf8' });
    return { code: r.status, err: r.stderr, did: fs.existsSync(path.join(dir, 'did')) ? fs.readFileSync(path.join(dir, 'did'), 'utf8').trim().split('\n') : [] };
  };
  const good = go(['a', 'a'], 'a');
  assert.deepEqual([good.code, good.did.filter((x) => !x.startsWith('recover')).join(', ')], [0, 'ways, rehearse, journal, stop, ways, backup, step-back, link, link, start 1'], good.err);
  const early = go(['b'], 'a');
  assert.deepEqual([early.code, early.did, /Stopped: something was written since .*Read the list once more\. Nothing was changed\./.test(early.err)], [5, ['ways'], true], early.err);
  // Written between the press and the moment TensorSquare stood still: the version that ran runs again, and nothing was touched.
  const late = go(['a', 'b'], 'a');
  assert.deepEqual([late.code, late.did.join(', '), /Read the list once more\. Nothing was done to your data\./.test(late.err)], [5, 'ways, rehearse, journal, stop, ways, recover back, start 2, recover keep', true], late.err);
  assert.equal(go(['a'], '').code, 5, 'nobody said yes to anything');

  // The command prints the new list and asks again. With --yes nobody is there to read it, so it ends.
  const cmd = fs.readFileSync(path.join(root, 'bin', 'tensorsquare'), 'utf8').replace(/\r/g, '').match(/^cmd_go_back\(\) \{[\s\S]*?^\}/m)![0], ask = (args: string, answers: string) => spawnSync(BASH!, ['-c', `set -euo pipefail
cd '${posix(dir)}'; rm -f n; take_lock() { echo lock; }; free_lock() { echo free; }
cli() { case "$1" in ways) echo "list $2" >&2; [ ! -f n ] || { echo "0.2.0 second"; return; }; echo "0.2.0 first" ;; back-run) echo "back $2 $3"; [ "$3" = second ] || { touch n; return 5; } ;; esac; }
${cmd}
cmd_go_back ${args}`], { encoding: 'utf8', input: answers });
  const two = ask('0.2.0', 'yes\nyes\n'), out = (r: typeof two) => r.stdout.split('\n').filter((l) => /^(lock|free|back)/.test(l)).join(', ');
  assert.deepEqual([two.status, out(two)], [0, 'lock, back 0.2.0 first, free, lock, back 0.2.0 second'], two.stderr);
  const no = ask('0.2.0', 'yes\nno\n'), alone = ask('0.2.0 --yes', '');
  assert.deepEqual([no.status, out(no), alone.status, out(alone)], [1, 'lock, back 0.2.0 first, free', 1, 'lock, back 0.2.0 first']);

  // The command and the app hear of it, and say so to whoever has to read it again.
  const h = home(t, ['0.2.0', '0.3.0']), own = h.at('releases', h.name('0.3.0')), was = process.env.PATH;
  h.list([['0.2.0', 100], ['0.3.0', 200]]);
  if (process.platform === 'win32') process.env.PATH = `${path.dirname(BASH!)};${was}`;
  t.after(() => { process.env.PATH = was; });
  fs.writeFileSync(path.join(own, 'install.sh'), 'echo "Stopped: $TS_BACK_SEEN is another list." >&2; exit 5');
  const r = await goBack({ home: h.dir, version: '0.3.0', to: '0.2.0', seen: 'a1', own }), u = new Updates('0.3.0', h.dir, { how: () => 'tell', changed: () => undefined });
  assert.deepEqual([r.step, r.again, r.why, u.view().last!.again, u.view().last!.back], ['failed', true, 'A1 is another list.', true, true]);
});

test('the press names the version and the list that was read, goes once, and is refused in plain words otherwise', async (t) => {
  const h = home(t, ['0.2.0', '0.3.0']), started: string[] = [], way = { from: '0.3.0', to: '0.2.0', can: true, why: null as string | null, stays: 'Everything stays.', goes: ['x'], seen: 'abc' };
  h.list([['0.2.0', 100], ['0.3.0', 200]]);
  const make = (refuse = false) => new Updates('0.3.0', h.dir, { how: () => 'tell', changed: () => undefined, ways: async (release) => (assert.equal(release, h.name('0.2.0')), way), start: async () => { if (refuse) throw new Error('no'); started.push('go'); } }), u = make();
  assert.deepEqual((await u.wayback('0.2.0')).goes, ['x']);
  await assert.rejects(u.wayback('0.1.0'), /not kept here/);
  await assert.rejects(u.back('0.2.0', 'old'), /Something changed since you looked/);
  way.can = false, way.why = 'bank-9 cannot be undone.';
  await assert.rejects(u.back('0.2.0', 'abc'), /bank-9 cannot be undone/);
  way.can = true;
  await assert.rejects(make(true).back('0.2.0', 'abc'), /In a terminal on that machine: tensorsquare go-back 0\.2\.0$/);
  assert.equal(u.view().doing, null, 'nothing is left half asked for');
  assert.deepEqual([await u.back('0.2.0', 'abc'), started, u.view().doing], [{ to: '0.2.0' }, ['go'], { to: '0.2.0', step: 'asked', back: true }]);
  assert.equal(new Shelf(h.dir).wanted()!.seen, 'abc', 'the service that does it hears which list it was');
  await assert.rejects(u.back('0.2.0', 'abc'), /on its way back to version 0\.2\.0 already/);
  await assert.rejects(new Updates('0.3.0', null, { how: () => 'tell', changed: () => undefined }).back('0.2.0', 'abc'), /runs from its source folder/);
  assert.equal(new Updates('0.3.0', h.dir, { how: () => 'tell', changed: () => undefined }).versions().length, 2);
});

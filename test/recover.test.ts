// A change of version that was cut off (bin/recover.sh): whichever moment it was, one whole version is in place afterwards, and the data is never put
// back over something that was written since. Here with a made-up Node that only says what it is told to; test/install-container.sh tries the real thing.
// Needs bash and flock: on Linux it runs. On a Windows desk set TS_BASH to a Git Bash bash.exe.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { backupDir, controlSocket, KEEP, keyPath, listBackups, pinBackup, runBackup } from '../src/backup.ts';
import { startControl } from '../src/control.ts';
import { build, serve } from '../src/main.ts';
import { createPairingCode } from '../src/pairing.ts';

const root = path.resolve(import.meta.dirname, '..'), bash = process.env.TS_BASH ?? (process.platform === 'win32' ? null : 'bash'), skip = !bash;
const NODE = `#!/usr/bin/env bash
cd "$TS_HOME"; shift; cli="$1" cmd="$2"; shift 2; cli="\${cli#*/releases/}"
case "$cmd" in
  ready) grep -qx "$1" answers 2>/dev/null ;;
  all-steps) ! grep -qx undone data/state 2>/dev/null || exit 4 ;;
  can-read) ! grep -qx "\${cli%%/*}" cannot-read 2>/dev/null || exit 4 ;;
  restore) echo "restore $1" >> calls; rm -f cannot-read data/.restore/journal.json data/state ;;
  restore-cut) [ -f data/.restore/journal.json ] && cat data/.restore/journal.json ;;
  *) echo "$cmd $*" >> calls ;;
esac
`;
/** TensorSquare's own folder with version 1 and version 2 in it, and a journal of the change from one to the other. */
function box(t: TestContext, journal: Record<string, string>, o: { app?: string; node?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recover-')), at = (...p: string[]) => path.join(dir, ...p);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const d of ['releases/v1/src', 'releases/v2/src', 'runtime/n1/bin', 'runtime/n2/bin', 'data/backups', 'bin']) fs.mkdirSync(at(d), { recursive: true });
  for (const v of ['v1', 'v2']) fs.writeFileSync(at('releases', v, 'src', 'main.ts'), '');
  for (const n of ['n1', 'n2']) fs.writeFileSync(at('runtime', n, 'bin', 'node'), NODE, { mode: 0o755 });
  fs.copyFileSync(path.join(root, 'bin', 'recover.sh'), at('recover.sh'));
  fs.writeFileSync(at('data/backups/.pinned'), 'b.tsbk\n');
  fs.writeFileSync(at('data/backups/b.tsbk'), 'x');
  // Quick to try: a second is not a second here. And where there is no flock, one that always gets the lock.
  fs.writeFileSync(at('bin/sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  if (process.platform === 'win32') for (const [n, s] of [['flock', '[ ! -e "$TS_HOME/held" ]'], ['sync', 'exit 0']]) fs.writeFileSync(at('bin', n!), `#!/bin/sh\n${s}\n`, { mode: 0o755 });
  const run = (cmd: string, env: Record<string, string> = {}) => spawnSync(bash!, ['-c', cmd], { cwd: dir, encoding: 'utf8', env: { ...process.env, MSYS: 'winsymlinks:sys', TS_IN_SWITCH: '', MAINPID: '', ...env } });
  const sh = (cmd: string, env: Record<string, string> = {}) => { const r = run(`export PATH="$PWD/bin:$PATH"; ${cmd}`, env); return { ...r, all: `${r.stdout}${r.stderr}` }; };
  const backup = sh('printf %s "$PWD/data/backups/b.tsbk"').stdout;
  sh(`ln -s releases/${o.app ?? 'v2'} app; ln -s runtime/${o.node ?? 'n2'} node; chmod 755 recover.sh runtime/*/bin/node bin/*`);
  fs.writeFileSync(at('upgrade.journal'), Object.entries({ app: 'releases/v1', node: 'runtime/n1', version: '1.0.0', to_app: 'releases/v2', to_node: 'runtime/n2', to_version: '2.0.0', backup, ...journal }).map(([k, v]) => `${k}=${v}\n`).join(''));
  return {
    at, sh, backup, put: (f: string, text: string) => fs.writeFileSync(at(f), text), has: (f: string) => fs.existsSync(at(f)),
    recover: (cmd: string, env = {}) => sh(`./recover.sh ${cmd}`, env), place: () => sh('printf "%s %s" "$(readlink app)" "$(readlink node)"').stdout,
    calls: () => (fs.existsSync(at('calls')) ? fs.readFileSync(at('calls'), 'utf8').trim().split('\n') : []), step: () => /^step=(.+)$/m.exec(fs.readFileSync(at('upgrade.journal'), 'utf8'))?.[1],
  };
}
const V1 = 'releases/v1 runtime/n1', V2 = 'releases/v2 runtime/n2';

test('cut off before the new version ever ran: the one before is in place, whole, whichever links were changed', { skip }, (t) => {
  for (const [step, app, node] of [['stopping', 'v1', 'n1'], ['linking', 'v1', 'n1'], ['linking', 'v1', 'n2'], ['linking', 'v2', 'n2']] as const) {
    const b = box(t, { step }, { app, node }), r = b.recover('before');
    assert.equal(r.status, 0, r.all);
    assert.deepEqual([b.place(), b.has('upgrade.journal'), b.has('data/backups/.pinned'), b.has('previous.release')], [V1, false, false, false], `${step} ${app} ${node}`);
    assert.match(b.calls().join(), /^update-said 1\.0\.0 2\.0\.0 It was cut off/);
  }
});

test('cut off while the new version started: when it answers it stays, and the one before is kept to go back to', { skip }, (t) => {
  const b = box(t, { step: 'starting' }, { node: 'n1' });
  b.put('answers', '2.0.0\n');
  assert.equal(b.recover('before').status, 0);
  assert.equal(b.place(), V2, 'both of its parts');
  assert.ok(b.has('upgrade.journal') && b.has('data/backups/.pinned'), 'not over before it answered');
  const r = b.recover('after');
  assert.deepEqual([r.status, b.place(), b.has('upgrade.journal'), b.has('data/backups/.pinned')], [0, V2, false, false], r.all);
  assert.equal(fs.readFileSync(b.at('previous.release'), 'utf8'), 'app=releases/v1\nnode=runtime/n1\n');
  assert.deepEqual(b.calls(), []);
});

test('one that does not answer gets two tries, and then the one before is back, with the data as it is', { skip }, (t) => {
  const b = box(t, { step: 'starting' });
  b.put('answers', '1.0.0\n');
  for (let i = 0; i < 2; i++) {
    assert.equal(b.recover('before').status, 0);
    assert.equal(b.place(), V2);
    assert.notEqual(b.recover('after').status, 0, 'the service starts again because of this');
  }
  assert.equal(b.recover('before').status, 0);
  assert.deepEqual([b.place(), b.step()], [V1, 'back']);
  assert.match(b.calls().join(), /^update-said 1\.0\.0 2\.0\.0 .*did not answer after that\. Nothing was done to your data\.$/, 'and nothing was restored');
  assert.equal(b.recover('after').status, 0);
  assert.deepEqual([b.has('upgrade.journal'), b.has('previous.release')], [false, false]);
});

test('a version that is gone at once is not waited for', { skip }, (t) => {
  const b = box(t, { step: 'starting' });
  // Another program that answers as this version is not the one that was started.
  b.put('answers', '2.0.0\n');
  assert.equal(b.recover('after', { MAINPID: '999999' }).status, 1);
  assert.ok(b.has('upgrade.journal'));
});

test('the data goes back only to the very backup of this change, and only while nobody used the new version', { skip }, (t) => {
  const b = box(t, { step: 'starting', tries: '2' });
  b.put('cannot-read', 'v1\n');
  assert.equal(b.recover('before').status, 0);
  assert.deepEqual([b.calls()[0], b.place()], [`restore ${b.backup}`, V1]);

  const u = box(t, { step: 'starting', tries: '2', used: 'yes' });
  u.put('cannot-read', 'v1\n');
  const r = u.recover('before');
  assert.deepEqual([r.status, u.place(), u.step()], [0, V2, 'stuck']);
  assert.ok(!u.calls().some((c) => c.startsWith('restore')), 'what was written since is never written over');
  assert.match(r.all, /Everything you have is in .*data/);
  assert.ok(r.all.includes(u.backup), 'and it says which file holds what was before');
  assert.equal(u.recover('after').status, 0, 'the service is not held up');
  // The owner puts the backup back themselves. Then the version before goes on.
  fs.rmSync(u.at('cannot-read'));
  u.recover('before');
  assert.deepEqual([u.place(), u.step()], [V1, 'back']);
});

test('a restore that was cut off in the middle of this is finished first', { skip }, (t) => {
  const b = box(t, { step: 'starting' });
  fs.mkdirSync(b.at('data/.restore'), { recursive: true });
  b.put('data/.restore/journal.json', b.backup);
  b.recover('before');
  assert.deepEqual([b.calls()[0], b.place()], [`restore ${b.backup}`, V1]);
  const other = box(t, { step: 'starting' });
  fs.mkdirSync(other.at('data/.restore'), { recursive: true });
  other.put('data/.restore/journal.json', '/another.tsbk');
  assert.match(other.recover('before').all, /tensorsquare restore \/another\.tsbk/);
  assert.ok(!other.calls().some((c) => c.startsWith('restore')));
});

// Going back: here v2 is the older one, and "the version before" is v1, the newer one that did the work.
const GOING = { kind: 'back', undone: 'yes' };
test('going back, cut off before the older version ran: the newer one is in place, and its data comes back only if some of it was undone', { skip }, (t) => {
  for (const [step, undone, state] of [['stopping', '', ''], ['undoing', 'yes', ''], ['undoing', 'yes', 'undone'], ['linking', 'yes', 'undone']] as const) {
    const b = box(t, { kind: 'back', step, ...(undone ? { undone } : {}) }, { app: 'v1', node: 'n1' });
    if (state) b.put('data/state', 'undone\n');
    const r = b.recover('before');
    assert.equal(r.status, 0, r.all);
    assert.deepEqual([b.place(), b.has('upgrade.journal'), b.has('data/state'), b.has('data/backups/.pinned')], [V1, false, false, false], step);
    assert.match(b.calls().at(-1)!, state ? /undone\. Your data was put back from the backup made just before, .*b\.tsbk\. What works by itself is off now/ : /undone\. Nothing was done to your data\. --back$/, 'and it says so');
    assert.deepEqual(b.calls().map((c) => c.split(' ')[0]), state ? ['restore', 'update-said'] : ['update-said'], `${step} ${state}: a backup is put back only when it has to be`);
    assert.match(b.calls().at(-1)!, /^update-said 1\.0\.0 2\.0\.0 It was cut off before it ran, and undone\. .* --back$/, 'and the version that stays is not one that was left');
  }
  // The restore itself was cut off as well.
  const c = box(t, { ...GOING, step: 'undoing' }, { app: 'v1', node: 'n1' });
  c.put('data/state', 'undone\n');
  fs.mkdirSync(c.at('data/.restore'), { recursive: true });
  c.put('data/.restore/journal.json', c.backup);
  c.recover('before');
  assert.deepEqual([c.calls().filter((x) => x.startsWith('restore')), c.place()], [[`restore ${c.backup}`], V1]);
});

test('going back, cut off while the older version started: when it answers it stays, and the backup from before is kept', { skip }, (t) => {
  const b = box(t, { ...GOING, step: 'starting' });
  b.put('data/state', 'undone\n');
  b.put('answers', '2.0.0\n');
  assert.equal(b.recover('before').status, 0);
  assert.equal(b.recover('after').status, 0);
  assert.deepEqual([b.place(), b.has('upgrade.journal'), b.has('data/backups/.pinned'), b.has('data/state')], [V2, false, true, true]);
  assert.deepEqual(b.calls(), ['update-said 2.0.0 1.0.0 You went back from it.'], 'and it is written down that it is over');
  assert.equal(fs.readFileSync(b.at('previous.release'), 'utf8'), 'app=releases/v1\nnode=runtime/n1\n', 'the newer one is the one before now, for an older version that knows only this');
  assert.deepEqual(fs.readFileSync(b.at('versions.list'), 'utf8').trim().split('\n').map((l) => l.replace(/ \d{9,}$/, ' at')), ['releases/v1 runtime/n1 at', 'releases/v2 runtime/n2 at']);
  // The next update that ends well lets it go.
  b.sh('ln -sfn releases/v1 app; ln -sfn runtime/n1 node');
  b.put('upgrade.journal', 'app=releases/v2\nnode=runtime/n2\nversion=2.0.0\nto_app=releases/v1\nto_node=runtime/n1\nto_version=1.0.0\nkind=upgrade\nstep=starting\n');
  b.recover('keep');
  assert.equal(b.has('data/backups/.pinned'), false);
  assert.deepEqual(fs.readFileSync(b.at('versions.list'), 'utf8').trim().split('\n').map((l) => l.split(' ')[0]), ['releases/v2', 'releases/v1'], 'each once, the last one last');
});

test('going back to a version that does not answer: the newer one returns with all its data, unless somebody wrote something since', { skip }, (t) => {
  const b = box(t, { ...GOING, step: 'starting', tries: '2' });
  b.put('data/state', 'undone\n');
  assert.equal(b.recover('before').status, 0);
  assert.deepEqual([b.calls()[0], b.place(), b.step()], [`restore ${b.backup}`, V1, 'back']);
  assert.match(b.calls().at(-1)!, /did not answer after that\. Your data was put back .* --back$/);
  b.put('answers', '1.0.0\n');
  assert.equal(b.recover('after').status, 0);
  assert.deepEqual([b.has('upgrade.journal'), b.has('previous.release'), b.has('data/backups/.pinned')], [false, false, false], 'as if nothing had been');

  const u = box(t, { ...GOING, step: 'starting', tries: '2', used: 'yes' });
  u.put('data/state', 'undone\n');
  const r = u.recover('before');
  assert.deepEqual([r.status, u.place(), u.step(), u.has('data/state')], [0, V1, 'back', true], 'the newer one can read what the older one wrote, so it goes on with that');
  assert.ok(!u.calls().some((c) => c.startsWith('restore')) && r.all.includes(`had no place for is only in the backup ${u.backup}`), r.all);
  assert.match(u.calls().at(-1)!, /^update-said .* Somebody had used version 2\.0\.0 by then, so nothing was put back .* only in the backup .*b\.tsbk, which is kept until your next update is over\. --back$/);
  u.put('answers', '1.0.0\n');
  u.recover('after');
  assert.deepEqual([u.has('upgrade.journal'), fs.readFileSync(u.at('data/backups/.pinned'), 'utf8')], [false, 'b.tsbk\n'], 'and it really is kept');
  // An update that does not work changes nothing about that: only its own backup is let go.
  const again = (over: Record<string, string>) => u.put('upgrade.journal', Object.entries({ app: 'releases/v1', node: 'runtime/n1', version: '1.0.0', to_app: 'releases/v2', to_node: 'runtime/n2', to_version: '2.0.0', kind: 'upgrade', backup: '-', pins: 'b.tsbk', ...over }).map(([k, v]) => `${k}=${v}\n`).join(''));
  again({ step: 'linking' });
  u.put('data/backups/.pinned', 'b.tsbk\nc.tsbk\n');
  u.recover('before');
  assert.deepEqual([u.place(), u.has('upgrade.journal'), fs.readFileSync(u.at('data/backups/.pinned'), 'utf8')], [V1, false, 'b.tsbk\n'], 'also when it could not be written down which one was its own');
  // And with the backup gone, it does not say that there is one.
  const g = box(t, { ...GOING, step: 'starting', tries: '2', used: 'yes' });
  g.put('data/state', 'undone\n');
  fs.rmSync(g.at('data/backups/b.tsbk'));
  assert.match(g.recover('before').all, /The backup from before is not there any more, so nothing was put back/);
  assert.ok(!/only in the backup/.test(g.calls().join()));
});

test('when nothing can be written down (a full disk), a version that was cut off makes room at once', { skip }, (t) => {
  const b = box(t, { step: 'starting' });
  b.put('bin/sync', '#!/bin/sh\necho "No space left on device" >&2\nexit 1\n');
  b.sh('chmod 755 bin/sync');
  b.recover('before');
  assert.equal(b.place(), V1);
  assert.notEqual(b.recover('put step=linking').status, 0, 'and the installer hears that it did not work');
});

test('asked by the installer, the last line says what became of the data, and with a full disk a change that was undone is not taken for one that worked', { skip }, (t) => {
  const last = (r: { stdout: string }) => r.stdout.trim().split('\n').at(-1)!, inside = { TS_IN_SWITCH: '1' };
  assert.equal(last(box(t, { step: 'linking' }).recover('back', inside)), 'Nothing was done to your data.');
  const b = box(t, { step: 'starting' });
  b.put('cannot-read', 'v1\n');
  assert.match(last(b.recover('back', inside)), /^Your data was put back from the backup made just before, .*b\.tsbk\. What works by itself is off now, as after every restore, until you switch it on again in Settings\.$/);
  const c = box(t, { ...GOING, step: 'starting', used: 'no' });
  c.put('data/state', 'undone\n');
  c.put('releases/v1/src/agents.ts', '');
  assert.match(last(c.recover('back', inside)), /put back .*, and your agents may only look, until/, 'refused is not used');
  const u = box(t, { step: 'starting', used: 'yes' });
  u.put('cannot-read', 'v1\n');
  const r = u.recover('back', inside);
  assert.equal(r.status, 1);
  assert.match(last(r), /^Version 2\.0\.0 does not run, .*Something was written since.* tensorsquare restore .*b\.tsbk$/);
  // Nothing can be written, so the journal still says that the new one starts.
  const f = box(t, { step: 'starting' });
  f.put('bin/sync', '#!/bin/sh\nexit 1\n');
  f.sh('chmod 755 bin/sync');
  f.recover('back', inside);
  assert.deepEqual([f.place(), f.step()], [V1, 'starting']);
  f.recover('keep', inside);
  assert.deepEqual([f.has('upgrade.journal'), f.has('previous.release'), f.has('versions.list')], [false, false, false]);
});

test('while the installer works it looks after everything itself, and without a journal nothing happens', { skip }, (t) => {
  const b = box(t, { step: 'linking' });
  b.put('held', '');
  const hold = process.platform === 'win32' ? '' : 'exec 8> .install.lock; flock -n 8; ';
  assert.equal(b.sh(`${hold}./recover.sh before`).status, 0);
  assert.equal(b.sh(`${hold}./recover.sh after`).status, 0);
  assert.deepEqual([b.place(), b.step()], [V2, 'linking']);
  fs.rmSync(b.at('upgrade.journal'));
  fs.rmSync(b.at('held'));
  for (const c of ['before', 'after', 'back', 'keep', 'put x=1']) assert.equal(b.recover(c).status, 0);
  assert.equal(b.place(), V2);
});

test('H5: the backup of a change is the file that was just made, whatever the clock said before, and it is not cleared away while it is needed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-')), key = keyPath(dir), name = (at: number) => `square-${new Date(at).toISOString().replace(/[-:.]/g, '')}.tsbk`, names = () => fs.readdirSync(backupDir(dir)).filter((n) => n.endsWith('.tsbk')).sort();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const p = build(dir, { emit() {} } as any);
  try {
    // A clock that ran ahead for a while left as many backups as are kept, all dated after now.
    fs.mkdirSync(backupDir(dir), { recursive: true });
    const ahead = Array.from({ length: KEEP }, (_, i) => name(Date.now() + (i + 1) * 86_400_000));
    for (const n of ahead) fs.writeFileSync(path.join(backupDir(dir), n), 'x');
    const made = await runBackup(p.db, dir, key);
    assert.ok(fs.existsSync(made.file), 'the one just made is there');
    assert.equal(listBackups(dir)[0]!.file, made.file, 'it is the newest, although others say by their date that they are from later');
    assert.equal(names().length, KEEP);
    pinBackup(dir, made.file);
    const later: string[] = [];
    for (let i = 0; i < KEEP + 1; i++) later.push((await runBackup(p.db, dir, key)).file), await new Promise((r) => setTimeout(r, 2));
    assert.ok(fs.existsSync(made.file), 'needed by the change that is not over');
    assert.deepEqual(names().filter((n) => ahead.includes(n)), [], 'those from the wrong clock count as old, and go first');
    assert.deepEqual(names(), [path.basename(made.file), ...later.slice(-KEEP).map((f) => path.basename(f))].sort());
    fs.rmSync(path.join(backupDir(dir), '.pinned'));
    await runBackup(p.db, dir, key);
    assert.deepEqual([fs.existsSync(made.file), names().length], [false, KEEP], 'over: it goes in its turn');
  } finally {
    p.db.close();
  }
});

test('the first thing somebody really does in the new version is written into the journal, before it happens', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'use-')), home = path.join(dir, 'home'), journal = path.join(home, 'upgrade.journal');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  fs.mkdirSync(home);
  const used = () => /^used=(\w+)$/m.exec(fs.readFileSync(journal, 'utf8').split('\n').filter((l) => l.startsWith('used=')).at(-1) ?? '')?.[1] ?? null;
  const start = async (to: string, name: string) => {
    fs.writeFileSync(journal, `to_app=releases/${to}\nstep=starting\n`);
    const dataDir = path.join(dir, name), s = await serve({ dataDir, port: 0, botPort: 0, demo: true, home }), url = `http://127.0.0.1:${s.port}`, H = { origin: url, 'content-type': 'application/json' };
    const cookie = String((await fetch(`${url}/api/pair`, { method: 'POST', headers: H, body: JSON.stringify({ code: createPairingCode(s.parts.db).code, name: 'Test' }) })).headers.get('set-cookie')).split(';')[0]!;
    const post = async (p: string, b: object = {}, signed = true) => (await fetch(`${url}/api/${p}`, { method: 'POST', headers: { ...H, ...(signed ? { cookie } : {}) }, body: JSON.stringify(b) })).status;
    const { token } = s.parts.connections.create({ name: 'Codex here', kind: 'agent', projects: 'all' });
    const tool = async (name: string, args: object) => (await fetch(`${url}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).status;
    return { s, dataDir, url, post, tool };
  };
  const a = await start(path.basename(root), 'a');
  try {
    await (await fetch(`${a.url}/healthz`)).text();
    await (await fetch(`${a.url}/`)).text();
    assert.deepEqual([await a.post('wish/add', { text: 'x' }, false), await a.post('pair', { code: 'x' }), used()], [401, 401, null], 'whoever is not signed in uses nothing');
    assert.deepEqual([await a.post('look/here'), await a.post('trouble/hide', { id: 'memory' }), await a.tool('memory_search', { query: 'crane' }), used()], [200, 200, 200, null], 'an open page, a notice put away and a search neither');
    assert.deepEqual([await a.post('bank/settle', { project: 'general' }), used()], [400, null], 'what was refused was no use');
    assert.deepEqual([await a.post('wish/drop', { id: 'nothing' }), used()], [409, 'no'], 'nor what found nothing to change');
    assert.deepEqual([await a.tool('memory_save', { text: 'The crane is blue.' }), used()], [200, 'yes']);
    await a.post('bank/settle', { project: 'general' });
    assert.equal(used(), 'yes', 'and that stays so');
  } finally { await a.s.stop(); }
  // A press in the app, and what goes through the terminal.
  const b = await start(path.basename(root), 'b');
  try {
    assert.deepEqual([await b.post('wish/add', { text: 'A darker theme' }), used()], [200, 'yes']);
  } finally { await b.s.stop(); }
  const c = await start(path.basename(root), 'c'), control = await startControl(c.s.parts.db, c.dataDir, c.s.parts as any, c.s.quiet, c.s.leave, (tool, args, thread) => c.s.agents.here(tool, args, thread), c.s.setup, c.s.use);
  try {
    const say = (tool: string, args: object) => new Promise<number>((ok, no) => { const r = http.request({ socketPath: controlSocket(c.dataDir), method: 'POST', path: '/agent' }, (x) => x.resume().on('end', () => ok(x.statusCode!))); r.on('error', no).end(JSON.stringify({ tool, args })); });
    assert.deepEqual([await say('look', { what: 'waiting' }), used()], [200, null]);
    assert.deepEqual([await say('do', { action: 'nothing/there' }), used()], [404, null]);
    // A ticket that waits for the owner was there before. To ask for it again changes nothing.
    c.s.parts.db.run("INSERT INTO agent_acts(id, at, conn, who, action, line, input, state, until) VALUES('act_1', ?, 'here', 'On this machine', 'bank/retire', 'x', '{}', 'asks', ?)", Date.now(), Date.now() + 1e6);
    assert.deepEqual([await say('do', { ticket: 'act_1' }), used()], [200, null], 'nobody answered yet');
    // What the app writes by itself meanwhile is not somebody's use.
    c.s.parts.marks.set('x', '1');
    assert.equal(used(), null);
    assert.deepEqual([await say('do', { action: 'settings/set', with: { patch: { mode: 'dark' } } }), used()], [200, 'yes']);
  } finally { control.close(); await c.s.stop(); }
  // No change to this very version is under way.
  const d = await start('0.0.1-000000000000', 'd');
  try {
    assert.deepEqual([await d.post('wish/add', { text: 'x' }), used()], [200, null]);
  } finally { await d.s.stop(); }
});

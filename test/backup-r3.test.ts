// The third review's restore findings, each as it was proved: a second recovery without a trustworthy history (F22), a
// list from another installation (F23), the read-back check writing beside the archive (F24), and an unpacked copy left
// in the clear by a restore that stopped before its journal (F25).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, test } from 'node:test';
import { Bank } from '../src/bank/bank.ts';
import { Db } from '../src/core/db.ts';
import { sha } from '../src/core/util.ts';
import { migrations } from '../src/main.ts';
import * as backup from '../src/backup.ts';

const { backupsErasedPath, erasedPath, keyPath, restoreBackup, runBackup, verifyBackup } = backup;
const P = 'example.com/northlight/northlight';
const LINE = 'Keep the Cedar Orchard partner terms private.';
let dir: string, data: string, key: string, db: Db, bank: Bank;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-backup-r3-'));
  data = path.join(dir, 'data');
  fs.mkdirSync(path.join(data, 'files'), { recursive: true });
  key = keyPath(data);
  db = new Db(path.join(data, 'square.db'), migrations);
  bank = new Bank(db, { emit() {} });
  bank.ensureProject({ key: P, name: 'Northlight' });
});
afterEach(() => {
  try {
    db.close();
  } catch { /* closed by the test */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Tokens not switched off and browsers signed in, in a restored data folder. */
function open(t: string): { tokens: number; browsers: number } {
  const d = new Db(path.join(t, 'square.db'), migrations);
  try {
    return { tokens: d.get('SELECT COUNT(*) n FROM connections WHERE revoked IS NULL')!.n, browsers: d.get('SELECT COUNT(*) n FROM sessions')!.n };
  } finally {
    d.close();
  }
}
const hasLine = (t: string) => {
  const d = new Db(path.join(t, 'square.db'), migrations);
  try {
    return !!d.get('SELECT 1 FROM bank_evidence WHERE text = ?', LINE);
  } finally {
    d.close();
  }
};
/** A copy of a backup in a folder of its own, with only what is put beside it. */
function alone(file: string, list?: string): string {
  const a = fs.mkdtempSync(path.join(dir, 'alone-'));
  fs.copyFileSync(file, path.join(a, path.basename(file)));
  if (list !== undefined) fs.writeFileSync(path.join(a, 'erased.list'), list);
  return path.join(a, path.basename(file));
}
const agent = (id: string, hash: string) => db.run(`INSERT INTO connections(id, name, kind, token_hash, projects, created) VALUES(?, 'Agent', 'agent', ?, 'all', 1)`, id, hash);
const browser = (hash: string) => db.run(`INSERT INTO sessions(hash, name, created_at, last_at, expires_at) VALUES(?, 'Laptop', 1, 1, ?)`, hash, Date.now() + 1e9);

test('F22: after a recovery with no history, a second restore of a later backup does not open the doors again', async () => {
  browser('s1');
  const a = await runBackup(db, data, key);
  agent('c2', 'h2');
  browser('s2');
  const b = await runBackup(db, data, key);
  db.run('UPDATE connections SET revoked = 1 WHERE id = ?', 'c2');
  db.close();
  const t = path.join(dir, 'new');
  const r1 = await restoreBackup(alone(a.file), t, key);
  assert.equal(r1.clean, true);
  assert.deepEqual(open(t), { tokens: 0, browsers: 0 });
  // The list the first recovery wrote is now in the target; the second backup comes alone, as in the review.
  const r2 = await restoreBackup(alone(b.file), t, key);
  assert.equal(r2.clean, true, 'the history of this installation is still incomplete');
  assert.deepEqual(open(t), { tokens: 0, browsers: 0 });
  // Even with the list made after the first recovery put beside the backup.
  const t2 = path.join(dir, 'again');
  fs.mkdirSync(t2);
  const r3 = await restoreBackup(alone(b.file, fs.readFileSync(erasedPath(t), 'utf8')), t2, key);
  assert.equal(r3.clean, true);
  assert.deepEqual(open(t2), { tokens: 0, browsers: 0 });
});

test('F22: a list cut short is seen as cut short, never trusted as whole', async () => {
  agent('c1', 'h1');
  browser('s1');
  const e = bank.addEvidence({ project: P, source: 'note', author: 'owner', role: 'owner', text: LINE })!;
  const b = await runBackup(db, data, key);
  db.run('UPDATE connections SET revoked = 1 WHERE id = ?', 'c1');
  bank.forget({ evidenceId: e.id });
  // As the app records them: the switched-off token, and what was forgotten.
  backup.recordErased(data, [`c:${sha('h1')}`, ...db.all('SELECT hash FROM bank_erased').map((x) => String(x.hash))]);
  db.close();
  const whole = fs.readFileSync(backupsErasedPath(data), 'utf8');
  const lines = whole.split('\n').filter(Boolean);
  assert.match(lines.at(-1)!, /^# end \d+$/, 'the list ends with its count');
  // The header and one entry cut in the middle, as copied by a transfer that stopped.
  const cut = `${lines[0]}\n${lines[1]!.slice(0, 5)}`;
  const t = path.join(dir, 'cut');
  const r = await restoreBackup(alone(b.file, cut), t, key);
  assert.equal(r.clean, true);
  assert.deepEqual(open(t), { tokens: 0, browsers: 0 });
  // The same list with its last entry and closing line gone.
  const t2 = path.join(dir, 'short');
  assert.equal((await restoreBackup(alone(b.file, lines.slice(0, -2).join('\n') + '\n'), t2, key)).clean, true);
  // Whole, it is trusted: the agent switched off stays off and the words stay forgotten.
  const t3 = path.join(dir, 'whole');
  const r3 = await restoreBackup(alone(b.file, whole), t3, key);
  assert.equal(r3.clean, false);
  assert.deepEqual(open(t3), { tokens: 0, browsers: 1 });
  assert.equal(hasLine(t3), false);
});

test('F23: a list of another installation is never applied, is named, and leaves the history unknown', async () => {
  // This installation forgets the line.
  const mine = bank.addEvidence({ project: P, source: 'note', author: 'owner', role: 'owner', text: LINE })!;
  bank.forget({ evidenceId: mine.id });
  await runBackup(db, data, key);
  db.close();
  // Another installation keeps the same line, with a whole list of its own beside its backup.
  const other = path.join(dir, 'other');
  fs.mkdirSync(path.join(other, 'files'), { recursive: true });
  const od = new Db(path.join(other, 'square.db'), migrations);
  const ob = new Bank(od, { emit() {} });
  ob.ensureProject({ key: P, name: 'Northlight' });
  ob.addEvidence({ project: P, source: 'note', author: 'owner', role: 'owner', text: LINE });
  od.run(`INSERT INTO connections(id, name, kind, token_hash, projects, created) VALUES('o1', 'Agent', 'agent', 'oh', 'all', 1)`);
  const b = await runBackup(od, other, key);
  od.close();
  const t = path.join(dir, 'target');
  fs.mkdirSync(t);
  fs.copyFileSync(erasedPath(data), erasedPath(t));
  const r = await restoreBackup(b.file, t, key);
  assert.equal(hasLine(t), true, 'the other installation keeps its line');
  assert.equal(r.erasedAgain, 0);
  assert.deepEqual(r.foreign, [erasedPath(t)]);
  assert.equal(r.clean, true);
  assert.deepEqual(open(t), { tokens: 0, browsers: 0 });
  // That list is not lost: it is kept with what was there before.
  assert.ok(fs.readFileSync(path.join(t, 'before-restore', 'erased.list'), 'utf8').includes(fs.readFileSync(erasedPath(data), 'utf8').split('\n')[0]!));
  // And the new list holds this installation only.
  assert.equal(fs.readFileSync(erasedPath(t), 'utf8').split('\n').filter((l) => l.startsWith('# installation')).length, 1);
});

test('F23: a database whose list belongs to an earlier installation keeps that history apart, and both are found', async () => {
  const e = bank.addEvidence({ project: P, source: 'note', author: 'owner', role: 'owner', text: LINE })!;
  const b = await runBackup(db, data, key);
  bank.forget({ evidenceId: e.id });
  backup.recordErased(data, db.all('SELECT hash FROM bank_erased').map((x) => String(x.hash)));
  db.close();
  // The database is lost; the app makes a new one (a new installation) and forgets something there too.
  for (const f of ['square.db', 'square.db-wal', 'square.db-shm']) fs.rmSync(path.join(data, f), { force: true });
  const fresh = new Db(path.join(data, 'square.db'), migrations);
  backup.installationId(fresh.raw);
  const fb = new Bank(fresh, { emit() {} });
  fb.ensureProject({ key: P, name: 'Northlight' });
  const n = fb.addEvidence({ project: P, source: 'note', author: 'owner', role: 'owner', text: 'Something new to forget.' })!;
  fb.forget({ evidenceId: n.id });
  backup.recordErased(data, fresh.all('SELECT hash FROM bank_erased').map((x) => String(x.hash)));
  fresh.close();
  assert.equal(fs.readFileSync(erasedPath(data), 'utf8').split('\n').filter((l) => l.startsWith('# installation')).length, 2);
  const r = await restoreBackup(alone(b.file), data, key);
  assert.equal(hasLine(data), false, 'what was forgotten before the database was lost stays forgotten');
  assert.equal(r.clean, false);
  assert.deepEqual(r.foreign, []);
});

test('F24: checking a backup writes nothing beside it and never removes a file it did not make', async () => {
  const b = await runBackup(db, data, key);
  db.close();
  const ext = path.join(dir, 'external');
  fs.mkdirSync(ext);
  const file = path.join(ext, 'copied.tsbk');
  fs.copyFileSync(b.file, file);
  const sentinel = path.join(ext, `.check-${process.pid}.db`);
  fs.writeFileSync(sentinel, 'unrelated sentinel');
  const before = fs.readdirSync(ext).sort();
  await verifyBackup(file, key, data);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'unrelated sentinel');
  assert.deepEqual(fs.readdirSync(ext).sort(), before);
  // A damaged copy fails, and still leaves nothing behind, here or in the data folder.
  const bad = path.join(ext, 'bad.tsbk');
  const bytes = fs.readFileSync(file);
  bytes[bytes.length - 40]! ^= 1;
  fs.writeFileSync(bad, bytes);
  await assert.rejects(verifyBackup(bad, key, data));
  assert.deepEqual(fs.readdirSync(ext).sort(), [...before, 'bad.tsbk'].sort());
  assert.deepEqual(leftovers(), []);
});

test('F24: a backup keeps its working copies in a private folder of its own', async () => {
  const bdir = path.join(data, 'backups');
  fs.mkdirSync(bdir, { recursive: true });
  const mine = [`.check-${process.pid}.db`, `.snapshot-${process.pid}.db`];
  for (const m of mine) fs.writeFileSync(path.join(bdir, m), 'owner file');
  await runBackup(db, data, key);
  for (const m of mine) assert.equal(fs.readFileSync(path.join(bdir, m), 'utf8'), 'owner file', m);
  assert.deepEqual(leftovers(), []);
});

/** Working folders and copies left in the data folder: none, once a check or restore has ended. */
function leftovers(t = data): string[] {
  const w = path.join(t, '.restore');
  return fs.existsSync(w) ? fs.readdirSync(w).filter((n) => n !== '.lock') : [];
}

const STEPS_BEFORE_JOURNAL = ['unpacked', 'decided', 'updated'];

test('F25: a restore that fails before its journal takes its unpacked copy away', async () => {
  const e = bank.addEvidence({ project: P, source: 'note', author: 'owner', role: 'owner', text: LINE })!;
  const b = await runBackup(db, data, key);
  bank.forget({ evidenceId: e.id });
  backup.recordErased(data, db.all('SELECT hash FROM bank_erased').map((x) => String(x.hash)));
  db.close();
  for (const at of STEPS_BEFORE_JOURNAL) {
    const t = path.join(dir, `fail-${at}`);
    await assert.rejects(restoreBackup(b.file, t, key, { step: (n) => { if (n === at) throw new Error(n); } }));
    assert.deepEqual(leftovers(t), [], at);
  }
});

test('F25: a restore stopped dead before its journal leaves a stage that the next start clears first', async () => {
  const e = bank.addEvidence({ project: P, source: 'note', author: 'owner', role: 'owner', text: LINE })!;
  const b = await runBackup(db, data, key);
  bank.forget({ evidenceId: e.id });
  backup.recordErased(data, db.all('SELECT hash FROM bank_erased').map((x) => String(x.hash)));
  db.close();
  const mod = pathToFileURL(path.resolve(import.meta.dirname, '../src/backup.ts')).href;
  for (const at of STEPS_BEFORE_JOURNAL) {
    const t = path.join(dir, `dead-${at}`);
    // A process that dies at that step: no catch, no finally.
    const code = `const { restoreBackup } = await import(${JSON.stringify(mod)}); await restoreBackup(${JSON.stringify(b.file)}, ${JSON.stringify(t)}, ${JSON.stringify(key)}, { step: (n) => { if (n === ${JSON.stringify(at)}) process.exit(7); } });`;
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], { encoding: 'utf8' });
    assert.equal(r.status, 7, r.stderr);
    assert.ok(fs.existsSync(path.join(t, '.restore', 'staging')), `${at}: the stage was written down first`);
    backup.clearAbandoned(t);
    assert.deepEqual(leftovers(t), [], at);
    assert.ok(!fs.existsSync(backup.restoreJournal(t)), at);
  }
});

test('F25: the app clears an abandoned stage at start, before anything opens', () => {
  const main = fs.readFileSync(path.resolve(import.meta.dirname, '../src/main.ts'), 'utf8');
  const serve = main.slice(main.indexOf('export async function serve('));
  assert.ok(serve.indexOf('clearAbandoned(o.dataDir)') > 0 && serve.indexOf('clearAbandoned(o.dataDir)') < serve.indexOf('build(o.dataDir'), 'serve clears the stage before build opens the database');
});

test('F24, the same fault elsewhere: writing the list or the journal never overwrites a file of the same name', async () => {
  fs.mkdirSync(path.join(data, 'backups'), { recursive: true });
  const theirs = [path.join(data, 'erased.list.tmp'), path.join(data, 'backups', 'erased.list.tmp'), path.join(data, '.restore', 'journal.json.tmp')];
  fs.mkdirSync(path.join(data, '.restore'), { recursive: true });
  for (const f of theirs) fs.writeFileSync(f, 'owner file');
  const e = bank.addEvidence({ project: P, source: 'note', author: 'owner', role: 'owner', text: LINE })!;
  const b = await runBackup(db, data, key);
  bank.forget({ evidenceId: e.id });
  backup.recordErased(data, db.all('SELECT hash FROM bank_erased').map((x) => String(x.hash)));
  db.close();
  await restoreBackup(b.file, data, key);
  for (const f of theirs) assert.equal(fs.readFileSync(f, 'utf8'), 'owner file', f);
});

test('F24: a half-written copy a dead process left goes at the next start; anything else of that name stays', () => {
  fs.mkdirSync(path.join(data, 'backups'), { recursive: true });
  const dead = [path.join(data, 'erased.list.999999.tmp'), path.join(data, 'backups', 'erased.list.999999.tmp')];
  const stays = [path.join(data, 'erased.list.tmp'), path.join(data, 'notes.999999.tmp'), path.join(data, `erased.list.${process.pid}.tmp`)];
  for (const f of [...dead, ...stays]) fs.writeFileSync(f, 'x');
  backup.clearAbandoned(data);
  for (const f of dead) assert.ok(!fs.existsSync(f), f);
  for (const f of stays) assert.ok(fs.existsSync(f), f);
});

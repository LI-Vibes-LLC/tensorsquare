// Backups with made-up data: whole round trip, a changed byte, the wrong key, erased stays erased, 14 kept, a restore
// cut off after every step, clean recovery and helper runs carried over.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createCipheriv, randomBytes } from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { Bank } from '../src/bank/bank.ts';
import { aside } from '../src/core/aside.ts';
import { Db } from '../src/core/db.ts';
import { sha } from '../src/core/util.ts';
import { migrations } from '../src/main.ts';
import { repair } from '../src/square/repair.ts';
import { backupsErasedPath, controlSocket, erasedPath, KEEP, keyPath, listBackups, readErased, recordErased, restoreBackup, runBackup, verifyBackup } from '../src/backup.ts';

let dir: string, data: string, key: string, db: Db, bank: Bank;
const P = 'example.com/northlight/northlight';
const ids: Record<string, string> = {};

function addFile(name: string, body: string): void {
  fs.writeFileSync(path.join(data, 'files', name), body);
  db.run('INSERT INTO files VALUES(?, ?, ?, ?, ?, ?, ?)', name, 'test', name, 'audio/webm', body.length, sha(body), Date.now());
}
function addEvidence(name: string, text: string): void {
  const e = bank.addEvidence({ project: P, source: 'note', author: 'owner', role: 'owner', text })!;
  ids[name] = e.id;
  bank.suggest({ project: P, kind: 'decision', subject: `Note ${name}`, statement: text, evidenceId: e.id, level: 'said' } as never);
}
/** Reads the restored data as the app would. */
function look(file = path.join(data, 'square.db')) {
  const d = new Db(file, migrations);
  try {
    return {
      texts: d.all('SELECT text FROM bank_evidence ORDER BY at, text').map((r) => r.text as string),
      facts: d.all('SELECT statement FROM bank_facts ORDER BY statement').map((r) => r.statement as string),
      erased: d.all('SELECT hash FROM bank_erased').length,
    };
  } finally {
    d.close();
  }
}
const texts = () => look().texts;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-backup-'));
  data = path.join(dir, 'data');
  fs.mkdirSync(path.join(data, 'files'), { recursive: true });
  key = keyPath(data);
  db = new Db(path.join(data, 'square.db'), migrations);
  bank = new Bank(db, { emit() {} });
  bank.ensureProject({ key: P, name: 'Northlight' });
  addEvidence('e1', 'Pro costs $29 a month.');
  addEvidence('e2', 'We promised Studio Hallam $24 until March.');
  addFile('f_one.webm', 'made-up recording');
  addFile('f_two.mp4', 'x'.repeat(3 << 20)); // bigger than one read, so it crosses chunks
});
afterEach(() => {
  try {
    db.close();
  } catch { /* closed by the test */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a backup is sealed, read back, listed, and restores the database and files exactly', async () => {
  const b = await runBackup(db, data, key);
  assert.equal(listBackups(data)[0]!.file, b.file);
  assert.ok(!fs.readFileSync(b.file).includes(Buffer.from('Studio Hallam')), 'the backup is not plain text');
  assert.equal((await verifyBackup(b.file, key, data)).files, 3);
  if (process.platform !== 'win32') assert.equal(fs.statSync(key).mode & 0o777, 0o600);
  db.run('DELETE FROM bank_facts'); // a mistake after the backup
  db.run('DELETE FROM bank_evidence WHERE id = ?', ids.e2!);
  fs.writeFileSync(path.join(data, 'files', 'f_one.webm'), 'overwritten');
  db.close();
  const r = await restoreBackup(b.file, data, key);
  assert.deepEqual(texts(), ['Pro costs $29 a month.', 'We promised Studio Hallam $24 until March.']);
  assert.equal(look().facts.length, 2);
  assert.equal(fs.readFileSync(path.join(data, 'files', 'f_one.webm'), 'utf8'), 'made-up recording');
  assert.equal(fs.readFileSync(path.join(data, 'files', 'f_two.mp4')).length, 3 << 20);
  assert.equal(r.files, 2);
  assert.ok(r.previous && fs.existsSync(path.join(r.previous, 'square.db')), 'the replaced data is kept once');
  assert.ok(fs.existsSync(key), 'keys/ is left in place');
  assert.equal(listBackups(data).length, 1, 'backups/ is left in place');
});

test('one changed byte, or the wrong key, is refused and nothing is touched', async () => {
  const b = await runBackup(db, data, key);
  db.close();
  const bytes = fs.readFileSync(b.file);
  bytes[bytes.length >> 1]! ^= 1;
  const bad = path.join(dir, 'bad.tsbk');
  fs.writeFileSync(bad, bytes);
  const before = fs.readFileSync(path.join(data, 'square.db'));
  await assert.rejects(restoreBackup(bad, data, key), /changed or damaged/);
  assert.deepEqual(fs.readFileSync(path.join(data, 'square.db')), before);
  await assert.rejects(verifyBackup(bad, key, data), /changed or damaged/);
  const other = path.join(dir, 'other.key');
  fs.writeFileSync(other, 'ab'.repeat(32), { mode: 0o600 });
  await assert.rejects(restoreBackup(b.file, data, other), /different key/);
  fs.writeFileSync(bad, bytes.subarray(0, bytes.length - 40));
  await assert.rejects(verifyBackup(bad, key, data));
  assert.deepEqual(texts(), ['Pro costs $29 a month.', 'We promised Studio Hallam $24 until March.']);
});

test('what is forgotten after a backup stays forgotten after restoring it, even when the database is lost', async () => {
  bank.settle({ project: P, kind: 'rule', subject: 'Writing to customers', statement: 'Never email a customer without my OK.' });
  const b = await runBackup(db, data, key);
  bank.forget({ evidenceId: ids.e2! });
  bank.forget({ factId: bank.facts({ project: P }).find((f) => f.subject === 'Writing to customers')!.id });
  db.close();
  const want = ['Pro costs $29 a month.'];
  await restoreBackup(b.file, data, key);
  assert.deepEqual(look().texts, want);
  assert.deepEqual(look().facts, want, 'what was made from it, and the forgotten rule, go too');
  // The worst case: the database itself is gone. The list kept outside backups still holds.
  fs.rmSync(path.join(data, 'square.db'));
  const r = await restoreBackup(b.file, data, key);
  assert.ok(r.erasedAgain >= 2);
  assert.deepEqual(look().texts, want);
  assert.deepEqual(look().facts, want);
  assert.ok(look().erased >= 2, 'and it stays listed, so it is never imported again');
  assert.ok(readErased(data).size >= 2);
  // TensorBank itself refuses it again.
  const d = new Db(path.join(data, 'square.db'), migrations);
  assert.equal(new Bank(d, { emit() {} }).addEvidence({ project: P, source: 'note', author: 'owner', role: 'owner', text: 'We promised Studio Hallam $24 until March.' }), null);
  d.close();
  assert.ok(fs.existsSync(erasedPath(data)));
});

test('only the newest 14 are kept', async () => {
  for (let i = 0; i < KEEP + 2; i++) {
    await runBackup(db, data, key);
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.equal(listBackups(data).length, KEEP);
});

/** A folder to restore into: empty, or holding other data (one passage, one file) that must end up in before-restore. */
function target(name: string, kind: 'empty' | 'existing'): string {
  const t = path.join(dir, name);
  fs.mkdirSync(t, { recursive: true });
  fs.copyFileSync(erasedPath(data), erasedPath(t));
  if (kind === 'existing') {
    const d = new Db(path.join(t, 'square.db'), migrations);
    new Bank(d, { emit() {} }).ensureProject({ key: P, name: 'Northlight' });
    new Bank(d, { emit() {} }).addEvidence({ project: P, source: 'note', author: 'owner', role: 'owner', text: 'Only in the newer data.' });
    d.close();
    fs.mkdirSync(path.join(t, 'files'));
    fs.writeFileSync(path.join(t, 'files', 'f_new.webm'), 'newer recording');
  }
  return t;
}

class Cut extends Error {}

test('a restore cut off after any one of its steps is finished by running it again, into an empty folder or over data', async () => {
  const b = await runBackup(db, data, key);
  db.close();
  const want = ['Pro costs $29 a month.', 'We promised Studio Hallam $24 until March.'];
  for (const kind of ['empty', 'existing'] as const) {
    // The steps of a whole restore, in order.
    const names: string[] = [];
    await restoreBackup(b.file, target(`${kind}-all`, kind), key, { step: (n) => void names.push(n) });
    assert.ok(names.filter((n) => n.startsWith('moved')).length >= (kind === 'empty' ? 2 : 4), names.join(', '));
    for (const at of names) {
      const t = target(`${kind}-${at.replace(' ', '-')}`, kind);
      await assert.rejects(restoreBackup(b.file, t, key, { step: (n) => { if (n === at) throw new Cut(at); } }), Cut);
      const r = await restoreBackup(b.file, t, key);
      const where = `${kind}, cut after ${at}`;
      assert.deepEqual(look(path.join(t, 'square.db')).texts, want, where);
      assert.equal(fs.readFileSync(path.join(t, 'files', 'f_one.webm'), 'utf8'), 'made-up recording', where);
      assert.ok(!fs.existsSync(path.join(t, 'files', 'f_new.webm')), where);
      assert.ok(!fs.existsSync(path.join(t, '.restore', 'journal.json')) && !fs.existsSync(path.join(t, '.restore', 'new')), where);
      if (kind === 'existing') {
        assert.equal(r.previous, path.join(t, 'before-restore'), where);
        assert.deepEqual(look(path.join(t, 'before-restore', 'square.db')).texts, ['Only in the newer data.'], where);
        assert.equal(fs.readFileSync(path.join(t, 'before-restore', 'files', 'f_new.webm'), 'utf8'), 'newer recording', where);
      } else {
        assert.equal(r.previous, null, where);
      }
    }
  }
});

test('an empty folder restored into keeps the earlier before-restore', async () => {
  const b = await runBackup(db, data, key);
  db.close();
  const t = target('lost', 'empty');
  fs.mkdirSync(path.join(t, 'before-restore'));
  fs.writeFileSync(path.join(t, 'before-restore', 'square.db'), 'the only copy left');
  const r = await restoreBackup(b.file, t, key);
  assert.equal(r.previous, null);
  assert.equal(fs.readFileSync(path.join(t, 'before-restore', 'square.db'), 'utf8'), 'the only copy left');
});

test('a clean recovery (no erased list anywhere) shuts every door and says so; a list beside the backup is enough', async () => {
  db.run(`INSERT INTO sessions(hash, name, created_at, last_at, expires_at) VALUES('s1', 'Laptop', 1, 1, ?)`, Date.now() + 1e9);
  db.run(`INSERT INTO connections(id, name, kind, token_hash, projects, created) VALUES('c1', 'Shop', 'agent', 'h1', 'all', 1)`);
  const b = await runBackup(db, data, key);
  assert.ok(fs.existsSync(backupsErasedPath(data)), 'the list is copied beside the backups');
  db.close();
  // A new machine with only the backup file and the key.
  const alone = path.join(dir, 'alone');
  fs.mkdirSync(alone);
  fs.copyFileSync(b.file, path.join(alone, path.basename(b.file)));
  const t1 = path.join(dir, 'fresh1');
  const r1 = await restoreBackup(path.join(alone, path.basename(b.file)), t1, key);
  assert.equal(r1.clean, true);
  const d1 = new Db(path.join(t1, 'square.db'), migrations);
  assert.equal(d1.get('SELECT COUNT(*) n FROM sessions')!.n, 0);
  assert.ok(d1.get(`SELECT revoked FROM connections WHERE id = 'c1'`)!.revoked);
  d1.close();
  assert.ok(fs.existsSync(erasedPath(t1)), 'from now on there is a list');
  // A new machine with the backups folder copied whole: the list came with it, so this is not a clean recovery.
  const t2 = path.join(dir, 'fresh2');
  const r2 = await restoreBackup(b.file, t2, key);
  assert.equal(r2.clean, false);
  const d2 = new Db(path.join(t2, 'square.db'), migrations);
  assert.equal(d2.get(`SELECT revoked FROM connections WHERE id = 'c1'`)!.revoked, null);
  d2.close();
});

/** Doors still open in a restored data folder: tokens not switched off, browsers signed in. */
function open(t: string): { tokens: number; browsers: number } {
  const d = new Db(path.join(t, 'square.db'), migrations);
  try {
    return { tokens: d.get('SELECT COUNT(*) n FROM connections WHERE revoked IS NULL')!.n, browsers: d.get('SELECT COUNT(*) n FROM sessions')!.n };
  } finally {
    d.close();
  }
}
function doorsInBackup(): void {
  db.run(`INSERT INTO sessions(hash, name, created_at, last_at, expires_at) VALUES('s1', 'Laptop', 1, 1, ?)`, Date.now() + 1e9);
  db.run(`INSERT INTO connections(id, name, kind, token_hash, projects, created) VALUES('c1', 'Shop', 'agent', 'h1', 'all', 1)`);
}
/** The backup file alone, in a folder of its own: no list beside it. */
function alone(file: string): string {
  const a = fs.mkdtempSync(path.join(dir, 'alone-'));
  fs.copyFileSync(file, path.join(a, path.basename(file)));
  return path.join(a, path.basename(file));
}

test('a list made by a blank copy is not the history of an older backup: every door is shut', async () => {
  doorsInBackup();
  const b = await runBackup(db, data, key);
  db.close();
  // A new installation that made a backup of its own (and so a list of its own) before the old backup is restored.
  const t = path.join(dir, 'blank');
  fs.mkdirSync(t);
  const blank = new Db(path.join(t, 'square.db'), migrations);
  await runBackup(blank, t, key);
  blank.close();
  assert.ok(fs.existsSync(erasedPath(t)));
  const r = await restoreBackup(alone(b.file), t, key);
  assert.equal(r.clean, true);
  assert.deepEqual(open(t), { tokens: 0, browsers: 0 });
  // A list with no installation on it is not a history either.
  const t2 = path.join(dir, 'nameless');
  fs.mkdirSync(t2);
  fs.writeFileSync(erasedPath(t2), `t:${sha('x')}\n`);
  assert.equal((await restoreBackup(alone(b.file), t2, key)).clean, true);
  assert.deepEqual(open(t2), { tokens: 0, browsers: 0 });
});

test('the decision to shut every door survives a failure at every step, a full disk, and a second try', async () => {
  doorsInBackup();
  const b = await runBackup(db, data, key);
  db.close();
  const file = alone(b.file);
  const names: string[] = [];
  await restoreBackup(file, path.join(dir, 'all'), key, { step: (n) => void names.push(n) });
  assert.ok(names.indexOf('decided') < names.indexOf('journal') && names.includes('listed'), names.join(', '));
  for (const at of [...names, 'full disk']) {
    const t = path.join(dir, `cut-${at.replace(' ', '-')}`);
    fs.mkdirSync(t);
    const was = fs.openSync;
    if (at === 'full disk') (fs as any).openSync = (f: fs.PathLike, ...a: any[]) => { if (/journal\.json\.\d+\.tmp$/.test(String(f))) throw new Error('No space left on the disk.'); return (was as any)(f, ...a); };
    try {
      await assert.rejects(restoreBackup(file, t, key, { step: (n) => { if (n === at) throw new Cut(at); } }));
    } finally {
      (fs as any).openSync = was;
    }
    if (!['listed', 'cleared', 'kept', 'tidied'].includes(at)) assert.ok(!fs.existsSync(erasedPath(t)), `${at}: no list before the copy is in`);
    const r = await restoreBackup(file, t, key);
    assert.equal(r.clean, true, at);
    assert.deepEqual(open(t), { tokens: 0, browsers: 0 }, at);
    // From then on the list is this installation's history, so a later restore of the same backup into it keeps it.
    assert.ok(fs.existsSync(erasedPath(t)), at);
  }
  // With its own list beside it, the same backup is trusted.
  const t = path.join(dir, 'trusted');
  assert.equal((await restoreBackup(b.file, t, key)).clean, false);
  assert.deepEqual(open(t), { tokens: 1, browsers: 1 });
});

test('forgetting after a backup refreshes the copy beside the backups, and any kind of entry is kept', async () => {
  await runBackup(db, data, key);
  const kinds = ['t', 'r', 'f', 'c', 's', 'b'].map((k) => `${k}:${sha(k)}`);
  recordErased(data, [...kinds, 'not a digest', `${sha('bare')}`]);
  const copy = fs.readFileSync(backupsErasedPath(data), 'utf8').split('\n');
  for (const k of kinds) assert.ok(readErased(data).has(k) && copy.includes(k), k);
  assert.ok(!readErased(data).has('not a digest'));
});

test('restoring over live data carries over the last two days of helper runs and the doors shut since', async () => {
  db.run(`INSERT INTO sessions(hash, name, created_at, last_at, expires_at) VALUES('s1', 'Laptop', 1, 1, ?), ('s2', 'Phone', 1, 1, ?)`, Date.now() + 1e9, Date.now() + 1e9);
  db.run(`INSERT INTO connections(id, name, kind, token_hash, projects, created) VALUES('c1', 'Shop', 'agent', 'h1', 'all', 1)`);
  db.run(`INSERT INTO helpers(id, purpose, ref, status, started_at) VALUES('h-old', 'drafts', 'a', 'running', ?)`, Date.now() - 1000);
  const b = await runBackup(db, data, key);
  db.run(`DELETE FROM sessions WHERE hash = 's2'`); // signed out since
  db.run(`UPDATE connections SET revoked = 1 WHERE id = 'c1'`); // switched off since
  db.run(`UPDATE helpers SET status = 'done', finished_at = ? WHERE id = 'h-old'`, Date.now());
  db.run(`INSERT INTO helpers(id, purpose, ref, status, started_at) VALUES('h-new', 'drafts', 'b', 'done', ?), ('h-run', 'drafts', 'c', 'running', ?), ('h-ancient', 'drafts', 'd', 'done', ?)`, Date.now(), Date.now(), Date.now() - 3 * 86_400_000);
  db.close();
  const r = await restoreBackup(b.file, data, key);
  assert.equal(r.clean, false);
  assert.equal(r.helpersCarried, 3);
  const d = new Db(path.join(data, 'square.db'), migrations);
  try {
    const h = Object.fromEntries(d.all('SELECT id, status, error FROM helpers').map((x) => [x.id, x]));
    assert.equal(h['h-old']!.status, 'done');
    assert.equal(h['h-new']!.status, 'done');
    assert.deepEqual([h['h-run']!.status, h['h-run']!.error], ['running', null], 'it still runs in T3 Code, so it is followed on and keeps its place');
    assert.equal(h['h-ancient'], undefined);
    assert.deepEqual(d.all('SELECT hash FROM sessions').map((x) => x.hash), ['s1']);
    assert.ok(d.get(`SELECT revoked FROM connections WHERE id = 'c1'`)!.revoked);
  } finally {
    d.close();
  }
});

test('a key others can read is refused', { skip: process.platform === 'win32' }, async () => {
  await runBackup(db, data, key);
  fs.chmodSync(key, 0o644);
  await assert.rejects(runBackup(db, data, key), /chmod 600/);
});

test('a restore is refused while the app is running', { skip: process.platform === 'win32' }, async () => {
  const b = await runBackup(db, data, key);
  fs.mkdirSync(path.dirname(controlSocket(data)), { recursive: true });
  const s = net.createServer().listen(controlSocket(data));
  await new Promise((r) => s.once('listening', r));
  try {
    await assert.rejects(restoreBackup(b.file, data, key), /still running/);
  } finally {
    s.close();
  }
});

test('F2: a restore brings back no approval that nobody pressed, and no goal that tests by itself or that bots may see', async () => {
  const now = Date.now(), aim = (id: string, auto: number, open: number) => db.run('INSERT INTO aims(id, kind, title, look, proof, auto, open, active, created_at) VALUES(?, \'build\', ?, \'\', \'\', ?, ?, 1, ?)', id, id, auto, open, now);
  const idea = (id: string, state: string, by: string | null) => db.run(`INSERT INTO ideas(id, mark, aim, kind, title, what, why, effort, hopes, evidence, state, queued_by, queued_at, plan, created_at, since) VALUES(?, ?, 'a1', 'build', ?, 'x', 'x', 'small', 'x', '[]', ?, ?, ?, ?, ?, ?)`, id, id, id, state, by, by ? now : null, by === 'auto' ? 'p' : null, now, now);
  aim('a1', 1, 1), aim('a2', 0, 0);
  idea('auto', 'queued', 'auto'), idea('mine', 'queued', 'You'), idea('under way', 'trying', 'auto');
  db.run(`INSERT INTO settings(key, value) VALUES('updates', '"night"') ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  const b = await runBackup(db, data, key);
  db.close();
  const r = await restoreBackup(b.file, data, key), d = new Db(path.join(data, 'square.db'), migrations);
  assert.equal(d.get(`SELECT value FROM settings WHERE key = 'updates'`)!.value, '"tell"');
  assert.ok(r.switchedOff.some((x) => /new versions at night/.test(x)) && r.switchedOff.some((x) => /Testing without asking/.test(x)) && r.switchedOff.some((x) => /bots may see/.test(x)), 'and it says so');
  repair(d);
  assert.deepEqual([d.all('SELECT id, auto, open FROM aims ORDER BY id').map((a) => [a.id, a.auto, a.open]), d.all('SELECT id, state, queued_by FROM ideas ORDER BY id').map((i) => [i.id, i.state, i.queued_by])], [[['a1', 0, 0], ['a2', 0, 0]], [['auto', 'found', null], ['mine', 'found', null], ['under way', 'found', null]]]);
  d.close();
});

test('a backup is packed before it is sealed, and one from before that is still read', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-pack-')), db = new Db(path.join(dir, 'square.db'), migrations), bank = new Bank(db, { emit() {} });
  for (let i = 0; i < 60; i++) bank.addEvidence({ project: 'general', source: 'note', author: 'You', role: 'owner', text: `Note ${i}: the ferry to Pellworm leaves at nine, and the shop opens when it lands. `.repeat(20) });
  const made = await runBackup(db, dir, keyPath(dir)), raw = fs.readFileSync(made.file);
  assert.equal(raw.subarray(0, 10).toString(), 'TSBACKUP2\n');
  db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.ok(raw.length < fs.statSync(path.join(dir, 'square.db')).size / 2, `${raw.length}`);
  assert.equal(db.get('PRAGMA synchronous')!.synchronous, 2, 'every write of the app is forced onto the disk again');
  db.close();
  // The same content in the form before: nothing packed, and the entry does not say anything about it.
  const key = Buffer.from(fs.readFileSync(keyPath(dir), 'utf8').trim(), 'hex'), nonce = randomBytes(12), head = Buffer.concat([Buffer.from('TSBACKUP1\n'), raw.subarray(10, 18), nonce]), c = createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(head);
  const entry = (o: object) => { const m = Buffer.from(JSON.stringify(o)), len = Buffer.alloc(4); len.writeUInt32BE(m.length); return Buffer.concat([len, m]); }, body = fs.readFileSync(path.join(dir, 'square.db')), old = path.join(path.dirname(made.file), 'square-20260101T000000000Z.tsbk');
  fs.writeFileSync(old, Buffer.concat([head, c.update(Buffer.concat([entry({ name: 'square.db', size: body.length }), body, entry({ end: true, files: 1, at: 1 })])), c.final(), c.getAuthTag()]));
  assert.equal((await verifyBackup(old, keyPath(dir), dir)).files, 1);
  for (const f of [old, made.file]) {
    const to = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-pack-to-'));
    fs.cpSync(path.join(dir, 'keys'), path.join(to, 'keys'), { recursive: true });
    await restoreBackup(f, to, keyPath(to));
    const back = new Db(path.join(to, 'square.db'), migrations);
    assert.equal(back.get('SELECT count(*) n FROM bank_evidence')!.n, 60);
    assert.equal(new Bank(back, { emit() {} }).search('Pellworm ferry', { projects: ['general'], limit: 3 }).length, 3);
    back.close();
    fs.rmSync(to, { recursive: true, force: true });
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the copy and its check go on in a thread of their own, so everybody else gets their turn', async () => {
  let turns = 0;
  const other = setInterval(() => { turns++; db.run("UPDATE bank_projects SET name = ? WHERE key = 'general'", `General ${turns}`); }, 1);
  assert.deepEqual(await aside(path.join(data, 'square.db'), 'PRAGMA integrity_check'), [{ integrity_check: 'ok' }]);
  assert.ok(turns > 0, 'others could even write meanwhile');
  const b = await runBackup(db, data, key);
  clearInterval(other);
  assert.equal((await verifyBackup(b.file, key, data)).files, 3);
  // It only reads, and what goes wrong there is told here.
  await assert.rejects(aside(path.join(data, 'square.db'), 'DELETE FROM files'), { code: 'ERR_SQLITE_ERROR' });
  await assert.rejects(aside(path.join(data, 'nothing.db'), 'PRAGMA integrity_check'), { code: 'ERR_SQLITE_ERROR' });
});

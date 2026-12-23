// The way back from every version: whatever a step did to the data is undone, so that the version before it goes on as if nothing had been.
// Made-up data only. Where this folder has its history, the real code of the older versions says whether it is so.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Db } from '../src/core/db.ts';
import { demo } from '../src/demo.ts';
import { migrations } from '../src/main.ts';
import { NOTICE, PURPOSE, Shelf, WENT } from '../src/updates.ts';
import { NoRoom, rehearse, stepBack, TRIAL, wayBack } from '../src/ways.ts';
import { clearAbandoned } from '../src/backup.ts';

const root = path.join(import.meta.dirname, '..');
/** What each released version knows, and where its code is in the history. */
const FIRST = ['bank-1', 'bank-2', 'bank-3', 'connections-1', 'square-001'];
const OLDER = { 'alpha.3': [FIRST, 'c63b542'], 'alpha.4': [[...FIRST, 'square-002'], null], 'alpha.5': [[...FIRST, 'square-002', 'square-003'], null], 'alpha.6': [[...FIRST, 'square-002', 'square-003', 'square-004'], 'e4b2ae2'] } as const;
const folder = (t: TestContext) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ways-')); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 })); return d; };
const read = <T>(file: string, f: (raw: DatabaseSync) => T): T => { const raw = new DatabaseSync(file, { readOnly: true }); try { return f(raw); } finally { raw.close(); } };
/** Every line of every plain table, and what the file says about its own form. */
const all = (file: string) => read(file, (raw) => Object.fromEntries(raw.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'migrations'").all().map(({ name }) => [String(name), raw.prepare(`SELECT * FROM "${name}"`).all().map((r) => JSON.stringify(r)).sort()])));
const form = (file: string) => read(file, (raw) => raw.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'bank_fts_%' AND name NOT LIKE 'bank_tri_%' ORDER BY name").all().map((r) => `${r.type} ${r.name} ${String(r.sql).replace(/--[^\n]*/g, '').replace(/"/g, '').replace(/\s+/g, ' ').replace(/ ?([(),]) ?/g, '$1')}`));
const up = (file: string) => new Db(file, migrations).close();

let filled: Promise<string> | null = null;
/** The whole made-up company, with something in every corner that is new since alpha.3. */
const company = () => (filled ??= (async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ways-all-')), d = await demo(0), { bank, db, files, site, packs } = d.parts;
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  try {
    const N = 'example.com/northlight/northlight';
    bank.settle({ project: N, kind: 'rule', subject: 'Harbour crane', statement: 'Never lift more than 40 tons.', value: '40 tons', because: 'The hook bent at 44.' });
    bank.missed(N, 'colour of the harbour gate', 'm/t1');
    bank.addEvidence({ project: N, source: 'thread', author: 'Example', role: 'owner', ref: 'm/x', text: 'The violet one, please.', asked: { by: 'Codex', text: 'Which kettle, the violet or the green one?' } });
    const pack = packs.make({ app: 'Kettle', repo: 'example/kettle' }).id as string;
    files.save(pack, 'scene.png', 'image/png', Buffer.from('89504e470d0a1a0a', 'hex'));
    for (const owner of [`pic_${db.get('SELECT id FROM model_tests LIMIT 1')!.id}`, 'it_1']) files.save(owner, 'picture.png', 'image/png', Buffer.from('89504e470d0a1a0a', 'hex'));
    // What nobody but the owner may see: settled, noted down, found and changed.
    const mine = bank.settle({ project: 'only-me', kind: 'decision', subject: 'Salary of Lou', statement: 'Lou earns 4000 plovers a month.' });
    bank.addEvidence({ project: 'only-me', source: 'thread', author: 'You', role: 'owner', ref: 'm/only', text: 'The plovers are counted on Friday.' });
    bank.told(mine.id, 'm', 't9');
    const now = Date.now();
    db.run("INSERT INTO site(id, repo, address, preview, created_at) VALUES(1, 'example/site', 'https://northlight.example', 'https://{branch}.northlight.example', ?)", now);
    db.run("INSERT INTO site_items(id, kind, slug, title, body, state, wrote, since, created_at, updated_at) VALUES('it_1', 'page', 'hello', 'Hello', '{}', 'draft', ?, ?, ?, ?)", now, now, now, now);
    db.run("INSERT INTO heard(id, kind, platform, text, at, status, source, dedupe, email) VALUES('heard_site', 'request', 'site', 'A darker theme', ?, 'new', 'Your website', 'site:1', 'someone@example.com')", now);
    void site;
    // Five minutes about something that is only for the owner: asked, answered and recorded. And one that is retired there.
    const due = bank.settle({ project: 'only-me', kind: 'promise', subject: 'Garden', statement: 'Order a violet sprinkler for the plovers.', due: now + 3_600_000 });
    db.run("INSERT INTO five(id, day, ord, kind, text, why, ref, project, state, answer, at) VALUES('five_mine', '2026-12-01', 0, 'promise', 'You promised: Order a violet sprinkler for the plovers. Where does it stand?', 'It is due today', ?, 'only-me', 'answered', 'Bought it, and a raspberry one for the plovers.', ?)", `promise:${due.id}:1`, now);
    db.run("INSERT INTO five(id, day, ord, kind, text, why, ref, state) VALUES('five_gap', '2026-12-01', 1, 'missing', 'Your agents looked this up and found nothing', '3 tasks asked', 'gap:x', 'open')");
    for (const owner of ['five_mine', 'five_gap']) files.save(owner, 'voice.webm', 'audio/webm', Buffer.from('1a45dfa3', 'hex'));
    bank.retire(bank.settle({ project: 'only-me', kind: 'rule', subject: 'Tea', statement: 'No tea for the plovers after four.' }).id, 'Not needed');
    // What an agent wrote or decided by itself, and what it did at the owner's word.
    const by = (table: string, id: string, set: Record<string, unknown>) => db.run(`UPDATE ${table} SET ${Object.keys(set).map((k) => `${k} = ?`).join()} WHERE id = ?`, ...(Object.values(set) as string[]), id), A = 'agent:Coder', O = 'owner:Coder';
    db.run("INSERT INTO wishes(id, text, approved, status, created_at, via) VALUES('wish_open', 'Write about the walnut vineyard.', 1, 'waiting', ?, ?), ('wish_done', 'List the walnut fairs.', 1, 'done', ?, ?), ('wish_word', 'Compare two walnut presses.', 1, 'waiting', ?, ?)", now, A, now, A, now, O);
    by('ideas', 'idea_demo1', { state: 'no', said: 'too big', decided_at: now, via: A });
    by('ideas', 'idea_demo2', { state: 'no', said: null, decided_at: now, via: O });
    by('ideas', 'idea_demo8', { worth: 1, via: A });
    by('ideas', 'idea_demo9', { worth: 0, via: O });
    by('ideas', 'idea_demo4', { state: 'queued', queued_at: now, queued_by: A, via: A });
    by('ideas', 'idea_demo5', { via: A });
    db.run("INSERT INTO moves(id, item, words, was, put, at, via) VALUES('move_a', 'find:a', 'A walnut post', 'none', 'test', 1, ?), ('move_o', 'find:o', 'Another post', 'none', 'save', 2, ?)", A, O);
    const kept = bank.addEvidence({ project: N, source: 'note', author: 'The Loop', role: 'agent', text: 'Walnuts sell best in March.' })!, fact = bank.suggest({ project: N, kind: 'lesson', subject: 'Walnuts', statement: 'Walnuts sell best in March.', level: 'agent', by: 'The Loop', evidenceId: kept.id });
    db.run("INSERT INTO finds(id, source, text, by, state, fact, at, dedupe, via) VALUES('find_a', 'web', 'Walnuts sell best in March.', 'Coder', 'used', ?, 1, 'da', ?), ('find_o', 'web', 'Walnuts float.', 'Coder', 'used', ?, 1, 'do', ?)", fact.id, A, fact.id, O);
    db.run('INSERT INTO looks(id, goal, at, findings) VALUES(?, ?, ?, ?)', 'look_a', 'Walnuts', 5, JSON.stringify([{ says: 'One “saved” by an agent', source: 'web', n: 1.5, fact: fact.id, on: 7, via: A, v: 2 }, { says: 'One it skipped', said: 'skip', on: 7, via: A }, { says: 'One the owner saved', fact: fact.id, on: 7, via: O }, { says: 'One of nobody' }]));
    const q = db.get("SELECT id FROM questions WHERE state = 'open' LIMIT 1")!.id as string;
    by('questions', q, { state: 'sending', answer: '{"a":"The walnut one"}', send_at: now });
    db.run('INSERT INTO settings(key, value) VALUES(?, ?)', `mark:by:${q}`, '"Coder"');
    db.run("INSERT INTO agent_acts(id, at, conn, who, action, line, state, until) VALUES('act_ask', ?, 'cn_1', 'Coder', 'bank/settle', 'Settle a rule', 'asks', ?)", now, now + 1e8);
    db.raw.exec(`VACUUM INTO '${path.join(dir, 'square.db').replace(/'/g, "''")}'`);
  } finally {
    await d.stop();
  }
  return path.join(dir, 'square.db');
})());

test('every step after the first release says how it is undone', () => {
  for (const [id, , back] of migrations) if (!FIRST.includes(id)) assert.ok(back?.run, `${id} has no way back. Without one nobody who runs it can return to the version before.`);
});

test('to each older version and forward again: the form is the one that version made, and nothing it has a place for is gone', async (t) => {
  const from = await company(), dir = folder(t);
  for (const [name, [known]] of Object.entries(OLDER)) {
    const theirs = new Set<string>(known), fresh = path.join(dir, `${name}-new.db`), one = path.join(dir, `${name}.db`), two = path.join(dir, `${name}-2.db`);
    new Db(fresh, migrations.filter(([id]) => theirs.has(id))).close();
    fs.copyFileSync(from, one);
    stepBack(one, migrations, theirs);
    assert.deepEqual(form(one).filter((x) => !x.startsWith('table decided ')), form(fresh), `${name}: the same tables, columns, indexes and triggers`);
    assert.deepEqual(read(one, (raw) => [raw.prepare('SELECT id FROM migrations ORDER BY id').all().map((r) => r.id), Object.values(raw.prepare('PRAGMA integrity_check').get()!)[0], raw.prepare('PRAGMA foreign_key_check').all().length]), [[...known].sort(), 'ok', 0]);
    const was = all(from), is = all(one), but = new Set(['bank_passages', 'files', 'settings', 'bank_receipts', 'decided']), goes = /"only-me"|"five_gap"|"wish_open"|"move_a"/;
    for (const [table, rows] of Object.entries(is)) if (!but.has(table)) assert.equal(rows.length, was[table]!.filter((r) => !goes.test(r) && !(table === 'wishes' && /"waiting"/.test(r) && /"agent:/.test(r))).length, `${name}: ${table}`);
    assert.ok(!is.files!.some((r) => /"five_/.test(r)), `${name}: and the recordings`);
    // These versions would read it to every agent, so nothing of it is left: not in a table, not in an index, not in the file.
    assert.ok(!/only-me|plovers|raspberry/.test(JSON.stringify(is)), `${name}: what is only for the owner is gone`);
    // Nothing that an agent decided reads like the owner's, and it is said who it was where there is room for it.
    const row = (table: string, id: string) => JSON.parse(is[table]!.find((r) => r.startsWith(`{"id":"${id}"`))!);
    const idea = (n: number) => { const i = row('ideas', `idea_demo${n}`); return [i.state, i.said, i.worth, i.queued_by]; };
    assert.deepEqual([idea(1), idea(2), idea(8)[2], idea(9)[2], idea(4)], [['later', 'Coder, an agent, said no: too big', null, null], ['no', null, null, null], null, 0, ['found', null, null, null]]);
    assert.deepEqual([row('finds', 'find_a').fact, !!row('finds', 'find_o').fact], [null, true]);
    assert.deepEqual(JSON.parse(row('looks', 'look_a').findings).map((f: any) => [!!f.fact, f.said ?? null]), [[false, null], [false, null], [true, null], [false, null]]);
    assert.ok(!is.questions!.some((r) => r.includes('The walnut one')));
    assert.ok(!/walnut|too big|saved/i.test(JSON.stringify(is.decided)), 'who decided is kept as ids and names, never as words: that version could not forget them there');
    assert.equal(read(one, (raw) => raw.prepare("SELECT count(*) AS n FROM bank_fts WHERE bank_fts MATCH 'plovers'").get()!.n), 0);
    assert.ok(!fs.readFileSync(one).includes('plovers'), `${name}: also not on the disk`);
    assert.equal(is.bank_receipts!.length, was.bank_receipts!.filter((r) => !r.includes('"t9"')).length);
    assert.deepEqual(is.files!.filter((r) => /"(pic_|it_1)/.test(r)).length, name === 'alpha.3' ? 0 : name === 'alpha.4' ? 1 : 2, `${name}: pictures go with what they belong to`);
    // Forward and back once more ends at the very same data, line by line.
    fs.copyFileSync(one, two);
    up(two);
    assert.deepEqual(read(two, (raw) => raw.prepare('SELECT count(*) AS n FROM migrations').get()!.n), migrations.length);
    // Whoever decided is back, and so is what they decided.
    const back = all(two);
    assert.ok(!('decided' in back));
    const plain = (l: string[]) => l.map((r) => { const { findings, ...x } = JSON.parse(r); return findings ? { ...x, findings: JSON.parse(findings) } : x; });
    for (const t of ['finds', 'looks']) assert.deepEqual(plain(back[t]!), plain(was[t]!), `${name}: ${t}`);
    const same = (r: string) => !/"(?:idea_demo4|move_a|wish_open)"/.test(r) && !(/"waiting"/.test(r) && /"agent:/.test(r));
    for (const t of ['ideas', 'moves', 'wishes']) assert.deepEqual(back[t]!.filter(same), was[t]!.filter(same), `${name}: ${t}`);
    stepBack(two, migrations, theirs);
    assert.deepEqual(all(two), is, `${name}: forward and back changes nothing`);
  }
});

test('the owner reads what goes and what stays, counted in their own data, and a list that says something else has another name', async (t) => {
  const file = path.join(folder(t), 'square.db');
  fs.copyFileSync(await company(), file);
  const w = (known: readonly string[]) => read(file, (raw) => wayBack(raw, migrations, new Set(known), '0.2.0-alpha.7', '0.2.0-alpha.3'));
  const three = w(OLDER['alpha.3'][0]), six = w(OLDER['alpha.6'][0]);
  assert.equal(three.can, true);
  for (const x of [/^The reason beside one decision/, /^One question that your agents asked/, /model test/, /^One post with feedback/, /^The connection to your website/, /^One page for your website/, /^The e-mail address of one person/, /^4 things that you marked “Only me”/, /^One question of your Five minutes about something that is only for you, with what you said to it/, /^One open question of your Five minutes about something your agents looked up/, /^\d wishes that agents wrote/, /^The place of one idea in the queue/, /^5 decisions that agents made by themselves/, /^That an agent put one thing somewhere else/, /^One answer that an agent gave/, /^2 things that agents want to do/]) assert.ok(three.goes.some((g) => x.test(g)), `${x} in ${three.goes.join(' | ')}`);
  assert.ok(!six.goes.some((g) => /website|model test|post with feedback/.test(g)), 'alpha.6 knows the website, model tests and feedback');
  assert.ok(six.goes.some((x) => /^The list of what your agents did here/.test(x)));
  assert.match(three.stays, /^Everything else stays as it is now: .* things you settled, .* and your settings\.$/);
  assert.notEqual(three.seen, six.seen);
  const raw = new DatabaseSync(file), seen = () => w(OLDER['alpha.3'][0]).seen;
  // What stays is counted without what goes.
  const n = (sql: string) => Number(raw.prepare(sql).get()!.n), mine = "project != 'only-me'";
  assert.match(three.stays, new RegExp(`: ${n(`SELECT count(*) AS n FROM bank_facts WHERE status = 'current' AND level = 'settled' AND ${mine}`)} things you settled, ${n(`SELECT count(*) AS n FROM bank_evidence WHERE ${mine}`)} notes`));
  raw.exec("INSERT INTO bank_gaps SELECT 'g2', project, 'another', 'another', 1, '[]', 1, 1, 0 FROM bank_gaps LIMIT 1; INSERT INTO agent_acts(id, at, conn, who, action, line, state, until) VALUES('act_2', 1, 'c', 'Coder', 'loop/look', 'x', 'done', 1), ('act_3', 1, 'c', 'Coder', 'updates/back', 'x', 'asks', 1)");
  assert.equal(seen(), three.seen, 'a list that agents write to all day is the same list with one more line, and so it is while an agent asks for this very thing');
  // As many as before, and not the same ones: that is another list. So is one more, and another kind.
  for (const [sql, back] of [["UPDATE packs SET id = 'pack_2'", ''], ["UPDATE agent_acts SET id = 'act_9' WHERE id = 'act_ask'", "UPDATE agent_acts SET id = 'act_ask' WHERE id = 'act_9'"], ["UPDATE bank_facts SET because = NULL; UPDATE bank_facts SET because = 'x' WHERE id = (SELECT id FROM bank_facts WHERE project != 'only-me' AND statement NOT LIKE '%crane%' LIMIT 1)", ''], ["DELETE FROM packs", '']] as const) {
    const was = seen();
    raw.exec(sql);
    assert.notEqual(seen(), was, sql);
    if (back) raw.exec(back);
  }
  // Not in the data, and still something that stops: the connector of those versions does not start by the name T3 Code knows.
  raw.exec("INSERT INTO connections(id, name, kind, token_hash, projects, created) VALUES('cn_x', 'T3 Code on Example', 'agent', 'x', 'all', 1)");
  raw.close();
  assert.ok(w(OLDER['alpha.6'][0]).goes.some((x) => /^TensorBank for the agents in T3 Code/.test(x)));
  const none = w(migrations.map((m) => m[0]));
  assert.deepEqual([none.can, none.goes.length], [true, 0]);
  // A step nobody here knows, or one that cannot be undone: said, and nothing is touched.
  const strange = new DatabaseSync(file);
  strange.exec("INSERT INTO migrations VALUES('square-999', 1)");
  strange.close();
  assert.match(w(FIRST).why!, /does not know \(square-999\)/);
  const before = all(file);
  assert.throws(() => stepBack(file, migrations, new Set(FIRST)), /square-999/);
  assert.deepEqual(all(file), before);
});

test('all steps are undone or none', async (t) => {
  const file = path.join(folder(t), 'square.db');
  fs.copyFileSync(await company(), file);
  const before = all(file), broken = migrations.map((m) => (m[0] === 'bank-4' ? [m[0], m[1], { run: () => { throw new Error('the disk is full'); } }] as const : m));
  assert.throws(() => stepBack(file, broken, new Set(FIRST)), /disk is full/);
  assert.deepEqual(all(file), before);
  // Pictures of what went are named, so that they can go too.
  assert.equal(stepBack(file, migrations, new Set(FIRST)).length, before.files!.length - all(file).files!.length);
});

test('a change is tried on a copy first, and what goes wrong there is said in plain words, with nothing left behind', async (t) => {
  const dataDir = folder(t), file = path.join(dataDir, 'square.db'), theirs = new Set<string>(FIRST);
  fs.copyFileSync(await company(), file);
  const full = all(file), nothing = () => assert.deepEqual(fs.readdirSync(dataDir).filter((n) => TRIAL.test(n)), []);
  const seen: string[] = [], reads = async (dir: string) => { seen.push(read(path.join(dir, 'square.db'), (raw) => raw.prepare('SELECT count(*) AS n FROM migrations').get()!.n) + ''); return true; };
  assert.equal((await rehearse({ dataDir, ours: migrations, theirs, back: true, reads })).tried, true);
  assert.deepEqual([seen, all(file)], [[String(FIRST.length)], full], 'the older version was asked about the copy, and the data itself is as it was');
  assert.equal((await rehearse({ dataDir, ours: migrations, theirs, reads })).tried, false, 'nothing new to do');
  stepBack(file, migrations, theirs);
  assert.equal((await rehearse({ dataDir, ours: migrations, theirs, reads })).tried, true, 'and also where it is remembered who decided');
  nothing();
  const five = migrations.find((m) => m[0] === 'square-005')!, FIVE = five[1], BACK5 = five[2]!.run as string;
  const with4 = (sql: string, run = '') => migrations.map((m) => (m[0] === 'square-005' ? [m[0], sql, { run }] as const : m));
  for (const [ours, why] of [[with4('CREATE TABLE tasks(x)'), /did not work: .*already exists/], [with4('DELETE FROM bank_facts'), /did not hold as much as before \(bank_facts\)/], [with4(FIVE, `${BACK5}; DELETE FROM ideas`), /way back lost or changed something \(ideas\)/],
    // Undone wrongly, and nothing missing at first sight. The older version's own answer goes by the names of the steps, so it says yes to all of these.
    [with4(FIVE, `${BACK5}; DROP TABLE wishes`), /form that the older version knows \(wishes\)/], [with4(FIVE, `${BACK5}; UPDATE bank_facts SET statement = ''`), /lost or changed something \(bank_facts\)/], [with4(FIVE, 'SELECT 1'), /form that the older version knows \(.*tasks.*\)/],
    [with4(`${FIVE}; UPDATE pieces SET title = 'x'`, BACK5), /lost or changed something \(pieces\)/]] as const) await assert.rejects(rehearse({ dataDir, ours, theirs, reads }), why);
  await assert.rejects(rehearse({ dataDir, ours: migrations, theirs, reads: async () => false }), /older version could not read it/);
  // A way back that leaves something behind which only the owner may see, or lets an agent pass for the owner. It has the right form, and the older version reads it without a word.
  const full2 = path.join(folder(t), 'square.db');
  fs.copyFileSync(await company(), full2);
  const odd = (step: string, f: (run: string, db: DatabaseSync) => void) => migrations.map((m) => (m[0] === step ? [m[0], m[1], { ...m[2]!, run: (db: DatabaseSync) => { const own = m[2]!.run; f(typeof own === 'string' ? own : '', db); } }] as const : m)), six = migrations.find((m) => m[0] === 'square-006')![2]!.run as (db: DatabaseSync) => void;
  const private_ = "DELETE FROM files WHERE owner IN (SELECT id FROM five WHERE project = 'only-me'", loose = { ...five[2]!, changes: { ...five[2]!.changes, five: {}, files: {} } };
  assert.ok(five[2]!.run.toString().includes("project = 'only-me' OR"), private_);
  const try2 = (ours: any) => rehearse({ dataDir: path.dirname(full2), ours, theirs, back: true, reads });
  await assert.rejects(try2(migrations.map((m) => (m[0] === 'square-005' ? [m[0], m[1], { ...loose, run: (five[2]!.run as string).replaceAll("project = 'only-me' OR ", '') }] : m))), /only for you would still stand there \(five\)/);
  // The same under another project's name: known by its words, and by the thing it is about.
  await assert.rejects(try2(odd('square-005', (run, db) => { db.exec("INSERT INTO aims(id, kind, title, created_at) VALUES('aim_x', 'x', 'Then: order a violet sprinkler for the plovers', 1)"); db.exec(run); })), /only for you would still stand there \(aims\)/);
  await assert.rejects(try2(odd('square-005', (run, db) => { db.exec("INSERT INTO aims(id, kind, title, created_at) SELECT 'aim_x', 'x', id, 1 FROM bank_facts WHERE project = 'only-me' LIMIT 1"); db.exec(run); })), /only for you would still stand there \(aims\)/);
  await assert.rejects(try2(odd('square-006', (_, db) => db.exec('DROP TABLE agent_acts; ALTER TABLE ideas DROP COLUMN via; ALTER TABLE moves DROP COLUMN via; ALTER TABLE finds DROP COLUMN via; ALTER TABLE wishes DROP COLUMN via'))), /an agent wrote or decided would pass for yours|lost or changed something/);
  await assert.rejects(try2(odd('square-006', (_, db) => { db.exec("INSERT INTO wishes SELECT 'wish_new', text, 1, 'waiting', NULL, 1, NULL, via FROM wishes WHERE id = 'wish_done'"); six(db); db.exec("INSERT INTO wishes SELECT 'wish_open', 'x', 1, 'waiting', NULL, 1, NULL; INSERT INTO decided(what, id, via, mark) VALUES('wishes', 'wish_open', 'agent:Coder', '')"); })), /would pass for yours \(wishes\)/);
  assert.equal((await try2(migrations)).tried, true);
  // A version that knows all that keeps it: from the next one to this one, and to the next one again.
  const next = [...migrations, ['square-later', 'CREATE TABLE later(x TEXT) STRICT', { run: 'DROP TABLE later' }] as const], known = new Set(migrations.map((m) => m[0]));
  assert.equal((await rehearse({ dataDir: path.dirname(full2), ours: next, theirs: known, reads })).tried, true);
  new Db(full2, next).close();
  assert.equal((await rehearse({ dataDir: path.dirname(full2), ours: next, theirs: known, back: true, reads })).tried, true);
  assert.deepEqual(read(full2, (raw) => wayBack(raw, next, known, '2', '1')).goes, [], 'and nothing of it is named as going');
  // Something of the owner's own in the file is no fault, and neither is a project that happens to have such a name.
  const own = new DatabaseSync(file);
  own.exec("CREATE INDEX my_own ON pieces(title); INSERT INTO bank_projects(key, name, created) VALUES('only-me', 'Mine', 1)");
  own.close();
  assert.equal((await rehearse({ dataDir, ours: migrations, theirs, reads })).tried, true);
  await assert.rejects(rehearse({ dataDir, ours: migrations, theirs, reads, room: () => 1000 }), (e) => e instanceof NoRoom && /needs \d+ MB, and 0 MB are free/.test(e.message));
  nothing();
  // One whose process died is taken away at the next start. One that is under way stays.
  fs.mkdirSync(path.join(dataDir, '.trial-999999-abcDEF'));
  fs.mkdirSync(path.join(dataDir, `.trial-${process.pid}-abcDEF`));
  clearAbandoned(dataDir);
  assert.deepEqual(fs.readdirSync(dataDir).filter((n) => TRIAL.test(n)), [`.trial-${process.pid}-abcDEF`]);
});

/** Only where this folder came with its history: a package has none, and then there is nothing to run. */
const has = (commit: string) => { try { execFileSync('git', ['-C', root, 'cat-file', '-e', `${commit}^{commit}`], { stdio: 'ignore' }); return true; } catch { return false; } };
for (const [name, [known, commit]] of Object.entries(OLDER)) if (commit && has(commit)) test(`the real code of ${name} finds, shows, writes and forgets the same as if it had never been left`, async (t) => {
  const dir = folder(t), old = path.join(dir, 'old'), a = path.join(dir, 'a'), b = path.join(dir, 'b');
  const tar = execFileSync('git', ['-C', root, 'archive', commit], { maxBuffer: 200e6, stdio: ['ignore', 'pipe', 'ignore'] });
  fs.mkdirSync(old);
  execFileSync('tar', ['-xf', '-', '-C', process.platform === 'win32' ? '.' : old], { input: tar, ...(process.platform === 'win32' ? { cwd: old } : {}) });
  const run = (cmd: string, data: string) => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'test', 'older.mjs'), old, cmd, data], { encoding: 'utf8', maxBuffer: 50e6, timeout: 120_000 });
  run('make', a);
  fs.cpSync(a, b, { recursive: true });
  const file = path.join(b, 'square.db'), before = all(file);
  up(file);
  stepBack(file, migrations, new Set(known));
  const now = all(file), odd = (r: Record<string, string[]>) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'bank_passages' && k !== 'tasks'));
  assert.deepEqual(odd(now), odd(before), 'line by line');
  const words = (r: Record<string, string[]>) => r.bank_passages!.map((x) => { const { id: _, ...p } = JSON.parse(x); return JSON.stringify(p); }).sort();
  assert.deepEqual(words(now), words(before), 'and every passage cut where that version cut it');
  const [one, two] = [run('use', a), run('use', b)].map((x) => JSON.parse(x));
  assert.deepEqual(two, one);
  assert.equal(two.sound, 'ok');
  assert.ok(two.wrote === 1 && two.left === 0 && Object.values(two.screens).every((s) => s === 200), JSON.stringify(two));
  assert.ok(two.finds['harbour crane tons'].length > 3 && two.finds['walrus marmalade'].length === 0, 'what was forgotten does not come back');

  // What was written down about going back, read by the code of that version: the newer one is offered again, with the reason, and no night installs it.
  const theirs = await import(pathToFileURL(path.join(old, 'src', 'updates.ts')).href), home = path.join(dir, 'home'), shelf = new Shelf(home), started: string[] = [], { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const signed = JSON.stringify({ app: 'tensorsquare', version: '0.9.0', at: Date.now(), file: 'tensorsquare-0.9.0.tar.gz', url: 'https://example.com/0.9.0.tar.gz', sha256: 'a'.repeat(64), bytes: 10, notes: ['A new thing.'] });
  shelf.write(NOTICE, JSON.stringify({ signed, signature: sign(null, Buffer.from(PURPOSE + signed), privateKey).toString('base64') }));
  shelf.write('looked.json', JSON.stringify({ at: Date.now(), trouble: null, top: '0.9.0', sure: true }));
  const them = () => { const u = new theirs.Updates(`0.2.0-${name}`, home, { how: () => 'night', changed: () => undefined, keys: [publicKey.export({ type: 'spki', format: 'der' }).toString('base64')], start: async () => void started.push('go') }); u.running(); return u; };
  // The older one is up, and the one that did it was killed before it could write how it ended.
  shelf.leave('0.9.0', WENT);
  shelf.note({ step: 'installing', from: '0.9.0', to: `0.2.0-${name}`, at: Date.now(), back: true });
  assert.equal(await them().tick(Date.now(), () => true), null);
  assert.deepEqual([them().view().last.ok, them().view().ready.why], [true, WENT]);
  // And as it ends when nothing gets in between.
  shelf.note({ step: 'failed', from: `0.2.0-${name}`, to: '0.9.0', at: Date.now(), why: WENT, back: true });
  assert.equal(await them().tick(Date.now(), () => true), null);
  assert.deepEqual([them().view().ready.version, them().view().ready.failed, them().view().ready.why, them().view().doing, started], ['0.9.0', true, WENT, null, []]);
  await them().begin('0.9.0');
  assert.deepEqual(started, ['go'], 'a press installs it');

  // What was only for the owner, and what an agent wrote or decided, as that version shows it, hands it to its helpers and tells it to other agents.
  const c = path.join(dir, 'c'), there = path.join(c, 'square.db');
  fs.mkdirSync(c);
  fs.copyFileSync(await company(), there);
  stepBack(there, migrations, new Set(known));
  const { build } = await import(pathToFileURL(path.join(old, 'src', 'main.ts')).href), older = build(c, { emit() {} }), prompts: string[] = [];
  try {
    assert.ok(!JSON.stringify([older.five.day(), older.db.all('SELECT * FROM five'), older.db.all('SELECT owner FROM files')]).match(/plovers|five_mine|five_gap/));
    const fate = (n: number) => older.loop.fate(older.db.get('SELECT * FROM ideas WHERE id = ?', `idea_demo${n}`)) as string;
    assert.deepEqual([fate(1), fate(2), fate(4)], ['not now', 'the owner said no', 'already waiting']);
    const settled = () => older.db.all("SELECT id FROM bank_facts WHERE status = 'current' AND level = 'settled'").length, had = settled();
    for (const n of [1, 8]) older.loop.record(`idea_demo${n}`);
    older.loop.tidy();
    assert.equal(settled(), had, 'an agent said that it helped, and nobody settles that as the owner’s answer');
    older.settings.set({ leftovers: true });
    older.leftovers.type({ plan: 'Codex', used: 15, hoursLeft: 4 });
    older.hub.helper = async (o: { prompt: string }) => void prompts.push(o.prompt.split('\n').at(-1)!);
    for (let i = 0; i < 9; i++) { await older.leftovers.tick(); older.db.run("UPDATE wishes SET status = 'done' WHERE status = 'running'"); }
    assert.ok(prompts.includes('Compare two walnut presses.') && !prompts.includes('Write about the walnut vineyard.'), prompts.join(' | '));
    // There the owner says themselves whether one of them helped. That is their word from then on.
    older.loop.end('idea_demo8', false);
  } finally {
    older.db.close();
  }
  up(there);
  const line = (n: number) => read(there, (raw) => ({ ...raw.prepare('SELECT state, said, worth, via FROM ideas WHERE id = ?').get(`idea_demo${n}`) }));
  assert.deepEqual([line(1), line(8), line(9)], [{ state: 'no', said: 'too big', worth: null, via: 'agent:Coder' }, { state: 'done', said: null, worth: 0, via: null }, { state: 'done', said: null, worth: 0, via: 'owner:Coder' }]);
});

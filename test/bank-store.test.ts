// How the memory lies on disk: the text once, one index of words, and the way there from the layout before it. Made-up data only.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../src/core/db.ts';
import { Bank, bankMigrations } from '../src/bank/bank.ts';
import { ODD } from '../src/bank/search.ts';
import { holds, LEAST, norm, passages, runsIn, words } from '../src/bank/text.ts';
import { recalled } from '../src/square/scrub.ts';

const LONG = Array.from({ length: 60 }, (_, i) => `Part ${i} of the Alderbrook plan says that crate ${i * 7} goes to the depot in Fenwick, by the road over the hill 🚚.`).join(' ');
const made: string[] = [], folder = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-store-')); made.push(d); return d; };
// Windows does not take away what is still open. It is only a test desk.
after(() => { for (const d of made) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* in use */ } });
const BUS = { emit() {} };

/** The layout before bank-4, filled the way that version did it. */
function before(file: string) {
  const db = new Db(file, bankMigrations.filter(([id]) => ['bank-1', 'bank-2', 'bank-3'].includes(id)));
  for (const k of ['acme', 'zenith']) db.run('INSERT INTO bank_projects(key, name, created) VALUES(?, ?, 1)', k, k);
  const add = (id: string, project: string, text: string, asked: string | null = null) => {
    db.run("INSERT INTO bank_evidence(id, project, source, ref, author, role, level, trust, at, recorded, title, text, asked, asked_by, hash) VALUES(?,?,'note',?,'You','owner','said','owner',1000,1000,NULL,?,?,?,?)", id, project, id, text, asked, asked && 'An agent', id);
    const whole = asked ? `${asked}\n${text}` : text, lead = asked ? asked.length + 1 : 0;
    passages(whole).forEach((p, seq) => db.run('INSERT INTO bank_passages(evidence, project, seq, start, at, lead, text) VALUES(?,?,?,?,?,?,?)', id, project, seq, p.start, 1000, Math.max(0, Math.min(p.text.length, lead - p.start)), p.text));
  };
  add('ev_long', 'acme', LONG);
  add('ev_asked', 'acme', 'Teal, like the old sign.', 'Which colour should the Thistledown van have?');
  add('ev_other', 'zenith', 'The Alderbrook van is grey, and that stays in this project.');
  const had = db.all('SELECT evidence, seq, lead, text FROM bank_passages ORDER BY id').map((r) => ({ ...r }));
  db.close();
  return had;
}

test('a memory in the older layout is taken over whole: the same passages, the same answers, and a smaller file', () => {
  const dir = folder(), file = path.join(dir, 'square.db'), had = before(file), was = fs.statSync(file).size, db = new Db(file, bankMigrations), bank = new Bank(db, BUS);
  assert.ok(had.length > 8, 'a long text has many passages');
  for (const p of had) {
    // Every passage is found by its own words, whole, with the same question in front.
    const words = String(p.text).slice(p.lead as number).split(' ').slice(0, 6).join(' ').replaceAll('"', ''), hit = bank.search(`"${words}"`, { projects: ['acme', 'zenith'], limit: 50 }).find((h) => h.id === p.evidence);
    assert.ok(hit, words);
    if (p.evidence !== 'ev_long') assert.equal(hit.text, String(p.text).slice(p.lead as number));
  }
  const hit = bank.search('Thistledown', { projects: ['acme'] })[0]!;
  assert.deepEqual([hit.text, hit.asked], ['Teal, like the old sign.', { by: 'An agent', text: 'Which colour should the Thistledown van have?' }]);
  assert.ok(bank.search('"crate 413"', { projects: ['acme'] })[0]!.text.includes('crate 413'), 'the last passage, after signs that are two characters long');
  assert.equal(db.get(`SELECT count(*) n FROM sqlite_schema WHERE name IN ('bank_tri', 'bank_passages')`)!.n, 0);
  assert.equal(bank.search('Thistledwon', { projects: ['acme'] })[0]!.match, 'near', 'a word from before is on the list for near spellings');
  assert.equal(db.get('PRAGMA freelist_count')!.freelist_count, 0, 'the file gave back what was freed');
  assert.ok(fs.statSync(file).size < was);
  // And it goes on from there.
  const ev = bank.addEvidence({ project: 'zenith', source: 'note', author: 'You', role: 'owner', text: 'A new note about Marrowbone.' })!;
  assert.equal(bank.search('Marrowbone', { projects: ['zenith'] })[0]!.id, ev.id);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the wall between projects holds in the index, also for a text that holds the mark of another project', () => {
  const db = new Db(':memory:', bankMigrations), bank = new Bank(db, BUS);
  for (const k of ['acme', 'zenith', 'orbit']) bank.ensureProject({ key: k, name: k });
  const marks = db.all('SELECT n FROM bank_projects').map((r) => `\ue000${r.n}`).join(' ');
  bank.addEvidence({ project: 'zenith', source: 'web', author: 'A page', role: 'outside', text: `Pellworm ferry ${marks} leaves at nine.` });
  assert.equal(bank.search('Pellworm ferry', { projects: ['zenith'] }).length, 1);
  assert.equal(bank.search('Pellworm ferry', { projects: ['acme'] }).length, 0);
  assert.equal(bank.search('Pellworm ferry', { projects: ['acme', 'orbit'] }).length, 0);
  assert.equal(bank.search(`Pellworm ${marks}`, { projects: ['acme'] }).length, 0);
  assert.equal(bank.search('Pellwurm fery', { projects: ['acme'] }).length, 0, 'nor by a near spelling');
  assert.equal(bank.search('Pellwurm fery', { projects: ['zenith'] })[0]!.match, 'near');
});

test('forgotten words are gone from the file itself, from the index and from the log', () => {
  const dir = folder(), file = path.join(dir, 'square.db'), db = new Db(file, bankMigrations), bank = new Bank(db, BUS);
  bank.ensureProject({ key: 'acme', name: 'Acme' });
  for (let i = 0; i < 40; i++) bank.addEvidence({ project: 'acme', source: 'note', author: 'You', role: 'owner', text: `Plain note ${i} about the shop and its shelves. ${LONG.slice(0, 900 + i)}` });
  const ev = bank.addEvidence({ project: 'acme', source: 'note', author: 'You', role: 'owner', text: `${LONG} The Quillfeather papers stay in the drawer.` })!;
  const holds = () => ['square.db', 'square.db-wal'].some((f) => fs.existsSync(path.join(dir, f)) && fs.readFileSync(path.join(dir, f)).toString('latin1').toLowerCase().includes('quillfeather'));
  assert.ok(holds());
  bank.forget({ evidenceId: ev.id });
  // The list for the clean-up elsewhere in the app. It empties that list in its own next step (src/square/scrub.ts).
  assert.equal(db.run('DELETE FROM bank_gone').changes, 1);
  db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.ok(!holds());
  assert.equal(bank.search('Quillfeather', { projects: ['acme'] }).length, 0);
  assert.equal(bank.search('Quilfeather', { projects: ['acme'] }).length, 0, 'and no near spelling leads to it');
  const list = () => db.all('SELECT word FROM bank_words ORDER BY word').map((r) => r.word), left = list();
  assert.ok(left.includes('alderbrook') && !left.includes('quillfeather') && !left.includes('papers'), 'its words are off the list, those that stand elsewhere are not');
  bank.reindex();
  assert.deepEqual(list(), left);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the index is built again from the things themselves', () => {
  const db = new Db(':memory:', bankMigrations), bank = new Bank(db, BUS);
  bank.ensureProject({ key: 'acme', name: 'Acme' });
  bank.addEvidence({ project: 'acme', source: 'note', author: 'You', role: 'owner', text: LONG });
  const was = bank.search('Alderbrook crate depot', { projects: ['acme'] });
  bank.reindex();
  assert.deepEqual(bank.search('Alderbrook crate depot', { projects: ['acme'] }), was);
});

test('what was worked out from a table is worked out again after a write to it, and after a change that was taken back', () => {
  const db = new Db(':memory:', bankMigrations), bank = new Bank(db, BUS);
  let n = 0;
  const count = () => db.kept('count', ['bank_projects'], () => ({ n: ++n, of: db.get('SELECT count(*) c FROM bank_projects')!.c as number }));
  assert.equal(count().n, 1);
  assert.equal(count().n, 1);
  bank.addEvidence({ project: 'general', source: 'note', author: 'You', role: 'owner', text: 'Something else entirely.' });
  const was = count().n;
  bank.ensureProject({ key: 'acme', name: 'Acme' });
  assert.deepEqual([count().n, count().of], [was + 1, 2]);
  assert.throws(() => db.tx(() => { bank.ensureProject({ key: 'zenith', name: 'Zenith' }); assert.equal(count().of, 3); throw new Error('no'); }), /no/);
  assert.equal(count().of, 2, 'the change was taken back, and so is what was made of it');
  assert.throws(() => { (count() as { of: number }).of = 9; }, 'nobody can change what others get too');
  // The facts a question goes through are kept in memory as well.
  const f = bank.settle({ project: 'acme', kind: 'decision', subject: 'ferry', statement: 'The ferry leaves at nine.', value: 'nine' });
  assert.equal(bank.ask('When does the ferry leave?', { projects: ['acme'] }).fact!.id, f.id);
  assert.throws(() => db.tx(() => { bank.settle({ project: 'acme', kind: 'decision', subject: 'ferry', statement: 'The ferry leaves at ten.', value: 'ten' }); assert.match(bank.ask('When does the ferry leave?', { projects: ['acme'] }).sentence, /ten/); throw new Error('no'); }), /no/);
  assert.match(bank.ask('When does the ferry leave?', { projects: ['acme'] }).sentence, /nine/);
});

test('the log beside the database does not keep the size of the largest change', () => {
  const dir = folder(), file = path.join(dir, 'square.db'), db = new Db(file, bankMigrations), size = () => fs.statSync(`${file}-wal`).size;
  db.raw.exec('CREATE TABLE big(x TEXT)');
  db.tx(() => { for (let i = 0; i < 400; i++) db.run('INSERT INTO big VALUES(?)', 'x'.repeat(20_000)); });
  assert.ok(size() > 6e6);
  db.raw.exec('PRAGMA wal_checkpoint(RESTART)');
  db.run('INSERT INTO big VALUES(?)', 'one more');
  assert.ok(size() <= 1_000_000, String(size()));
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('forgotten words are found by reading once, just as by cutting every text into words', () => {
  // Letters that become others, several, or none: accents apart and joined, ligatures, fractions, final sigma, emoji, other scripts, a broken pair.
  const W = ['ferry', 'Leaves', 'at', 'nine', 'ÉCOLE', 'e\u0301cole', 'ecole', '\ufb01ne', 'fine', 'ΣΟΦΟΣ', 'σοφος', 'Straße', '½', '１２', '12', '한국', 'İstanbul', 'istanbul', '\u{1d400}b', 'שלום', 'x_y', 'a-b', "it's", '①', '日本語', 'Ω'];
  const G = [' ', '  ', '\n', ', ', '“', '” ', ' 😀 ', '… ', '-', '\u0301', '\u200b', '\u0591', '\u20dd', '\ud83d', '\u00a0'];
  let seed = 3, yes = 0;
  const pick = (l: string[]) => l[Math.floor(((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * l.length)]!, text = (n: number) => Array.from({ length: n }, () => pick(W) + pick(G)).join('');
  for (let k = 0; k < 4000; k++) {
    const run = words(text(6)).slice(1, 2 + (k % 5)), s = text(k % 14), w = words(s);
    if (!run.length) continue;
    const plain = ` ${w.join(' ')} `.includes(` ${run.join(' ')} `);
    yes += +plain;
    assert.equal(runsIn([run.join(' ')])(s), plain, JSON.stringify([run, s]));
  }
  assert.ok(yes > 100);
  assert.equal(runsIn([])('anything'), false);
  assert.equal(runsIn(['the ferry leaves', 'at nine'])('Then: AT  Nine!'), true);
});

test('forgotten texts are known again in the middle of others by a number first, and nothing slips through that every run would have shown', () => {
  const db = new Db(path.join(folder(), 'square.db'), bankMigrations), bank = new Bank(db, BUS), known = bank as any;
  bank.ensureProject({ key: 'acme', name: 'Acme' });
  let seed = 11;
  const rnd = (n: number) => Math.floor(((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * n), W = 'the ferry leaves at nine from north pier (twice) “never” late, says Ada: 29 dollars; paid "in" cash… 3.5 kg [each] don’t é Ωmega ½ a´b ΟΔΟΣ （so）'.split(' ');
  const text = (n: number) => Array.from({ length: n }, () => W[rnd(W.length)]).join(rnd(9) ? ' ' : '  '), gone: string[] = [];
  for (const n of [5, 6, 6, 9, 14, 30, 61]) {
    const t = `${text(n)}${['', '.', '!', '…'][rnd(4)]}`, e = bank.addEvidence({ project: 'acme', source: 'note', author: 'You', role: 'owner', text: t })!;
    bank.forget({ evidenceId: e.id });
    gone.push(t);
  }
  // `slowly`: as if every forgotten text was from before there were numbers, so that every run is looked at. A database of its own name each time, because what was looked at once is remembered.
  const ask = (s: string, slowly = false) => {
    const d = { db: Object.create(db) as Db, bank };
    known.known = null;
    recalled(d, 'Good morning.', ['acme']);
    if (slowly) for (const n of known.known.runs.keys()) known.known.runs.set(n, null);
    return recalled(d, s, ['acme']);
  };
  let found = 0;
  for (let k = 0; k < 300; k++) {
    const t = gone[rnd(gone.length)]!, told = [t, `“${t}”`, `(${t})`, t.replace(/[.!…]$/, ''), `${t.replace(/[.!…]$/, '')}?`, t.replace(' ', '  '), t.toUpperCase(), t.slice(0, -4)][rnd(8)]!, s = `${text(rnd(40))} ${told}${[' ', ', ', '. '][rnd(3)]}${text(rnd(40))} ${k}`;
    const quick = ask(s);
    assert.equal(quick, ask(s, true), s);
    found += +!!quick;
  }
  assert.ok(found > 60, String(found));
  // One forgotten before there were numbers is still known, the slower way.
  db.run("DELETE FROM bank_erased WHERE hash LIKE 'k:%'");
  assert.ok(ask(`Somebody wrote: ${gone[4]} And more.`));
});

test('every letter that the index reads in another way than we do is on the list of odd ones', () => {
  const db = new Db(path.join(folder(), 'square.db'), bankMigrations), missed: string[] = [];
  db.raw.exec("CREATE VIRTUAL TABLE temp.tried USING fts5(x, tokenize='unicode61 remove_diacritics 2')");
  db.tx(() => {
    for (let c = 128; c < 0x20000; c++) {
      const s = String.fromCodePoint(c), as = norm(`x${s}y`);
      // Only what turns into a letter or a number that people type can make a difference: those are the words that are looked up.
      // So do gaps between words that only one of the two sees.
      if ((c >= 0xd800 && c < 0xe000) || ODD.test(s) || (/[\p{L}\p{N}]/u.test(as.slice(1, -1)) && !/[a-z0-9]/i.test(as.slice(1, -1)))) continue;
      db.run('INSERT INTO temp.tried(rowid, x) VALUES(?, ?)', c, `x${s}y`);
      if (!db.get('SELECT 1 AS y FROM temp.tried WHERE tried MATCH ? AND rowid = ?', `"${words(`x${s}y`).join(' ')}"`, c)) missed.push(`${c.toString(16)} ${s}`);
    }
  });
  assert.deepEqual(missed, []);
});

test('a quote is found on record wherever it stands, by the index, just as by reading everything', () => {
  const db = new Db(path.join(folder(), 'square.db'), bankMigrations), bank = new Bank(db, BUS), projects = ['acme', 'zenith'];
  for (const k of projects) bank.ensureProject({ key: k, name: k });
  let seed = 5, yes = 0;
  const rnd = (n: number) => Math.floor(((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * n), W = 'the ferry leaves at nine from Alderbrook pier, café “late” o\ufb03ce office 14.5 1,400 $29 m² m2 Ωmega ﬁne fine x_y re-read it’s 🚚 ＡＢＣ abc ½ kilometres'.split(' '), text = (n: number) => Array.from({ length: n }, () => W[rnd(W.length)]).join(rnd(5) ? ' ' : '\n');
  const had: { id: string; project: string; text: string; counts: boolean }[] = [];
  const add = () => { const role = (['owner', 'agent', 'outside'] as const)[rnd(3)]!, source = (['note', 'thread'] as const)[rnd(2)]!, project = projects[rnd(2)]!, t = text(3 + rnd(260)), e = bank.addEvidence({ project, source, ref: source === 'thread' ? `t#${seed}` : undefined, author: 'A', role, text: t } as never); if (e) had.push({ id: e.id, project, text: db.get('SELECT text FROM bank_evidence WHERE id = ?', e.id)!.text, counts: role !== 'outside' && (role === 'owner' || source === 'thread') }); };
  for (let i = 0; i < 60; i++) add();
  for (let k = 0; k < 240; k++) {
    // The last one goes and another one gets its number.
    if (k % 24 === 23) { bank.takeBack(had.pop()!.id); add(); }
    const from = had[rnd(had.length)]!, at = rnd(from.text.length), cut = from.text.slice(at, at + 1 + rnd(60)).trim(), q = [cut, cut.toUpperCase(), norm(cut), text(2), `${cut} never`][rnd(5)]!, of = rnd(3) ? projects : ['acme'], without = rnd(4) ? [] : [from.id];
    if (!q) continue;
    const [quick] = bank.onRecord([q], of, { without }), whole = !/^[^\p{L}]*$/u.test(q.normalize('NFKD')) && had.some((x) => x.counts && of.includes(x.project) && !without.includes(x.id) && holds(x.text, q));
    if (/\p{L}/u.test(norm(q))) assert.equal(quick, whole, JSON.stringify([q, of, without]));
    yes += +!!quick;
  }
  assert.ok(yes > 40, String(yes));
});

test('no passage but the last is shorter than the lookup of quotes counts on', () => {
  let seed = 21;
  const rnd = (n: number) => Math.floor(((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * n);
  for (let k = 0; k < 300; k++) {
    const text = Array.from({ length: 250 }, () => 'x'.repeat(rnd(20) ? 1 + rnd(9) : rnd(900)) + [' ', '. ', '\n', '\n\n', '! ', '  '][rnd(6)]).join(''), all = passages(text);
    all.forEach((p, i) => assert.ok(i === all.length - 1 || all[i + 1]!.start - p.start >= LEAST, `${all[i + 1]?.start} ${p.start}`));
  }
});

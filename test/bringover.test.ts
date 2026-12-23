// Moving in from an earlier TensorBank. The old database here is made up, in the shape the real one has.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { bring, look, PARTS, takeBack, turns } from '../src/bringover.ts';
import { KEY, shop } from './square-parts.ts';

const DAY = '2026-10-20T09:00:00.000Z';
/** An old TensorBank with one of each kind, and whatever the test adds. */
function old(t: TestContext, more: Record<string, unknown>[] = [], voice: string | null = 'Short. Plain. I say what happened first.') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'old-bank-')), file = path.join(dir, 'tensorbank.db'), db = new DatabaseSync(file);
  t.after(() => (db.close(), fs.rmSync(dir, { recursive: true, force: true })));
  db.exec(`CREATE TABLE records(id TEXT PRIMARY KEY, kind TEXT NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL, project TEXT, source TEXT NOT NULL, body_md TEXT NOT NULL, origin_kind TEXT NOT NULL,
    review_state TEXT NOT NULL DEFAULT 'confirmed', lifecycle_state TEXT NOT NULL DEFAULT 'active', is_fixture INTEGER NOT NULL DEFAULT 0, source_created_at TEXT, observed_at TEXT, created_at TEXT NOT NULL);
    CREATE TABLE commitments(id TEXT PRIMARY KEY, kind TEXT, text TEXT, who TEXT, due_date TEXT, why TEXT, source_record_id TEXT, status TEXT NOT NULL DEFAULT 'open', created_at TEXT);
    CREATE TABLE principals(id TEXT, name TEXT, kind TEXT); INSERT INTO principals VALUES('p1','Marlow','agent'),('p2','Codex','assistant');
    CREATE TABLE project_aliases(alias TEXT, canonical TEXT); INSERT INTO project_aliases VALUES('the shop','Shop');
    CREATE TABLE voice_guides(version INTEGER, status TEXT, guide_md TEXT);`);
  const put = (table: string, o: Record<string, unknown>) => db.prepare(`INSERT INTO ${table}(${Object.keys(o).join(',')}) VALUES(${Object.keys(o).map(() => '?').join(',')})`).run(...(Object.values(o) as string[]));
  const rec = (o: Record<string, unknown>) => put('records', { kind: 'source', type: 'note', title: `Title of ${o.id}`, project: 'Shop', source: 'codex', origin_kind: 'ai', created_at: DAY, ...o });
  if (voice) put('voice_guides', { version: 1, status: 'superseded', guide_md: 'An older way.' }), put('voice_guides', { version: 2, status: 'confirmed', guide_md: `${voice} [vi_01abc]` }), put('voice_guides', { version: 3, status: 'proposed', guide_md: 'Not agreed.' });
  rec({ id: 'r-mine', type: 'note', source: 'manual', origin_kind: 'owner', body_md: 'The parcel desk closes at 16:20 on Fridays.' });
  rec({ id: 'r-codex', type: 'decision', project: 'the shop', body_md: 'Postage for the Alder box is 6 euros 40.' });
  rec({ id: 'r-bot', type: 'reference', project: 'Marlow inbox', source: 'marlow', origin_kind: 'agent', body_md: 'A page says that posts with one picture do better.' });
  rec({ id: 'r-talk', type: 'conversation', source: 'claude-code', origin_kind: 'source', body_md: ['# Long talk', '### You · 2026-10-21 10:00 UTC', 'Which box is the cheapest?', '### Claude · 2026-10-21 10:01 UTC', 'Let me look.', '### Tool · 2026-10-21 10:01 UTC', 'ls -la secrets', '### Claude · 2026-10-21 10:03 UTC', 'The Birch box, at 0.90 euros each.', '### You · 2026-10-21 10:05 UTC', '<task-notification>done</task-notification>', '### Claude · 2026-10-21 10:06 UTC', 'Noted.'].join('\n\n') });
  rec({ id: 'r-digest', kind: 'derived', type: 'digest', source: 'assistant', body_md: 'The talk settled on the Birch box.' });
  rec({ id: 'r-conflict', kind: 'derived', type: 'conflict-report', source: 'assistant', body_md: 'Two lines may disagree.' });
  rec({ id: 'r-activity', type: 'activity', source: 'tensorsquare', origin_kind: 'system', body_md: 'A task began.' });
  rec({ id: 'r-no', body_md: 'Turned down words.', review_state: 'rejected' });
  rec({ id: 'r-gone', body_md: 'Deleted words.', lifecycle_state: 'deleted' });
  rec({ id: 'r-example', body_md: 'Example words.', is_fixture: 1 });
  put('commitments', { id: 'c1', kind: 'decision', text: 'Use the Birch box', who: null, why: 'it is the cheapest', source_record_id: 'r-talk' });
  put('commitments', { id: 'c2', kind: 'commitment', text: 'Order forty of them', who: 'Robin', due_date: '2026-11-02', source_record_id: 'r-talk' });
  put('commitments', { id: 'c3', kind: 'decision', text: 'Dropped idea', source_record_id: 'r-talk', status: 'dropped' });
  put('commitments', { id: 'c4', kind: 'decision', text: 'From something turned down', source_record_id: 'r-no' });
  for (const o of more) rec(o);
  return { file, db, rec };
}
const all = (p: any) => p.db.all('SELECT ref, project, source, role, level, trust, author, at, title, text FROM bank_evidence ORDER BY ref') as Record<string, any>[];

test('a look says what is there and where it would go, and changes nothing on either side', async (t) => {
  const { p } = await shop(t), o = old(t), before = fs.readFileSync(o.file), seen = look(p, o.file);
  assert.deepEqual(seen.parts.map((x) => [x.part, x.n]), [['notes', 3], ['summaries', 1], ['decisions', 1], ['conversations', 1], ['voice', 1]]);
  assert.deepEqual(seen.projects.map((x) => [x.old, x.to, x.isNew]), [['Shop', KEY, false], ['Marlow inbox', 'marlow-inbox', true]], 'the merged name goes with the project it was merged into, and that is the one of this name here');
  const left = Object.fromEntries(seen.left);
  assert.deepEqual([left['things you turned down'], left['made-up examples'], left['reports about possible conflicts'], left['lines of the app’s own diary']], [1, 1, 1, 1]);
  assert.deepEqual([all(p).length, p.bank.projects().some((x: any) => x.key === 'marlow-inbox')], [0, false]);
  assert.deepEqual(fs.readFileSync(o.file), before);
});

test('what comes over keeps its day, its author and its place, and none of it is settled or credited to the owner without proof', async (t) => {
  const { p } = await shop(t), o = old(t), r = await bring(p, o.file, PARTS);
  assert.deepEqual([r.added, r.here, r.refused, r.voice], [6, 0, 0, 'taken']);
  const by = Object.fromEntries(all(p).map((e) => [e.ref, e]));
  assert.deepEqual(Object.keys(by), ['tensorbank/decisions/r-talk', 'tensorbank/r-bot', 'tensorbank/r-codex', 'tensorbank/r-digest', 'tensorbank/r-mine', 'tensorbank/r-talk#1']);
  assert.deepEqual([by['tensorbank/r-mine']!.level, by['tensorbank/r-mine']!.author, by['tensorbank/r-mine']!.at], ['said', 'You', Date.parse(DAY)]);
  assert.deepEqual([by['tensorbank/r-codex']!.level, by['tensorbank/r-codex']!.author, by['tensorbank/r-codex']!.project], ['agent', 'Codex', KEY]);
  assert.deepEqual([by['tensorbank/r-bot']!.level, by['tensorbank/r-bot']!.trust, by['tensorbank/r-bot']!.project], ['outside', 'information', 'marlow-inbox']);
  const talk = by['tensorbank/r-talk#1']!;
  assert.equal(talk.text, 'Asked: Which box is the cheapest?\n\nClaude Code: The Birch box, at 0.90 euros each.', 'the last answer, no tool output, and no notice under the owner’s name');
  assert.deepEqual([talk.level, talk.at], ['agent', Date.parse('2026-10-21T10:00:00Z')]);
  assert.equal(by['tensorbank/decisions/r-talk']!.text, '- Decided: Use the Birch box. Because: it is the cheapest\n- Promised: Order forty of them. By Robin. Due 2026-11-02.');
  assert.equal(p.db.get('SELECT COUNT(*) n FROM bank_facts')!.n, 0);
  assert.equal(p.settings.get('voice'), 'Short. Plain. I say what happened first.');
  const a = p.bank.ask('When does the parcel desk close on Fridays?', { projects: [KEY] });
  assert.match(a.sentence, /^Not settled\. You wrote on 20 Oct 2026.*16:20/);
  assert.match(p.bank.ask('What is the postage for the Alder box?', { projects: [KEY] }).sentence, /^Not settled\. Codex wrote on 20 Oct 2026 \(said by your agent, not settled by you\)/);
});

test('again brings only what is new or was changed, and taking it back leaves what was here before', async (t) => {
  const { p } = await shop(t), o = old(t);
  p.bank.addEvidence({ project: KEY, source: 'note', author: 'You', role: 'owner', text: 'This was here already.' });
  await bring(p, o.file);
  o.rec({ id: 'r-odd', body_md: 'One line\u0007 with a bell\r\nand another.' });
  assert.equal((await bring(p, o.file)).added, 1);
  assert.deepEqual([(await bring(p, o.file)).added, (await bring(p, o.file)).changed], [0, 0], 'the same words are the same, also after they were cleaned');
  o.rec({ id: 'r-later', body_md: 'The desk moved to the second floor.' });
  o.db.prepare(`UPDATE records SET body_md = 'Postage for the Alder box is 6 euros 90.' WHERE id = 'r-codex'`).run();
  const r = await bring(p, o.file);
  assert.deepEqual([r.added, r.changed, r.here], [1, 1, 5]);
  assert.deepEqual(all(p).filter((e) => /Alder/.test(e.text)).map((e) => e.text), ['Postage for the Alder box is 6 euros 90.']);
  const settled = p.bank.settle({ project: KEY, kind: 'decision', subject: 'Alder postage', statement: 'Alder boxes go for 6 euros 90.', evidenceId: p.db.get("SELECT id FROM bank_evidence WHERE ref = 'tensorbank/r-codex'")!.id, quote: '6 euros 90' });
  assert.deepEqual(takeBack(p), { removed: 7, projects: 1, voice: true });
  assert.deepEqual([all(p).map((e) => e.text), p.settings.get('voice'), p.bank.projects().some((x: any) => x.key === 'marlow-inbox')], [['This was here already.'], '', false]);
  assert.equal(p.bank.fact(settled.id)!.status, 'current', 'what the owner settled is theirs');
  assert.equal(p.bank.search('Birch box', { projects: [KEY] }).length, 0);
  assert.equal((await bring(p, o.file)).added, 7, 'taken back is not forgotten: it may come again');
});

test('what the owner had forgotten here, wrote here or paused here is respected', async (t) => {
  const { p } = await shop(t), o = old(t);
  p.settings.set({ voice: 'My own words about it.' });
  const e = p.bank.addEvidence({ project: KEY, source: 'note', author: 'You', role: 'owner', text: 'The parcel desk closes at 16:20 on Fridays.' })!;
  p.bank.forget({ evidenceId: e.id });
  p.bank.ensureProject({ key: 'marlow', name: 'Marlow inbox' });
  p.bank.updateProject('marlow', { savingPaused: true });
  const r = await bring(p, o.file);
  assert.deepEqual([r.refused, r.voice, p.settings.get('voice')], [2, 'kept', 'My own words about it.']);
  assert.equal(all(p).some((x) => /parcel desk|one picture/.test(x.text)), false);
});

test('a project can be named as T3 Code will name it, before T3 Code is connected', async (t) => {
  const { p } = await shop(t), o = old(t, [{ id: 'r-log', project: 'Shop logs', body_md: 'The backup ran.' }]), say = { Shop: 'github.com/example/shop-front', 'the shop': 'github.com/example/shop-front', 'Shop logs': 'shop-front~a1b2c3', 'Marlow inbox': 'marlow-inbox~0a1b2c' };
  assert.throws(() => look(p, o.file, say), /no project called “the shop”/, 'a merged name is gone there too');
  const { 'the shop': _, ...ok } = say;
  assert.deepEqual(look(p, o.file, ok).projects.map((x) => [x.old, x.to, x.name, x.isNew]), [['Shop', 'github.com/example/shop-front', 'Shop', true], ['Marlow inbox', 'marlow-inbox~0a1b2c', 'Marlow inbox', true], ['Shop logs', 'shop-front~a1b2c3', 'Shop logs', true]]);
  await bring(p, o.file, ['notes'], ok);
  // T3 Code comes later and finds its project there.
  p.bank.ensureProject({ key: 'github.com/example/shop-front', name: 'shop-front' });
  assert.equal(p.bank.projects().find((x: any) => x.key === 'github.com/example/shop-front')!.name, 'Shop');
  assert.equal(p.db.get("SELECT project FROM bank_evidence WHERE ref = 'tensorbank/r-mine'")!.project, 'github.com/example/shop-front');
});

test('a project goes where the owner says, and a wrong name or a wrong file is said plainly', async (t) => {
  const { p } = await shop(t), o = old(t), other = path.join(path.dirname(o.file), 'other.db');
  assert.deepEqual(look(p, o.file, { 'marlow inbox': 'Shop' }).projects.map((x) => x.to), [KEY, KEY]);
  await bring(p, o.file, ['notes'], { 'Marlow inbox': 'Field notes' });
  assert.equal(p.db.get("SELECT project FROM bank_evidence WHERE ref = 'tensorbank/r-bot'")!.project, 'field-notes');
  assert.throws(() => look(p, o.file, { Nowhere: 'Shop' }), /no project called “Nowhere”/);
  const x = new DatabaseSync(other);
  x.exec('CREATE TABLE x(y)');
  x.close();
  assert.throws(() => look(p, other), /not the database of a TensorBank/);
  fs.writeFileSync(other, 'just words');
  assert.throws(() => look(p, other), /not the database of a TensorBank/);
  assert.throws(() => look(p, path.dirname(o.file)), /cannot be read/);
});

test('secrets are taken out, very long texts end at a sentence, and hundreds of notes take seconds', async (t) => {
  const { p } = await shop(t), long = 'This is one line of a long note. '.repeat(14_000), key = `ghp_${'a1B2'.repeat(9)}`;
  const o = old(t, [{ id: 'r-long', body_md: long }, { id: 'r-key', body_md: `The key was ${key} and it is gone.` }, ...Array.from({ length: 300 }, (_, n) => ({ id: `n${n}`, body_md: `Note ${n} about shelf ${n * 7}. `.repeat(40) }))]);
  const from = Date.now(), r = await bring(p, o.file), took = Date.now() - from;
  assert.ok(r.secrets >= 1 && !JSON.stringify(all(p)).includes(key));
  const e = all(p).find((x) => x.ref === 'tensorbank/r-long')!;
  assert.ok(e.text.length < 400_000 && e.text.endsWith('note.\n[It went on.]'));
  assert.equal(r.added, 307);
  assert.ok(took < 60_000, `${took} ms`);
  assert.match(p.bank.ask('What is on shelf 2093?', { projects: [KEY] }).sentence, /Note 299/);
});

test('a conversation without an answer, or with only notices, gives nothing', () => {
  assert.deepEqual(turns('### You · 2026-10-21 10:00 UTC\n\nHello?'), []);
  assert.deepEqual(turns('no headings at all'), []);
  assert.deepEqual(turns('### You · 2026-10-21 10:00 UTC\n\n[Example helper help_1]\n\nDo it.\n\n### Codex · 2026-10-21 10:01 UTC\n\nDone.'), []);
});

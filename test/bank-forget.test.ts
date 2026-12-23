// Forget takes every copy (F7), says first what it takes, and leaves its words for the clean-up elsewhere in the app.
// The epoch counter, changes that record only what changed (F4), and labels that repeat forgotten words (F8). Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keyPath, recordErased, restoreBackup, runBackup } from '../src/backup.ts';
import { build } from '../src/main.ts';
import { Db } from '../src/core/db.ts';
import { Bank, bankMigrations } from '../src/bank/bank.ts';

function setup() {
  const db = new Db(':memory:', bankMigrations);
  const bank = new Bank(db, { emit() {} });
  for (const [key, name] of [['acme', 'Acme'], ['zenith', 'Zenith'], ['orbit', 'Orbit']]) bank.ensureProject({ key: key!, name: name! });
  return { db, bank };
}
const LONG = 'The MapleHarbor plan is to open the second shop in the old mill next spring.';
const said = (bank: Bank, project: string, ref: string, text: string, more: object = {}) => bank.addEvidence({ project, source: 'thread', ref, author: 'Owner', role: 'owner', text, ...more })!.id;
const found = (bank: Bank, q: string) => bank.search(q, { projects: ['acme', 'zenith', 'orbit'] }).map((h) => h.text).join(' | ');
const hits = (bank: Bank, q: string) => bank.search(q, { projects: ['acme', 'zenith', 'orbit'] }).length;

test('F7: the plan and the forget take every copy the same erasure keeps out, with their facts, and nothing else', () => {
  const { db, bank } = setup();
  const a = said(bank, 'acme', 't1#1', LONG), b = said(bank, 'acme', 't2#4', LONG), z = said(bank, 'zenith', 't9#2', LONG);
  const shortA = said(bank, 'acme', 't3#1', 'Yes, on Friday.'), shortZ = said(bank, 'zenith', 't3#9', 'Yes, on Friday.');
  const other = said(bank, 'acme', 't4#1', 'The OakHarbor plan is something else entirely, and it stays.');
  const sug = bank.suggest({ project: 'zenith', kind: 'decision', subject: 'second shop', statement: 'The second shop opens in the old mill', level: 'agent', by: 'Agent', evidenceId: z, quote: 'second shop in the old mill' });
  const kept = bank.settle({ project: 'acme', kind: 'decision', subject: 'mill', statement: 'We take the old mill', evidenceId: b, quote: 'the old mill' });

  const plan = bank.forgetPlan({ evidenceId: b });
  assert.deepEqual(plan.evidence.map((e) => e.id), [b, a, z], 'the one asked for first, then every copy, in any project');
  assert.deepEqual(plan.facts, [sug.id], 'a reported fact goes; a settled decision only loses its quote');
  for (const t of [LONG, 'The second shop opens in the old mill', 'second shop in the old mill']) assert.ok(plan.texts.includes(t), t);
  assert.ok(!plan.texts.includes('We take the old mill'), 'the settled decision stays, so its words are not gone');

  bank.forget({ evidenceId: b });
  assert.equal(db.get('SELECT count(*) n FROM bank_evidence WHERE id IN (?, ?, ?)', a, b, z)!.n, 0);
  assert.equal(found(bank, 'MapleHarbor'), '', 'no copy takes its place in search');
  assert.equal(bank.fact(sug.id), null);
  const k = bank.fact(kept.id)!;
  assert.equal(k.status, 'current');
  assert.equal(k.quote, null);
  assert.deepEqual(db.all('SELECT text FROM bank_gone ORDER BY id').map((r) => r.text), plan.texts, 'the same words the plan named, for the clean-up');
  assert.ok(db.get('SELECT 1 x FROM bank_evidence WHERE id = ?', other), 'other words stay');

  // Short words are kept out of their own project only, so a copy in another project is a different piece.
  assert.deepEqual(bank.forgetPlan({ evidenceId: shortA }).evidence.map((e) => e.id), [shortA]);
  bank.forget({ evidenceId: shortA });
  assert.ok(db.get('SELECT 1 x FROM bank_evidence WHERE id = ?', shortZ));

  assert.throws(() => bank.forgetPlan({ evidenceId: 'ev_nothing' }), /Nothing with that id/);
  assert.throws(() => bank.forget({ factId: 'fa_nothing' }), /Nothing with that id/);
  assert.deepEqual(bank.forgetPlan({ factId: kept.id }), { evidence: [], facts: [kept.id], texts: ['We take the old mill'] });
});

test('F7: the same place counts as a copy too, so the erasure of that place leaves no row behind', () => {
  const { db, bank } = setup();
  const a = said(bank, 'acme', 'same#1', 'First words from this message, long enough to count for every project.');
  const b = said(bank, 'acme', 'same#1', 'Words from the same message, read again after an edit, also quite long.');
  assert.deepEqual(bank.forgetPlan({ evidenceId: a }).evidence.map((e) => e.id), [a, b]);
  bank.forget({ evidenceId: a });
  assert.equal(db.get('SELECT count(*) n FROM bank_evidence')!.n, 0);
});

test('epoch: up on every forget, sharing, saving, link and their undo; a press that changes nothing leaves it', () => {
  const { db, bank } = setup();
  const e0 = bank.epoch();
  bank.updateProject('acme', { shareable: false });
  bank.link('acme', 'zenith', false);
  assert.equal(bank.epoch(), e0, 'nothing changed');
  assert.equal(db.get('SELECT count(*) n FROM bank_changes')!.n, 0, 'and nothing is recorded');
  bank.updateProject('acme', { name: 'Acme shop' });
  assert.equal(bank.epoch(), e0, 'a new name changes nothing anyone read');
  bank.updateProject('acme', { shareable: true });
  assert.equal(bank.epoch(), e0 + 1);
  bank.link('acme', 'zenith', true);
  assert.equal(bank.epoch(), e0 + 2);
  const [link, share] = bank.changes(10);
  bank.undo(link!.id);
  assert.equal(bank.epoch(), e0 + 3);
  bank.undo(share!.id);
  assert.equal(bank.epoch(), e0 + 4);
  bank.forget({ evidenceId: said(bank, 'acme', 'x#1', LONG) });
  assert.equal(bank.epoch(), e0 + 5);
  assert.throws(() => bank.forget({ evidenceId: 'ev_nothing' }));
  assert.equal(bank.epoch(), e0 + 5, 'a refused forget changes nothing');
});

test('F4: undo puts back only the field it changed, and refuses when a later change holds that field', () => {
  const { bank } = setup();
  bank.updateProject('acme', { shareable: true });
  bank.updateProject('acme', { savingPaused: true });
  bank.updateProject('acme', { shareable: false, savingPaused: true });
  const [unshare, pause] = bank.changes(10);
  bank.undo(pause!.id);
  const p = () => bank.projects().find((x) => x.key === 'acme')!;
  assert.deepEqual([p().savingPaused, p().shareable], [false, false], 'only saving comes back; sharing stays off');
  // The first "shareable" change is covered by a later one that is still in force.
  const first = bank.changes(10).find((c) => c.summary.endsWith(': shareable'))!;
  assert.throws(() => bank.undo(first.id), /changed again since/);
  bank.undo(unshare!.id);
  assert.equal(p().shareable, true);

  bank.link('acme', 'zenith', true);
  bank.link('acme', 'zenith', true);
  assert.equal(bank.changes(10).filter((c) => c.summary.startsWith('Linked')).length, 1, 'linking again records nothing');
  bank.link('acme', 'zenith', false);
  const [unlink, link] = bank.changes(10);
  assert.throws(() => bank.undo(link!.id), /changed again since/, 'the link was taken away since');
  bank.undo(unlink!.id);
  assert.deepEqual(p().links, ['zenith']);
  bank.undo(link!.id);
  assert.deepEqual(p().links, [], 'the unlink was undone, so the link itself can be undone now');
});

test('clearLabels: a title or question that repeats forgotten words goes, the words stay, and a re-import does not bring it back', () => {
  const { db, bank } = setup();
  const asked = { by: 'Agent', text: 'Should the ChartreuseHarbor launch move to May?' };
  const ev = bank.addEvidence({ project: 'acme', source: 'answer', ref: 'five/q1', author: 'Owner', role: 'owner', title: 'ChartreuseHarbor launch', text: 'Yes, move it to May.', asked })!.id;
  said(bank, 'acme', 'n#1', 'Nothing about that here, just a plain note that stays as it is.', { title: 'A plain note' });
  assert.equal(hits(bank, 'ChartreuseHarbor'), 1);
  const test = (w: string) => w.includes('ChartreuseHarbor');
  assert.equal(bank.clearLabels(test, { dry: true }), 1);
  assert.equal(db.get('SELECT asked FROM bank_evidence WHERE id = ?', ev)!.asked, asked.text, 'a dry run changes nothing');
  assert.equal(bank.clearLabels(test), 1);
  const row = db.get('SELECT title, asked, asked_by, text FROM bank_evidence WHERE id = ?', ev)!;
  assert.deepEqual([row.title, row.asked, row.asked_by, row.text], [null, null, null, 'Yes, move it to May.']);
  assert.equal(hits(bank, 'ChartreuseHarbor'), 0, 'gone from both indexes');
  assert.equal(hits(bank, 'ChartreuseHarbr'), 0, 'also from the one that finds near spellings');
  assert.match(found(bank, 'move it to May'), /move it to May/);
  assert.equal(bank.clearLabels(test), 0, 'nothing left to clear');
  const again = bank.addEvidence({ project: 'acme', source: 'answer', ref: 'five/q1', author: 'Owner', role: 'owner', title: 'ChartreuseHarbor launch', text: 'Yes, move it to May.', asked })!.id;
  assert.equal(again, ev, 'the same piece, not a second copy');
  assert.equal(db.get('SELECT asked FROM bank_evidence WHERE id = ?', ev)!.asked, null);
  assert.equal(db.get('SELECT count(*) n FROM bank_evidence')!.n, 2);
});

test('onRecord: without can be the whole list of copies a Forget takes', () => {
  const { bank } = setup();
  const a = said(bank, 'acme', 'w#1', LONG), b = said(bank, 'acme', 'w#2', LONG);
  assert.deepEqual(bank.onRecord(['second shop in the old mill'], ['acme'], { without: a }), [true], 'the other copy still holds it');
  assert.deepEqual(bank.onRecord(['second shop in the old mill'], ['acme'], { without: [a, b] }), [false]);
  assert.deepEqual(bank.onRecord(['second shop in the old mill'], ['acme'], { without: bank.forgetPlan({ evidenceId: a }).evidence.map((e) => e.id) }), [false]);
});

test('F26: forgetting a middle version joins the versions around it, both ways', () => {
  const { db, bank } = setup();
  const one = bank.settle({ project: 'acme', kind: 'decision', subject: 'price', statement: 'Price is $1', value: '$1' });
  bank.told(one.id, 'm1', 'thread-told-one');
  const two = bank.settle({ project: 'acme', kind: 'decision', subject: 'price', statement: 'Price is $2', value: '$2' });
  const three = bank.settle({ project: 'acme', kind: 'decision', subject: 'price', statement: 'Price is $3', value: '$3' });
  bank.forget({ factId: two.id });
  const row = (id: string) => db.get('SELECT status, replaces, replaced_by FROM bank_facts WHERE id = ?', id)!;
  assert.equal(row(three.id).replaces, one.id, 'the newest now replaces the oldest');
  assert.equal(row(one.id).replaced_by, three.id, 'and the oldest is replaced by the newest');
  assert.equal(row(one.id).status, 'replaced');
  assert.deepEqual(bank.given(one.id).map((g) => g.threadId), ['thread-told-one'], 'the task told $1 is still on record, so it can be told again');
  assert.equal(bank.fact(three.id)!.previous?.value, '$1');
});

test('F30: the owner reads every project, not the first 50, and a list too long is refused, never cut', () => {
  const { bank } = setup();
  const keys = Array.from({ length: 60 }, (_, i) => `p${String(i).padStart(2, '0')}`);
  for (const k of keys) bank.ensureProject({ key: k, name: k });
  const f = bank.settle({ project: 'p57', kind: 'decision', subject: 'colour', statement: 'The SaffronHarbor colour is ochre', value: 'ochre' });
  const all = bank.projects().map((p) => p.key);
  assert.ok(all.indexOf('p57') > 50);
  assert.ok(bank.search('SaffronHarbor', { projects: all }).some((h) => h.id === f.id));
  assert.ok(bank.get(f.id, { projects: all }));
  assert.equal(bank.ask('What is the SaffronHarbor colour?', { projects: all }).state, 'current');
  assert.throws(() => bank.search('x', { projects: Array.from({ length: 10_001 }, (_, i) => `k${i}`) }), /more than 10,000 projects/);
});

test('H19: two results with the same words are two, and forgetting one never takes the other, also after a restore', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-forget-'));
  let p = build(dir, { emit() {} } as any);
  try {
    const tell = (tag?: string) => p.bank.suggest({ project: 'general', kind: 'lesson', subject: 'Tested: Forms', statement: 'Shorter forms are faster.', level: 'agent', tag });
    const agree = (replaces: string) => p.bank.settle({ project: 'general', kind: 'lesson', subject: 'Tested: Forms', statement: 'Forms did not help. Before 20 after 20.', replaces }).id;
    const a = agree(tell('loop:one').id), b = agree(tell('loop:two').id), three = tell('loop:three').id, four = tell('loop:four').id, plain = p.bank.settle({ project: 'general', kind: 'decision', subject: 'form colour', statement: 'Forms are blue.' }).id;
    const backup = await runBackup(p.db, dir, keyPath(dir)), left = () => p.db.all('SELECT id FROM bank_facts').map((x: any) => x.id as string), all = [a, b, three, four, plain];
    for (const x of [a, three, plain]) p.bank.forget({ factId: x });
    recordErased(dir, p.db.all('SELECT hash FROM bank_erased').map((x: any) => String(x.hash)));
    assert.deepEqual(all.filter((x) => left().includes(x)), [b, four]);
    // The same test told again stays out. Another one may say the same. And nobody brings the words back as an ordinary report.
    assert.throws(() => tell('loop:three'), /forgotten before/);
    assert.equal(p.bank.fact(tell('loop:five').id)!.status, 'suggested');
    assert.throws(() => tell(), /forgotten before/);
    assert.throws(() => p.bank.suggest({ project: 'general', kind: 'decision', subject: 'form colour', statement: 'Forms are blue.', level: 'agent' }), /forgotten before/);
    p.db.close();
    await restoreBackup(backup.file, dir, keyPath(dir));
    p = build(dir, { emit() {} } as any);
    assert.deepEqual(all.filter((x) => left().includes(x)), [b, four], 'each is known by itself in the list beside the backup too');
    assert.throws(() => tell('loop:three'), /forgotten before/);
  } finally {
    p.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('many parts are checked at once: only runs of as many words, whatever stands at their end, and the list is read again when it grows', () => {
  const { db, bank } = setup(), where = ['acme', 'zenith'];
  assert.deepEqual([bank.erasedLengths(), bank.forgottenAny([LONG], where)], [[], null]);
  bank.forget({ evidenceId: said(bank, 'acme', 't1#1', LONG) });
  assert.deepEqual(bank.erasedLengths(), [15]);
  assert.equal(bank.forgottenAny(['Something else entirely.', LONG], where), LONG);
  assert.equal(bank.forgottenAny([LONG.slice(0, -1)], where), LONG.slice(0, -1), 'without its full stop');
  assert.equal(bank.forgottenAny([`${LONG.slice(0, -1)},`], where), `${LONG.slice(0, -1)},`, 'in the middle of another sentence');
  assert.equal(bank.forgottenAny([`${LONG} And more.`], where), null);
  // Short words count in their own project, and the list grew.
  bank.forget({ evidenceId: said(bank, 'zenith', 't3#9', 'Yes, on Friday morning.') });
  assert.deepEqual([bank.erasedLengths(), bank.forgottenAny(['Yes, on Friday morning'], ['zenith']), bank.forgottenAny(['Yes, on Friday morning'], ['acme'])], [[4, 15], 'Yes, on Friday morning', null]);
  // From a list that does not say how long they were: nobody knows, so every run counts again.
  db.run("DELETE FROM bank_erased WHERE hash LIKE 'n:%'");
  db.run('INSERT INTO bank_erased(hash, at) VALUES(?, 1)', `x:${'0'.repeat(64)}`);
  assert.deepEqual([bank.erasedLengths(), bank.forgottenAny([LONG], where)], [null, LONG]);
  // Quick, also with much on the list: a few pages of runs take a moment.
  db.tx(() => { for (let i = 0; i < 5000; i++) db.run('INSERT INTO bank_erased(hash, at) VALUES(?, 1)', `t:${String(i).padStart(64, '0')}`); });
  const parts = Array.from({ length: 200 }, (_, i) => `run number ${i} of a page`), from = Date.now();
  for (let i = 0; i < 50; i++) bank.forgottenAny(parts, where);
  assert.ok(Date.now() - from < 5000, `${Date.now() - from} ms`);
});

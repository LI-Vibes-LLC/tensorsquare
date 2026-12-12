import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createAdminApp } from '../src/admin/app.js';
import { createOwner } from '../src/auth/owner.js';
import { base32Decode, currentStep, hotp, newTotpSecret } from '../src/auth/totp.js';
import { audit } from '../src/audit.js';
import { DEPENDENT_LIMITS, dependentsOf, outsideCopies, refreshDependent } from '../src/dependents.js';
import { createPrincipal } from '../src/principals.js';
import { addEdge, insertRecord, ownerEditRecord } from '../src/records.js';
import { askAgain, upkeepQueue } from '../src/upkeep.js';
import { newId, nowIso } from '../src/util.js';
import { createWorkItem, HELD_FOR_OWNER } from '../src/work.js';
import { requeueBriefing } from '../src/briefings.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { queueTopicSummary } from '../src/graphhealth.js';
import { noteProvided } from '../src/provided.js';
import { makeDeps } from './helpers.js';

function setup() {
  const { db } = makeDeps();
  const worker = createPrincipal(db, { kind: 'assistant', name: 'ChatGPT' });
  const note = (title: string, body: string, extra: Record<string, unknown> = {}) =>
    insertRecord(db, { kind: 'source', type: 'note', title, project: 'Launch', source: 'manual', bodyMd: body, originKind: 'owner', reviewState: 'confirmed', ...extra });
  /** A derived record written by `task` from `inputs`, as a submission stores it (its work, enrichment and edges). */
  const derived = (task: string, type: string, title: string, inputs: string[], params: Record<string, unknown> = {}) => {
    const work = createWorkItem(db, task, inputs, false, params);
    const id = insertRecord(db, { kind: 'derived', type, title, project: 'Launch', source: 'tensorbank', bodyMd: `${title} text.`, originKind: 'ai', reviewState: 'unreviewed' });
    db.prepare("UPDATE work_items SET status = 'done', result_record_id = ? WHERE id = ?").run(id, work);
    db.prepare('INSERT INTO enrichments (id, record_id, task, playbook_version, playbook_sha256, model_reported, principal_id, work_item_id, created_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)').run(
      newId('enr'),
      id,
      task,
      'x',
      'gpt',
      worker.id,
      work,
      nowIso(),
    );
    for (const i of inputs) addEdge(db, id, i, 'derived_from', { origin: 'system' });
    return { id, work };
  };
  return { db, worker, note, derived };
}

describe('dependents (I)', () => {
  it('lists what is built on a record, nearest first, and how each is refreshed', () => {
    const { db, note, derived } = setup();
    const plan = note('Launch plan', 'The launch is in March.');
    const answer = derived('answer', 'answer', 'When is the launch?', [plan], { question: 'When is the launch?', project: 'Launch' });
    const brief = derived('brief', 'brief', 'Launch: current state', [answer.id], { project: 'Launch', project_folded: 'launch', basis: 'x' });
    const { dependents } = dependentsOf(db, plan);
    expect(dependents.map((d) => [d.record_id, d.depth, d.made_by, d.refresh])).toEqual([
      [answer.id, 1, 'answer', 'requeue'],
      [brief.id, 2, 'brief', 'requeue'],
    ]);
    // Editing the plan leaves the answer out of date; asking again queues the same question from the same records.
    ownerEditRecord(db, plan, { bodyMd: 'The launch is in April.' });
    expect(dependentsOf(db, plan).dependents[0]!.stale).toBe(true);
    expect(refreshDependent(db, answer.id)).toBe('queued');
    const next = db.prepare("SELECT params, input_record_ids FROM work_items WHERE task = 'answer' AND status = 'pending'").get() as { params: string; input_record_ids: string };
    expect(JSON.parse(next.params)).toMatchObject({ question: 'When is the launch?' });
    expect(JSON.parse(next.input_record_ids)).toEqual([plan]);
    expect(refreshDependent(db, answer.id)).toBe('queued_already');
    // The owner's own note isn't TensorBank's to rewrite.
    expect(refreshDependent(db, plan)).toBe('not_refreshable');
  });

  it('names who read a record: copies the bank can’t remove', () => {
    const { db, note } = setup();
    const plan = note('Launch plan', 'The launch is in March.');
    expect(outsideCopies(db, plan)).toEqual({ readers: [], notes: [] });
    const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    audit(db, { actor: bot.id, action: 'memory.fetch', target: plan, outcome: 'ok' });
    const c = outsideCopies(db, plan);
    expect(c.readers.map((r) => r.name)).toEqual(['Fenna']);
    expect(c.notes[0]).toMatch(/can’t remove/);
  });
});

describe('maintenance queue (G)', () => {
  it('ranks what needs attention by what is built on it', () => {
    const { db, note, derived } = setup();
    const plan = note('Launch plan', 'The launch is in March.');
    const lonely = note('Old note', 'Nothing uses this.', { reviewState: 'unreviewed' });
    const summary = derived('summarize', 'summary', 'Launch summary', [plan]);
    derived('brief', 'brief', 'Launch: current state', [plan], { project: 'Launch' });
    // A contradiction naming the plan (a brief and a summary built on it), and an expired, unused note.
    const report = derived('conflicts', 'conflict-report', 'Launch date contradicts', [plan], { record_id: plan });
    addEdge(db, report.id, plan, 'cites', { origin: 'system' });
    const expired = note('Offer', 'The offer.', { reviewState: 'confirmed' });
    db.prepare("UPDATE records SET valid_until = '2020-01-01' WHERE id = ?").run(expired);
    db.prepare('UPDATE records SET stale = 1 WHERE id = ?').run(summary.id);
    const q = upkeepQueue(db);
    expect(q.counts).toMatchObject({ conflict: 1, stale: 1, expired: 1 });
    expect(q.counts.unreviewed).toBeGreaterThanOrEqual(2);
    // The contradiction about the plan comes first: what it names has a brief and more built on it.
    expect(q.items[0]).toMatchObject({ kind: 'conflict', record_id: report.id, subjects: [{ id: plan }] });
    expect(q.items[0]!.dependents.briefs).toBe(1);
    // Nothing is built on the lonely note: it ranks after anything that has dependents.
    const at = (id: string) => q.items.findIndex((i) => i.record_id === id);
    expect(at(lonely)).toBeGreaterThan(0);
    expect(upkeepQueue(db, { kind: 'expired' }).items.map((i) => i.record_id)).toEqual([expired]);
  });

  it('lists unanswered questions and asks one again', () => {
    const { db, note } = setup();
    const plan = note('Launch plan', 'The launch is in March.');
    const w = createWorkItem(db, 'answer', [plan], false, { question: 'When is the launch?', project: null });
    db.prepare('UPDATE work_items SET held_until = ? WHERE id = ?').run(HELD_FOR_OWNER, w);
    const q = upkeepQueue(db, { kind: 'unanswered' });
    expect(q.items).toMatchObject([{ kind: 'unanswered', work_id: w, title: 'When is the launch?' }]);
    const again = askAgain(db, w);
    expect(again.queued).toBeTruthy();
    expect(upkeepQueue(db, { kind: 'unanswered' }).items).toEqual([]);
    expect(askAgain(db, again.queued!).reason).toMatch(/waiting/);
  });
});

describe('QC392', () => {
  it('QC392-1: a refresh gives the worker nothing about the record it refreshes', () => {
    const { db, note, derived } = setup();
    const plan = note('Launch plan', 'The launch is in March.');
    const answer = derived('answer', 'answer', 'When is the launch?', [plan], { question: 'When is the launch?', project: 'Launch' });
    expect(refreshDependent(db, answer.id)).toBe('queued');
    const next = db.prepare("SELECT params FROM work_items WHERE task = 'answer' AND status = 'pending'").get() as { params: string };
    expect(next.params).not.toContain(answer.id);
    // The same question already waiting: not queued twice.
    expect(refreshDependent(db, answer.id)).toBe('queued_already');
  });

  it('QC392-2: a broken record being deleted or archived is not listed', () => {
    const { db, note } = setup();
    const a = note('A', 'Names rec_missing.');
    db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'lineage-incomplete', 'rule', ?)").run(a, nowIso());
    expect(upkeepQueue(db).counts.broken).toBe(1);
    db.prepare("UPDATE records SET lifecycle_state = 'archived' WHERE id = ?").run(a);
    expect(upkeepQueue(db).counts.broken).toBe(0);
    expect(upkeepQueue(db, { kind: 'broken' }).items).toEqual([]);
  });

  it('QC392-3: a briefing written already is rebuilt for its period', () => {
    const { db, note, derived } = setup();
    const plan = note('Launch plan', 'The launch is in March.');
    const b = derived('briefing', 'briefing', 'Morning briefing', [plan], { kind: 'morning', key: '2026-11-03', date: '2026-11-03', since: '2000-01-01T00:00:00.000Z' });
    expect(refreshDependent(db, b.id)).toBe('queued');
    expect(refreshDependent(db, b.id)).toBe('queued_already');
  });

  it('QC392-4 and 5: a topic summary goes through the topic’s planner, once, and stays out of date for a member left out', () => {
    const { db, note, derived } = setup();
    const ids = Array.from({ length: 3 }, (_, i) => note(`Member ${i}`, `Member ${i} text.`));
    const at = nowIso();
    db.prepare("INSERT INTO nodes (id, title, kind, stale, created_at, updated_at) VALUES ('nod_t', 'Launch', 'topic', 0, ?, ?)").run('2020-01-01T00:00:00.000Z', at);
    for (const id of ids) db.prepare("INSERT INTO node_members (node_id, record_id, added_by, created_at) VALUES ('nod_t', ?, 'owner', ?)").run(id, at);
    const s = derived('summarize', 'summary', 'Launch summary', ids.slice(0, 2), { node_id: 'nod_t', title: 'Launch' });
    db.prepare("UPDATE nodes SET synthesis_record_id = ? WHERE id = 'nod_t'").run(s.id);
    expect(refreshDependent(db, s.id)).toBe('queued');
    expect(refreshDependent(db, s.id)).toBe('queued_already');
    expect((db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE task = 'summarize' AND status = 'pending'").get() as { n: number }).n).toBe(1);
  });

  it('QC392-9: a commitments reading is refreshed for its own record, whatever the per-run limit', () => {
    const { db, note, derived } = setup();
    const long = note('Plan', `I will send the deck to Ana by Friday. ${'More detail. '.repeat(40)}`);
    const reading = derived('commitments', 'commitments', 'Commitments in Plan', [long], { record_id: long, basis: 'old' });
    expect(refreshDependent(db, reading.id)).toBe('queued');
    expect(refreshDependent(db, reading.id)).toBe('queued_already');
  });

  it('QC392-6 and 7: pages reach every item; a large walk says it stopped', () => {
    const { db, note, derived } = setup();
    for (let i = 0; i < 5; i++) note(`U${i}`, 'Unreviewed.', { reviewState: 'unreviewed' });
    const all = upkeepQueue(db, { kind: 'unreviewed' });
    const paged = [0, 2, 4].flatMap((offset) => upkeepQueue(db, { kind: 'unreviewed', offset, limit: 2 }).items.map((i) => i.record_id));
    expect(paged).toEqual(all.items.map((i) => i.record_id));
    expect(all.truncated).toBe(false);
    const plan = note('Plan', 'Plan.');
    for (let i = 0; i < 6; i++) derived('summarize', 'summary', `S${i}`, [plan]);
    const was = DEPENDENT_LIMITS.edgeMax;
    DEPENDENT_LIMITS.edgeMax = 3;
    try {
      expect(dependentsOf(db, plan)).toMatchObject({ truncated: true });
      expect(dependentsOf(db, plan).dependents).toHaveLength(3);
    } finally {
      DEPENDENT_LIMITS.edgeMax = was;
    }
  });
});

describe('QC393', () => {
  it('QC393-1: a refresh reference left by an older version is removed', () => {
    const { db, note } = setup();
    const plan = note('Plan', 'Plan.');
    const w = createWorkItem(db, 'answer', [plan], false, { question: 'Q?', refreshed_from: 'rec_old' });
    db.exec(MIGRATIONS.find((m) => m.version === 195)!.sql);
    expect((db.prepare('SELECT params FROM work_items WHERE id = ?').get(w) as { params: string }).params).not.toContain('refreshed_from');
  });

  it('QC393-2: a rebuilt briefing whose inputs change again is queued again', () => {
    const { db, note, derived } = setup();
    const plan = note('Launch plan', 'The launch is in March.');
    const b = derived('briefing', 'briefing', 'Morning briefing', [plan], { kind: 'morning', key: '2026-11-03', date: '2026-11-03', since: '2000-01-01T00:00:00.000Z' });
    expect(refreshDependent(db, b.id)).toBe('queued');
    const p = db.prepare("SELECT id, params FROM work_items WHERE task = 'briefing' AND status = 'pending'").get() as { id: string; params: string };
    db.prepare("UPDATE work_items SET status = 'cancelled' WHERE id = ?").run(p.id);
    expect(requeueBriefing(db, JSON.parse(p.params) as Record<string, unknown>)).toBeTruthy();
  });

  it('QC393-3: a member left out stays unresolved across summaries of other members', () => {
    const { db, note, derived } = setup();
    db.prepare("INSERT INTO nodes (id, title, kind, stale, created_at, updated_at) VALUES ('nod_t', 'Launch', 'topic', 0, '2020-01-01T00:00:00.000Z', ?)").run(nowIso());
    const ids = Array.from({ length: 13 }, (_, i) => note(`Member ${i}`, `Member ${i} text.`));
    for (const id of ids) db.prepare("INSERT INTO node_members (node_id, record_id, added_by, created_at) VALUES ('nod_t', ?, 'owner', '2020-01-01T00:00:00.000Z')").run(id);
    // The thirteenth changed first; the other twelve after it, so it is left out of a summary of twelve.
    const left = ids[12]!;
    db.prepare("UPDATE records SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(left);
    db.prepare("UPDATE records SET updated_at = '2026-02-01T00:00:00.000Z' WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids.slice(0, 12)));
    const queuedAt = () => (JSON.parse((db.prepare("SELECT params FROM work_items WHERE task = 'summarize' AND status = 'pending'").get() as { params: string }).params) as { queued_at?: string }).queued_at;
    expect(queueTopicSummary(db, 'nod_t')).toBe('queued');
    expect(queuedAt()).toBe('2026-01-01T00:00:00.000Z');
    // That summary written (without the thirteenth), then a second refresh: still unresolved.
    const done = db.prepare("SELECT id, input_record_ids FROM work_items WHERE task = 'summarize' AND status = 'pending'").get() as { id: string; input_record_ids: string };
    expect(JSON.parse(done.input_record_ids)).not.toContain(left);
    db.prepare("UPDATE work_items SET status = 'done' WHERE id = ?").run(done.id);
    const s = derived('summarize', 'summary', 'Launch summary', ids.slice(0, 2), { node_id: 'nod_t' });
    db.prepare("UPDATE nodes SET synthesis_record_id = ? WHERE id = 'nod_t'").run(s.id);
    db.prepare("UPDATE work_items SET status = 'done' WHERE task = 'summarize'").run();
    expect(queueTopicSummary(db, 'nod_t')).toBe('queued');
    expect(queuedAt()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('QC393-4: edges from records being deleted count against the walk’s budget', () => {
    const { db, note, derived } = setup();
    const plan = note('Plan', 'Plan.');
    for (let i = 0; i < 6; i++) db.prepare("UPDATE records SET lifecycle_state = 'deletion_pending' WHERE id = ?").run(derived('summarize', 'summary', `S${i}`, [plan]).id);
    const was = DEPENDENT_LIMITS.edgeMax;
    DEPENDENT_LIMITS.edgeMax = 3;
    try {
      expect(dependentsOf(db, plan)).toEqual({ dependents: [], truncated: true });
    } finally {
      DEPENDENT_LIMITS.edgeMax = was;
    }
  });

  it('QC393-5: refreshing a digest leaves queued digest work alone', () => {
    const { db, note, derived } = setup();
    const plan = note('Plan', 'Plan.');
    const d = derived('digest', 'digest', 'Plan digest', [plan], { record_id: plan });
    const pending = createWorkItem(db, 'digest', [plan], false, { record_id: plan, mode: 'whole' });
    expect(refreshDependent(db, d.id)).toBe('queued_already');
    expect((db.prepare('SELECT status FROM work_items WHERE id = ?').get(pending) as { status: string }).status).toBe('pending');
  });

  it('QC393-7: what AI work was given counts as read', () => {
    const { db, note, worker } = setup();
    const plan = note('Plan', 'Plan.');
    noteProvided(db, { principal: worker, tool: 'work', ask: 'digest work', ids: [plan] });
    const c = outsideCopies(db, plan);
    expect(c.readers.map((r) => r.name)).toEqual(['ChatGPT']);
    expect(c.notes.join(' ')).toMatch(/90 days/);
  });
});

describe('QC393-6: the admin route pages through the whole queue', () => {
  it('accepts any offset, and past the end is an empty page', async () => {
    const deps = makeDeps();
    const secret = newTotpSecret();
    await createOwner(deps.db, { username: 'tom', password: 'correct horse battery staple 42', totpSecret: secret });
    const server: Server = createAdminApp(deps).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const token = ((await (await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'correct horse battery staple 42', code: hotp(base32Decode(secret), currentStep()) }) })).json()) as { token: string }).token;
      const get = (p: string) => fetch(base + p, { headers: { authorization: `Bearer ${token}` } });
      for (let i = 0; i < 3; i++) insertRecord(deps.db, { kind: 'source', type: 'note', title: `U${i}`, source: 'manual', bodyMd: 'Unreviewed.', originKind: 'owner', reviewState: 'unreviewed' });
      const first = (await (await get('/api/upkeep?kind=unreviewed')).json()) as { total: number; items: unknown[] };
      expect(first.total).toBe(3);
      const far = await get('/api/upkeep?kind=unreviewed&offset=150000');
      expect(far.status).toBe(200);
      expect(((await far.json()) as { items: unknown[] }).items).toEqual([]);
    } finally {
      server.close();
    }
  });
});

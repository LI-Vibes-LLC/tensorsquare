import { describe, expect, it } from 'vitest';
import { presetPolicy } from '../src/agents.js';
import { queueIndex, saveProfile } from '../src/botindex.js';
import { COMMIT_TASK, scheduleCommitments } from '../src/commitments.js';
import { holdCodeOf } from '../src/db/migrations.js';
import { DIGEST_TASK, scheduleDigests } from '../src/digests.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { getRecord, insertRecord, ownerEditRecord } from '../src/records.js';
import { CONFLICTS_TASK, scheduleConflictChecks } from '../src/review.js';
import { createWorkItem, holdWork, nextTask, nextWork, submitResult } from '../src/work.js';
import { emptyShare, judgeSpot, reportRun, screenAudits, spotCheckToday, workYield } from '../src/yield.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function setup() {
  const { db } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const pb = (task: string) => loadPlaybook(PLAYBOOKS_DIR, task);
  const submit = (task: string, workId: string, extra: Record<string, unknown> & { title: string; summary_md: string }) =>
    submitResult(db, pb(task), chatgpt, { work_id: workId, playbook_version: pb(task).version, model: 'gpt-6.1-sol', ...extra });
  const note = (title: string, body: string, project: string | null = 'Orbit') => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: body, originKind: 'owner', project });
  const vectored = (id: string) => db.prepare("INSERT OR REPLACE INTO vector_state (record_id, indexed_sha256, model, chunks, indexed_at) VALUES (?, 'v', 'test', 1, '2999-01-01T00:00:00.000Z')").run(id);
  const neighbours = (a: string, b: string) => {
    db.prepare('INSERT OR REPLACE INTO record_neighbors (record_id, neighbor_id, sim) VALUES (?, ?, 0.8), (?, ?, 0.8)').run(a, b, b, a);
    vectored(a);
    vectored(b);
  };
  const row = (id: string) => db.prepare('SELECT * FROM work_items WHERE id = ?').get(id) as Record<string, unknown>;
  return { db, chatgpt, pb, submit, note, neighbours, row };
}

describe('Build 2: why work was set aside or withdrawn', () => {
  it("holds carry a code (the worker's, or read from its reason) and are counted per task", () => {
    const { db, chatgpt, note, row } = setup();
    const a = note('Launch', 'We will launch in May.');
    const w1 = createWorkItem(db, COMMIT_TASK, [a], false, { record_id: a, basis: 'x' });
    const w2 = createWorkItem(db, COMMIT_TASK, [a], false, { record_id: a, basis: 'y' });
    expect(holdWork(db, chatgpt, w1, 'The supplied record is truncated after the first section.').status).toBe('held');
    expect(holdWork(db, chatgpt, w2, 'Something else entirely.', Date.now(), 'duplicate').status).toBe('held');
    expect(row(w1).hold_code).toBe('too_long');
    expect(row(w2).hold_code).toBe('duplicate');
    const y = workYield(db).tasks.find((t) => t.task === COMMIT_TASK)!;
    expect(y).toMatchObject({ held: 2, held_by: { too_long: 1, duplicate: 1 } });
    expect(workYield(db).connections[0]).toMatchObject({ name: 'ChatGPT', held: 2 });
  });

  it('reads codes from reasons the way the worker report gave them', () => {
    expect(holdCodeOf('All six supplied records are truncated, so a complete assessment cannot be made.')).toBe('too_long');
    expect(holdCodeOf('The same four records were just checked together in result rec_x; this would duplicate it.')).toBe('duplicate');
    expect(holdCodeOf('The supplied record does not establish whether the uninstall later succeeded.')).toBe('status_unknown');
    expect(holdCodeOf("Both records concern another project, not TensorSquare's current state.")).toBe('wrong_project');
    expect(holdCodeOf('No reason that fits.')).toBe('other');
  });

  it('withdrawn work records why', () => {
    const { db, row } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: 'A long working session, message after message. '.repeat(160), originKind: 'source' });
    scheduleDigests(db);
    const [w] = db.prepare("SELECT id FROM work_items WHERE task = ? AND status = 'pending'").all(DIGEST_TASK) as { id: string }[];
    ownerEditRecord(db, rec, { bodyMd: 'A changed session, message after message. '.repeat(160), note: 'edit' });
    scheduleDigests(db);
    expect(row(w!.id)).toMatchObject({ status: 'cancelled', cancel_reason: 'input_changed' });
    expect(workYield(db).tasks.find((t) => t.task === DIGEST_TASK)!.cancelled_by).toEqual({ input_changed: 1 });
  });
});

describe('Build 2: what work yields', () => {
  it('counts results that found nothing, rejections and waits; groups runs and keeps their notes', () => {
    const { db, chatgpt, note, neighbours, submit, row } = setup();
    const a = note('Launch date', 'Launch is on 12 May.');
    const b = note('Launch plan', 'Launch is on 2 June.');
    neighbours(a, b);
    scheduleConflictChecks(db);
    const [w] = db.prepare("SELECT id FROM work_items WHERE task = ? AND status = 'pending'").all(CONFLICTS_TASK) as { id: string }[];
    expect(submit(CONFLICTS_TASK, w!.id, { title: 'No contradictions: launch', summary_md: 'None. [rec_0123456789abcdefghjkmnpqrs]' }).status).toBe('rejected');
    expect(submit(CONFLICTS_TASK, w!.id, { title: 'No contradictions: launch', summary_md: `None. [${a}]` }).status).toBe('accepted');
    expect(row(w!.id).result_empty).toBe(1);
    const c = note('Call', 'Ana will send the quote by Friday.');
    const cw = createWorkItem(db, COMMIT_TASK, [c], false, { record_id: c, basis: 'b' });
    expect(submit(COMMIT_TASK, cw, { title: 'No commitments: call', summary_md: `None. [${c}]`, items: [], people: [] }).status).toBe('accepted');
    expect(row(cw).result_empty).toBe(1);
    expect(reportRun(db, chatgpt.id, 'Did two items; nothing set aside.')).toEqual({ status: 'saved' });
    expect(reportRun(db, chatgpt.id, `token ghp_${'a'.repeat(36)}`).status).toBe('rejected');
    const y = workYield(db);
    expect(y.tasks.find((t) => t.task === CONFLICTS_TASK)).toMatchObject({ done: 1, empty: 1, rejected: 1 });
    expect(y.connections[0]).toMatchObject({ name: 'ChatGPT', accepted: 2, rejected: 1 });
    expect(y.runs).toHaveLength(1);
    expect(y.runs[0]).toMatchObject({ name: 'ChatGPT', accepted: 2, rejected: 1, notes: ['Did two items; nothing set aside.'] });
  });

  it('a share of empty results is known once enough are done', () => {
    const { db, note } = setup();
    const a = note('A', 'x');
    expect(emptyShare(db, CONFLICTS_TASK)).toBeNull();
    for (let i = 0; i < 40; i++) {
      const w = createWorkItem(db, CONFLICTS_TASK, [a], false, {});
      db.prepare("UPDATE work_items SET status = 'done', result_empty = ?, completed_at = ? WHERE id = ?").run(i < 38 ? 1 : 0, new Date(Date.now() + i).toISOString(), w);
    }
    expect(emptyShare(db, CONFLICTS_TASK)).toBe(0.95);
  });
});

describe('Build 2: the screens', () => {
  it('a never-read note with no commitment wording is skipped (or audited); one with wording is read', () => {
    const { db, note } = setup();
    const plain = Array.from({ length: 30 }, (_, i) => note(`Colour ${i}`, `The walls in room ${'abcdefghij'[i % 10]} look nice in the afternoon light, quite calm overall. `.repeat(4)));
    const wording = note('Call', 'Ana will send the revised quote by Friday, and we agreed to keep the price. '.repeat(4));
    scheduleCommitments(db);
    const queued = (db.prepare("SELECT json_extract(params, '$.record_id') AS r, json_extract(params, '$.screen') AS s FROM work_items WHERE task = ? AND status = 'pending'").all(COMMIT_TASK) as { r: string; s: string | null }[]);
    expect(queued.find((q) => q.r === wording)?.s).toBeNull();
    const audited = queued.filter((q) => q.s === 'audit').map((q) => q.r);
    const skipped = (db.prepare("SELECT record_id FROM screen_log WHERE task = ? AND outcome = 'skipped'").all(COMMIT_TASK) as { record_id: string }[]).map((r) => r.record_id);
    expect(audited.length + skipped.length).toBe(plain.length);
    expect(audited.every((id) => plain.includes(id))).toBe(true);
    expect(scheduleCommitments(db)).toEqual([]); // skipped ones are remembered as read
    // An audit is done as any other item; the worker isn't told.
    if (audited.length) expect(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'commitments'), 10).items.every((i) => !('screen' in (i.params ?? {})))).toBe(true);
  });

  it('records with no facts between them are not checked for contradictions (unless audited)', () => {
    const { db, note, neighbours } = setup();
    const a = note('Mood', 'A calm and pleasant feeling overall.');
    const b = note('Mood again', 'Calm, pleasant, quiet.');
    neighbours(a, b);
    const queued = scheduleConflictChecks(db);
    const logged = db.prepare('SELECT outcome FROM screen_log WHERE task = ?').all(CONFLICTS_TASK) as { outcome: string }[];
    expect(logged.length).toBeGreaterThanOrEqual(1);
    expect(queued.length).toBe(logged.filter((l) => l.outcome === 'audit').length);
    expect(screenAudits('rec_x', 'b')).toBe(screenAudits('rec_x', 'b'));
  });
});

describe('Build 2: spot checks', () => {
  it('five AI results a day; right confirms, wrong disputes, each counted once', () => {
    const { db, chatgpt } = setup();
    const made = Array.from({ length: 7 }, (_, i) =>
      insertRecord(db, { kind: 'derived', type: 'summary', title: `Summary ${i}`, source: 'chatgpt', bodyMd: `Summary text ${i}.`, originKind: 'ai', originPrincipalId: chatgpt.id }),
    );
    const today = spotCheckToday(db);
    expect(today.items).toHaveLength(5);
    expect(spotCheckToday(db).items.map((s) => s.id)).toEqual(today.items.map((s) => s.id)); // the same five all day
    const [s0, s1, s2] = today.items;
    judgeSpot(db, s0!.id, 'right', s0!.revision_id, s0!.shown);
    judgeSpot(db, s1!.id, 'wrong', s1!.revision_id, s1!.shown);
    judgeSpot(db, s2!.id, 'skip', null);
    expect(getRecord(db, s0!.id)!.review_state).toBe('confirmed');
    expect(getRecord(db, s1!.id)!.review_state).toBe('disputed');
    expect(getRecord(db, s2!.id)!.review_state).toBe('unreviewed');
    expect(() => judgeSpot(db, s0!.id, 'wrong', s0!.revision_id, s0!.shown)).toThrow(/Already/);
    expect(spotCheckToday(db)).toMatchObject({ done_today: 3 });
    expect(spotCheckToday(db).items).toHaveLength(2);
    expect(workYield(db).tasks.find((t) => t.task === 'other')?.spot).toEqual({ right: 1, wrong: 1 });
    expect(made).toHaveLength(7);
  });
});

describe('Build 2: priorities', () => {
  it('a worker asking for any work gets what the owner waits for first', () => {
    const { db, chatgpt, note } = setup();
    const a = note('Launch', 'Launch in May.');
    createWorkItem(db, CONFLICTS_TASK, [a], false, { record_id: a });
    expect(nextTask(db, ['conflicts', 'answer', 'commitments'], chatgpt)).toBe('conflicts');
    createWorkItem(db, 'answer', [a], false, { question: 'When?' });
    expect(nextTask(db, ['conflicts', 'answer', 'commitments'], chatgpt)).toBe('answer');
    expect(nextTask(db, ['commitments'], chatgpt)).toBeNull();
  });
});

describe('Build 2: bot index updates', () => {
  it('a few changed records update the index; it may cite what the last one cited, as it was', () => {
    const { db, chatgpt, note, submit, row } = setup();
    const p = createPrincipal(db, { kind: 'agent', name: 'Juno' });
    setPrincipalPolicy(db, p.id, null, JSON.stringify(presetPolicy('personal', 'Juno inbox', true)));
    saveProfile(db, p.id, { platform: 'chatgpt-dot', purpose: 'Personal agent', index_brief: null });
    const bot = getPrincipal(db, p.id)!;
    const a = note('Launch', 'Launch in May.');
    const b = note('Pricing', 'Pricing is 12k.');
    const first = queueIndex(db, bot, 'first index')!;
    expect(submit('bot-index', first, { title: 'TensorBank index for Juno', summary_md: `- Launch [${a}]\n- Pricing [${b}]` }).status).toBe('accepted');
    // The first index was asked for after a and b last changed; c arrives after it.
    db.prepare("UPDATE work_items SET created_at = '2021-01-01T00:00:00.000Z' WHERE id = ?").run(first);
    db.prepare("UPDATE records SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id IN (?, ?)").run(a, b);
    const c = note('Hiring', 'Hiring two people.');
    const upd = queueIndex(db, bot, 'records changed')!;
    const params = JSON.parse(row(upd).params as string) as Record<string, unknown>;
    expect(params.mode).toBe('update');
    expect(JSON.parse(row(upd).input_record_ids as string)).toContain(c);
    expect(Object.keys(params.prev_fp as object).sort()).toEqual([a, b].sort());
    const item = nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'bot-index'), 1, { workId: upd }).items[0]!;
    expect(item.params).toMatchObject({ mode: 'update', previous_index_md: expect.stringContaining(a) });
    expect(item.params).not.toHaveProperty('prev_fp');
    // A carried record changed before the update is written: the request is out of date and asked for again.
    ownerEditRecord(db, b, { bodyMd: 'Pricing is 15k.', note: 'edit' });
    expect(submit('bot-index', upd, { title: 'TensorBank index for Juno', summary_md: `- Launch [${a}]\n- Hiring [${c}]` }).status).toBe('rejected');
    expect(row(upd).status).toBe('cancelled');
    const again = db.prepare("SELECT id FROM work_items WHERE task = 'bot-index' AND status = 'pending'").get() as { id: string };
    expect(submit('bot-index', again.id, { title: 'TensorBank index for Juno', summary_md: `- Launch [${a}]\n- Pricing [${b}]\n- Hiring [${c}]` }).status).toBe('accepted');
    expect(chatgpt).toBeTruthy();
  });
});

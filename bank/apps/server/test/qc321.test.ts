import { describe, expect, it } from 'vitest';
import { presetPolicy } from '../src/agents.js';
import { queueIndex, saveProfile } from '../src/botindex.js';
import { COMMIT_TASK, scheduleCommitments } from '../src/commitments.js';
import { repairWithdrawnConfirmations } from '../src/db/migrations.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { getRecord, insertRecord, ownerEditRecord, setLifecycle } from '../src/records.js';
import { createWorkItem, holdWork, submitResult } from '../src/work.js';
import { judgeSpot, reportRun, spotCheckToday, workYield } from '../src/yield.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function setup() {
  const deps = makeDeps();
  const { db } = deps;
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const submit = (task: string, workId: string, extra: Record<string, unknown> & { title: string; summary_md: string }) =>
    submitResult(db, loadPlaybook(PLAYBOOKS_DIR, task), chatgpt, { work_id: workId, playbook_version: loadPlaybook(PLAYBOOKS_DIR, task).version, model: 'gpt-6.1-sol', ...extra });
  const note = (title: string, body: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: body, originKind: 'owner', project: 'Orbit' });
  const row = (id: string) => db.prepare('SELECT * FROM work_items WHERE id = ?').get(id) as Record<string, unknown>;
  return { ...deps, chatgpt, submit, note, row };
}

describe('QC321', () => {
  it('an index is updated only while everything the last one was written from is still what the bot reads', () => {
    const { db, note, submit, row } = setup();
    const p = createPrincipal(db, { kind: 'agent', name: 'Juno' });
    setPrincipalPolicy(db, p.id, null, JSON.stringify(presetPolicy('personal', 'Juno inbox', true)));
    saveProfile(db, p.id, { platform: 'chatgpt-dot', purpose: 'Personal agent', index_brief: null });
    const bot = getPrincipal(db, p.id)!;
    const a = note('Launch', 'Launch in May.');
    const b = note('Pricing', 'Pricing is 12k.');
    const first = queueIndex(db, bot, 'first index')!;
    expect(submit('bot-index', first, { title: 'TensorBank index for Juno', summary_md: `- Launch [${a}]` }).status).toBe('accepted');
    db.prepare("UPDATE work_items SET created_at = '2021-01-01T00:00:00.000Z' WHERE id = ?").run(first);
    db.prepare("UPDATE records SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id IN (?, ?)").run(a, b);
    setLifecycle(db, b, 'archived'); // uncited, but the last index was written knowing of it
    note('Hiring', 'Hiring two people.');
    const next = queueIndex(db, bot, 'records changed')!;
    expect(JSON.parse(row(next).params as string).mode).toBeUndefined(); // written anew
  });

  it("purging a record clears run notes written while it existed; the run's counts stay", () => {
    const { db, config, chatgpt, note } = setup();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc321-a-'));
    config.backupsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc321-b-'));
    db.prepare("INSERT INTO worker_notes (principal_id, summary, at) VALUES (?, 'An older note.', '2020-01-01T00:00:00.000Z')").run(chatgpt.id);
    const a = note('Secret plan', 'The plan.');
    const w = createWorkItem(db, 'summarize', [a], false, { question: 'x' });
    expect(holdWork(db, chatgpt, w, 'Cut short.').status).toBe('held'); // a run under way
    expect(reportRun(db, chatgpt.id, 'Set aside the reading of "Secret plan": cut short.').status).toBe('saved');
    requestDeletion(db, [a]);
    purgeDeletions(db, config);
    const notes = (db.prepare('SELECT summary FROM worker_notes ORDER BY at').all() as { summary: string }[]).map((n) => n.summary);
    expect(notes).toEqual(['An older note.', 'Removed with a deleted record.']);
    fs.rmSync(config.artifactsDir, { recursive: true, force: true });
    fs.rmSync(config.backupsDir, { recursive: true, force: true });
  });

  it('the repair also catches a result submitted after a withdrawal from work queued before it', () => {
    const { db, chatgpt } = setup();
    db.prepare("UPDATE schema_migrations SET applied_at = '2026-10-27T00:00:00.000Z' WHERE version = 160").run();
    const x = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch is in May.', originKind: 'owner' });
    const r = insertRecord(db, { kind: 'derived', type: 'brief', title: 'Brief', source: 'chatgpt', bodyMd: `Launch in May. [${x}]`, originKind: 'ai', originPrincipalId: chatgpt.id });
    db.prepare("INSERT INTO edges (id, src_id, dst_id, rel, created_at) VALUES ('edg_q321', ?, ?, 'derived_from', 'x')").run(r, x);
    const w = createWorkItem(db, 'brief', [x], false, {});
    db.prepare("UPDATE work_items SET status = 'done', result_record_id = ?, created_at = '2026-10-28T02:00:00.000Z' WHERE id = ?").run(r, w);
    db.prepare("UPDATE records SET review_state = 'unreviewed', verified_at = '2026-10-28T01:00:00.000Z' WHERE id = ?").run(x);
    db.prepare("INSERT INTO review_events (record_id, state, at) VALUES (?, 'confirmed', '2026-10-28T01:00:00.000Z'), (?, 'unreviewed', '2026-10-28T03:00:00.000Z')").run(x, x);
    db.prepare("UPDATE records SET created_at = '2026-10-28T04:00:00.000Z', stale = 0 WHERE id = ?").run(r); // submitted after the withdrawal
    expect(repairWithdrawnConfirmations(db).stale).toBe(1);
    expect(getRecord(db, r)!.stale).toBe(1);
  });

  it('the commitments screen reads notes about people too; a reading that found only people found something', () => {
    const { db, note, submit, row } = setup();
    const contact = note('Our accountant', 'Maria Lopez handles the books for the studio. Quiet, careful, reliable work every quarter. '.repeat(3));
    const plain = note('Colours', 'The walls look nice in the afternoon light, quite calm overall. '.repeat(4));
    scheduleCommitments(db);
    const queued = (db.prepare("SELECT id, json_extract(params, '$.record_id') AS r, json_extract(params, '$.screen') AS s FROM work_items WHERE task = ? AND status = 'pending'").all(COMMIT_TASK) as { id: string; r: string; s: string | null }[]);
    const c = queued.find((q) => q.r === contact)!;
    expect(c.s).toBeNull();
    expect(queued.find((q) => q.r === plain)?.s ?? 'skipped').not.toBeNull();
    const out = submit(COMMIT_TASK, c.id, { title: 'No commitments: accountant', summary_md: `People only. [${contact}]`, items: [], people: [{ kind: 'person', name: 'Maria Lopez', role: 'accountant', quote: 'Maria Lopez handles the books' }] });
    expect(out.status).toBe('accepted');
    expect(row(c.id).result_empty).toBe(0);
  });

  it('a spot-check verdict is for the version shown; findings, not empty checks, are offered', () => {
    const { db, chatgpt, note, submit } = setup();
    const s = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Summary', source: 'chatgpt', bodyMd: 'Launch in May.', originKind: 'ai', originPrincipalId: chatgpt.id });
    const a = note('Launch', 'Ana will send the quote by Friday; launch on 12 May.');
    const w = createWorkItem(db, COMMIT_TASK, [a], false, { record_id: a, basis: 'b' });
    const reading = submit(COMMIT_TASK, w, { title: 'Commitments: launch', summary_md: `One item. [${a}]`, items: [{ kind: 'commitment', text: 'Send the quote', who: 'Ana', quote: 'Ana will send the quote by Friday' }], people: [] }) as { record_id: string };
    insertRecord(db, { kind: 'derived', type: 'conflict-report', title: 'No contradictions: launch', source: 'chatgpt', bodyMd: `None. [${a}]`, originKind: 'ai' });
    const found = insertRecord(db, { kind: 'derived', type: 'conflict-report', title: 'Contradictions: launch', source: 'chatgpt', bodyMd: `May vs June [${a}]`, originKind: 'ai' });
    const ids = spotCheckToday(db).items.map((i) => i.id).sort();
    expect(ids).toEqual([s, reading.record_id, found].sort());
    expect(spotCheckToday(db).items.find((i) => i.id === reading.record_id)!.excerpt).toContain('commitment: Send the quote (Ana)');
    const shown = spotCheckToday(db).items.find((i) => i.id === s)!;
    ownerEditRecord(db, s, { bodyMd: 'Launch in June.', note: 'edit' });
    expect(() => judgeSpot(db, s, 'right', shown.revision_id, shown.shown)).toThrow(/changed since/);
    expect(getRecord(db, s)!.review_state).toBe('unreviewed');
    expect(workYield(db).tasks).toBeTruthy();
  });
});

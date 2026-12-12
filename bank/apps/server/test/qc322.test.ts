import { describe, expect, it } from 'vitest';
import { presetPolicy } from '../src/agents.js';
import { queueIndex, saveProfile } from '../src/botindex.js';
import { COMMIT_TASK, scheduleCommitments } from '../src/commitments.js';
import { MIGRATIONS, repairIndexUpdates } from '../src/db/migrations.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { insertRecord, setReviewState } from '../src/records.js';
import { createWorkItem, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function setup() {
  const { db } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const submit = (task: string, workId: string, extra: Record<string, unknown> & { title: string; summary_md: string }) =>
    submitResult(db, loadPlaybook(PLAYBOOKS_DIR, task), chatgpt, { work_id: workId, playbook_version: loadPlaybook(PLAYBOOKS_DIR, task).version, model: 'gpt-6.1-sol', ...extra });
  const note = (title: string, body: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: body, originKind: 'owner', project: 'Orbit' });
  const juno = () => {
    const p = createPrincipal(db, { kind: 'agent', name: 'Juno' });
    setPrincipalPolicy(db, p.id, null, JSON.stringify(presetPolicy('personal', 'Juno inbox', true)));
    saveProfile(db, p.id, { platform: 'chatgpt-dot', purpose: 'Personal agent', index_brief: null });
    return getPrincipal(db, p.id)!;
  };
  const migration168 = () => db.exec(MIGRATIONS.find((m) => m.version === 168)!.sql);
  return { db, chatgpt, submit, note, juno, migration168 };
}

describe('QC322', () => {
  it("a stored index update depends on what the index it updated was written from; one that can't be proven goes", () => {
    const { db, juno } = setup();
    const bot = juno();
    const ins = (id: string, inputs: string[], mode: string | null, at: string) => {
      db.prepare("INSERT INTO work_items (id, task, status, input_record_ids, is_fixture, params, created_at, updated_at) VALUES (?, 'bot-index', 'done', '[]', 0, ?, ?, ?)").run(`wrk_${id}`, JSON.stringify(mode ? { mode } : {}), at, at);
      db.prepare("INSERT INTO bot_indexes (id, principal_id, work_item_id, title, body_md, input_ids, basis, model_reported, playbook_version, created_at) VALUES (?, ?, ?, 't', 'b', ?, 'x', 'm', 3, ?)").run(id, bot.id, `wrk_${id}`, JSON.stringify(inputs), at);
    };
    ins('bix_orphan', ['rec_x'], 'update', '2026-10-01T00:00:00.000Z'); // an update with no index before it kept
    ins('bix_full', ['rec_a', 'rec_b'], null, '2026-10-02T00:00:00.000Z');
    ins('bix_up1', ['rec_c'], 'update', '2026-10-03T00:00:00.000Z');
    ins('bix_up2', ['rec_d'], 'update', '2026-10-04T00:00:00.000Z');
    expect(repairIndexUpdates(db)).toEqual({ repaired: 2, removed: 1 });
    const ids = (id: string) => (JSON.parse((db.prepare('SELECT input_ids FROM bot_indexes WHERE id = ?').get(id) as { input_ids: string }).input_ids) as string[]).sort();
    expect(ids('bix_up1')).toEqual(['rec_a', 'rec_b', 'rec_c']);
    expect(ids('bix_up2')).toEqual(['rec_a', 'rec_b', 'rec_c', 'rec_d']);
    expect(db.prepare("SELECT 1 FROM bot_indexes WHERE id = 'bix_orphan'").get()).toBeUndefined();
  });

  it("an update carrying a confirmed record's claims is out of date once that confirmation is withdrawn", () => {
    const { db, note, submit, juno } = setup();
    const bot = juno();
    const a = note('Launch', 'Launch in May.');
    setReviewState(db, a, 'confirmed');
    const first = queueIndex(db, bot, 'first index')!;
    expect(submit('bot-index', first, { title: 'TensorBank index for Juno', summary_md: `- Launch [${a}]` }).status).toBe('accepted');
    db.prepare("UPDATE work_items SET created_at = '2021-01-01T00:00:00.000Z' WHERE id = ?").run(first);
    db.prepare("UPDATE records SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(a);
    const c = note('Hiring', 'Hiring two people.');
    const upd = queueIndex(db, bot, 'records changed')!;
    setReviewState(db, a, 'unreviewed');
    expect(submit('bot-index', upd, { title: 'TensorBank index for Juno', summary_md: `- Launch [${a}]\n- Hiring [${c}]` }).status).toBe('rejected');
  });

  it('migration 168: notes since a purged record, records skipped by the old screen, legacy empty counts', () => {
    const { db, chatgpt, note, migration168 } = setup();
    const gone = note('Gone', 'x');
    db.prepare("UPDATE records SET lifecycle_state = 'deleted', created_at = '2026-10-20T00:00:00.000Z' WHERE id = ?").run(gone);
    db.prepare("INSERT INTO deletions (record_id, requested_at, status) VALUES (?, 'x', 'done')").run(gone);
    db.prepare("INSERT INTO worker_notes (principal_id, summary, at) VALUES (?, 'Old.', '2026-10-01T00:00:00.000Z'), (?, 'Quoted Gone.', '2026-10-21T00:00:00.000Z')").run(chatgpt.id, chatgpt.id);
    const contact = note('Our accountant', 'Maria Lopez handles the books for the studio. Quiet, careful, reliable work every quarter. '.repeat(3));
    scheduleCommitments(db); // as the new screen reads it: queued
    db.prepare("UPDATE work_items SET status = 'cancelled' WHERE task = ?").run(COMMIT_TASK);
    // As the old screen left it: skipped, read as nothing to find.
    db.prepare("INSERT OR REPLACE INTO commitment_runs (record_id, basis, result_record_id, updated_at) VALUES (?, 'v2:old', NULL, 'x')").run(contact);
    db.prepare("INSERT INTO screen_log (task, record_id, outcome, at) VALUES ('commitments', ?, 'skipped', 'x')").run(contact);
    const legacy = createWorkItem(db, COMMIT_TASK, [contact], false, {});
    db.prepare("UPDATE work_items SET status = 'done', result_empty = 1, completed_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(legacy);
    migration168();
    expect((db.prepare('SELECT summary FROM worker_notes ORDER BY at').all() as { summary: string }[]).map((n) => n.summary)).toEqual(['Old.', 'Removed with a deleted record.']);
    expect(scheduleCommitments(db)).toHaveLength(1); // the contact note is read
    expect((db.prepare('SELECT result_empty FROM work_items WHERE id = ?').get(legacy) as { result_empty: number | null }).result_empty).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { createWorkItem, holdWork, nextWork, pendingCount, returnWork } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function setup() {
  const { db, config } = makeDeps();
  const app = getPrincipal(db, createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' }).id)!;
  const rec = (t: string) => insertRecord(db, { kind: 'source', type: 'note', title: t, source: 'manual', bodyMd: `${t}.`, originKind: 'owner', reviewState: 'confirmed' });
  const a = createWorkItem(db, 'summarize', [rec('A')]);
  const b = createWorkItem(db, 'summarize', [rec('B')]);
  db.prepare("UPDATE work_items SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(a); // a is the oldest
  const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
  const next = () => nextWork(db, pb, 1, { principal: app }).items.map((i) => i.work_id);
  return { db, config, app, a, b, next, rec };
}

describe('setting work aside', () => {
  it('lets the queue move past an item a worker can\'t do, and brings it back after a day', () => {
    const { db, app, a, b, next } = setup();
    expect(next()).toEqual([a]);
    expect(holdWork(db, app, a, 'Its source is cut short.')).toMatchObject({ status: 'held', needs_owner: false });
    expect(next()).toEqual([b]);
    expect(pendingCount(db, 'summarize', app)).toBe(1);
    // Asked for by id (the owner's own request), it is still handed out.
    expect(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'summarize'), 1, { principal: app, workId: a }).items.map((i) => i.work_id)).toEqual([a]);
    // A day later it is back, first in line.
    db.prepare("UPDATE work_items SET held_until = '2026-01-02T00:00:00.000Z' WHERE id = ?").run(a);
    expect(next()).toEqual([a]);
    expect(db.prepare("SELECT hold_reason, hold_count, held_by FROM work_items WHERE id = ?").get(a)).toEqual({ hold_reason: 'Its source is cut short.', hold_count: 1, held_by: app.id });
    expect(db.prepare("SELECT outcome FROM audit_log WHERE action = 'work.hold' AND target = ?").get(a)).toEqual({ outcome: 'ok' });
  });

  it('the third time, waits for the owner, who can return it', () => {
    const { db, app, a, next } = setup();
    for (let i = 0; i < 2; i++) {
      holdWork(db, app, a, 'Unclear.');
      db.prepare("UPDATE work_items SET held_until = '2026-01-02T00:00:00.000Z' WHERE id = ?").run(a);
    }
    expect(holdWork(db, app, a, 'Still unclear.')).toMatchObject({ status: 'held', needs_owner: true, held_until: expect.stringMatching(/^9999/) });
    expect(next()).not.toContain(a);
    expect(returnWork(db, a)).toBe(true);
    expect(next()).toEqual([a]);
    expect(returnWork(db, a)).toBe(false); // not held now
  });

  it('refuses a reason holding a credential, an empty one, and items this connection can\'t do', () => {
    const { db, app, a } = setup();
    expect(holdWork(db, app, a, 'key ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8')).toMatchObject({ status: 'rejected' });
    expect(holdWork(db, app, a, '  ')).toMatchObject({ status: 'rejected' });
    const bot = getPrincipal(db, createPrincipal(db, { kind: 'agent', name: 'Fenna' }).id)!;
    expect(holdWork(db, bot, a, 'Not mine.')).toMatchObject({ status: 'rejected' });
    expect(holdWork(db, app, 'wrk_missing', 'Gone.')).toMatchObject({ status: 'rejected' });
    db.prepare("UPDATE work_items SET status = 'done' WHERE id = ?").run(a);
    expect(holdWork(db, app, a, 'Done already.')).toMatchObject({ status: 'rejected' });
  });

  it('a connection the owner limited can set aside only work it may read (QC311-1)', () => {
    const { db, a } = setup();
    const codex = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const secret = createWorkItem(db, 'summarize', [insertRecord(db, { kind: 'source', type: 'note', title: 'Budget', source: 'manual', project: 'Finance', bodyMd: 'The budget.', originKind: 'owner', reviewState: 'confirmed' })]);
    db.prepare('UPDATE principals SET read_limits = ? WHERE id = ?').run(JSON.stringify([{ field: 'project', value: 'Finance' }]), codex.id);
    const limited = getPrincipal(db, codex.id)!;
    // The same refusal as for an item that doesn't exist: it never learns the hidden one is pending.
    expect(holdWork(db, limited, secret, 'Not sure.')).toEqual(holdWork(db, limited, 'wrk_missing', 'Not sure.'));
    expect(db.prepare('SELECT held_until FROM work_items WHERE id = ?').get(secret)).toEqual({ held_until: null });
    expect(holdWork(db, limited, a, 'Its source is cut short.')).toMatchObject({ status: 'held' });
  });

  it('deleting a record removes a reason that may quote it, and keeps the hold (QC311-4)', () => {
    const { db, config, app, a } = setup();
    holdWork(db, app, a, 'It says the launch moves to May.');
    const input = (JSON.parse((db.prepare('SELECT input_record_ids AS i FROM work_items WHERE id = ?').get(a) as { i: string }).i) as string[])[0]!;
    requestDeletion(db, [input]);
    purgeDeletions(db, config);
    const row = db.prepare('SELECT hold_reason, held_until FROM work_items WHERE id = ?').get(a) as { hold_reason: string; held_until: string | null };
    expect(row.hold_reason).not.toContain('launch');
    expect(row.held_until).not.toBeNull();
  });

  it('a reason goes once the item leaves the queue, whichever way (QC312-2)', () => {
    const { db, app, a, b } = setup();
    holdWork(db, app, a, 'It quotes the launch date.');
    holdWork(db, app, b, 'It quotes the budget.');
    db.prepare("UPDATE work_items SET status = 'cancelled' WHERE id = ?").run(a);
    db.prepare("UPDATE work_items SET status = 'done' WHERE id = ?").run(b);
    expect(db.prepare('SELECT hold_reason, hold_count, held_by FROM work_items WHERE id IN (?, ?) ORDER BY id').all(a, b)).toEqual([
      { hold_reason: null, hold_count: 1, held_by: app.id },
      { hold_reason: null, hold_count: 1, held_by: app.id },
    ]);
  });
});
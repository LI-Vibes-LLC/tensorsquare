import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/db.js';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, type Principal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { applyPendingRestore, finishRestore, requestActivation, stageRestore } from '../src/restore.js';
import { createWorkItem, holdWork, nextTask, nextWork, pendingCount, returnWork, submitResult, WORK_LEASE, workOfferedTo } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

// The lease on Bank work (work.ts WORK_LEASE): an item handed to one connection is not handed to, or counted for, another
// until its hold lapses; a result that arrives after the hold lapsed adds nothing twice.

const T0 = Date.parse('2026-11-21T12:00:00.000Z');

afterEach(() => {
  vi.useRealTimers();
});

function at(ms: number): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(ms);
}

function setup(kinds: Principal['kind'][] = ['chatgpt', 'assistant']) {
  const { db } = makeDeps();
  const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
  const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch plan', source: 'manual', bodyMd: 'Launch notes for the spring.', originKind: 'owner', reviewState: 'confirmed' });
  const workers = kinds.map((kind, i) => createPrincipal(db, { kind, name: `Worker ${i + 1}` }));
  return { db, pb, rec, workers };
}

function result(pb: ReturnType<typeof loadPlaybook>, workId: string, rec: string, model: string) {
  return { work_id: workId, playbook_version: pb.version, model, title: 'Launch summary', summary_md: `## Outcome\nWhat it says. [${rec}]` };
}

const ids = (b: { items: { work_id: string }[] }) => b.items.map((i) => i.work_id);

describe('the lease on Bank work', () => {
  it('an item handed to one connection is not handed to another, by task or by id, nor counted for it', () => {
    at(T0);
    const { db, pb, rec, workers } = setup();
    const [a, b] = workers as [Principal, Principal];
    const w = createWorkItem(db, 'summarize', [rec]);
    const first = nextWork(db, pb, 1, { principal: a });
    expect(ids(first)).toEqual([w]);
    expect(first.lease_expires_at).toBe(new Date(T0 + WORK_LEASE.ms).toISOString());
    // Every way another connection could reach it: by task, by id, the count it is told of, "auto", the offer check.
    expect(ids(nextWork(db, pb, 3, { principal: b }))).toEqual([]);
    expect(ids(nextWork(db, pb, 1, { principal: b, workId: w }))).toEqual([]);
    expect(pendingCount(db, 'summarize', b)).toBe(0);
    expect(nextTask(db, ['summarize'], b)).toBeNull();
    expect(workOfferedTo(db, w, b)).toBe(false);
    // The holder still sees it, and is handed it again, its hold starting again.
    expect(pendingCount(db, 'summarize', a)).toBe(1);
    expect(workOfferedTo(db, w, a)).toBe(true);
    at(T0 + 10 * 60_000);
    expect(nextWork(db, pb, 1, { principal: a, workId: w }).lease_expires_at).toBe(new Date(T0 + 10 * 60_000 + WORK_LEASE.ms).toISOString());
    // The owner's own count (no connection) still counts it as waiting.
    expect(pendingCount(db, 'summarize')).toBe(1);
  });

  it('a later item is handed to the other connection, so a held one never blocks the queue', () => {
    at(T0);
    const { db, pb, rec, workers } = setup();
    const [a, b] = workers as [Principal, Principal];
    const w1 = createWorkItem(db, 'summarize', [rec]);
    at(T0 + 1);
    const w2 = createWorkItem(db, 'summarize', [rec]);
    expect(ids(nextWork(db, pb, 1, { principal: a }))).toEqual([w1]);
    expect(ids(nextWork(db, pb, 1, { principal: b }))).toEqual([w2]);
    expect(ids(nextWork(db, pb, 5, { principal: a }))).toEqual([w1]);
  });

  it('a lapsed hold is offered again; the late result is accepted once and the second gets already_completed', () => {
    at(T0);
    const { db, pb, rec, workers } = setup();
    const [a, b] = workers as [Principal, Principal];
    const w = createWorkItem(db, 'summarize', [rec]);
    expect(ids(nextWork(db, pb, 1, { principal: a }))).toEqual([w]);
    at(T0 + WORK_LEASE.ms - 1);
    expect(ids(nextWork(db, pb, 1, { principal: b }))).toEqual([]);
    at(T0 + WORK_LEASE.ms);
    expect(ids(nextWork(db, pb, 1, { principal: b }))).toEqual([w]);
    // Now b holds it; a, whose hold lapsed, is not handed it again meanwhile.
    expect(ids(nextWork(db, pb, 1, { principal: a, workId: w }))).toEqual([]);
    // a's result arrives late: accepted (it finished first). b's then adds nothing.
    const late = submitResult(db, pb, a, result(pb, w, rec, 'model-a'));
    expect(late.status).toBe('accepted');
    const second = submitResult(db, pb, b, result(pb, w, rec, 'model-b'));
    expect(second).toMatchObject({ status: 'already_completed', work_id: w, record_id: (late as { record_id: string }).record_id });
    expect((db.prepare("SELECT COUNT(*) AS n FROM work_submissions WHERE work_item_id = ? AND outcome = 'accepted'").get(w) as { n: number }).n).toBe(1);
    expect((db.prepare("SELECT COUNT(*) AS n FROM records WHERE kind <> 'source'").get() as { n: number }).n).toBe(1);
    // Done work is handed to no one.
    expect(ids(nextWork(db, pb, 1, { principal: b, workId: w }))).toEqual([]);
  });

  it('a result after a lapsed hold that no one took is accepted as before', () => {
    at(T0);
    const { db, pb, rec, workers } = setup();
    const [a] = workers as [Principal];
    const w = createWorkItem(db, 'summarize', [rec]);
    nextWork(db, pb, 1, { principal: a });
    at(T0 + 3 * WORK_LEASE.ms);
    expect(submitResult(db, pb, a, result(pb, w, rec, 'model-a')).status).toBe('accepted');
  });

  it('a holder disabled or removed holds nothing: the item is free at once', () => {
    for (const how of ['disabled', 'removed'] as const) {
      at(T0);
      const { db, pb, rec, workers } = setup();
      const [a, b] = workers as [Principal, Principal];
      const w = createWorkItem(db, 'summarize', [rec]);
      nextWork(db, pb, 1, { principal: a });
      if (how === 'disabled') db.prepare("UPDATE principals SET status = 'disabled' WHERE id = ?").run(a.id);
      else db.prepare('UPDATE principals SET removed_at = ? WHERE id = ?').run(new Date(T0).toISOString(), a.id);
      expect(ids(nextWork(db, pb, 1, { principal: b })), how).toEqual([w]);
    }
  });

  it('only the holder may set a held item aside; setting it aside or returning it ends the hold', () => {
    at(T0);
    const { db, pb, rec, workers } = setup();
    const [a, b] = workers as [Principal, Principal];
    const w = createWorkItem(db, 'summarize', [rec]);
    nextWork(db, pb, 1, { principal: a });
    expect(holdWork(db, b, w, 'The source is cut short.', T0)).toMatchObject({ status: 'rejected' });
    expect(holdWork(db, a, w, 'The source is cut short.', T0)).toMatchObject({ status: 'held' });
    returnWork(db, w);
    // Back in the queue, held by no one: the other connection gets it.
    expect(ids(nextWork(db, pb, 1, { principal: b }))).toEqual([w]);
    expect(ids(nextWork(db, pb, 1, { principal: a }))).toEqual([]);
  });

  it('without a connection (the owner, a test) nothing is held and nothing held is hidden', () => {
    at(T0);
    const { db, pb, rec, workers } = setup();
    const [a] = workers as [Principal];
    const w = createWorkItem(db, 'summarize', [rec]);
    const anon = nextWork(db, pb, 1);
    expect(ids(anon)).toEqual([w]);
    expect(anon.lease_expires_at).toBeUndefined();
    expect(db.prepare('SELECT lease_by FROM work_items WHERE id = ?').get(w)).toEqual({ lease_by: null });
    nextWork(db, pb, 1, { principal: a });
    expect(ids(nextWork(db, pb, 1))).toEqual([w]);
  });

  it('every item of a batch is held, and only the items handed out', () => {
    at(T0);
    const { db, rec, workers } = setup();
    const [a, b] = workers as [Principal, Principal];
    const pb = { ...loadPlaybook(PLAYBOOKS_DIR, 'summarize'), maxItems: 2 };
    const made = [0, 1, 2].map((i) => {
      at(T0 + i);
      return createWorkItem(db, 'summarize', [rec]);
    });
    expect(ids(nextWork(db, pb, 2, { principal: a }))).toEqual(made.slice(0, 2));
    expect(ids(nextWork(db, pb, 2, { principal: b }))).toEqual(made.slice(2));
    const held = db.prepare('SELECT id, lease_by FROM work_items ORDER BY created_at').all() as { id: string; lease_by: string }[];
    expect(held.map((h) => h.lease_by)).toEqual([a.id, a.id, b.id]);
  });

  it('no hold survives a restore, and an item handed out when the backup was made is withdrawn (it may have run since: QC-a1-rc-38)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-lease-restore-'));
    try {
      const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
      let db = openDb(config.dbFile);
      const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
      const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch plan', source: 'manual', bodyMd: 'Launch notes.', originKind: 'owner', reviewState: 'confirmed' });
      const a = createPrincipal(db, { kind: 'chatgpt', name: 'Worker 1' });
      const w = createWorkItem(db, 'summarize', [rec]);
      expect(ids(nextWork(db, pb, 1, { principal: a }))).toEqual([w]);
      const rec2 = insertRecord(db, { kind: 'source', type: 'note', title: 'Second plan', source: 'manual', bodyMd: 'More notes.', originKind: 'owner', reviewState: 'confirmed' });
      const free = createWorkItem(db, 'summarize', [rec2]);
      const master = ensureBackupKey(config);
      const backup = await runBackup(db, config, 'test', master);
      const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
      requestActivation(db, config, stage.id);
      db.close();
      const applied = applyPendingRestore(config);
      if (!applied || !('journal' in applied)) throw new Error('not applied');
      db = openDb(config.dbFile);
      finishRestore(db, config, applied.journal);
      expect(db.prepare('SELECT status, cancel_reason, lease_by, lease_until FROM work_items WHERE id = ?').get(w)).toEqual({ status: 'cancelled', cancel_reason: 'restored', lease_by: null, lease_until: null });
      expect(db.prepare('SELECT status, lease_by FROM work_items WHERE id = ?').get(free)).toEqual({ status: 'pending', lease_by: null });
      expect(getPrincipal(db, a.id)).toBeTruthy();
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

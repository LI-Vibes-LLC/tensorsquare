import { describe, expect, it } from 'vitest';
import { markPulled } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { retention } from '../src/ops.js';
import { MergeError, mergeEntities, peopleCredential, updateEntity } from '../src/people.js';
import { insertRecord } from '../src/records.js';
import { newId, nowIso } from '../src/util.js';
import { makeDeps } from './helpers.js';

function ana(db: ReturnType<typeof makeDeps>['db'], role: string | null = null) {
  const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: 'Ana spoke.', originKind: 'source' });
  const id = newId('ent');
  const now = nowIso();
  db.prepare("INSERT INTO entities (id, kind, name, created_at, updated_at) VALUES (?, 'person', 'Ana', ?, ?)").run(id, now, now);
  db.prepare("INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES ('person', 'ana', 'Ana', ?)").run(id);
  db.prepare("INSERT INTO entity_mentions (entity_id, record_id, role, quote, created_at, name) VALUES (?, ?, ?, 'Ana', ?, 'Ana')").run(id, rec, role, now);
  return id;
}

describe("QC338-1: a mention is checked with its entry's own fields", () => {
  it("a reading's role completing a credential with the owner's note is refused", () => {
    const { db } = makeDeps();
    const id = ana(db);
    updateEntity(db, id, { note: 'DB_PASSWORD =' });
    expect(peopleCredential(db, [{ kind: 'person', name: 'Ana', role: '"TestOnly42!AB"', quote: 'Ana' }]).length).toBeGreaterThan(0);
  });

  it('the other order: a note completing one with a stored role is refused', () => {
    const { db } = makeDeps();
    const id = ana(db, '"TestOnly42!AB"');
    expect(() => updateEntity(db, id, { note: 'DB_PASSWORD =' })).toThrow(/would contain/);
    expect((db.prepare('SELECT note FROM entities WHERE id = ?').get(id) as { note: string | null }).note).toBeNull();
  });

  it("a merge bringing a mention under a note that completes one is undone", () => {
    const { db } = makeDeps();
    const into = ana(db);
    updateEntity(db, into, { note: 'DB_PASSWORD =' });
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Other', source: 'claude-code', bodyMd: 'A R spoke.', originKind: 'source' });
    const from = newId('ent');
    const now = nowIso();
    db.prepare("INSERT INTO entities (id, kind, name, created_at, updated_at) VALUES (?, 'person', 'A R', ?, ?)").run(from, now, now);
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, role, quote, created_at, name) VALUES (?, ?, ?, 'A R', ?, 'A R')").run(from, rec, '"TestOnly42!AB"', now);
    expect(() => mergeEntities(db, from, into)).toThrow(MergeError);
    expect(db.prepare('SELECT COUNT(*) AS n FROM entities').get()).toEqual({ n: 2 });
  });

  it('ordinary readings and notes pass', () => {
    const { db } = makeDeps();
    const id = ana(db, 'Engineer');
    expect(updateEntity(db, id, { note: 'Runs the Dublin office.' })).toMatchObject({ note: 'Runs the Dublin office.' });
    expect(peopleCredential(db, [{ kind: 'person', name: 'Ana', role: 'Lead engineer', quote: 'Ana' }])).toEqual([]);
  });
});

describe('QC338-2: the drill-protected backup keeps its run however much history is trimmed', () => {
  it('can still be marked copied after 400 later runs', () => {
    const { db } = makeDeps();
    const now = nowIso();
    const ins = db.prepare("INSERT INTO backup_runs (started_at, finished_at, file, bytes, outcome) VALUES (?, ?, ?, 1, 'ok')");
    ins.run(now, now, 'tensorbank-20260101T000000Z.tbbk');
    db.prepare("INSERT INTO ops_checks (kind, started_at, finished_at, outcome, detail) VALUES ('drill', ?, ?, 'ok', ?)").run(now, now, JSON.stringify({ file: 'tensorbank-20260101T000000Z.tbbk' }));
    for (let i = 0; i < 420; i++) db.prepare("INSERT INTO backup_runs (started_at, finished_at, outcome, error) VALUES (?, ?, 'error', 'x')").run(now, now);
    retention(db);
    expect(markPulled(db, 'tensorbank-20260101T000000Z.tbbk')).toBe(true);
    expect((db.prepare('SELECT COUNT(*) AS n FROM backup_runs').get() as { n: number }).n).toBeLessThanOrEqual(401);
  });
});

describe('QC338-3: a backup count that would delete them all is refused', () => {
  it('unset is 14; empty, zero, negative and fractions are refused', () => {
    expect(loadConfig({ TB_DATA_DIR: '/tmp/x' }).backupKeep).toBe(14);
    expect(loadConfig({ TB_DATA_DIR: '/tmp/x', TB_BACKUP_KEEP: '7' }).backupKeep).toBe(7);
    for (const v of ['', '0', '-3', '2.5', 'many']) expect(() => loadConfig({ TB_DATA_DIR: '/tmp/x', TB_BACKUP_KEEP: v })).toThrow(/TB_BACKUP_KEEP/);
  });
});

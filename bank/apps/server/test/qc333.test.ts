import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { DIGEST_TASK, scheduleDigests } from '../src/digests.js';
import { MergeError, mergeEntities, updateEntity } from '../src/people.js';
import { loadPlaybook } from '../src/playbooks.js';
import { newProjectNames } from '../src/projects.js';
import { insertRecord, ownerEditRecord } from '../src/records.js';
import { noteWhenListed } from '../src/toolsrev.js';
import { newId, nowIso } from '../src/util.js';
import { nextWork } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function entity(db: ReturnType<typeof makeDeps>['db'], name: string) {
  const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: 'Worked.', originKind: 'source' });
  const id = newId('ent');
  const now = nowIso();
  db.prepare("INSERT INTO entities (id, kind, name, created_at, updated_at) VALUES (?, 'person', ?, ?, ?)").run(id, name, now, now);
  db.prepare('INSERT INTO entity_mentions (entity_id, record_id, quote, created_at, name) VALUES (?, ?, ?, ?, ?)').run(id, rec, name, now, name);
  return id;
}

describe('QC333-1: the entry is checked as stored, whatever spelling the table keeps', () => {
  it('a rename with a same-key respelling of a credential-bearing alias stores the respelling, or is refused', () => {
    const { db } = makeDeps();
    const id = entity(db, 'Ana Ruiz');
    updateEntity(db, id, { aliases: ['"TestOnly42!AB"'] });
    // The old spelling stays among the names it keeps for its note (note_names, returned with it): with the new name
    // the stored entry would hold the credential, so the edit is refused and nothing changes (QC334-1).
    expect(() => updateEntity(db, id, { name: 'DB_PASSWORD =', aliases: ['TestOnly42 AB'] })).toThrow(/would contain/);
    const row = db.prepare('SELECT name, note_names FROM entities WHERE id = ?').get(id) as { name: string; note_names: string };
    expect(row.name).toBe('Ana Ruiz');
    expect(JSON.stringify(row)).not.toContain('DB_PASSWORD');
    // A respelling alone (no credential name anywhere) is stored as given.
    updateEntity(db, id, { aliases: ['TestOnly42 AB'] });
    const aliases = (db.prepare('SELECT alias FROM entity_aliases WHERE entity_id = ?').all(id) as { alias: string }[]).map((a) => a.alias);
    expect(aliases).toContain('TestOnly42 AB');
    expect(aliases).not.toContain('"TestOnly42!AB"');
  });

  it("an alias of its own takes the spelling given; another entry's stays with it", () => {
    const { db } = makeDeps();
    const id = entity(db, 'Ana Ruiz');
    const other = entity(db, 'Ben Ode');
    updateEntity(db, other, { name: 'Ben Ode' }); // its name becomes its alias
    updateEntity(db, id, { aliases: ['Ana R.'] });
    updateEntity(db, id, { aliases: ['ana r', 'Ben Ode'] });
    const aliases = (who: string) => (db.prepare('SELECT alias FROM entity_aliases WHERE entity_id = ? ORDER BY alias').all(who) as { alias: string }[]).map((a) => a.alias);
    expect(aliases(id)).toEqual(['Ana Ruiz', 'ana r']);
    expect(aliases(other)).toEqual(['Ben Ode']);
  });

  it('a merge making one is undone', () => {
    const { db } = makeDeps();
    const into = entity(db, 'Ana Ruiz');
    const from = entity(db, 'Ana R');
    updateEntity(db, into, { name: 'DB_PASSWORD =' });
    updateEntity(db, from, { note: '"TestOnly42!AB"' });
    expect(() => mergeEntities(db, from, into)).toThrow(MergeError);
    expect(db.prepare('SELECT COUNT(*) AS n FROM entities').get()).toEqual({ n: 2 });
  });
});

describe('QC333-2: an explicit choice of the project a record is already in', () => {
  it('a bulk move (projectChosen) to its current project marks it decided and the owner\'s', () => {
    const { db } = makeDeps();
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: 'Worked.', originKind: 'source', project: 'Atlas' });
    expect(newProjectNames(db).map((n) => n.name)).toEqual(['Atlas']);
    ownerEditRecord(db, rec, { project: 'Atlas', projectChosen: true });
    expect(newProjectNames(db)).toEqual([]);
    expect((db.prepare('SELECT project_owner_set FROM records WHERE id = ?').get(rec) as { project_owner_set: number }).project_owner_set).toBe(1);
  });

  it("the editor's unchanged project field changes nothing", () => {
    const { db } = makeDeps();
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: 'Worked.', originKind: 'source', project: 'Atlas' });
    ownerEditRecord(db, rec, { project: 'Atlas', title: 'Renamed' });
    expect(newProjectNames(db).map((n) => n.name)).toEqual(['Atlas']);
  });
});

describe('QC333-3: a failed listing note never escapes the response event', () => {
  it('is logged and dropped', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = Object.assign(new EventEmitter(), { statusCode: 200, write: () => true, end: (c?: unknown) => (void c, res.emit('finish'), res) });
    noteWhenListed({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, res as never, () => {
      throw new Error('database is locked');
    });
    expect(() => res.end('{"result":{"tools":[]}}')).not.toThrow();
    expect(log.mock.calls.some((c) => String(c[0]).includes('tool listing not noted'))).toBe(true);
    log.mockRestore();
  });
});

describe('QC333-4: many different stale items are replaced, and the queue is not reported empty', () => {
  it('six changed digests, one per page: a current one is handed out', () => {
    const { db } = makeDeps();
    const recs = Array.from({ length: 6 }, (_, i) =>
      insertRecord(db, { kind: 'source', type: 'conversation', title: `Session ${i}`, source: 'claude-code', bodyMd: `A long working session ${i}, message after message. `.repeat(160), originKind: 'source' }),
    );
    scheduleDigests(db);
    expect((db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE task = ? AND status = 'pending'").get(DIGEST_TASK) as { n: number }).n).toBe(6);
    for (const [i, r] of recs.entries()) ownerEditRecord(db, r, { bodyMd: `A changed working session ${i}, message after message. `.repeat(160), note: 'edit' });
    const out = nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'digest'), 1);
    expect(out.items).toHaveLength(1);
  });
});

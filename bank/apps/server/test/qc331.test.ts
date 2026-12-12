import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { updateCommitment } from '../src/commitments.js';
import { duplicateCandidates, updateEntity } from '../src/people.js';
import { markProjectKept, newProjectNames } from '../src/projects.js';
import { insertRecord } from '../src/records.js';
import { noteWhenListed } from '../src/toolsrev.js';
import { newId, nowIso } from '../src/util.js';
import { makeDeps } from './helpers.js';

const source = (db: ReturnType<typeof makeDeps>['db'], title = 'Session', project: string | null = null) =>
  insertRecord(db, { kind: 'source', type: 'conversation', title, source: 'claude-code', bodyMd: 'Worked on it.', originKind: 'source', project });

function entity(db: ReturnType<typeof makeDeps>['db'], kind: 'person' | 'organization', name: string, record: string, result: string | null = null) {
  const id = newId('ent');
  const now = nowIso();
  db.prepare('INSERT INTO entities (id, kind, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, kind, name, now, now);
  db.prepare('INSERT INTO entity_mentions (entity_id, record_id, result_record_id, quote, created_at, name) VALUES (?, ?, ?, ?, ?, ?)').run(id, record, result, name, now, name);
  return id;
}

describe('QC331-1: an edit to one field is checked with the others as stored', () => {
  it('People: a name-only edit, then a note-only edit, completing a credential is refused', () => {
    const { db } = makeDeps();
    const id = entity(db, 'person', 'Ana Ruiz', source(db));
    const named = updateEntity(db, id, { name: 'DB_PASSWORD =' });
    expect(named).toMatchObject({ name: 'DB_PASSWORD =' });
    expect(() => updateEntity(db, id, { note: '"TestOnly42!AB"' })).toThrow(/would contain/);
    expect((db.prepare('SELECT note FROM entities WHERE id = ?').get(id) as { note: string | null }).note).toBeNull();
    // An alias completing it too.
    expect(() => updateEntity(db, id, { aliases: ['"TestOnly42!AB"'] })).toThrow(/would contain/);
  });

  it('Commitments: the text and who together', () => {
    const { db } = makeDeps();
    const src = source(db);
    db.prepare("INSERT INTO commitments (id, kind, text, quote, source_record_id, status, owner_set, fingerprint, created_at, updated_at) VALUES ('cmt_q', 'commitment', 'Send it', 'Send it', ?, 'open', 0, 'f', 'x', 'x')").run(src);
    expect(updateCommitment(db, 'cmt_q', { text: 'DB_PASSWORD =' })).toMatchObject({ text: 'DB_PASSWORD =' });
    expect(() => updateCommitment(db, 'cmt_q', { who: '"TestOnly42!AB"' })).toThrow(/would contain/);
    expect((db.prepare("SELECT who FROM commitments WHERE id = 'cmt_q'").get() as { who: string | null }).who).toBeNull();
    // A status change alone isn't a text change: still allowed.
    expect(updateCommitment(db, 'cmt_q', { status: 'done' })).toMatchObject({ status: 'done' });
  });
});

describe('QC331-2: duplicates count only mentions the People list shows', () => {
  it("an entry only a rejected reading made up isn't suggested", () => {
    const { db } = makeDeps();
    const rec = source(db);
    const reading = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'Reading', source: 'chatgpt', bodyMd: 'x', originKind: 'ai' });
    entity(db, 'person', 'John Smith', rec);
    const jon = entity(db, 'person', 'Jon Smith', rec, reading);
    expect(duplicateCandidates(db).some((c) => c.merge.id === jon)).toBe(true);
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(reading);
    expect(duplicateCandidates(db)).toEqual([]);
  });

  it('nor one whose records are being deleted', () => {
    const { db } = makeDeps();
    entity(db, 'person', 'John Smith', source(db));
    const gone = source(db, 'Gone');
    entity(db, 'person', 'Jon Smith', gone);
    db.prepare("UPDATE records SET lifecycle_state = 'deletion_pending' WHERE id = ?").run(gone);
    expect(duplicateCandidates(db)).toEqual([]);
  });
});

describe('QC331-3: a listing is noted only once the list was sent', () => {
  const fakeRes = (status: number) => {
    const res = Object.assign(new EventEmitter(), { statusCode: status, written: [] as unknown[], write: (c: unknown) => (res.written.push(c), true), end: (c?: unknown) => (res.written.push(c), res.emit('finish'), res) });
    return res;
  };
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

  it('a successful answer carrying the tools', () => {
    let n = 0;
    const res = fakeRes(200);
    noteWhenListed(request, res as never, () => n++);
    res.write('event: message\ndata: {"result":{"too');
    res.end('ls":[{"name":"search"}]},"jsonrpc":"2.0","id":1}\n\n');
    expect(n).toBe(1);
  });

  it('not an error, a refusal, or a request that is not for the list', () => {
    let n = 0;
    const err = fakeRes(200);
    noteWhenListed(request, err as never, () => n++);
    err.end('{"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"Invalid Request"}}');
    const refused = fakeRes(401);
    noteWhenListed(request, refused as never, () => n++);
    refused.end('{"tools":[]}');
    const other = fakeRes(200);
    noteWhenListed({ jsonrpc: '2.0', id: 1, method: 'resources/list' }, other as never, () => n++);
    other.end('{"result":{"tools":[]}}');
    expect(n).toBe(0);
  });
});

describe('QC331-4: projects the owner chose are not asked about', () => {
  it("a note or upload under a new project isn't a source's name", () => {
    const { db } = makeDeps();
    insertRecord(db, { kind: 'source', type: 'note', title: 'Mine', source: 'manual', bodyMd: 'x', originKind: 'owner', project: 'Hand-made' });
    expect(newProjectNames(db)).toEqual([]);
    source(db, 'Collected', 'Collected-name');
    expect(newProjectNames(db).map((n) => n.name)).toEqual(['Collected-name']);
    // An upload is stored as a source; the project the owner filed it under is marked theirs (uploads/index.ts).
    insertRecord(db, { kind: 'source', type: 'document', title: 'Upload', source: 'upload', bodyMd: 'x', originKind: 'source', project: 'Filed-here' });
    markProjectKept(db, 'Filed-here');
    expect(newProjectNames(db).map((n) => n.name)).toEqual(['Collected-name']);
  });
});

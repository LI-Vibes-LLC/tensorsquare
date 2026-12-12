import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { markPulled } from '../src/backup.js';
import { openDb } from '../src/db/db.js';
import { writeExport } from '../src/exporter.js';
import { retention } from '../src/ops.js';
import { MergeError, mergeEntities, peopleCredential } from '../src/people.js';
import { insertRecord, ownerEditRecord } from '../src/records.js';
import { openZipBuffer } from '../src/uploads/zip.js';
import { newId, nowIso } from '../src/util.js';
import { makeDeps } from './helpers.js';

function entity(db: ReturnType<typeof makeDeps>['db'], name: string, role: string | null, title = 'Session') {
  const rec = insertRecord(db, { kind: 'source', type: 'conversation', title, source: 'claude-code', bodyMd: `${name} spoke.`, originKind: 'source' });
  const id = newId('ent');
  const now = nowIso();
  db.prepare("INSERT INTO entities (id, kind, name, created_at, updated_at) VALUES (?, 'person', ?, ?, ?)").run(id, name, now, now);
  db.prepare("INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES ('person', lower(?), ?, ?)").run(name, name, id);
  db.prepare("INSERT INTO entity_mentions (entity_id, record_id, role, quote, created_at, name) VALUES (?, ?, ?, ?, ?, ?)").run(id, rec, role, name, now, name);
  return { id, rec };
}

describe("QC339-1: a reading's mention is checked with the mentions other records keep", () => {
  it('a role completing a credential with another record\'s role is refused; replacing that same record\'s is not', () => {
    const { db } = makeDeps();
    const { rec } = entity(db, 'Ana', 'DB_PASSWORD =');
    const incoming = [{ kind: 'person' as const, name: 'Ana', role: '"TestOnly42!AB"', quote: 'Ana' }];
    expect(peopleCredential(db, incoming, 'rec_other').length).toBeGreaterThan(0);
    // A new reading of the same record replaces that record's mentions: the old role goes, nothing is joined.
    expect(peopleCredential(db, incoming, rec)).toEqual([]);
  });

  it('a merge bringing two sides\' mentions together into one is undone', () => {
    const { db } = makeDeps();
    const a = entity(db, 'Ana', 'DB_PASSWORD =');
    const b = entity(db, 'Ana R', '"TestOnly42!AB"', 'Other');
    expect(() => mergeEntities(db, b.id, a.id)).toThrow(MergeError);
    expect(db.prepare('SELECT COUNT(*) AS n FROM entities').get()).toEqual({ n: 2 });
  });
});

describe('QC339-2: every backup file still on disk keeps its run', () => {
  it('an unprotected file beyond the trimmed history can still be marked copied', () => {
    const { db } = makeDeps();
    const now = nowIso();
    db.prepare("INSERT INTO backup_runs (started_at, finished_at, file, bytes, outcome) VALUES (?, ?, 'tensorbank-20260102T000000Z.tbbk', 1, 'ok')").run(now, now);
    db.prepare("INSERT INTO backup_runs (started_at, finished_at, file, bytes, outcome) VALUES (?, ?, 'tensorbank-20260101T000000Z.tbbk', 1, 'ok')").run(now, now);
    for (let i = 0; i < 420; i++) db.prepare("INSERT INTO backup_runs (started_at, finished_at, outcome, error) VALUES (?, ?, 'error', 'x')").run(now, now);
    // The 2nd of January's file is still on disk; the 1st's was pruned.
    retention(db, Date.now(), ['tensorbank-20260102T000000Z.tbbk']);
    expect(markPulled(db, 'tensorbank-20260102T000000Z.tbbk')).toBe(true);
    expect(markPulled(db, 'tensorbank-20260101T000000Z.tbbk')).toBe(false);
  });

  it("files that can't be listed: no run naming one is trimmed", () => {
    const { db } = makeDeps();
    const now = nowIso();
    db.prepare("INSERT INTO backup_runs (started_at, finished_at, file, bytes, outcome) VALUES (?, ?, 'tensorbank-20260101T000000Z.tbbk', 1, 'ok')").run(now, now);
    for (let i = 0; i < 420; i++) db.prepare("INSERT INTO backup_runs (started_at, finished_at, outcome, error) VALUES (?, ?, 'error', 'x')").run(now, now);
    retention(db, Date.now(), null);
    expect(markPulled(db, 'tensorbank-20260101T000000Z.tbbk')).toBe(true);
  });
});

describe('QC339-3: an export is one snapshot of the bank', () => {
  it('records and revisions written while it streams are left out of all of it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc339-'));
    const db = openDb(path.join(dir, 'bank.db'));
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'First version.', originKind: 'owner' });
    let late: string | null = null;
    const chunks: Buffer[] = [];
    const out = new Writable({
      write(chunk: Buffer, _enc, cb) {
        chunks.push(chunk);
        // While the export streams: a new record arrives, and the plan is edited.
        if (!late) {
          late = insertRecord(db, { kind: 'source', type: 'note', title: 'Arrived late', source: 'manual', bodyMd: 'Late.', originKind: 'owner' });
          ownerEditRecord(db, a, { bodyMd: 'Second version.' });
        }
        setTimeout(cb, 1);
      },
    });
    await writeExport(db, { artifactsDir: path.join(dir, 'a') }, out, { originals: false });
    await new Promise<void>((resolve) => out.end(resolve));
    const zip = await openZipBuffer(Buffer.concat(chunks));
    const text = async (name: string) => (await zip.read(zip.entries.find((e) => e.name === name)!, 1 << 20)).toString('utf8');
    const records = await text('data/records.jsonl');
    const revisions = await text('data/revisions.jsonl');
    expect(late).not.toBeNull();
    expect(records).not.toContain(late!);
    expect(revisions).not.toContain(late!);
    expect(records).toContain('First version.');
    expect(revisions).not.toContain('Second version.');
    await zip.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

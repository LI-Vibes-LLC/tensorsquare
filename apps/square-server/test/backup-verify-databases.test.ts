import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { backupDatabaseProblems, backupsDir, createBackup } from '../src/backup/backups.js';
import { MIGRATIONS } from '../src/db.js';
import { harness, type Harness } from './helpers.js';

// a3-qc3 (rc2-4, rc2-5): a backup's databases checked read-only before any product opens them to write: SQLite's own
// integrity check, the Square's migration record (none newer than this release), history's own tables, and every
// artifact the copied Square names, whole. The container's restore runs this (backup:verify-databases).

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** A real backup of a Square holding one artifact; returns a fresh copy of its folder to damage. */
async function backupWithArtifact(): Promise<() => string> {
  h = await harness();
  const b = await h.addAgent({ name: 'Builder', vendor: 'example' });
  const w = (await h.api('POST', '/api/v1/work', { title: 'T', goal: 'G', criteria: ['x'], assignee_id: b.id })).body.work as { id: string };
  const c = await h.mcp(b.key);
  await h.tool(c, 'square_work_start', { work_id: w.id });
  expect((await h.tool(c, 'square_artifact_put', { work_id: w.id, name: 'notes.txt', media_type: 'text/plain', text: 'plain words' })).error).toBeUndefined();
  const id = createBackup(h.sq, 'test').id;
  const from = path.join(backupsDir(h.sq), id);
  let n = 0;
  return () => {
    const to = path.join(h!.dir, `copy-${n++}`);
    fs.cpSync(from, to, { recursive: true });
    return to;
  };
}

describe('backupDatabaseProblems', () => {
  it('a whole backup passes; each kind of damage is named, and nothing is written to the files', async () => {
    const copy = await backupWithArtifact();
    const whole = copy();
    const before = fs.readFileSync(path.join(whole, 'history.db'));
    expect(backupDatabaseProblems(whole)).toEqual([]);
    expect(fs.readFileSync(path.join(whole, 'history.db')).equals(before), 'read only').toBe(true);

    // history.db replaced by another valid SQLite file: a schema cookie, but none of history's tables (rc2-4).
    const other = copy();
    fs.rmSync(path.join(other, 'history.db'));
    const db = new Database(path.join(other, 'history.db'));
    db.exec('CREATE TABLE something (x TEXT)');
    db.close();
    expect(backupDatabaseProblems(other)).toEqual([expect.stringMatching(/^history\.db: not a history this Square made/)]);

    // square.db damaged inside (its pages overwritten past the header).
    const damaged = copy();
    const fd = fs.openSync(path.join(damaged, 'square.db'), 'r+');
    const size = fs.fstatSync(fd).size;
    fs.writeSync(fd, Buffer.alloc(Math.min(8192, size - 4096), 0xab), 0, Math.min(8192, size - 4096), 4096);
    fs.closeSync(fd);
    expect(backupDatabaseProblems(damaged).join('; ')).toMatch(/square\.db: (fails SQLite's integrity check|can't be read|can't be opened)/);

    // A square.db from a newer TensorSquare.
    const newer = copy();
    const nd = new Database(path.join(newer, 'square.db'));
    nd.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(MIGRATIONS.length + 1, 'x');
    nd.close();
    expect(backupDatabaseProblems(newer)).toEqual(['square.db: made by a newer TensorSquare than this one (restore it with that version, or newer)']);

    // An artifact the Square names, missing from the backup and its manifest alike, as a hand-made bundle could be (rc2-5;
    // a file missing against its manifest is the bundle check's, recovery.mjs checkSquareBackup).
    const missing = copy();
    fs.rmSync(path.join(missing, 'artifacts'), { recursive: true });
    const m = JSON.parse(fs.readFileSync(path.join(missing, 'manifest.json'), 'utf8')) as { files: { path: string }[] };
    m.files = m.files.filter((f) => !f.path.startsWith('artifacts'));
    fs.writeFileSync(path.join(missing, 'manifest.json'), JSON.stringify(m));
    expect(backupDatabaseProblems(missing).join('; ')).toMatch(/named by the Square but not in this backup/);
  });
});

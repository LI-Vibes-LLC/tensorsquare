import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { markPulled } from '../src/backup.js';
import { openDb } from '../src/db/db.js';
import { writeExport } from '../src/exporter.js';
import { runIntegrityCheck } from '../src/ops.js';
import { insertRecord } from '../src/records.js';
import { findSecretsBetween, TooManyToCheck } from '../src/secrets.js';
import { nowIso } from '../src/util.js';
import { makeDeps } from './helpers.js';

describe('QC340-1: a cancelled export releases its snapshot', () => {
  it('a destination closed while the export waits to write ends the export, and its read transaction', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc340-'));
    const db = openDb(path.join(dir, 'bank.db'));
    for (let i = 0; i < 40; i++) insertRecord(db, { kind: 'source', type: 'note', title: `Note ${i}`, source: 'manual', bodyMd: `Body ${i} `.repeat(400), originKind: 'owner' });
    // Takes one chunk and never drains: then is closed (a download cancelled).
    const out = new Writable({ highWaterMark: 16, write(_c, _e, _cb) {} });
    const run = writeExport(db, { artifactsDir: path.join(dir, 'a') }, out, { originals: false });
    await new Promise((r) => setTimeout(r, 20));
    out.destroy();
    await expect(run).rejects.toThrow();
    // No read transaction is left open: a checkpoint can complete in full.
    insertRecord(db, { kind: 'source', type: 'note', title: 'After', source: 'manual', bodyMd: 'x', originKind: 'owner' });
    const ck = db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[];
    expect(ck[0]!.busy).toBe(0);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("QC340-2: a backups folder that can't be read keeps every run naming a file", () => {
  it('a missing or unreadable folder is not taken for an empty one', () => {
    const { db } = makeDeps();
    const now = nowIso();
    db.prepare("INSERT INTO backup_runs (started_at, finished_at, file, bytes, outcome) VALUES (?, ?, 'tensorbank-20260101T000000Z.tbbk', 1, 'ok')").run(now, now);
    for (let i = 0; i < 420; i++) db.prepare("INSERT INTO backup_runs (started_at, finished_at, outcome, error) VALUES (?, ?, 'error', 'x')").run(now, now);
    runIntegrityCheck(db, { artifactsDir: '/nonexistent', backupsDir: '/nonexistent-backups' });
    expect(markPulled(db, 'tensorbank-20260101T000000Z.tbbk')).toBe(true);
  });
});

describe('QC340-3: comparing long mention histories stays quick and still finds a split credential', () => {
  it('5,000 fields a side are refused as too many (QC341: never guessed at); 400 a side are compared in full', () => {
    const a = Array.from({ length: 5000 }, (_, i) => `Lead engineer ${i} at Company ${i % 31}`);
    const b = Array.from({ length: 5000 }, (_, i) => `"Ana said she would send it on day ${i}."`);
    expect(() => findSecretsBetween(a, b)).toThrow(TooManyToCheck);
    const t = Date.now();
    expect(findSecretsBetween(a.slice(0, 400), b.slice(0, 400))).toEqual([]);
    // Bounded work, not a benchmark: generous for a test machine busy with the rest of the suite.
    expect(Date.now() - t).toBeLessThan(20_000);
    expect(findSecretsBetween([...a.slice(0, 399), 'DB_PASSWORD ='], [...b.slice(0, 399), '"TestOnly42!AB"']).length).toBeGreaterThan(0);
  }, 60_000);

  it('small sets are compared pair by pair', () => {
    expect(findSecretsBetween(['Ana', 'DB_PASSWORD ='], ['"TestOnly42!AB"']).length).toBeGreaterThan(0);
    expect(findSecretsBetween(['"TestOnly42!AB"'], ['DB_PASSWORD =']).length).toBeGreaterThan(0);
  });
});

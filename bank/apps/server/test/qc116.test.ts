import { describe, expect, it } from 'vitest';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { insertRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('QC116', () => {
  it("a purged record's words are gone from the keyword index's own data", () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc116-a-'));
    config.backupsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc116-b-'));
    const word = 'zqxjkvbwplmquorth';
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Private', source: 'manual', bodyMd: `The ${word} plan.`, originKind: 'owner' });
    insertRecord(db, { kind: 'source', type: 'note', title: 'Other', source: 'manual', bodyMd: 'Something else entirely.', originKind: 'owner' });
    const inIndex = () => (db.prepare('SELECT COUNT(*) AS n FROM search_fts_data WHERE instr(block, CAST(? AS BLOB)) > 0').get(word) as { n: number }).n;
    expect(inIndex()).toBeGreaterThan(0);
    requestDeletion(db, [id]);
    purgeDeletions(db, config);
    expect(inIndex()).toBe(0);
    fs.rmSync(config.artifactsDir, { recursive: true, force: true });
    fs.rmSync(config.backupsDir, { recursive: true, force: true });
  });
});
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { purgeDeletedArtifacts, storeArtifact, sweepUnusedArtifacts } from '../src/artifacts.js';
import { insertRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('QC114', () => {
  it('originals nothing uses are swept after a day; used ones and new ones stay', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc114-'));
    dirs.push(config.artifactsDir);
    const unused = storeArtifact(db, config.artifactsDir, Buffer.from('old export version'), { mime: 'application/json' });
    const used = storeArtifact(db, config.artifactsDir, Buffer.from('kept original'), { mime: 'text/plain' });
    const fresh = storeArtifact(db, config.artifactsDir, Buffer.from('just stored'), { mime: 'text/plain' });
    insertRecord(db, { kind: 'source', type: 'note', title: 'Kept', source: 'manual', bodyMd: 'Kept.', originKind: 'owner', originalSha256: used.sha256 });
    const old = new Date(Date.now() - 2 * 86_400_000).toISOString();
    db.prepare('UPDATE artifacts SET created_at = ? WHERE sha256 IN (?, ?)').run(old, unused.sha256, used.sha256);
    expect(sweepUnusedArtifacts(db)).toBe(1);
    purgeDeletedArtifacts(db, config.artifactsDir);
    expect(fs.existsSync(path.join(config.artifactsDir, unused.storage))).toBe(false);
    expect(fs.existsSync(path.join(config.artifactsDir, used.storage))).toBe(true);
    expect(fs.existsSync(path.join(config.artifactsDir, fresh.storage))).toBe(true);
  });
});
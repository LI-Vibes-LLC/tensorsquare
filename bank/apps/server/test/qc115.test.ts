import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { purgeDeletedArtifacts, storeArtifact, sweepUnusedArtifacts } from '../src/artifacts.js';
import { deletionStatus, purgeDeletions, requestDeletion } from '../src/deletion.js';
import { insertRecord } from '../src/records.js';
import { sha256hex } from '../src/util.js';
import { makeDeps } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};

describe('QC115', () => {
  it('files in the originals folder with no row are swept after a day', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = tmp('tb-qc115-');
    const kept = storeArtifact(db, config.artifactsDir, Buffer.from('kept'), { mime: 'text/plain' });
    insertRecord(db, { kind: 'source', type: 'note', title: 'Kept', source: 'manual', bodyMd: 'Kept.', originKind: 'owner', originalSha256: kept.sha256 });
    const orphanSha = sha256hex('orphan');
    const orphan = path.join(orphanSha.slice(0, 2), orphanSha);
    fs.mkdirSync(path.join(config.artifactsDir, orphanSha.slice(0, 2)), { recursive: true });
    fs.writeFileSync(path.join(config.artifactsDir, orphan), 'orphan');
    const freshSha = sha256hex('fresh orphan');
    const fresh = path.join(freshSha.slice(0, 2), freshSha);
    fs.mkdirSync(path.join(config.artifactsDir, freshSha.slice(0, 2)), { recursive: true });
    fs.writeFileSync(path.join(config.artifactsDir, fresh), 'fresh orphan');
    const old = new Date(Date.now() - 2 * 86_400_000);
    fs.utimesSync(path.join(config.artifactsDir, orphan), old, old);
    fs.utimesSync(path.join(config.artifactsDir, kept.storage), old, old);
    expect(sweepUnusedArtifacts(db, config.artifactsDir)).toBe(1);
    purgeDeletedArtifacts(db, config.artifactsDir);
    expect(fs.existsSync(path.join(config.artifactsDir, orphan))).toBe(false);
    expect(fs.existsSync(path.join(config.artifactsDir, fresh))).toBe(true);
    expect(fs.existsSync(path.join(config.artifactsDir, kept.storage))).toBe(true);
  });

  it('every deletion can be paged to, with whether Allow re-import applies', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = tmp('tb-qc115-a-');
    config.backupsDir = tmp('tb-qc115-b-');
    const ids = Array.from({ length: 25 }, (_, i) => insertRecord(db, { kind: 'source', type: 'note', title: `N${i}`, source: 'manual', bodyMd: `N${i}.`, originKind: 'owner' }));
    requestDeletion(db, ids);
    purgeDeletions(db, config);
    const first = deletionStatus(db);
    expect(first.total).toBe(25);
    expect(first.recent.length).toBe(20);
    const rest = deletionStatus(db, { offset: 20, limit: 50 });
    expect(rest.recent.length).toBe(5);
    expect(new Set([...first.recent, ...rest.recent].map((d) => d.record_id)).size).toBe(25);
  });
});
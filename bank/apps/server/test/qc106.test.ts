import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { buildContextPack } from '../src/context.js';
import { openDb } from '../src/db/db.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { authenticateDevice, createPairing, DeviceBatchError, deviceIngest, lineCountOver, pairDevice } from '../src/devices.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { addRecordTag, getRecord, getTags, ingestSourceItem, insertRecord, OWNER_ONLY_TAG } from '../src/records.js';
import { applyPendingRestore, finishRestore, requestActivation, stageRestore } from '../src/restore.js';
import { searchRecords } from '../src/search/search.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};

async function bank() {
  const root = tmp('tb-qc106-');
  const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
  const db = openDb(config.dbFile);
  storeArtifact(db, config.artifactsDir, Buffer.from('original'), { mime: 'text/plain' });
  return { config, db, master: ensureBackupKey(config) };
}

async function restoreNow(config: Awaited<ReturnType<typeof bank>>['config'], db: ReturnType<typeof openDb>, file: string, master: Buffer) {
  const stage = await stageRestore(db, config, file, 'nightly', master.toString('base64'));
  requestActivation(db, config, stage.id);
  db.close();
  const applied = applyPendingRestore(config);
  if (!applied || !('journal' in applied)) throw new Error('not applied');
  const out = openDb(config.dbFile);
  finishRestore(out, config, applied.journal);
  applied.release();
  return out;
}

describe('QC106 restore', () => {
  it('a record restricted after the backup stays restricted', async () => {
    const { config, db, master } = await bank();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan.', originKind: 'owner', project: 'Open' });
    const backup = await runBackup(db, config, 'test', master);
    addRecordTag(db, rec, OWNER_ONLY_TAG, 'owner');
    db.prepare("UPDATE records SET project = 'Private' WHERE id = ?").run(rec);
    const restored = await restoreNow(config, db, backup.file, master);
    expect(getTags(restored, rec).map((t) => t.tag)).toContain(OWNER_ONLY_TAG);
    expect(getRecord(restored, rec)!.project).toBe('Private');
    restored.close();
  });

  it('a deleted source item held here under another id is deleted too', async () => {
    const { config, db, master } = await bank();
    const a = ingestSourceItem(db, { source: 'codex', sourceRef: 's', type: 'conversation', title: 'Talk', bodyMd: 'Private talk.' }).recordId;
    const backup = await runBackup(db, config, 'test', master);
    // A divergent history: the item collected again as another record (after an earlier restore), then deleted.
    db.prepare("UPDATE records SET source_ref = 's-earlier' WHERE id = ?").run(a);
    const b = ingestSourceItem(db, { source: 'codex', sourceRef: 's', type: 'conversation', title: 'Talk', bodyMd: 'Private talk again.' }).recordId;
    requestDeletion(db, [b]);
    purgeDeletions(db, config);
    const restored = await restoreNow(config, db, backup.file, master);
    expect(getRecord(restored, a)!.lifecycle_state).toBe('deletion_pending');
    restored.close();
  });
});

describe('QC106 devices, context, freshness', () => {
  it('a device batch of too many items is refused before it is parsed', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = tmp('tb-qc106-a-');
    const paired = pairDevice(db, createPairing(db, 'PC', 'windows').code, {});
    const d = authenticateDevice(db, paired.token)!;
    expect(lineCountOver('a\nb\nc\n', 3)).toBe(false);
    expect(lineCountOver('a\n\n\n\n', 3)).toBe(true); // blank lines count
    expect(lineCountOver('a\nb\nc\nd', 3)).toBe(true);
    expect(() => deviceIngest(db, config, d, 'codex', '{}\n'.repeat(2001))).toThrow(DeviceBatchError);
  });

  it("a context pack's records count as reads", async () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch plan.', originKind: 'owner', reviewState: 'confirmed' });
    const pack = await buildContextPack(db, app, { task: 'launch' });
    expect(pack.items.map((i) => i.record_id)).toEqual([rec]);
    expect((db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'memory.fetch' AND target = ? AND actor = ?").get(rec, app.id) as { n: number }).n).toBe(1);
  });

  it('a record is valid through its valid-until day', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Offer', source: 'manual', bodyMd: 'Offer.', originKind: 'owner' });
    db.prepare('UPDATE records SET valid_until = ? WHERE id = ?').run(new Date().toISOString().slice(0, 10), id);
    expect(searchRecords(db, { q: 'offer' }).items[0]).toMatchObject({ expired: false });
    db.prepare('UPDATE records SET valid_until = ? WHERE id = ?').run(new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), id);
    expect(searchRecords(db, { q: 'offer' }).items[0]).toMatchObject({ expired: true });
  });
});

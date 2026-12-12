import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { createOwner, hasOwner } from '../src/auth/owner.js';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { holdBankShared } from '../src/banklock.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/db.js';
import { retagCalendarEvents } from '../src/google/calendar.js';
import { addRecordTag, getTags, ingestSourceItem, insertRecord, OWNER_ONLY_TAG, ownerEditRecord } from '../src/records.js';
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
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

async function bank() {
  const root = tmp('tb-qc105-');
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

describe('QC105 restore', () => {
  it("events of a calendar the restored bank doesn't list are owner-only unless shared now; an owner reset since stays reset", async () => {
    const { config, db, master } = await bank();
    await createOwner(db, { username: 'tom', password: 'correct horse battery staple', totpSecret: 'JBSWY3DPEHPK3PXP' });
    const ev = insertRecord(db, { kind: 'source', type: 'event', title: 'Meeting', source: 'gcal', bodyMd: 'Board meeting.', originKind: 'source' });
    db.prepare("INSERT INTO calendar_events (event_key, calendar_id, record_id, status, updated_at) VALUES ('e1', 'gone-cal', ?, 'confirmed', ?)").run(ev, new Date().toISOString());
    const backup = await runBackup(db, config, 'test', master);
    db.prepare('DELETE FROM recovery_codes').run();
    db.prepare('DELETE FROM owner').run(); // owner:reset after the restore was asked for
    const restored = await restoreNow(config, db, backup.file, master);
    expect(getTags(restored, ev).map((t) => t.tag)).toContain(OWNER_ONLY_TAG);
    expect(hasOwner(restored)).toBe(false);
    restored.close();
  });

  it('waits while another process has the bank open', async () => {
    const { config, db, master } = await bank();
    const backup = await runBackup(db, config, 'test', master);
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    db.close();
    holdBankShared(config); // as a CLI process would (held for this test process's life; its own folder)
    expect(applyPendingRestore(config)).toMatchObject({ deferred: expect.any(String) });
  });
});

describe('QC105 tags', () => {
  it("the owner adding a tag a source set makes it the owner's, so the source can't remove it", () => {
    const { db } = makeDeps();
    const ev = insertRecord(db, { kind: 'source', type: 'event', title: 'Meeting', source: 'gcal', bodyMd: 'Board meeting.', originKind: 'source' });
    db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'source', ?)").run(ev, OWNER_ONLY_TAG, new Date().toISOString());
    db.prepare("INSERT INTO calendar_events (event_key, calendar_id, record_id, status, updated_at) VALUES ('e1', 'cal', ?, 'confirmed', ?)").run(ev, new Date().toISOString());
    addRecordTag(db, ev, OWNER_ONLY_TAG, 'owner');
    retagCalendarEvents(db, 'cal', true);
    expect(getTags(db, ev).map((t) => t.tag)).toContain(OWNER_ONLY_TAG);
  });
});

describe('QC105 as-of', () => {
  it('apps’ current-only sources changed since are out before matching or counting', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'event', title: 'Launch', source: 'gcal', bodyMd: 'Launch acquisition of Orion.', originKind: 'source', sourceCreatedAt: ago(10) });
    db.prepare('UPDATE revisions SET created_at = ? WHERE record_id = ?').run(ago(10), id);
    db.prepare('UPDATE records SET created_at = ? WHERE id = ?').run(ago(10), id); // collected then (an event's source date is when it happens)
    ownerEditRecord(db, id, { bodyMd: 'Launch planning.' });
    const then = ago(5).slice(0, 10);
    expect(searchRecords(db, { q: 'launch', asOf: then }).total).toBe(1);
    expect(searchRecords(db, { q: 'launch', asOf: then, asOfCurrentOnly: ['gcal'] }).total).toBe(0);
  });

  it('historical text is matched as the index would hold it (no URLs or markup)', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch [notes](https://example.test/cancelled)', originKind: 'owner', sourceCreatedAt: ago(10) });
    db.prepare('UPDATE revisions SET created_at = ? WHERE record_id = ?').run(ago(10), id);
    ownerEditRecord(db, id, { bodyMd: 'Launch notes updated' });
    expect(searchRecords(db, { q: 'launch -cancelled', asOf: ago(5).slice(0, 10) }).total).toBe(1);
  });

  it('freshness as of a date comes from the version shown, not a later change', () => {
    const { db } = makeDeps();
    ingestSourceItem(db, { source: 'codex', sourceRef: 'f', type: 'conversation', title: 'Roadmap', bodyMd: 'Roadmap one.', sourceCreatedAt: ago(200), sourceModifiedAt: ago(200) });
    ingestSourceItem(db, { source: 'codex', sourceRef: 'f', type: 'conversation', title: 'Roadmap', bodyMd: 'Roadmap two.', sourceCreatedAt: ago(200), sourceModifiedAt: ago(1) });
    const hit = searchRecords(db, { q: 'roadmap', asOf: ago(110) }).items[0]!;
    expect(hit.snippet).toContain('one');
    expect(hit.freshness).toBeGreaterThan(0.4);
    expect(hit.freshness).toBeLessThan(0.6);
  });
});

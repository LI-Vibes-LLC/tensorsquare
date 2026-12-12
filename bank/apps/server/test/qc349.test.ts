import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { openDb, type DB } from '../src/db/db.js';
import { createPrincipal } from '../src/principals.js';
import { applyPendingRestore, finishRestore, requestActivation, stageRestore } from '../src/restore.js';
import { exportJob, startExportImport } from '../src/uploads/index.js';
import { createProfile, deleteItem, getProfile, recordPosted, setAccess, updateItem, voiceContext } from '../src/voice.js';
import { nowIso } from '../src/util.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const SECRET = 'Closing the Brightwater acquisition on Friday, keep it quiet until then';
const NOTE = 'Written the week the Brightwater term sheet arrived from the lawyers';

/** A profile with a post to be deleted (A, with a note) and one that stays (B), a confirmed guide quoting A's post and
 * note everywhere a guide can, B's exemplar reason quoting A, and a pending distillation given that guide. */
function setup(db: DB) {
  const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
  const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
  setAccess(db, tom.id, [{ principal_id: bot.id, role: 'writer' }]);
  const [a, b] = recordPosted(db, bot, tom, { items: [{ channel: 'x-post', text: SECRET }, { channel: 'x-post', text: 'Shipping the new onboarding flow today, feedback welcome' }] }).items.map((i) => i.item_id!);
  updateItem(db, a!, { note: NOTE });
  db.prepare('UPDATE voice_items SET exemplar = 1, exemplar_reason = ? WHERE id = ?').run(`Like "${SECRET}", short and direct.`, b);
  db.prepare("INSERT INTO voice_guides (id, profile_id, version, status, guide_md, rules, exemplars, changelog_md, items_considered, created_at) VALUES ('vg_1', ?, 1, 'confirmed', ?, ?, ?, ?, '[]', ?)").run(
    tom.id,
    `Short updates ("${SECRET}").`,
    JSON.stringify([{ id: 'R01', text: `Say why: "${NOTE}".`, kind: 'do', status: 'confirmed', evidence: [a] }]),
    JSON.stringify([{ item_id: b, reason: `"${SECRET}" again.` }]),
    `Learned from "${SECRET}" and "${NOTE}".`,
    nowIso(),
  );
  db.prepare("INSERT INTO work_items (id, task, status, input_record_ids, is_fixture, params, created_at, updated_at) VALUES ('wrk_pend', 'voice-distill', 'pending', '[]', 0, ?, ?, ?)").run(
    JSON.stringify({ profile_id: tom.id, base_version: 1, current_guide_md: `Short updates ("${SECRET}").`, current_rules: [], items: [] }),
    nowIso(),
    nowIso(),
  );
  return { tom, a: a!, b: b! };
}

const everything = (db: DB) =>
  JSON.stringify([
    db.prepare('SELECT * FROM voice_guides').all(),
    db.prepare('SELECT note, exemplar_reason FROM voice_items').all(),
    db.prepare('SELECT params FROM work_items').all(),
  ]);

describe('QC349-1/2: deleting a Voice item reaches every copy of its words', () => {
  it('a distillation in flight given a guide quoting it is withdrawn; notes and copied exemplar reasons lose them too', () => {
    const { db } = makeDeps();
    const { tom, a } = setup(db);
    deleteItem(db, a);
    expect(everything(db)).not.toMatch(/Brightwater/i);
    expect(db.prepare("SELECT status, cancel_reason FROM work_items WHERE id = 'wrk_pend'").get()).toEqual({ status: 'cancelled', cancel_reason: 'input_changed' });
    expect(JSON.stringify(voiceContext(db, getProfile(db, tom.id)))).not.toMatch(/Brightwater/i);
  });
});

describe('QC349-5: an import whose final audit entry fails', () => {
  it('ends as failed or done with the failure logged, never as an unhandled rejection', async () => {
    const { db } = makeDeps();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc349-imp-'));
    dirs.push(root);
    const file = path.join(root, 'conversations.json');
    fs.writeFileSync(file, 'not json');
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      // Every audit write fails, as with a database locked past its timeout.
      db.exec("CREATE TRIGGER qc349_audit_fails BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
      const job = startExportImport(db, { artifactsDir: path.join(root, 'artifacts') }, file, 'conversations.json');
      for (let i = 0; i < 250 && exportJob(job.id)!.state === 'running'; i++) await new Promise((r) => setTimeout(r, 20));
      await new Promise((r) => setTimeout(r, 50));
      expect(exportJob(job.id)!.state).toBe('failed');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('QC349-3: a restore brings none of it back', () => {
  it('the backup\'s guide changelog, copies and pending distillation lose the words deleted since', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc349-'));
    dirs.push(root);
    const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
    let db = openDb(config.dbFile);
    storeArtifact(db, config.artifactsDir, Buffer.from('original'), { mime: 'text/plain' });
    const master = ensureBackupKey(config);
    const { a } = setup(db);
    const backup = await runBackup(db, config, 'test', master);
    deleteItem(db, a);
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    db.close();
    const applied = applyPendingRestore(config);
    if (!applied || !('journal' in applied)) throw new Error('not applied');
    db = openDb(config.dbFile);
    finishRestore(db, config, applied.journal);
    expect(db.prepare('SELECT 1 FROM voice_items WHERE id = ?').get(a)).toBeUndefined();
    expect(everything(db)).not.toMatch(/Brightwater/i);
    expect((db.prepare("SELECT status FROM work_items WHERE id = 'wrk_pend'").get() as { status: string }).status).not.toBe('pending');
    db.close();
  });
});

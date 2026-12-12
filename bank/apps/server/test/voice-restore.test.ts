import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/db.js';
import { createPrincipal } from '../src/principals.js';
import { applyPendingRestore, finishRestore, requestActivation, stageRestore } from '../src/restore.js';
import { createProfile, decideGuide, deleteItem, getProfile, recordDrafts, recordPosted, resolveAmbiguous, setAccess, updateItem, updateProfile } from '../src/voice.js';
import { PLAYBOOKS_DIR } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('voice profiles across a restore', () => {
  it("keeps the owner's revocations, pauses, marks and deletions made since the backup", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-voice-restore-'));
    dirs.push(root);
    const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
    let db = openDb(config.dbFile);
    storeArtifact(db, config.artifactsDir, Buffer.from('original'), { mime: 'text/plain' });
    const master = ensureBackupKey(config);
    const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
    const gone = createProfile(db, { name: 'Old' });
    setAccess(db, tom.id, [{ principal_id: bot.id, role: 'writer' }]);
    const posted = recordPosted(db, bot, tom, { items: [{ channel: 'x-post', text: 'Shipping the quiet version today.' }, { channel: 'x-post', text: 'A second post entirely.' }] });
    const [kept, removed] = posted.items.map((i) => i.item_id!);
    // A post kept for the owner to settle (no draft yet)...
    const amb = recordPosted(db, bot, tom, { items: [{ channel: 'x-post', text: 'Audit trails small teams can actually read.' }] }).items[0]!.item_id!;
    db.prepare("UPDATE voice_items SET status = 'ambiguous' WHERE id = ?").run(amb);
    // A proposal waiting at backup time, which considered one more post.
    const seen = recordPosted(db, bot, tom, { items: [{ channel: 'x-post', text: 'Considered by the waiting proposal.' }] }).items[0]!.item_id!;
    db.prepare("INSERT INTO voice_guides (id, profile_id, version, status, guide_md, items_considered, created_at) VALUES ('vg_prop', ?, 1, 'proposed', '# P', ?, ?)").run(tom.id, JSON.stringify([seen]), new Date().toISOString());
    // A draft and its pair, copied into a finished distillation.
    const d9 = recordDrafts(db, bot, tom, { drafts: [{ draft_key: 'D9', channel: 'x-post', text: 'Deleted draft words here.' }] })[0]!.item_id!;
    const p9 = recordPosted(db, bot, tom, { items: [{ channel: 'x-post', draft_key: 'D9', text: 'The post that came of it.' }] }).items[0]!.item_id!;
    db.prepare("INSERT INTO work_items (id, task, status, input_record_ids, is_fixture, params, created_at, updated_at) VALUES ('wrk_hist', 'voice-distill', 'done', '[]', 0, ?, ?, ?)").run(
      JSON.stringify({ profile_id: tom.id, items: [{ item_id: p9, kind: 'pair', draft: 'Deleted draft words here.', final: 'The post that came of it.' }] }),
      new Date().toISOString(),
      new Date().toISOString(),
    );
    const backup = await runBackup(db, config, 'test', master);
    // Its post's stated reason corrected since: the proposal never saw that.
    await new Promise((r) => setTimeout(r, 5));
    updateItem(db, seen, { note: 'corrected after the backup' });
    // ...settled since against a draft recorded after the backup.
    const late = recordDrafts(db, bot, tom, { drafts: [{ draft_key: 'L1', channel: 'x-post', text: 'Audit trails that small teams can read.' }] })[0]!.item_id!;
    resolveAmbiguous(db, amb, late);
    // A first guide confirmed since, which learned the second post.
    const other = posted.items[1]!.item_id!;
    db.prepare("INSERT INTO voice_guides (id, profile_id, version, status, guide_md, created_at, decided_at) VALUES ('vg_late', ?, 2, 'confirmed', '# G', ?, ?)").run(tom.id, new Date().toISOString(), new Date().toISOString());
    db.prepare('UPDATE voice_items SET distilled_in = 2 WHERE id IN (?, ?)').run(kept, amb);
    void other;

    // Since the backup: the bot's access revoked, the profile paused, one item not to learn from, one deleted, a profile deleted.
    setAccess(db, tom.id, []);
    updateProfile(db, tom.id, { paused: true });
    updateItem(db, kept!, { learn: false });
    deleteItem(db, removed!);
    deleteItem(db, d9);
    db.prepare('DELETE FROM voice_profiles WHERE id = ?').run(gone.id);

    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    db.close();
    const applied = applyPendingRestore(config);
    if (!applied || !('journal' in applied)) throw new Error('not applied');
    db = openDb(config.dbFile);
    finishRestore(db, config, applied.journal);
    expect(db.prepare('SELECT COUNT(*) AS n FROM voice_access').get()).toEqual({ n: 0 });
    // The draft deleted since: no copy of its words in the restored work history.
    expect((db.prepare("SELECT params FROM work_items WHERE id = 'wrk_hist'").get() as { params: string }).params).not.toMatch(/Deleted draft words/);
    expect(getProfile(db, tom.id).paused).toBe(true);
    expect(db.prepare('SELECT learn FROM voice_items WHERE id = ?').get(kept)).toEqual({ learn: 0 });
    expect(db.prepare('SELECT 1 FROM voice_items WHERE id = ?').get(removed)).toBeUndefined();
    expect(db.prepare('SELECT 1 FROM voice_profiles WHERE id = ?').get(gone.id)).toBeUndefined();
    expect(db.prepare('SELECT kind, draft_item_id, draft_key FROM voice_items WHERE id = ?').get(amb)).toEqual({ kind: 'pair', draft_item_id: null, draft_key: 'L1' });
    // The guide that learned them isn't in this bank: they are to be learned again.
    expect(db.prepare("SELECT id FROM voice_guides").all()).toEqual([{ id: 'vg_prop' }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM voice_items WHERE distilled_in IS NOT NULL').get()).toEqual({ n: 0 });
    // Confirming the restored proposal doesn't mark the corrected post learned (its time came over with the correction).
    updateProfile(db, tom.id, { paused: false });
    decideGuide(db, 'vg_prop', 'confirm');
    expect(db.prepare('SELECT note, distilled_in FROM voice_items WHERE id = ?').get(seen)).toEqual({ note: 'corrected after the backup', distilled_in: null });
    db.close();
  });
});

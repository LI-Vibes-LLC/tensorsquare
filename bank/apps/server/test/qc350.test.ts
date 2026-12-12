import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { audit } from '../src/audit.js';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/db.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { redactStored } from '../src/maintenance.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { applyPendingRestore, finishRestore, requestActivation, stageRestore } from '../src/restore.js';
import { nowIso } from '../src/util.js';
import { createProfile, deleteItem, distillParams, getProfile, recordPosted, setAccess, updateItem, voiceContext } from '../src/voice.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const dirs: string[] = [];
const tmp = (name: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), name));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

const TOKEN = `ghp_${'Ab12'.repeat(9)}`; // a GitHub token's shape (made up)

describe("QC350-1: a Voice item's earlier note goes with it", () => {
  it('a guide quoting a note the owner edited before deleting the item loses that quote', () => {
    const { db } = makeDeps();
    const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
    setAccess(db, tom.id, [{ principal_id: bot.id, role: 'writer' }]);
    const item = recordPosted(db, bot, tom, { items: [{ channel: 'x-post', text: 'Shipping the onboarding flow today, feedback welcome' }] }).items[0]!.item_id!;
    const note = 'Written the week the Brightwater term sheet arrived from the lawyers';
    updateItem(db, item, { note });
    // A distillation was given it (its stated reason), and the guide it wrote quotes the note.
    db.prepare("INSERT INTO work_items (id, task, status, input_record_ids, is_fixture, params, created_at, updated_at) VALUES ('wrk_d', 'voice-distill', 'done', '[]', 0, ?, ?, ?)").run(
      JSON.stringify(distillParams(db, tom.id).params),
      nowIso(),
      nowIso(),
    );
    db.prepare("INSERT INTO voice_guides (id, profile_id, version, status, guide_md, rules, exemplars, items_considered, created_at) VALUES ('vg_n', ?, 1, 'confirmed', ?, '[]', '[]', '[]', ?)").run(
      tom.id,
      `Explains context ("${note}").`,
      nowIso(),
    );
    updateItem(db, item, { note: 'nothing to add' });
    deleteItem(db, item);
    const guide = (db.prepare("SELECT guide_md FROM voice_guides WHERE id = 'vg_n'").get() as { guide_md: string }).guide_md;
    expect(guide).not.toMatch(/Brightwater/);
    expect(JSON.stringify(voiceContext(db, getProfile(db, tom.id)))).not.toMatch(/Brightwater/);
  });
});

describe('QC350-2/3: the stored-credential sweep reaches collection settings and the names shown back', () => {
  it('remaps projects and tags settings give new items, and cleans names, notes, callbacks and keys', () => {
    const { db } = makeDeps();
    const dir = tmp('tb-qc350-red-');
    const project = `Acme ${TOKEN}`;
    insertRecord(db, { kind: 'source', type: 'note', title: 'A', source: 'manual', bodyMd: 'Body.', originKind: 'owner', project });
    db.prepare("INSERT INTO github_repos (repo, project, added_at) VALUES ('acme/app', ?, ?)").run(project, nowIso());
    db.prepare("INSERT INTO source_rules (source, mode, include, exclude, default_project, tags, privacy, review, min_chars, updated_at) VALUES ('manual', 'collect', '[]', '[]', ?, ?, 'normal', 'unreviewed', 0, ?)").run(
      project,
      JSON.stringify([`t-${TOKEN}`.toLowerCase()]),
      nowIso(),
    );
    db.prepare("INSERT INTO gmail_labels (label_id, name, tag, kind, updated_at) VALUES ('L1', 'Deals', ?, 'user', ?)").run(`gmail/${TOKEN}`, nowIso());
    db.prepare("INSERT INTO worker_notes (principal_id, summary, at) VALUES ('p', ?, ?)").run(`Used ${TOKEN} to test.`, nowIso());
    db.prepare("INSERT INTO graph_health_dismissals (kind, key, created_at) VALUES ('projects', ?, ?)").run(`${project}|Other`, nowIso());
    db.prepare("INSERT INTO reimport_allowed (record_id, source, source_ref, allowed_at) VALUES ('rec_x', 'manual', ?, ?)").run(`ref-${TOKEN}`, nowIso());
    redactStored(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') }, { apply: true });
    const everything = JSON.stringify([
      db.prepare('SELECT project FROM github_repos').all(),
      db.prepare('SELECT default_project, tags FROM source_rules').all(),
      db.prepare('SELECT tag FROM gmail_labels').all(),
      db.prepare('SELECT summary FROM worker_notes').all(),
      db.prepare('SELECT key FROM graph_health_dismissals').all(),
      db.prepare('SELECT source_ref FROM reimport_allowed').all(),
    ]);
    expect(everything).not.toContain(TOKEN.toLowerCase().slice(4, 20));
    expect(everything).not.toContain(TOKEN.slice(4, 20));
    // The repository files under the same stand-in as the records now are.
    const recProject = (db.prepare('SELECT project FROM records LIMIT 1').get() as { project: string }).project;
    expect((db.prepare('SELECT project FROM github_repos').get() as { project: string }).project).toBe(recProject);
    expect((db.prepare('SELECT default_project FROM source_rules').get() as { default_project: string }).default_project).toBe(recProject);
  });
});

describe('QC350-7: a deleted record leaves no quotes in apps\' logged searches', () => {
  it('a search quoting it loses its text; an unrelated one keeps it', () => {
    const { db } = makeDeps();
    const dir = tmp('tb-qc350-aud-');
    const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Deal', source: 'manual', bodyMd: 'The Brightwater acquisition closes on Friday.', originKind: 'owner' });
    audit(db, { actor: bot.id, action: 'memory.search', outcome: 'ok', detail: { query: 'brightwater acquisition closes', results: 1 } });
    audit(db, { actor: bot.id, action: 'memory.context', outcome: 'ok', detail: { task: 'Summarise: the Brightwater acquisition closes soon', items: 1 } });
    audit(db, { actor: bot.id, action: 'memory.search', outcome: 'ok', detail: { query: 'onboarding flow feedback', results: 0 } });
    requestDeletion(db, [rec]);
    purgeDeletions(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') });
    const texts = (db.prepare("SELECT COALESCE(json_extract(detail, '$.query'), json_extract(detail, '$.task')) AS t FROM audit_log WHERE action IN ('memory.search', 'memory.context') ORDER BY id").all() as { t: string }[]).map((r) => r.t);
    expect(texts).toEqual(['[removed with a deleted record]', '[removed with a deleted record]', 'onboarding flow feedback']);
  });
});

describe('QC350-5/6: a restore whose earlier bank cannot be read', () => {
  it('pauses every source and collection switch, and sets the OpenRouter cap to $0', async () => {
    const root = tmp('tb-qc350-rs-');
    const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
    let db = openDb(config.dbFile);
    storeArtifact(db, config.artifactsDir, Buffer.from('original'), { mime: 'text/plain' });
    const master = ensureBackupKey(config);
    insertRecord(db, { kind: 'source', type: 'conversation', title: 'S', source: 'claude-code', bodyMd: 'Session.', originKind: 'source' });
    db.prepare("INSERT INTO drive_folders (folder_id, name, collect, updated_at) VALUES ('F1', 'Docs', 1, ?)").run(nowIso());
    db.prepare("INSERT OR IGNORE INTO openrouter (id, updated_at) VALUES (1, ?)").run(nowIso());
    db.prepare("UPDATE openrouter SET monthly_cap_usd = 100 WHERE id = 1").run();
    const backup = await runBackup(db, config, 'test', master);
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    db.close();
    const applied = applyPendingRestore(config);
    if (!applied || !('journal' in applied)) throw new Error('not applied');
    // The earlier bank can't be read.
    fs.writeFileSync(path.join(applied.journal.before, path.basename(config.dbFile)), 'not a database');
    db = openDb(config.dbFile);
    finishRestore(db, config, applied.journal);
    expect(db.prepare("SELECT mode FROM source_rules WHERE source = 'claude-code'").get()).toEqual({ mode: 'paused' });
    expect(db.prepare("SELECT collect FROM drive_folders WHERE folder_id = 'F1'").get()).toEqual({ collect: 0 });
    expect(db.prepare('SELECT monthly_cap_usd, enabled FROM openrouter WHERE id = 1').get()).toEqual({ monthly_cap_usd: 0, enabled: 0 });
    db.close();
  });
});

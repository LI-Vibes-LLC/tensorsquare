import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { ensureBackupKey, lastGoodBackup, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/db.js';
import { drillDue, integrityIfDue, lastCheck, opsAlerts, retention, runIntegrityCheck, runRestoreDrill } from '../src/ops.js';
import { insertRecord } from '../src/records.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-ops-test-'));
  dirs.push(root);
  const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: path.join(root, 'playbooks') });
  const db = openDb(config.dbFile);
  const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Kept safe', source: 'manual', bodyMd: 'Backed up text.', originKind: 'owner' });
  const art = storeArtifact(db, config.artifactsDir, Buffer.from('original bytes'), { mime: 'text/plain', filename: 'o.txt' });
  return { root, config, db, rec, art, master: ensureBackupKey(config) };
}

describe('integrity check', () => {
  it('passes on a healthy bank, rebuilds missing index entries, and reports missing originals', () => {
    const { config, db, rec, art } = setup();
    expect(runIntegrityCheck(db, config)).toMatchObject({ ok: true, quick_check: 'ok', fts: 'ok', originals: 1, originals_missing: 0 });
    db.prepare('DELETE FROM search_docs WHERE record_id = ?').run(rec);
    expect(runIntegrityCheck(db, config)).toMatchObject({ ok: true, unindexed_fixed: 1 });
    expect(db.prepare('SELECT 1 FROM search_docs WHERE record_id = ?').get(rec)).toBeTruthy();
    fs.rmSync(path.join(config.artifactsDir, art.storage), { force: true });
    const bad = runIntegrityCheck(db, config);
    expect(bad).toMatchObject({ ok: false, originals_missing: 1 });
    expect(lastCheck(db, 'integrity')).toMatchObject({ outcome: 'error' });
    expect(opsAlerts(db, config, Date.now(), false).map((a) => a.title)).toContain('The integrity check found a problem');
  });

  it('runs at most daily, and the audit log keeps 400 days', () => {
    const { config, db } = setup();
    expect(integrityIfDue(db, config)).not.toBeNull();
    expect(integrityIfDue(db, config)).toBeNull();
    expect(integrityIfDue(db, config, Date.now() + 25 * 3600_000)).not.toBeNull();
    db.prepare("INSERT INTO audit_log (at, actor, action, outcome) VALUES ('2020-01-01T00:00:00.000Z', 'system', 'old', 'ok')").run();
    expect(retention(db).audit).toBe(1);
  });
});

describe('restore drill', () => {
  it('restores the newest backup privately and checks it; a damaged backup fails the drill', async () => {
    const { config, db, master } = setup();
    expect(drillDue(db)).toBe(true);
    const out = await runBackup(db, config, 'test', master);
    const file = path.join(config.backupsDir, 'nightly', out.file);
    const r = await runRestoreDrill(db, file, master, path.basename(config.artifactsDir));
    expect(r).toMatchObject({ ok: true, records: 1, originals_checked: 1, problems: [] });
    expect(drillDue(db)).toBe(false);
    expect(drillDue(db, Date.now() + 29 * 86400_000)).toBe(true);
    // Damaged on disk: the drill fails and says so.
    const bytes = fs.readFileSync(file);
    bytes[bytes.length - 40] = bytes[bytes.length - 40]! ^ 0xff;
    fs.writeFileSync(file, bytes);
    const bad = await runRestoreDrill(db, file, master, path.basename(config.artifactsDir));
    expect(bad.ok).toBe(false);
    expect(bad.problems.join(' ')).toMatch(/integrity check/);
    expect(drillDue(db)).toBe(true); // a failed drill is retried
    expect(opsAlerts(db, config, Date.now(), true).map((a) => a.title)).toContain('The last restore drill failed');
    // No temporary folders are left behind.
    expect(fs.readdirSync(os.tmpdir()).some((d) => d.startsWith('tb-drill-') && fs.existsSync(path.join(os.tmpdir(), d, 'restore')))).toBe(false);
  });
});

describe('known-good backups', () => {
  it('the newest backup a drill passed is never pruned; a drill runs without a live database', async () => {
    const { config, db, master } = setup();
    config.backupKeep = 1;
    const first = await runBackup(db, config, 'test', master);
    const nightly = path.join(config.backupsDir, 'nightly');
    expect((await runRestoreDrill(db, path.join(nightly, first.file), master, path.basename(config.artifactsDir))).ok).toBe(true);
    expect(lastGoodBackup(db)).toBe(first.file);
    for (let i = 0; i < 2; i++) {
      await new Promise((r) => setTimeout(r, 1100)); // backup names are per second
      await runBackup(db, config, 'test', master);
    }
    const files = fs.readdirSync(nightly).filter((f) => f.endsWith('.tbbk'));
    expect(files).toContain(first.file); // kept beyond the newest 1
    expect(files.length).toBe(2);
    const r = await runRestoreDrill(null, path.join(nightly, first.file), master, path.basename(config.artifactsDir));
    expect(r.ok).toBe(true);
    // A database that can't be written doesn't stop the drill.
    const ro = new Database(config.dbFile, { readonly: true });
    try {
      expect((await runRestoreDrill(ro, path.join(nightly, first.file), master, path.basename(config.artifactsDir))).ok).toBe(true);
    } finally {
      ro.close();
    }
    // Retention keeps the drill that names the protected backup, however many checks follow.
    const ins = db.prepare("INSERT INTO ops_checks (kind, started_at, finished_at, outcome) VALUES ('integrity', 'x', 'x', 'ok')");
    for (let i = 0; i < 450; i++) ins.run();
    retention(db);
    expect(lastGoodBackup(db)).toBe(first.file);
  });
});

describe('alerts', () => {
  it('ask for a first integrity check and drill, and stay quiet once both pass', async () => {
    const { config, db, master } = setup();
    const titles = () => opsAlerts(db, config, Date.now(), true).map((a) => a.title);
    expect(titles()).toEqual(expect.arrayContaining(["The daily integrity check hasn't run", 'No restore drill yet']));
    runIntegrityCheck(db, config);
    const out = await runBackup(db, config, 'test', master);
    await runRestoreDrill(db, path.join(config.backupsDir, 'nightly', out.file), master, path.basename(config.artifactsDir));
    expect(titles().filter((t) => !/disk/i.test(t))).toEqual([]);
  });
});

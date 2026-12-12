import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDb, schemaVersion } from '../src/db/db.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { searchRecords } from '../src/search/search.js';

describe('pre-migration snapshots', () => {
  it('two upgrades from the same version in the same second each get their own snapshot', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-mig-snap-'));
    try {
      const make = (name: string) => {
        const file = path.join(dir, name);
        const v1 = new Database(file);
        v1.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
        v1.exec(MIGRATIONS[0]!.sql);
        v1.prepare("INSERT INTO schema_migrations VALUES (1, 'init', 'x')").run();
        v1.close();
        return file;
      };
      const a = make('a.db');
      const b = make('b.db');
      const backups = path.join(dir, 'backups');
      openDb(a, { backupDir: backups }).close();
      openDb(b, { backupDir: backups }).close(); // same version, same second: formerly the same file name
      expect(fs.readdirSync(backups).filter((f) => f.startsWith('pre-migrate-v1-'))).toHaveLength(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('migration 1 -> 2', () => {
  it('rebuilds records without losing rows, references or the owner, and backs up first', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-mig-'));
    const file = path.join(dir, 'tensorbank.db');
    const v1 = new Database(file);
    v1.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    v1.exec(MIGRATIONS[0]!.sql);
    v1.prepare("INSERT INTO schema_migrations VALUES (1, 'init', 'x')").run();
    const t = '2026-10-20T00:00:00.000Z';
    v1.prepare("INSERT INTO owner (id, username, password_hash, totp_secret, created_at, updated_at) VALUES (1, 'tom', 'h', 's', ?, ?)").run(t, t);
    v1.prepare("INSERT INTO principals VALUES ('prn_1', 'chatgpt', 'ChatGPT', NULL, 'active', ?, ?)").run(t, t);
    const ins = v1.prepare(
      `INSERT INTO records (id, kind, type, title, project, source, source_ref, body_md, body_sha256, origin_principal_id, review_state, is_fixture, occurred_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'p', ?, ?, ?, 'sha', ?, ?, ?, ?, ?, ?)`,
    );
    ins.run('rec_src', 'source', 'note', 'Kickoff', 'fixture', 'grp', 'Lantern kickoff body', null, 'reviewed', 1, '2026-01-01', t, t);
    ins.run('rec_src2', 'source', 'note', 'Review', 'fixture', 'grp', 'Lantern review body', null, 'reviewed', 1, null, t, t);
    ins.run('rec_der', 'derived', 'summary', 'Summary', 'chatgpt', null, 'Summary [rec_src]', 'prn_1', 'unreviewed', 1, null, t, t);
    v1.prepare("INSERT INTO edges VALUES ('edg_1', 'rec_der', 'rec_src', 'derived_from', ?)").run(t);
    v1.prepare("INSERT INTO work_items (id, task, status, input_record_ids, is_fixture, result_record_id, created_at, updated_at) VALUES ('wrk_1', 'summarize', 'done', '[\"rec_src\"]', 1, 'rec_der', ?, ?)").run(t, t);
    v1.prepare("INSERT INTO enrichments VALUES ('enr_1', 'rec_der', 'summarize', 1, 'sha', 'm', 'prn_1', 'wrk_1', ?)").run(t);
    v1.close();

    const db = openDb(file, { backupDir: path.join(dir, 'backups') });
    expect(schemaVersion(db)).toBe(MIGRATIONS.at(-1)!.version);
    expect(fs.readdirSync(path.join(dir, 'backups')).some((f) => f.startsWith('pre-migrate-v1-'))).toBe(true);
    expect(db.prepare('SELECT username FROM owner').get()).toEqual({ username: 'tom' });

    const rows = db.prepare('SELECT id, origin_kind, review_state, source_created_at, source_ref, revision_count, processing_state FROM records ORDER BY id').all();
    expect(rows).toEqual([
      { id: 'rec_der', origin_kind: 'ai', review_state: 'unreviewed', source_created_at: null, source_ref: null, revision_count: 1, processing_state: 'ready' },
      { id: 'rec_src', origin_kind: 'source', review_state: 'confirmed', source_created_at: '2026-01-01T00:00:00.000Z', source_ref: 'p/rec_src', revision_count: 1, processing_state: 'ready' },
      { id: 'rec_src2', origin_kind: 'source', review_state: 'confirmed', source_created_at: null, source_ref: 'p/rec_src2', revision_count: 1, processing_state: 'ready' },
    ]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM revisions').get()).toEqual({ n: 3 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM edges').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM enrichments').get()).toEqual({ n: 1 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(searchRecords(db, { q: 'lantern' }).total).toBe(2);

    // Foreign keys still cascade through the rebuilt table.
    db.prepare("DELETE FROM work_items WHERE id = 'wrk_1'").run();
    db.prepare("DELETE FROM records WHERE id = 'rec_der'").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM edges').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM enrichments').get()).toEqual({ n: 0 });

    db.close();
    // Reopening is a no-op.
    const again = openDb(file, { backupDir: path.join(dir, 'backups') });
    expect(fs.readdirSync(path.join(dir, 'backups'))).toHaveLength(1);
    again.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

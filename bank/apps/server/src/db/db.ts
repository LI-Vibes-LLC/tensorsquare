import Database from 'better-sqlite3';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as sqliteVec from 'sqlite-vec';
import { nowIso } from '../util.js';
import { MIGRATIONS } from './migrations.js';
import { nameKey } from '../names.js';
import { freshness, rankFactor } from '../freshness.js';
import { indexColumns } from '../search/indexer.js';
import { textMatches, type MatchSpec } from '../search/textmatch.js';

export type DB = Database.Database;

export interface OpenDbOptions {
  /** Where to write a consistent copy of an existing database before migrating it. */
  backupDir?: string;
}

export function openDb(file: string, opts: OpenDbOptions = {}): DB {
  // In a Square's container after its first start: opened, never created (A2, QC-a2-rc2-3). // TensorSquare fork (docs/fork-ledger.md)
  const mustExist = process.env.TB_SQUARE_MODE === '1' && process.env.TB_DATABASES === 'existing' && file !== ':memory:'; // TensorSquare fork (docs/fork-ledger.md)
  if (file !== ':memory:' && !mustExist) fs.mkdirSync(path.dirname(file), { recursive: true }); // TensorSquare fork (docs/fork-ledger.md)
  const db = new Database(file, { fileMustExist: mustExist }); // TensorSquare fork (docs/fork-ledger.md)
  // Every connection loads sqlite-vec: the vector table and its cleanup trigger need the vec0 module.
  sqliteVec.load(db);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  // Freed pages are zeroed, so redacted or deleted text doesn't linger in the file (or in backups).
  db.pragma('secure_delete = ON');
  // Staleness propagates through chains of derived records (migration 5).
  db.pragma('recursive_triggers = ON');
  registerFunctions(db);
  migrate(db, file, opts);
  return db;
}

/**
 * A read-only connection holding one read transaction: everything read through it is the database as it was at its
 * first read, whatever is written meanwhile (WAL), without holding up those writes. For an export streamed over
 * minutes (QC339-3). The caller closes it (closeSnapshot).
 */
export function openSnapshot(file: string): DB {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  sqliteVec.load(db);
  db.pragma('busy_timeout = 5000');
  registerFunctions(db);
  db.exec('BEGIN');
  db.prepare('SELECT COUNT(*) FROM schema_migrations').get(); // the snapshot starts at the first read
  return db;
}

export function closeSnapshot(db: DB): void {
  try {
    if (db.inTransaction) db.exec('ROLLBACK');
  } finally {
    db.close();
  }
}

function registerFunctions(db: DB): void {
  // SQLite's lower() folds ASCII only; rules compared case-insensitively use this instead.
  db.function('tb_fold', { deterministic: true }, (s: unknown) => (typeof s === 'string' ? foldCase(s) : s) as string | null);
  // People's names as people.ts matches them (no case, accents, punctuation or titles).
  db.function('tb_namekey', { deterministic: true }, (s: unknown) => (typeof s === 'string' ? nameKey(s) : null));
  // How much of a search result's relevance its freshness keeps (freshness.ts), for ranking in SQL.
  db.function('tb_rankfactor', { deterministic: true, varargs: true }, (...a: unknown[]) => {
    const s = (v: unknown) => (typeof v === 'string' ? v : null);
    const f = freshness(
      { decay_class: s(a[0]), rule_class: s(a[1]), source: s(a[2]) ?? '', review_state: s(a[3]) ?? '', origin_kind: s(a[4]) ?? '', type: s(a[5]) ?? '', source_created_at: s(a[6]), source_modified_at: s(a[7]), verified_at: s(a[8]), valid_until: s(a[9]) },
      Number(a[10]),
      { transient: Number(a[11]), ordinary: Number(a[12]) },
    );
    return rankFactor(f.value);
  });
  // Whether a text matches a search (textmatch.ts: the keyword index's tokens, stems, phrases, prefixes and
  // exclusions; the search as JSON): as-of searches check a record's text as it was then (search.ts), which the
  // keyword index (current text) can't.
  // Arguments: the version as JSON [title, body Markdown], the record's tags, the search.
  db.function('tb_textmatch', { deterministic: true }, (version: unknown, tags: unknown, spec: unknown) => {
    if (typeof version !== 'string' || typeof spec !== 'string') return 0;
    const [title, body] = JSON.parse(version) as [string, string];
    const cols = indexColumns(title, body);
    return textMatches([cols.title, cols.headings, typeof tags === 'string' ? tags : '', cols.body], JSON.parse(spec) as MatchSpec) ? 1 : 0;
  });
}

/** Unicode case folding for case-insensitive matching ('Équipe' and 'ÉQUIPE' match). */
export function foldCase(s: string): string {
  return s.normalize('NFKC').toLowerCase();
}

export function schemaVersion(db: DB): number {
  return (db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get() as { v: number }).v;
}

function migrate(db: DB, file: string, opts: OpenDbOptions): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
  const from = schemaVersion(db);
  const pending = MIGRATIONS.filter((m) => m.version > from);
  if (pending.length === 0) return;

  if (from > 0 && file !== ':memory:' && opts.backupDir) {
    fs.mkdirSync(opts.backupDir, { recursive: true });
    const stamp = nowIso().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    // Unique per process and attempt: the service and a CLI command can upgrade at the same moment,
    // and VACUUM INTO refuses an existing file. Each keeps its own snapshot; the migrations
    // themselves are serialized below.
    const target = path.join(opts.backupDir, `pre-migrate-v${from}-${stamp}-${process.pid}-${randomBytes(4).toString('hex')}.db`);
    db.prepare('VACUUM INTO ?').run(target);
  }

  for (const m of pending) {
    if (m.foreignKeysOff) db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        // Another process (the CLI or the service) may have applied it since we looked.
        if (db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(m.version)) return;
        db.exec(m.sql);
        m.run?.(db);
        if (m.foreignKeysOff) {
          const broken = db.prepare('PRAGMA foreign_key_check').all();
          if (broken.length) throw new Error(`migration ${m.version} broke ${broken.length} foreign keys`);
        }
        db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(m.version, m.name, nowIso());
      }).immediate();
    } finally {
      if (m.foreignKeysOff) db.pragma('foreign_keys = ON');
    }
  }
}

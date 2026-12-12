import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';

// The bank lock: what lets a restore (restore.ts) move the live database and originals only while nothing else has
// them open. Every CLI process that opens the bank (ingest from the PC, the backup job, maintenance) holds it shared
// for its lifetime; the service, putting a restore in place at startup, takes it exclusively, and waits (by
// restarting shortly) while anyone holds it. It is a read transaction on a small lock file (rollback journal, not
// WAL): the operating system holds the SQLite lock, across processes, and drops it when a process exits.

// Held shared locks: referenced for the process's life (a collected connection would close and let go).
const held: Database.Database[] = [];

const lockFile = (config: Pick<Config, 'dataDir'>) => path.join(config.dataDir, '.bank-lock.db');

function open(config: Pick<Config, 'dataDir'>, timeout: number): Database.Database {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const db = new Database(lockFile(config), { timeout });
  db.exec('CREATE TABLE IF NOT EXISTS lock (x INTEGER)');
  return db;
}

/** Holds the bank lock shared until the process exits (waiting up to `waitMs` while a restore is being put in place). */
export function holdBankShared(config: Pick<Config, 'dataDir'>, waitMs = 60_000): void {
  let db: Database.Database | null = null;
  try {
    db = open(config, waitMs);
    db.exec('BEGIN');
    db.prepare('SELECT COUNT(*) FROM lock').get(); // the shared lock, held until the process ends
    held.push(db);
  } catch (err) {
    db?.close();
    if ((err as { code?: string }).code === 'SQLITE_BUSY') throw new Error('TensorBank is putting a restore in place; try again in a minute.');
    throw err;
  }
}

/**
 * The service's own lock, held for its life (data/.server-lock.db): a second instance started while one runs (by hand,
 * beside systemd's) stops at once, before it could look at a pending restore and move the running one's files.
 * Waits briefly for an instance that is just exiting (a restart).
 */
export function holdServerLock(config: Pick<Config, 'dataDir'>, waitMs = 15_000): void {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const db = new Database(path.join(config.dataDir, '.server-lock.db'), { timeout: waitMs });
  try {
    db.exec('BEGIN EXCLUSIVE');
  } catch (err) {
    db.close();
    if ((err as { code?: string }).code === 'SQLITE_BUSY') throw new Error('Another TensorBank service is running with this data folder; this one stops.');
    throw err;
  }
  held.push(db);
}

/** Takes the bank lock exclusively if no one holds it; null if someone does. */
export function tryBankExclusive(config: Pick<Config, 'dataDir'>): (() => void) | null {
  let db: Database.Database;
  try {
    db = open(config, 0);
  } catch (err) {
    if ((err as { code?: string }).code === 'SQLITE_BUSY') return null;
    throw err;
  }
  try {
    db.exec('BEGIN EXCLUSIVE');
  } catch (err) {
    db.close();
    if ((err as { code?: string }).code === 'SQLITE_BUSY') return null;
    throw err;
  }
  return () => {
    try {
      db.exec('ROLLBACK');
    } finally {
      db.close();
    }
  };
}

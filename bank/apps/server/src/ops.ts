import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from './config.js';
import type { DB } from './db/db.js';
import { backupFilesStrict, lastGoodBackup, restoreBackup } from './backup.js';
import { indexRecord } from './search/indexer.js';
import { nowIso } from './util.js';
import { aiPaused, collectionPaused, getSetting } from './settings.js';

// Operations checks, so problems surface in the app (DEC-01: alerts in the app) before they matter:
//
// - Integrity check (daily, by the service): the database's own check, the keyword index's, foreign
//   keys, every record searchable (missing index entries are rebuilt), every original on disk.
// - Restore drill (monthly, by the backup job, which alone holds the backup key): the backup just
//   made is restored into a private temporary folder and checked like a real recovery would need:
//   the database opens and passes its integrity check, its counts match the backup's header, and the
//   originals match their hashes. Nothing live is touched.
// - Retention: the audit log keeps 400 days; check and backup run logs their latest few hundred.

export const OPS_LIMITS = {
  integrityEveryMs: 24 * 3600_000,
  drillEveryMs: 28 * 24 * 3600_000,
  auditKeepDays: 400,
  runsKept: 400,
  /** Originals hashed by a drill (all of them when there are fewer). */
  drillOriginalsChecked: 2000,
};

export type CheckKind = 'integrity' | 'drill';

export interface CheckRow {
  id: number;
  kind: CheckKind;
  started_at: string;
  finished_at: string | null;
  outcome: 'running' | 'ok' | 'error';
  detail: string | null;
}

function start(db: DB, kind: CheckKind): number {
  return Number(db.prepare("INSERT INTO ops_checks (kind, started_at, outcome) VALUES (?, ?, 'running')").run(kind, nowIso()).lastInsertRowid);
}

function finish(db: DB, id: number, outcome: 'ok' | 'error', detail: Record<string, unknown>): void {
  db.prepare('UPDATE ops_checks SET finished_at = ?, outcome = ?, detail = ? WHERE id = ?').run(nowIso(), outcome, JSON.stringify(detail), id);
}

export function lastCheck(db: DB, kind: CheckKind): (Omit<CheckRow, 'detail'> & { detail: Record<string, unknown> | null }) | null {
  const r = db.prepare("SELECT * FROM ops_checks WHERE kind = ? AND outcome <> 'running' ORDER BY id DESC LIMIT 1").get(kind) as CheckRow | undefined;
  return r ? { ...r, detail: r.detail ? (JSON.parse(r.detail) as Record<string, unknown>) : null } : null;
}

const sha256File = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ------------------------------------------------------------------ integrity

export interface IntegrityResult {
  ok: boolean;
  quick_check: string;
  fts: string;
  foreign_key_violations: number;
  unindexed_fixed: number;
  originals: number;
  originals_missing: number;
  problems: string[];
  /** What was found wrong and put right (the check passes again): reported, not a failure. */
  repaired: string[];
}

const ftsCheck = (db: DB): string => {
  try {
    db.exec("INSERT INTO search_fts (search_fts) VALUES ('integrity-check')");
    return 'ok';
  } catch (err) {
    return String((err as Error).message).slice(0, 200);
  }
};

/**
 * The backup files on disk, for retention to keep their runs; null when they can't be listed (no backups folder given,
 * or not readable here): then no run that names a file is trimmed.
 */
function backupFilesOnDisk(config: Pick<Config, 'artifactsDir'> & Partial<Pick<Config, 'backupsDir'>>): string[] | null {
  if (!config.backupsDir) return null;
  try {
    return backupFilesStrict({ backupsDir: config.backupsDir });
  } catch {
    return null;
  }
}

/** Checks the live database and originals; rebuilds missing search entries and a damaged keyword index. */
export function runIntegrityCheck(db: DB, config: Pick<Config, 'artifactsDir'> & Partial<Pick<Config, 'backupsDir'>>): IntegrityResult {
  const id = start(db, 'integrity');
  const problems: string[] = [];
  const repaired: string[] = [];
  let out: IntegrityResult = { ok: false, quick_check: '', fts: '', foreign_key_violations: 0, unindexed_fixed: 0, originals: 0, originals_missing: 0, problems, repaired };
  try {
    let fts = ftsCheck(db);
    // The keyword index is derived from text it stores itself: a damaged one is rebuilt from that (under a second) and
    // checked again. The finding stays in the report (Operations shows it), so a recurring cause is noticed.
    if (fts !== 'ok') {
      try {
        db.transaction(() => {
          db.exec("INSERT INTO search_fts (search_fts) VALUES ('rebuild')");
          db.exec("INSERT INTO search_fts (search_fts) VALUES ('optimize')");
        }).immediate();
      } catch {
        // reported below as still failing
      }
      const again = ftsCheck(db);
      if (again === 'ok') repaired.push(`keyword index rebuilt (${fts})`);
      else problems.push(`keyword index: ${again}`);
      fts = again;
    }
    // Read after the repair: the database's own check covers the index's tables too.
    const qc = (db.pragma('quick_check') as { quick_check: string }[]).map((r) => r.quick_check);
    const quick = qc.length === 1 && qc[0] === 'ok' ? 'ok' : qc.slice(0, 5).join('; ');
    if (quick !== 'ok') problems.push(`database check: ${quick}`);
    const fk = (db.pragma('foreign_key_check') as unknown[]).length;
    if (fk) problems.push(`${fk} broken references`);
    // Records missing from the keyword index are indexed again (harmless if they reappear).
    const missing = db.prepare("SELECT r.id FROM records r LEFT JOIN search_docs d ON d.record_id = r.id WHERE d.record_id IS NULL AND r.lifecycle_state <> 'deleted'").all() as { id: string }[];
    if (missing.length) db.transaction(() => missing.forEach((m) => indexRecord(db, m.id)))();
    const arts = db.prepare('SELECT storage FROM artifacts').all() as { storage: string }[];
    const gone = arts.filter((a) => !fs.existsSync(path.join(config.artifactsDir, a.storage))).length;
    if (gone) problems.push(`${gone} original file${gone === 1 ? '' : 's'} missing on disk`);
    out = { ok: problems.length === 0, quick_check: quick, fts, foreign_key_violations: fk, unindexed_fixed: missing.length, originals: arts.length, originals_missing: gone, problems, repaired };
    retention(db, Date.now(), backupFilesOnDisk(config));
    finish(db, id, out.ok ? 'ok' : 'error', { ...out });
  } catch (err) {
    problems.push(String((err as Error).message).slice(0, 300));
    finish(db, id, 'error', { ...out, problems });
  }
  return out;
}

/** Runs the integrity check if a day has passed since the last one (called hourly by the service). */
export function integrityIfDue(db: DB, config: Pick<Config, 'artifactsDir'> & Partial<Pick<Config, 'backupsDir'>>, nowMs = Date.now()): IntegrityResult | null {
  const last = lastCheck(db, 'integrity');
  if (last?.finished_at && nowMs - Date.parse(last.finished_at) < OPS_LIMITS.integrityEveryMs) return null;
  return runIntegrityCheck(db, config);
}

/** Old audit entries and run logs go; nothing else. */
export function retention(db: DB, nowMs = Date.now(), backupFiles?: string[] | null): { audit: number } {
  const cutoff = new Date(nowMs - OPS_LIMITS.auditKeepDays * 86400_000).toISOString();
  const audit = db.prepare('DELETE FROM audit_log WHERE at < ?').run(cutoff).changes;
  // The last passed drill is kept however old: it names the backup that pruning protects.
  db.prepare(
    "DELETE FROM ops_checks WHERE id NOT IN (SELECT id FROM ops_checks ORDER BY id DESC LIMIT ?) AND id IS NOT (SELECT MAX(id) FROM ops_checks WHERE kind = 'drill' AND outcome = 'ok')",
  ).run(OPS_LIMITS.runsKept);
  // The run of every backup file still on disk is kept too (and of the one a drill proved good, which pruning keeps
  // however old): a copy tool's pulls list them and mark each copied by its run (markPulled), so without the run every later
  // pull would stop at that file (QC338-2, QC339-2: a keep count above the runs kept, or many failed runs).
  // Files that can't be listed (backupFiles null or not given): no run naming a file is trimmed, only those naming none.
  const keep = [...new Set([...(backupFiles ?? []), ...[lastGoodBackup(db)].filter((f): f is string => !!f)])];
  db.prepare(
    `DELETE FROM backup_runs WHERE outcome <> 'running' AND id NOT IN (SELECT id FROM backup_runs ORDER BY id DESC LIMIT ?)
       AND (file IS NULL OR (? AND file NOT IN (SELECT value FROM json_each(?))))`,
  ).run(OPS_LIMITS.runsKept, backupFiles ? 1 : 0, JSON.stringify(keep));
  return { audit };
}

// ------------------------------------------------------------------ restore drill

export interface DrillResult {
  ok: boolean;
  file: string;
  seconds: number;
  records: number;
  originals_checked: number;
  problems: string[];
}

/**
 * Restores a backup into a private temporary folder and checks what a recovery would need. Takes
 * the master key (only the backup job has it).
 */
export async function runRestoreDrill(db: DB | null, backupFile: string, master: Buffer, artifactsBase: string): Promise<DrillResult> {
  // Recorded when a live database is at hand (backup:drill runs without one if it is damaged), and
  // only best effort: a database that can't be written must not stop the backup being tested.
  let id = 0;
  try {
    if (db) id = start(db, 'drill');
  } catch {
    id = 0;
  }
  const t0 = Date.now();
  const problems: string[] = [];
  let records = 0;
  let checked = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-drill-'));
  try {
    // Authenticated over the whole file before anything is decrypted (backup.ts).
    const dest = path.join(dir, 'restore');
    const header = await restoreBackup(backupFile, master, dest);
    const restoredDb = path.join(dest, 'tensorbank.db');
    if (!fs.existsSync(restoredDb)) problems.push('the restored backup has no database');
    else {
      const r = new Database(restoredDb, { readonly: true });
      try {
        const ic = (r.pragma('integrity_check') as { integrity_check: string }[]).map((x) => x.integrity_check);
        if (!(ic.length === 1 && ic[0] === 'ok')) problems.push(`restored database check: ${ic.slice(0, 3).join('; ')}`);
        const schema = (r.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v;
        if (schema !== header.schema_version) problems.push(`schema ${schema}, header says ${header.schema_version}`);
        records = (r.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n;
        if (records !== header.records) problems.push(`${records} records, header says ${header.records}`);
        const arts = r.prepare('SELECT sha256, storage FROM artifacts ORDER BY random()').all() as { sha256: string; storage: string }[];
        if (arts.length !== header.artifacts) problems.push(`${arts.length} originals listed, header says ${header.artifacts}`);
        let bad = 0;
        for (const a of arts.slice(0, OPS_LIMITS.drillOriginalsChecked)) {
          const f = path.join(dest, artifactsBase, a.storage);
          checked++;
          if (!fs.existsSync(f) || sha256File(f) !== a.sha256) bad++;
        }
        if (bad) problems.push(`${bad} of ${checked} originals missing or altered in the backup`);
      } finally {
        r.close();
      }
    }
  } catch (err) {
    problems.push(String((err as Error).message).slice(0, 300));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const out: DrillResult = { ok: problems.length === 0, file: path.basename(backupFile), seconds: Math.round((Date.now() - t0) / 1000), records, originals_checked: checked, problems };
  try {
    if (db && id) finish(db, id, out.ok ? 'ok' : 'error', { ...out });
  } catch {
    // the result is still returned and printed
  }
  return out;
}

export function drillDue(db: DB, nowMs = Date.now()): boolean {
  const last = lastCheck(db, 'drill');
  return !last?.finished_at || nowMs - Date.parse(last.finished_at) >= OPS_LIMITS.drillEveryMs || last.outcome === 'error';
}

// ------------------------------------------------------------------ status and alerts

export interface Alert {
  level: 'error' | 'warn' | 'info';
  title: string;
  detail: string;
  href: string;
}

/** Free space where the data lives. */
export function diskSpace(dir: string): { free: number; total: number } | null {
  try {
    const s = fs.statfsSync(dir);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch {
    return null;
  }
}

/** Operations alerts for the overview (backups have their own, in admin/api.ts). */
export function opsAlerts(db: DB, config: Pick<Config, 'dataDir'>, nowMs = Date.now(), hasBackups = true): Alert[] {
  const out: Alert[] = [];
  // The checks and the disk are shown in the Backups card (Operations › Backups).
  const href = '/operations?tab=restore&show=Backups';
  const integ = lastCheck(db, 'integrity');
  if (integ?.outcome === 'error') {
    const p = (integ.detail?.problems as string[] | undefined) ?? [];
    out.push({ level: 'error', title: 'The integrity check found a problem', detail: `${p.join('; ') || 'See Operations.'} The runbook (docs/runbook.md) says what to do.`, href });
  } else if (!integ || nowMs - Date.parse(integ.finished_at ?? integ.started_at) > 2 * OPS_LIMITS.integrityEveryMs) {
    out.push({ level: 'warn', title: "The daily integrity check hasn't run", detail: 'The service runs it once a day; check that it is running.', href });
  } else if (((integ.detail?.repaired as string[] | undefined) ?? []).length) {
    // Shown until the next daily check passes without one.
    const r = integ.detail!.repaired as string[];
    out.push({ level: 'warn', title: 'The integrity check repaired something', detail: `${r.join('; ')}. It passes now; if this recurs, see docs/runbook.md.`, href });
  }
  if (hasBackups) {
    const drill = lastCheck(db, 'drill');
    if (drill?.outcome === 'error') {
      const p = (drill.detail?.problems as string[] | undefined) ?? [];
      out.push({ level: 'error', title: 'The last restore drill failed', detail: `${p.join('; ') || 'See Operations.'} Backups may not restore; see docs/runbook.md.`, href });
    } else if (!drill || nowMs - Date.parse(drill.finished_at ?? drill.started_at) > OPS_LIMITS.drillEveryMs + 7 * 86400_000) {
      out.push({ level: 'warn', title: drill ? 'The monthly restore drill is overdue' : 'No restore drill yet', detail: 'The nightly backup job runs one each month. Run one now: sudo systemctl start tensorbank-backup (it drills when due), or see docs/runbook.md.', href });
    }
  }
  const disk = diskSpace(config.dataDir);
  if (disk && disk.total > 0) {
    const pct = disk.free / disk.total;
    const gb = disk.free / 1024 ** 3;
    if (gb < 2 || pct < 0.03) out.push({ level: 'error', title: 'The server is almost out of disk space', detail: `${gb.toFixed(1)} GB free. Backups and new records will fail soon.`, href });
    else if (gb < 10 || pct < 0.1) out.push({ level: 'warn', title: 'Disk space is getting low', detail: `${gb.toFixed(1)} GB free (${Math.round(pct * 100)}%).`, href });
  }
  const g = db.prepare('SELECT last_error, token_sealed FROM google_connection WHERE id = 1').get() as { last_error: string | null; token_sealed: string | null } | undefined;
  if (g?.last_error) out.push({ level: 'warn', title: g.token_sealed ? 'Google sync failed' : 'Google needs signing in again', detail: g.last_error, href: '/import?show=Google%3A%20Gmail%2C%20Drive%20and%20Calendar' });
  const or = db.prepare('SELECT last_error FROM openrouter WHERE id = 1 AND enabled = 1').get() as { last_error: string | null } | undefined;
  // Paused (Settings, or after a restore until the owner resumes); a restore that couldn't be put in place; deletions failing.
  if (collectionPaused(db) || aiPaused(db)) {
    const what = [collectionPaused(db) ? 'automatic collection' : '', aiPaused(db) ? 'AI work' : ''].filter(Boolean).join(' and ');
    out.push({ level: 'info', title: `TensorBank has ${what} paused`, detail: 'Nothing new is collected or worked on until you resume (it starts paused after a restore).', href: '/settings?show=Pause' });
  }
  const restoreErr = getSetting(db, 'restore.error');
  if (restoreErr) {
    try {
      const e = JSON.parse(restoreErr) as { error: string };
      out.push({ level: 'error', title: 'A restore could not be put in place', detail: e.error, href: '/operations?tab=restore' });
    } catch {
      // unreadable: nothing to show
    }
  }
  const delFailed = (db.prepare("SELECT COUNT(*) AS n FROM deletions WHERE status = 'failed'").get() as { n: number }).n;
  if (delFailed) out.push({ level: 'warn', title: `${delFailed} deletion${delFailed === 1 ? '' : 's'} not finished`, detail: 'They are retried every hour; the records are already hidden.', href: '/settings' });
  const gh = db.prepare('SELECT last_error FROM github_connection WHERE id = 1 AND token_sealed IS NOT NULL').get() as { last_error: string | null } | undefined;
  if (gh?.last_error) out.push({ level: 'warn', title: 'GitHub sync failed', detail: gh.last_error, href: '/import?show=GitHub' });
  if (or?.last_error) out.push({ level: 'warn', title: 'The OpenRouter worker stopped or skipped work', detail: or.last_error, href: '/operations?tab=workers&show=OpenRouter' });
  // The PC collector: quiet for three days while it used to send (the PC may just be off).
  const lastCollect = (db.prepare("SELECT MAX(at) AS at FROM audit_log WHERE action = 'ingest.batch' AND actor LIKE 'collector:%'").get() as { at: string | null }).at;
  if (lastCollect && nowMs - Date.parse(lastCollect) > 3 * 86400_000) {
    out.push({ level: 'info', title: 'The PC collector has been quiet for 3 days', detail: 'No Claude Code or Codex sessions arrived. If the PC is on, check its log (%LOCALAPPDATA%\\TensorBank\\collector.log).', href: '/connections?tab=devices' });
  }
  return out;
}

export function opsStatus(db: DB, config: Pick<Config, 'dataDir'>) {
  return { integrity: lastCheck(db, 'integrity'), drill: lastCheck(db, 'drill'), disk: diskSpace(config.dataDir) };
}

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SquareError } from '@tensorsquare/contracts';
import { ensureDurable, writeDurableOnce } from '@tensorsquare/history';
import { hasOwner } from '../auth/owner.js';
import { getSetting, setSetting } from '../db.js';
import type { Square } from '../square.js';
import { cleanEvent, DETECTOR_VERSION, readBundle, type Bundle } from './export.js';
import { HALL_SINCE_MESSAGE, LEGACY_SLOT_TABLES, resetAfterRestore } from '../hall/ingest.js';
import { voidRestoredAuthority } from './after-restore.js';
import { flushIntakeRestoreAudit } from '../intake/intake.js';
import { HALL_TABLES } from '../hall/schema.js';
import { SHAPE_TABLES } from '../hall/shape/schema.js';
import { HALL_BENCH_TABLES } from '../hall/bench/schema.js';
import { HALL_COMPARE_TABLES } from '../hall/bench/compare-schema.js';
import { HALL_RESEARCH_TABLES } from '../hall/research/schema.js';

// Restore (v0.2.1 AC-25): an export into a fresh Square (no owner, no agents yet). What it brings back is readable
// at once and can do nothing until the owner gives it back, one thing at a time:
//  - the Square is paused (recovery never resumes on its own);
//  - no agent or guest has a key (keys are never exported): the owner issues new ones;
//  - connections have no credentials: each is back to "not tested yet", to be entered and tested again;
//  - Roads aren't restored (this Square has a new identity, so the other Squares would have to connect again); their
//    agents stay as removed principals, so what they wrote stays attributed;
//  - changes that were waiting for approval are canceled; nothing that was running is re-run;
//  - invites come back revoked, with no code that could ever match (their codes were never exported), so the guests
//    who used them stay attributed (QC22-6); requests to connect come back expired, with no way to poll them.
// History is not replayed: the restored Square starts its own chain with one event naming the bundle and the head of
// the old one; the old events are kept beside it (restored/<old instance>.json) for reading.
//
// Every file is in place and on disk before the database names it (QC22-10), and the database is restored in one
// transaction that checks again that the Square is fresh (QC22-18): a restore that stops part way can be run again.

/** Tables restored, in an order that satisfies their references. */
const ORDER = [
  'principals',
  'memberships',
  'relationships',
  'threads',
  'thread_participants',
  'messages',
  'message_versions',
  'deliveries',
  'requests',
  'settings',
  'invites',
  'guest_profiles',
  'connect_requests',
  'presence_hits',
  'connections',
  'connection_usage',
  'effects',
  'work_items',
  'work_criteria',
  'artifacts',
  'artifact_versions',
  'work_results',
  'work_reviews',
  'proposals',
  'notices',
  'schedules',
  'workbench_sessions',
  'workbench_events',
  // Condensed history's summaries (QC24-9): those still waiting go to this Square's TensorBank.
  'bank_outbox',
  'monitor_results',
  'directory_impressions',
  'message_handoffs',
  'handoff_opens',
  'feeds',
  'feed_records',
  'feed_entries',
  'change_cards',
  'assistant_changes',
  // TensorHall (H0): its record and budget, as they were.
  ...HALL_TABLES,
  // TensorHall H3: plans before their versions, loops before their runs.
  ...SHAPE_TABLES,
  // TensorHall's bench (H4).
  ...HALL_BENCH_TABLES,
  // TensorHall H5.
  ...HALL_COMPARE_TABLES,
  // TensorHall H7.
  ...HALL_RESEARCH_TABLES,
];

export interface RestoreReport {
  from_instance: string;
  bundle_sha256: string;
  tables: Record<string, number>;
  artifacts: number;
  old_history_events: number;
  paused: true;
}

/** Strict: every row goes in or the restore stops (a broken reference, a duplicate), naming the table. */
function insertRows(sq: Square, table: string, rows: Record<string, unknown>[]): number {
  if (!rows.length) return 0;
  const cols = new Set((sq.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  let n = 0;
  for (const row of rows) {
    const keys = Object.keys(row).filter((k) => cols.has(k));
    if (!keys.length) continue;
    const sql =
      table === 'settings'
        ? `INSERT INTO settings (${keys.map((k) => `"${k}"`).join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at`
        : `INSERT INTO ${table} (${keys.map((k) => `"${k}"`).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
    try {
      n += sq.db.prepare(sql).run(...keys.map((k) => row[k] as never)).changes;
    } catch (e) {
      throw new SquareError('INVALID_REQUEST', `The export’s ${table} couldn’t be restored (${e instanceof Error ? e.message.slice(0, 120) : 'error'}). Nothing was restored.`);
    }
  }
  return n;
}

/** What restore puts in place of the secrets that were never exported: unusable, by construction. */
const unusable = () => `restored:${randomBytes(16).toString('hex')}`;

function assertFresh(sq: Square): void {
  if (hasOwner(sq.db)) throw new SquareError('CONFLICT', 'This Square already has an owner: restore into a fresh one.');
  const used = (sq.db.prepare("SELECT COUNT(*) AS n FROM principals WHERE kind != 'owner'").get() as { n: number }).n + (sq.db.prepare('SELECT COUNT(*) AS n FROM threads').get() as { n: number }).n;
  if (used > 0) throw new SquareError('CONFLICT', 'This Square isn’t empty: restore into a fresh one.');
}

/** The restore's receipt (QC23-11): committed with the restored state, cleared once history records it. */
export const RESTORE_RECEIPT = 'restore_receipt';

/**
 * Records a committed restore in history, if it isn't yet: the first event of the restored Square's chain names the
 * bundle and the old head. Throws if history can't take it (run restore again; owner:create waits for it).
 */
export function recordRestore(sq: Square): RestoreReport | null {
  const raw = getSetting(sq.db, RESTORE_RECEIPT);
  if (!raw) return null;
  const r = JSON.parse(raw) as RestoreReport & { old_head: { seq: number | null; hash: string | null }; old_history_verified: boolean };
  const system = (sq.db.prepare("SELECT id FROM principals WHERE kind = 'owner' LIMIT 1").get() as { id: string } | undefined)?.id ?? 'system';
  sq.log({ type: 'square.restored', actor: system, chain: [system], subject: null, payload: r });
  sq.db.prepare('DELETE FROM settings WHERE k = ?').run(RESTORE_RECEIPT);
  const { old_head: _h, old_history_verified: _v, ...report } = r;
  return report;
}

/** Restores a bundle into this Square, which must be fresh. Run again after a failure, it finishes what was left. */
export function restoreBundle(sq: Square, bytes: Buffer): RestoreReport {
  const b: Bundle = readBundle(bytes);
  // Committed before, but not yet in history: that is what is left to do.
  const pending = getSetting(sq.db, RESTORE_RECEIPT);
  if (pending) {
    if ((JSON.parse(pending) as RestoreReport).bundle_sha256 !== b.manifest.sha256) throw new SquareError('CONFLICT', 'A different restore is waiting to be recorded here: run that one again.');
    flushIntakeRestoreAudit(sq); // a retry after the commit: B's intake receipt too, if it is still waiting
    return recordRestore(sq)!;
  }
  assertFresh(sq);
  const iso = new Date(sq.now()).toISOString();
  // 1. The files, each checked against its hash and on disk before anything names it.
  let artifacts = 0;
  for (const [sha, b64] of Object.entries(b.artifacts ?? {})) {
    if (!/^[0-9a-f]{64}$/.test(sha) || typeof b64 !== 'string') throw new SquareError('INVALID_REQUEST', 'An artifact in the export isn’t valid.');
    const bytesOf = Buffer.from(b64, 'base64');
    if (createHash('sha256').update(bytesOf).digest('hex') !== sha) throw new SquareError('INVALID_REQUEST', 'An artifact in the export doesn’t match its hash.');
    const f = path.join(sq.config.dataDir, 'artifacts', sha.slice(0, 2), sha);
    // One already there (an earlier run) counts only if it is exactly these bytes (QC23-8).
    if (!writeDurableOnce(f, bytesOf, 0o400) && createHash('sha256').update(fs.readFileSync(f)).digest('hex') !== sha) {
      throw new SquareError('CONFLICT', `An artifact file already here (${sha.slice(0, 12)}…) is damaged: move it away and restore again.`);
    }
    artifacts++;
  }
  // The old history, kept for reading; named only by its validated instance id, never overwriting anything else.
  // And the history it was itself restored with, carried on (QC23-7).
  // Screened by the current detector as they are kept (QC54-5: an export made before it grew may hold what it now finds),
  // and stamped so a later export copies them as they are.
  const screened = { n: 0 };
  const archives = [{ manifest: b.manifest, events: b.history.events, verify: b.history.verify, anchors: b.history.anchors ?? [] }, ...(b.inherited ?? [])].map((a) => ({
    ...a,
    events: a.events.map((e) => cleanEvent(e, screened)),
    screened: DETECTOR_VERSION,
  }));
  for (const a of archives) {
    const archive = path.join(sq.config.dataDir, 'restored', `${a.manifest.instance_id}.json`);
    const archived = JSON.stringify(a);
    if (!writeDurableOnce(archive, archived) && fs.readFileSync(archive, 'utf8') !== archived) {
      // The same export's history, kept by a run before it was screened this way (QC54-5): replaced with this one.
      // Another export's (another restore of that Square) is refused, as before.
      let same = false;
      try {
        same = (JSON.parse(fs.readFileSync(archive, 'utf8')) as { manifest?: { sha256?: unknown } }).manifest?.sha256 === a.manifest.sha256;
      } catch {
        same = false;
      }
      if (!same) throw new SquareError('CONFLICT', 'A different restore of that Square is already here.');
      const tmp = `${archive}.${process.pid}.rescreen.tmp`;
      fs.rmSync(tmp, { force: true });
      if (!writeDurableOnce(tmp, archived)) throw new SquareError('CONFLICT', 'A different restore of that Square is already here.');
      fs.renameSync(tmp, archive);
      ensureDurable(archive);
    }
  }
  // 2. The database, in one transaction, the Square checked fresh again inside it.
  const counts: Record<string, number> = {};
  sq.db
    .transaction(() => {
      assertFresh(sq);
      // Under the write lock the artifact sweep also takes (QC25-2): a file swept since it was staged is put back
      // before anything names it.
      for (const [sha, b64] of Object.entries(b.artifacts ?? {})) {
        const f = path.join(sq.config.dataDir, 'artifacts', sha.slice(0, 2), sha);
        if (!fs.existsSync(f)) writeDurableOnce(f, Buffer.from(b64, 'base64'), 0o400);
      }
      for (const t of ORDER) {
        let rows = (b.tables[t] ?? []) as Record<string, unknown>[];
        // QC-b3-2: an export from before the rollups' two slots: its rollups and loops go to slot 0.
        const legacy = LEGACY_SLOT_TABLES[t];
        if (legacy && b.tables[t] === undefined && Array.isArray(b.tables[legacy])) rows = b.tables[legacy] as Record<string, unknown>[];
        if (t === 'invites') rows = rows.map((r) => ({ ...r, secret_hash: unusable(), revoked_at: r.revoked_at ?? iso }));
        if (t === 'connect_requests') rows = rows.map((r) => ({ ...r, poll_hash: unusable(), state: 'expired', decided_at: r.decided_at ?? iso }));
        // Counts from an export made before migration 34 carry no handle: they were read for the exporting Square's (QC49-3).
        if (t === 'directory_impressions') rows = rows.map((r) => (typeof r.handle === 'string' ? r : { ...r, handle: b.manifest.handle }));
        counts[t] = insertRows(sq, t, rows);
        if (counts[t] !== rows.length) throw new SquareError('INVALID_REQUEST', `The export’s ${t} didn’t all restore. Nothing was restored.`);
      }
      // M1-10: artifact files the export left out (not screened, holding a credential, or unavailable when it was made)
      // are named by the restored versions but absent by design: recorded, so a later backup isn't refused for them.
      const absent = sq.db.prepare("INSERT OR IGNORE INTO restore_absent_artifacts (sha256, reason, recorded_at) VALUES (?, 'left out of the export', ?)");
      for (const r of sq.db.prepare('SELECT DISTINCT sha256 FROM artifact_versions').all() as { sha256: string }[]) {
        if (!/^[0-9a-f]{64}$/.test(r.sha256)) continue;
        if (!fs.existsSync(path.join(sq.config.dataDir, 'artifacts', r.sha256.slice(0, 2), r.sha256))) absent.run(r.sha256, iso);
      }
      // What nothing may use until the owner gives it back: Roads aren't restored here (a new identity), so their agents
      // stay removed; the rest as every restore voids it (backup/after-restore.ts: connections to "test it again",
      // effects canceled with QC-b3-3's decision rows, workbench sessions closed, feeds paused (S0), cards expired (S4),
      // the Square paused, Presence in Stealth and no directory place (QC48-1, 3), and the authority of the copy).
      sq.db.prepare("UPDATE principals SET status = 'removed', updated_at = ? WHERE kind IN ('road_agent', 'road') AND status != 'removed'").run(iso);
      voidRestoredAuthority(sq, { restoreStartedAt: iso });
      // TensorHall (H0): the restored messages are from before this Square's own record began (their hops came with the
      // export, or are rebuilt, approx); the ingest walks them again, changing none it has.
      // QC-b3-1: whether the export said where the Hall began is the export's to say (a pre-Hall one didn't).
      const since = ((b.tables.settings ?? []) as { k?: unknown; v?: unknown }[]).find((r) => r.k === HALL_SINCE_MESSAGE);
      resetAfterRestore(sq.db, { since: since ? String(since.v ?? '') : null });
      const report: RestoreReport = { from_instance: b.manifest.instance_id, bundle_sha256: b.manifest.sha256, tables: counts, artifacts, old_history_events: b.history.events.length, paused: true };
      setSetting(sq.db, RESTORE_RECEIPT, JSON.stringify({ ...report, old_head: { seq: b.manifest.history.head_seq, hash: b.manifest.history.head_hash }, old_history_verified: b.manifest.history.verified }));
    })
    .immediate();
  // B's intake receipt, written inside the transaction above, into history now that it has committed (Track B's rc-13;
  // if history refuses, the worker's retention pass writes it later).
  flushIntakeRestoreAudit(sq);
  return recordRestore(sq)!;
}

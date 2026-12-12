import type { DB } from './db/db.js';
import { nowIso } from './util.js';

// A scheduled run's life (scheduler.ts makes the runs; the work queue and the wake log report what happens to them).
// Everything that moves a run from one state to another goes through transitionRun, from the states it may leave, so
// two reports racing each other can't move it backwards. A connection's run is its open run (sent, delivered, waiting or
// started), never merely its newest row: a skipped attempt in between changes nothing (QC383-1). Work handed out in the
// run is recorded against it, so results are counted for that work only (QC383-12). Kept apart from scheduler.ts so
// work.ts can ask without importing the scheduler (which imports work.ts).

export type RunState = 'running' | 'sent' | 'delivered' | 'waiting' | 'started' | 'finished' | 'failed' | 'no_show' | 'skipped' | 'stopped';

/** States of a run that is still going: a wake sent or delivered, waiting for the agent to come, or under way. */
export const OPEN_STATES = ['sent', 'delivered', 'waiting', 'started'] as const;
export const ENDED_STATES = ['finished', 'failed', 'skipped', 'no_show', 'stopped'] as const;

interface OpenRun {
  id: string;
  state: string;
  items_cap: number | null;
  items_handed: number;
}

const OPEN_SQL = `state IN (${OPEN_STATES.map((s) => `'${s}'`).join(', ')})`;

/** The connection's run under way, if it has one. */
export function openRun(db: DB, principalId: string): OpenRun | undefined {
  return db.prepare(`SELECT id, state, items_cap, items_handed FROM schedule_runs WHERE principal_id = ? AND ${OPEN_SQL} ORDER BY at DESC, rowid DESC LIMIT 1`).get(principalId) as OpenRun | undefined;
}

/** Whether one of the connection's runs was stopped by the owner and still keeps work from it. */
function stopped(db: DB, principalId: string, nowMs: number): boolean {
  return !!db.prepare('SELECT 1 FROM schedule_runs WHERE principal_id = ? AND blocks_until > ? LIMIT 1').get(principalId, new Date(nowMs).toISOString());
}

/**
 * Moves a run to a new state, only from one of `from`. Returns whether it moved. An ended state is dated; `set` adds
 * columns to write (started_at, delivered_at …).
 */
export function transitionRun(db: DB, id: string, from: readonly RunState[], to: RunState, detail: string | null, nowMs = Date.now(), set: Record<string, string | number | null> = {}): boolean {
  const at = new Date(nowMs).toISOString();
  const cols = Object.keys(set).filter((k) => /^[a-z_]+$/.test(k));
  const ended = (ENDED_STATES as readonly string[]).includes(to);
  const sql = `UPDATE schedule_runs SET state = ?, detail = COALESCE(?, detail)${ended ? ', finished_at = ?' : ''}${cols.map((c) => `, ${c} = ?`).join('')}
    WHERE id = ? AND state IN (${from.map(() => '?').join(', ')})`;
  const args: (string | number | null)[] = [to, detail, ...(ended ? [at] : []), ...cols.map((c) => set[c]!), id, ...from];
  return db.prepare(sql).run(...args).changes > 0;
}

/**
 * Whether work may go to this connection now: `blocked` says why not (the owner stopped its run; its open run's item
 * limit is reached), `remaining` how many more items that run allows (null: no limit).
 */
export function runGate(db: DB, principalId: string, nowMs = Date.now()): { blocked: string | null; remaining: number | null } {
  if (stopped(db, principalId, nowMs)) {
    return { blocked: 'The owner stopped this run in TensorBank (Operations → Schedules); no more work goes to this connection until its next run.', remaining: 0 };
  }
  const r = openRun(db, principalId);
  if (!r || r.items_cap === null) return { blocked: null, remaining: null };
  const remaining = Math.max(0, r.items_cap - r.items_handed);
  if (remaining === 0) return { blocked: `This run's limit of ${r.items_cap} item${r.items_cap === 1 ? '' : 's'} is reached; the rest waits for the next run.`, remaining: 0 };
  return { blocked: null, remaining };
}

/** Work handed to a connection (work.ts nextWork): recorded against its open run, which has started. */
export function noteRunHandout(db: DB, principalId: string, workIds: string[]): void {
  if (!workIds.length) return;
  const r = openRun(db, principalId);
  if (!r) return;
  const now = nowIso();
  const add = db.prepare('INSERT OR IGNORE INTO schedule_run_items (run_id, work_id, at) VALUES (?, ?, ?)');
  // Counted once each: the same item handed out again in the run is not a second one. Added to what the run already
  // counted, never recounted from the ledger (a run begun before it existed keeps what it used: QC384-14).
  let added = 0;
  for (const w of workIds) added += add.run(r.id, w, now).changes;
  db.prepare('UPDATE schedule_runs SET items_handed = items_handed + ?, last_activity_at = ? WHERE id = ?').run(added, now, r.id);
  transitionRun(db, r.id, ['sent', 'delivered', 'waiting'], 'started', null, Date.now(), { started_at: now });
}

/** A result accepted from a connection (work.ts submitResult): activity in its open run, if the work was its. */
export function noteRunActivity(db: DB, principalId: string, workId: string): void {
  const r = openRun(db, principalId);
  if (!r || r.state !== 'started') return;
  if (!db.prepare('SELECT 1 FROM schedule_run_items WHERE run_id = ? AND work_id = ?').get(r.id, workId)) return;
  db.prepare('UPDATE schedule_runs SET last_activity_at = ? WHERE id = ?').run(nowIso(), r.id);
}

/** Results accepted for the work a run handed out. */
export function runResults(db: DB, runId: string, principalId: string): number {
  return (
    db
      .prepare(
        `SELECT COUNT(DISTINCT s.work_item_id) AS n FROM work_submissions s JOIN schedule_run_items i ON i.work_id = s.work_item_id
          WHERE i.run_id = ? AND s.principal_id = ? AND s.outcome = 'accepted'`,
      )
      .get(runId, principalId) as { n: number }
  ).n;
}

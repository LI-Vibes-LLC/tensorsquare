import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response, NextFunction } from 'express';
import type { DB } from '../db.js';
import type { Square } from '../square.js';
import { SERVER_VERSION } from '../version.js';

/** /healthz as Express routes it (any case, a trailing slash): kept out of the owner's numbers and the access log (a4-10). */
export const isHealthPath = (p: string): boolean => /^\/healthz\/?$/i.test(p);

// Metrics (B10): how this Square is doing, for its owner (Settings → This Square) and the
// operator (`tensorsquare <handle> metrics`). Counts and times only: never a message, a name or an address.
//
// - HTTP: requests, server errors and latency over the last hour, kept per minute in this process's memory.
// - The worker's loops, as the worker last recorded them (worker_loops): a loop not seen for a while is reported
//   stopped, so a dead worker shows on the owner's screens rather than as things quietly not happening.
// - Queues: what is waiting (deliveries, held for the owner, wakes, the Road outbox, history not yet shipped).
// - Resources: this process's memory and the databases' size on disk.

const MINUTES = 60;
const SAMPLES_PER_MINUTE = 500;
/** A loop not seen for this long is reported as stopped (the slowest runs every minute). */
export const LOOP_STALE_MS = 5 * 60_000;

interface Minute {
  minute: number;
  requests: number;
  errors: number;
  ms: number[];
}

export class HttpStats {
  readonly #minutes: Minute[] = [];
  readonly #now: () => number;
  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  record(status: number, ms: number): void {
    const minute = Math.floor(this.#now() / 60_000);
    let m = this.#minutes.at(-1);
    if (!m || m.minute !== minute) {
      m = { minute, requests: 0, errors: 0, ms: [] };
      this.#minutes.push(m);
      while (this.#minutes.length > 0 && this.#minutes[0]!.minute <= minute - MINUTES) this.#minutes.shift();
    }
    m.requests++;
    if (status >= 500) m.errors++;
    // A bounded sample per minute (the first ones, then one in replacement): enough for a p95.
    if (m.ms.length < SAMPLES_PER_MINUTE) m.ms.push(ms);
    else m.ms[Math.floor(Math.random() * SAMPLES_PER_MINUTE)] = ms;
  }

  lastHour(): { requests: number; server_errors: number; p50_ms: number | null; p95_ms: number | null } {
    const from = Math.floor(this.#now() / 60_000) - MINUTES + 1;
    const ms: number[] = [];
    let requests = 0;
    let errors = 0;
    for (const m of this.#minutes) {
      if (m.minute < from) continue;
      requests += m.requests;
      errors += m.errors;
      ms.push(...m.ms);
    }
    ms.sort((a, b) => a - b);
    const pct = (p: number) => (ms.length ? ms[Math.min(ms.length - 1, Math.floor((p / 100) * ms.length))]! : null);
    return { requests, server_errors: errors, p50_ms: pct(50), p95_ms: pct(95) };
  }

  middleware() {
    return (req: Request, res: Response, next: NextFunction) => {
      const start = performance.now();
      res.on('finish', () => {
        if (!isHealthPath(req.path)) this.record(res.statusCode, Math.round(performance.now() - start));
      });
      next();
    };
  }
}

const stats = new WeakMap<Square, HttpStats>();

export function httpStats(sq: Square): HttpStats {
  let s = stats.get(sq);
  if (!s) stats.set(sq, (s = new HttpStats(() => sq.now())));
  return s;
}

/** Worker: a loop ran (its heartbeat). Written at most every 15 s per loop. */
export function recordLoop(db: DB, loop: string, nowMs: number, last: Map<string, number>): void {
  if (nowMs - (last.get(loop) ?? 0) < 15_000) return;
  last.set(loop, nowMs);
  db.prepare(
    `INSERT INTO worker_loops (loop, pid, last_run_ms, last_ok_ms, runs) VALUES (?, ?, ?, ?, 1)
     ON CONFLICT(loop) DO UPDATE SET pid = excluded.pid, last_run_ms = excluded.last_run_ms, last_ok_ms = excluded.last_ok_ms, runs = worker_loops.runs + 1`,
  ).run(loop, process.pid, nowMs, nowMs);
}

/**
 * Worker: a task's outcome (`task:<name>` rows; QC33-10). A failure stands until that task itself succeeds: a loop that
 * runs without it doesn't clear it. Tasks aren't judged stopped by age (some run hourly or daily); their loops are.
 */
export function recordTask(db: DB, task: string, nowMs: number, error: string | null): void {
  const err = error === null ? null : error.slice(0, 500);
  db.prepare(
    `INSERT INTO worker_loops (loop, pid, last_run_ms, last_ok_ms, last_error, last_error_ms, runs) VALUES (?, ?, ?, ?, ?, ?, 1)
     ON CONFLICT(loop) DO UPDATE SET pid = excluded.pid, last_run_ms = excluded.last_run_ms,
       last_ok_ms = COALESCE(excluded.last_ok_ms, worker_loops.last_ok_ms),
       last_error = COALESCE(excluded.last_error, worker_loops.last_error),
       last_error_ms = COALESCE(excluded.last_error_ms, worker_loops.last_error_ms), runs = worker_loops.runs + 1`,
  ).run(`task:${task}`, process.pid, nowMs, err ? null : nowMs, err, err ? nowMs : null);
}

export interface LoopView {
  loop: string;
  state: 'running' | 'stopped' | 'erroring';
  last_run_at: string;
  last_error: string | null;
  last_error_at: string | null;
}

export function workerLoops(sq: Square): { state: 'running' | 'stopped' | 'erroring' | 'never_started'; loops: LoopView[] } {
  const rows = sq.db.prepare('SELECT * FROM worker_loops ORDER BY loop').all() as { loop: string; last_run_ms: number; last_ok_ms: number | null; last_error: string | null; last_error_ms: number | null }[];
  if (rows.length === 0) return { state: 'never_started', loops: [] };
  const now = sq.now();
  const loops = rows.map((r): LoopView => {
    // A loop is stopped when not seen for a while; a task (`task:` rows) is never judged by age (QC33-10).
    const stale = !r.loop.startsWith('task:') && now - r.last_run_ms > LOOP_STALE_MS;
    // Erroring: a task whose last outcome was a failure (an error newer than its last success).
    const erroring = r.last_error_ms !== null && (r.last_ok_ms === null || r.last_error_ms > r.last_ok_ms);
    return {
      loop: r.loop,
      state: stale ? 'stopped' : erroring ? 'erroring' : 'running',
      last_run_at: new Date(r.last_run_ms).toISOString(),
      last_error: r.last_error,
      last_error_at: r.last_error_ms === null ? null : new Date(r.last_error_ms).toISOString(),
    };
  });
  const state = loops.some((l) => l.state === 'stopped') ? 'stopped' : loops.some((l) => l.state === 'erroring') ? 'erroring' : 'running';
  return { state, loops };
}

function count(db: DB, sql: string, ...args: unknown[]): number {
  return (db.prepare(sql).get(...args) as { n: number }).n;
}

function fileMb(f: string): number {
  let b = 0;
  for (const suffix of ['', '-wal']) {
    try {
      b += fs.statSync(f + suffix).size;
    } catch {
      // not there
    }
  }
  return Math.round((b / 1048576) * 10) / 10;
}

export interface SystemMetrics {
  version: string;
  handle: string;
  at: string;
  uptime_s: number;
  process: { rss_mb: number; heap_mb: number };
  databases_mb: { square: number; history: number };
  http_last_hour: ReturnType<HttpStats['lastHour']>;
  worker: ReturnType<typeof workerLoops>;
  queues: { deliveries_waiting: number; held_for_you: number; requests_open: number; wakes_pending: number; road_outbox: number; history_unshipped: number | null };
  backups: { newest_at: string | null };
}

export function systemMetrics(sq: Square, newestBackupAt: string | null): SystemMetrics {
  const db = sq.db;
  const mem = process.memoryUsage();
  const custody = sq.journal.status() as { unshipped?: number };
  return {
    version: SERVER_VERSION,
    handle: sq.config.handle,
    at: new Date(sq.now()).toISOString(),
    uptime_s: Math.round(process.uptime()),
    process: { rss_mb: Math.round(mem.rss / 1048576), heap_mb: Math.round(mem.heapUsed / 1048576) },
    databases_mb: { square: fileMb(path.join(sq.config.dataDir, 'square.db')), history: fileMb(path.join(sq.config.dataDir, 'history.db')) },
    http_last_hour: httpStats(sq).lastHour(),
    worker: workerLoops(sq),
    queues: {
      deliveries_waiting: count(db, "SELECT COUNT(*) AS n FROM deliveries WHERE state IN ('queued','delivered')"),
      held_for_you: count(db, "SELECT COUNT(*) AS n FROM deliveries WHERE state = 'held'"),
      requests_open: count(db, "SELECT COUNT(*) AS n FROM requests WHERE state NOT IN ('answered','declined','expired','canceled','rejected')"),
      wakes_pending: count(db, "SELECT COUNT(*) AS n FROM wake_events WHERE state = 'pending'"),
      road_outbox: count(db, 'SELECT COUNT(*) AS n FROM road_outbox'),
      history_unshipped: typeof custody.unshipped === 'number' ? custody.unshipped : null,
    },
    backups: { newest_at: newestBackupAt },
  };
}

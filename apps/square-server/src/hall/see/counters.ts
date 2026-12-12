import type { DB } from '../../db.js';
import { utcDay } from '../ingest.js';

// Memory traffic: each agent's TensorBank reads and saves through the Square's gateway. mcp/server.ts
// registerBankTools calls countBankCall once a Bank tool has answered, with what kind of call it was (bankCallKind).
// Numbers only: who, which day, a read or a save.
//
// Never in the call's way (QC-h1-4): the count goes into a small queue in memory, written after the answer has gone (on
// the next turn of the event loop), and only if the database is free at once (busy_timeout 0 for that one write): if the
// worker holds the write lock, the counts wait for the next call or the next pass of the `hall` loop (flushBankCounts).
// Bounded: at most QUEUE_MAX agents and days waiting; past that, new ones are dropped (a number short, never a delay).
// Only a memory read or save that worked counts (QC-h1-5): a refused save, an error, or a Bank call that isn't memory
// (taking AI work, reporting a run) isn't one.

/** Bank tools that save memory: everything else that changes the Bank (work, runs, holds, proposals) isn't a save. */
export const MEMORY_SAVES = new Set(['tensorbank_save_memory', 'tensorbank_update_memory', 'tensorbank_import_memories']);
/** Bank tools that read memory (search and fetch records, context, the index, what's new, people, commitments, hand-off packs). */
export const MEMORY_READS = new Set(['search', 'fetch', 'tensorbank_search', 'tensorbank_fetch', 'tensorbank_context', 'tensorbank_index', 'tensorbank_list_projects', 'tensorbank_whats_new', 'tensorbank_people', 'tensorbank_commitments', 'tensorbank_watches', 'tensorbank_handoffs']);
const QUEUE_MAX = 1000;

/** What a Bank call was, for the map: a memory read, a memory save, or neither (or it failed). */
export function bankCallKind(tool: string, result: unknown): 'read' | 'save' | null {
  if (result && typeof result === 'object' && (result as { isError?: unknown }).isError === true) return null;
  if (MEMORY_SAVES.has(tool)) return 'save';
  if (MEMORY_READS.has(tool)) return 'read';
  return null;
}

const queue = new Map<string, { day: string; agent: string; reads: number; saves: number }>();
let scheduled = false;

/** Writes what is queued if the database is free at once; returns how many entries were written. */
export function flushBankCounts(db: DB): number {
  if (!queue.size) return 0;
  let wrote = 0;
  const prev = db.pragma('busy_timeout', { simple: true }) as number;
  try {
    db.pragma('busy_timeout = 0');
    db.transaction(() => {
      const bank = db.prepare('INSERT INTO hall_bank_days (day, agent_id, reads, saves) VALUES (?, ?, ?, ?) ON CONFLICT(day, agent_id) DO UPDATE SET reads = reads + excluded.reads, saves = saves + excluded.saves');
      const days = db.prepare('INSERT INTO hall_agent_days (day, agent_id, bank_calls) VALUES (?, ?, ?) ON CONFLICT(day, agent_id) DO UPDATE SET bank_calls = bank_calls + excluded.bank_calls');
      for (const e of queue.values()) {
        bank.run(e.day, e.agent, e.reads, e.saves);
        days.run(e.day, e.agent, e.reads + e.saves);
        wrote++;
      }
    }).immediate();
    queue.clear();
  } catch {
    // Busy (the worker is writing) or closed: kept for the next try.
    wrote = 0;
  } finally {
    db.pragma(`busy_timeout = ${Number.isFinite(prev) ? prev : 5000}`);
  }
  return wrote;
}

/** Retries (QC-h2-9): the queue is this process's own, so it retries here, backing off (1 s, 2 s … about 4 minutes in all);
 * the timers never keep the process alive (unref). The `hall` pass's flush only helps when it runs in the same process. */
const RETRIES = 8;
function retryFlush(db: DB, attempt: number): void {
  try {
    flushBankCounts(db);
  } catch {
    // closed: nothing more to do
  }
  if (!queue.size || attempt >= RETRIES) {
    scheduled = false;
    return;
  }
  const t = setTimeout(() => retryFlush(db, attempt + 1), 1000 * 2 ** attempt);
  t.unref?.();
}

/** Counts a Bank call that worked (kind from bankCallKind); never blocks, never throws. */
export function countBankCall(sq: { db: DB; now: () => number }, agentId: string, kind: 'read' | 'save' | null): void {
  if (!kind) return;
  try {
    const day = utcDay(sq.now());
    const k = `${day}|${agentId}`;
    let e = queue.get(k);
    if (!e) {
      if (queue.size >= QUEUE_MAX) return;
      queue.set(k, (e = { day, agent: agentId, reads: 0, saves: 0 }));
    }
    if (kind === 'save') e.saves++;
    else e.reads++;
    if (!scheduled) {
      scheduled = true;
      setImmediate(() => retryFlush(sq.db, 0));
    }
  } catch {
    // A count missed is a number short on the map, never a failed or slower call.
  }
}

/** How many entries wait to be written (tests). */
export const queuedBankCounts = (): number => queue.size;

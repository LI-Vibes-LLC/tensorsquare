import type { DB } from '../../db.js';
import { DAY_MS, HOP_KEEP_DAYS, measures } from '../ingest.js';
import { WAKE_TRIES_KEEP_MS } from '../health/wake.js';

// "Did it work" (H6; QC round h6): each card names one measure, read from the Hall's own tables
// over a span of time. The baseline is the 7 days before Apply. After Apply the Hall watches until 7 days have passed or
// the measure's 10th event has happened, whichever comes first: that moment is the watch's end, fixed once reached and
// measured exactly, however late the Hall gets to it (QC-h6-15). Lower is better for every measure here.
//  - Rates (loops, failures, runs) are counts over each span's real length (QC-h6-11): an hour's ten failures are 240 a
//    day. The verdict needs a ±20% change and at least one event more or fewer than the baseline's rate would give.
//  - Medians (an owner's wait, an agent's pickup) need a change of a minute or more. A span with nothing to measure has
//    no value (never zero, QC-h6-12): the result is "not enough to tell", and what was never picked up is counted.
//  - Failures count failed deliveries and failed wake-up tries, each at its own time (hall_wake_tries, QC-h6-13).
//  - A routine's runs are counted from the Hall's own copy of each run (hall_schedule_runs, kept 60 days; QC-h6-10).
// Every query reads by index over its span (the bound matrix).

export const METRICS = ['pair_loops', 'edge_wait', 'agent_failures', 'agent_pickup', 'schedule_runs', 'finding_open'] as const;
export type Metric = (typeof METRICS)[number];
export const WATCH = { days: 7, events: 10, band: 0.2 } as const;
const RATE: ReadonlySet<Metric> = new Set(['pair_loops', 'agent_failures', 'schedule_runs']);
/** The smallest change in a median that counts (ms), and in a yes/no measure. */
const STEP: Partial<Record<Metric, number>> = { edge_wait: 60_000, agent_pickup: 60_000, finding_open: 1 };
/** How long the Hall keeps what each measure is read from (a span older than that can't be measured). */
export const SCHEDULE_RUNS_KEEP_MS = 60 * DAY_MS;
const KEEP_MS: Record<Metric, number> = {
  pair_loops: HOP_KEEP_DAYS * DAY_MS,
  edge_wait: HOP_KEEP_DAYS * DAY_MS,
  agent_failures: Math.min(HOP_KEEP_DAYS * DAY_MS, WAKE_TRIES_KEEP_MS),
  agent_pickup: HOP_KEEP_DAYS * DAY_MS,
  schedule_runs: SCHEDULE_RUNS_KEEP_MS,
  finding_open: 365 * DAY_MS,
};

export interface Reading {
  /** A rate per day, a median in ms, or 0/1; null: nothing to measure in the span. */
  value: number | null;
  /** The measure's events in the span (the watch ends at the 10th). */
  events: number;
  /** The span measured: [from_ms, to_ms). */
  from_ms: number;
  to_ms: number;
  /** For a rate: the count it is made of. */
  count?: number;
  /** For pickup: messages to the agent in the span never picked up. */
  undelivered?: number;
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[s.length >> 1]!;
};
const n = (db: DB, sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n;

/** The ids a measure is about. */
export type Subject = Record<string, string>;
const pairOf = (s: Subject) => [s.a ?? '', s.b ?? ''].sort() as [string, string];

/** One measure over [from, to). */
export function readMetric(db: DB, metric: Metric, subject: Subject, from: number, to: number): Reading {
  const days = Math.max(0, to - from) / DAY_MS;
  const rate = (count: number, events: number): Reading => ({ value: days > 0 ? count / days : null, events, from_ms: from, to_ms: to, count });
  switch (metric) {
    case 'pair_loops': {
      const [a, b] = pairOf(subject);
      const loops = n(db, 'SELECT COUNT(*) AS n FROM hall_loops WHERE a_id = ? AND b_id = ? AND start_ms >= ? AND start_ms < ?', a, b, from, to);
      const hops = n(db, 'SELECT COUNT(*) AS n FROM hall_hops WHERE from_id = ? AND recipient_id = ? AND created_ms >= ? AND created_ms < ?', a, b, from, to) + n(db, 'SELECT COUNT(*) AS n FROM hall_hops WHERE from_id = ? AND recipient_id = ? AND created_ms >= ? AND created_ms < ?', b, a, from, to);
      return rate(loops, hops);
    }
    case 'edge_wait': {
      const rows = db.prepare("SELECT decided_ms - wait_from_ms AS w FROM hall_owner_time WHERE from_id = ? AND to_id = ? AND decided_ms >= ? AND decided_ms < ? AND decision IN ('released','rejected','approved','declined') LIMIT 5000").all(subject.from ?? '', subject.to ?? '', from, to) as { w: number }[];
      return { value: median(rows.map((r) => Math.max(0, r.w))), events: rows.length, from_ms: from, to_ms: to };
    }
    case 'agent_failures': {
      const id = subject.agent ?? '';
      // A failed delivery counts when it failed (its end in the span), read from the agent's hops of the span and the week
      // before it (a delivery fails within days of being sent), by the agent's index.
      const failedIn = n(db, "SELECT COUNT(*) AS n FROM hall_hops WHERE recipient_id = ? AND created_ms >= ? AND created_ms < ? AND outcome = 'failed' AND ended_ms >= ? AND ended_ms < ?", id, from - 7 * DAY_MS, to, from, to);
      const wakes = n(db, 'SELECT COUNT(*) AS n FROM hall_wake_tries WHERE agent_id = ? AND ok = 0 AND at_ms >= ? AND at_ms < ?', id, from, to);
      const hops = n(db, 'SELECT COUNT(*) AS n FROM hall_hops WHERE recipient_id = ? AND created_ms >= ? AND created_ms < ?', id, from, to);
      return rate(failedIn + wakes, hops);
    }
    case 'agent_pickup': {
      const rows = db.prepare("SELECT kind, created_ms, held_ms, released_ms, delivered_ms, read_ms, answered_ms, ended_ms, outcome FROM hall_hops WHERE recipient_id = ? AND created_ms >= ? AND created_ms < ? AND kind != 'answer' LIMIT 5000").all(subject.agent ?? '', from, to) as Parameters<typeof measures>[0][];
      const picks = rows.map((h) => measures(h).pickup).filter((x): x is number => x !== null);
      return { value: median(picks), events: picks.length, from_ms: from, to_ms: to, undelivered: rows.length - picks.length };
    }
    case 'schedule_runs': {
      const runs = n(db, 'SELECT COUNT(*) AS n FROM hall_schedule_runs WHERE schedule_id = ? AND at_ms >= ? AND at_ms < ?', subject.schedule ?? '', from, to);
      return rate(runs, runs);
    }
    case 'finding_open': {
      // Whether it was found at the span's end: open then (seen by then, and not closed before it).
      const at = to - 1;
      const open = !!db.prepare("SELECT 1 FROM hall_findings WHERE key = ? AND first_ms <= ? AND (state IN ('open','snoozed') OR state_ms > ?)").get(subject.finding ?? '', at, at);
      return { value: open ? 1 : 0, events: Math.floor(days), from_ms: from, to_ms: to };
    }
  }
}

/** The moment just after the measure's 10th event from `from` (within 7 days), or null if there is no 10th yet. */
function tenthEvent(db: DB, metric: Metric, s: Subject, from: number): number | null {
  const to = from + WATCH.days * DAY_MS;
  const k = WATCH.events - 1;
  const at = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { t: number } | undefined)?.t ?? null;
  switch (metric) {
    case 'pair_loops': {
      const [a, b] = pairOf(s);
      // Each direction's first ten (by index), then the tenth of both.
      const t = at(
        `SELECT t FROM (SELECT * FROM (SELECT created_ms AS t FROM hall_hops WHERE from_id = ? AND recipient_id = ? AND created_ms >= ? AND created_ms < ? ORDER BY created_ms LIMIT ${WATCH.events})
           UNION ALL SELECT * FROM (SELECT created_ms AS t FROM hall_hops WHERE from_id = ? AND recipient_id = ? AND created_ms >= ? AND created_ms < ? ORDER BY created_ms LIMIT ${WATCH.events})) ORDER BY t LIMIT 1 OFFSET ${k}`,
        a, b, from, to, b, a, from, to,
      );
      return t === null ? null : t + 1;
    }
    case 'edge_wait': {
      const t = at(`SELECT decided_ms AS t FROM hall_owner_time WHERE from_id = ? AND to_id = ? AND decided_ms >= ? AND decided_ms < ? ORDER BY decided_ms LIMIT 1 OFFSET ${k}`, s.from ?? '', s.to ?? '', from, to);
      return t === null ? null : t + 1;
    }
    case 'agent_failures':
    case 'agent_pickup': {
      const t = at(`SELECT created_ms AS t FROM hall_hops WHERE recipient_id = ? AND created_ms >= ? AND created_ms < ? ORDER BY created_ms LIMIT 1 OFFSET ${k}`, s.agent ?? '', from, to);
      return t === null ? null : t + 1;
    }
    case 'schedule_runs': {
      const t = at(`SELECT at_ms AS t FROM hall_schedule_runs WHERE schedule_id = ? AND at_ms >= ? AND at_ms < ? ORDER BY at_ms LIMIT 1 OFFSET ${k}`, s.schedule ?? '', from, to);
      return t === null ? null : t + 1;
    }
    case 'finding_open':
      return null;
  }
}

/**
 * The watch's end, once reached (QC-h6-15): 7 days after Apply, or just after the measure's 10th event if that came
 * first. Null while the watch goes on. The same moment whenever it is asked, so a late check measures the same span.
 */
export function watchEnd(db: DB, metric: Metric, subject: Subject, appliedMs: number, now: number): number | null {
  const week = appliedMs + WATCH.days * DAY_MS;
  const tenth = tenthEvent(db, metric, subject, appliedMs);
  const end = tenth !== null && tenth < week ? tenth : week;
  return end <= now ? end : null;
}

/** Whether a span can still be measured from what the Hall keeps. */
export const measurable = (metric: Metric, from: number, now: number): boolean => now - from <= KEEP_MS[metric];

export type Verdict = 'better' | 'no_change' | 'worse';

/** Better, no clear change or worse: after against before, lower being better; `insufficient` when either has nothing. */
export function verdict(metric: Metric, before: Reading, after: Reading): { result: Verdict; insufficient: boolean } {
  if (before.value === null || after.value === null) return { result: 'no_change', insufficient: true };
  const b = before.value;
  const a = after.value;
  if (RATE.has(metric)) {
    // At least one event more or fewer than the baseline's rate would have given over the after span (QC-h6-11).
    const expected = b * ((after.to_ms - after.from_ms) / DAY_MS);
    const got = after.count ?? 0;
    if (a <= b * (1 - WATCH.band) && expected - got >= 1) return { result: 'better', insufficient: false };
    if (a >= b * (1 + WATCH.band) && got - expected >= 1) return { result: 'worse', insufficient: false };
    return { result: 'no_change', insufficient: false };
  }
  const step = STEP[metric] ?? 1;
  if (a <= b * (1 - WATCH.band) && b - a >= step) return { result: 'better', insufficient: false };
  if (a >= b * (1 + WATCH.band) && a - b >= step) return { result: 'worse', insufficient: false };
  return { result: 'no_change', insufficient: false };
}

/** The Hall's copy of routines' runs let go after 60 days, a batch at a time (by its time index). */
export function pruneScheduleRuns(db: DB, now: number, limit = 2000): number {
  return db.prepare('DELETE FROM hall_schedule_runs WHERE id IN (SELECT id FROM hall_schedule_runs WHERE at_ms < ? ORDER BY at_ms LIMIT ?)').run(now - SCHEDULE_RUNS_KEEP_MS, limit).changes;
}

import { ownerPrincipalId } from '../../auth/owner.js';
import { getSetting, type DB } from '../../db.js';
import { listPrincipals } from '../../principals.js';
import type { ScheduleRule } from '../../schedule/cron.js';
import { runsPerDay, squareTimeZone } from '../../schedule/schedules.js';
import type { Square } from '../../square.js';
import { utcDay } from '../ingest.js';
import { addTo, newHist, stat } from '../see/stats.js';
import { DAY, emptyInput, type HealthInput } from './detectors.js';
import { plansForHealth } from '../shape/seams.js';
import { thresholds as thresholdsOf, type Thresholds } from './thresholds.js';

// The detectors' snapshot (H2): the Hall's own tables, and from the Square's rows only what the rules need
// (ids, kinds, states, times, counts, grants, connection memberships). Never a message's words.
//
// Bounded by construction (QC-h2-5): every query is in GATHER_SQL, each reads by an index over a bounded window (a week,
// or the quiet window) or a small roster table, and every list has a LIMIT; a test checks each query's plan
// (hall-h2-qc.test.ts). Per-loop and per-run evidence is a handful of indexed lookups each, at most 2,000 loops and
// 500 schedules of 50 runs.

/** The roster-sized tables a query may read whole (agents, schedules, pairs, connections, anti-jobs): bounded by the Square's own limits. */
export const SMALL_TABLES = ['principals', 'schedules', 'relationships', 'connections', 'hall_anti_jobs', 'settings', 'owner'] as const;

export const GATHER_SQL = {
  loops: 'SELECT thread_id, a_id, b_id, start_ms, end_ms, turns, rounds, ended FROM hall_loops WHERE start_ms >= ? ORDER BY start_ms DESC LIMIT 2000',
  handoffIn: "SELECT 1 FROM hall_hops WHERE thread_id = ? AND kind = 'handoff' AND created_ms BETWEEN ? AND ? LIMIT 1",
  resultBy: 'SELECT 1 FROM work_results WHERE author_id = ? AND created_at BETWEEN ? AND ? LIMIT 1',
  savedBy: 'SELECT 1 FROM hall_bank_days WHERE day BETWEEN ? AND ? AND agent_id = ? AND saves > 0 LIMIT 1',
  stops: 'SELECT sender_id, thread_id, reason, at_ms FROM hall_stops WHERE at_ms >= ? ORDER BY at_ms LIMIT 5000',
  failed: "SELECT recipient_id, ended_ms, thread_id FROM hall_hops WHERE outcome = 'failed' AND ended_ms >= ? ORDER BY ended_ms LIMIT 5000",
  wakeTries: 'SELECT agent_id, at_ms, ok FROM hall_wake_tries WHERE at_ms >= ? ORDER BY at_ms LIMIT 20000',
  schedules: 'SELECT id, name, principal_id, enabled, rule, time_zone, updated_at FROM schedules ORDER BY id LIMIT 500',
  maxDay: 'SELECT COALESCE(MAX(n), 0) AS n FROM schedule_days WHERE schedule_id = ? AND day >= ?',
  runsOf: 'SELECT r.at, r.state, r.notice_id, n.read_at FROM schedule_runs r LEFT JOIN notices n ON n.id = r.notice_id WHERE r.schedule_id = ? ORDER BY r.due_ms DESC LIMIT 50',
  sentBetween: 'SELECT 1 FROM hall_hops WHERE from_id = ? AND created_ms > ? AND created_ms < ? LIMIT 1',
  // Work changed in the last 30 days, and per item at most REVIEWS_MAX of its change requests counted (QC-h6-6: the rework
  // check only asks whether there are more than its limit).
  work: "SELECT w.id, w.assignee_id, w.reviewer_id, w.state, (SELECT COUNT(*) FROM (SELECT 1 FROM work_reviews r WHERE r.work_id = w.id AND r.verdict = 'changes_requested' LIMIT 50)) AS cr FROM work_items w WHERE w.updated_at >= ? ORDER BY w.updated_at DESC LIMIT 2000",
  held: `SELECT o.from_id, o.to_id, COUNT(*) AS items,
                SUM(CASE WHEN o.decision = 'released' THEN 1 ELSE 0 END) AS released,
                SUM(CASE WHEN o.decision = 'released' AND NOT EXISTS (SELECT 1 FROM message_versions v WHERE v.message_id = o.message_id AND v.kind = 'owner_edit') THEN 1 ELSE 0 END) AS unchanged,
                SUM(MAX(0, o.decided_ms - o.wait_from_ms)) AS wait_ms,
                SUM(MAX(0, COALESCE(h.answered_ms, h.read_ms, h.delivered_ms, o.decided_ms) - h.created_ms)) AS round_trip_ms
         FROM hall_owner_time o INDEXED BY hall_owner_time_decided JOIN hall_hops h ON h.message_id = o.message_id AND h.recipient_id = o.recipient_id
         WHERE o.decided_ms >= ? AND o.item = 'held_message' AND o.decision IN ('released', 'rejected')
         GROUP BY o.from_id, o.to_id`,
  pickup: "SELECT to_id, bucket, SUM(n) AS n FROM hall_edge_hist WHERE day >= ? AND measure = 'pickup' AND kind != 'answer' GROUP BY to_id, bucket",
  openAsks: "SELECT asker_id, COUNT(*) AS n FROM (SELECT asker_id FROM requests WHERE state IN ('held','queued','delivered','claimed','needs_input') LIMIT 5000) GROUP BY asker_id",
  antiJobs: 'SELECT id, agent_id, enforce FROM hall_anti_jobs WHERE removed_ms IS NULL LIMIT 500',
  // An agent's messages sent and received over the quiet window, from the published day rollups (QC-h6-5).
  trafficOut: 'SELECT from_id AS agent_id, SUM(hops) AS n FROM hall_edge_days WHERE day >= ? GROUP BY from_id',
  trafficIn: 'SELECT to_id AS agent_id, SUM(hops) AS n FROM hall_edge_days WHERE day >= ? GROUP BY to_id',
  edges30: "SELECT from_id, to_id, SUM(hops) AS hops FROM hall_edge_days WHERE day >= ? AND kind != 'answer' GROUP BY from_id, to_id",
  pairModes: 'SELECT from_id, to_id, mode FROM relationships LIMIT 5000',
  connections: "SELECT id, provider, agents, capabilities FROM connections WHERE status = 'connected' LIMIT 200",
} as const;

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};
const iso = (t: number) => new Date(t).toISOString();

export function gather(sq: Pick<Square, 'db' | 'now' | 'config'>, t: Thresholds = thresholdsOf(sq.db)): HealthInput {
  const db: DB = sq.db;
  const now = sq.now();
  const week = now - 7 * DAY;
  const month = now - 30 * DAY;
  const q = Object.fromEntries(Object.entries(GATHER_SQL).map(([k, s]) => [k, db.prepare(s)])) as unknown as Record<keyof typeof GATHER_SQL, { get: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown[] }>;
  const x = emptyInput(now, ownerPrincipalId(db) ?? '');
  x.googleOn = sq.config.googleOn;

  x.agents = listPrincipals(db, { includeRemoved: true })
    .filter((p) => p.kind !== 'owner' && p.kind !== 'member')
    .map((p) => {
      let qualified: boolean | null = null;
      try {
        const v = JSON.parse(getSetting(db, `qualification:${p.id}`) ?? 'null') as { ok?: unknown } | null;
        qualified = v && typeof v.ok === 'boolean' ? v.ok : null;
      } catch {
        qualified = null;
      }
      return { id: p.id, name: p.name, kind: p.kind, vendor: p.vendor, status: p.status, reachability: [...p.reachability], rules: [...p.rules], created_ms: ms(p.created_at) ?? now, last_seen_ms: ms(p.last_seen_at), qualified };
    });

  // Did anything come in or out of an agent between two times: a message (an answer counts), a work result, or a save
  // to TensorBank that day (saves are counted by day: approximate, QC-h2-15).
  const didSomething = (agent: string, from: number, to: number) =>
    !!q.sentBetween.get(agent, from, to) || !!q.resultBy.get(agent, iso(from), iso(to)) || !!q.savedBy.get(utcDay(from), utcDay(to), agent);

  x.loops = (q.loops.all(week) as { thread_id: string; a_id: string; b_id: string; start_ms: number; end_ms: number; turns: number; rounds: number; ended: string }[]).map((l) => ({
    thread_id: l.thread_id,
    a: l.a_id,
    b: l.b_id,
    start_ms: l.start_ms,
    end_ms: l.end_ms,
    turns: l.turns,
    rounds: l.rounds,
    ended: l.ended,
    evidence: !!q.handoffIn.get(l.thread_id, l.start_ms, l.end_ms) || !!q.resultBy.get(l.a_id, iso(l.start_ms), iso(l.end_ms)) || !!q.resultBy.get(l.b_id, iso(l.start_ms), iso(l.end_ms)) || !!q.savedBy.get(utcDay(l.start_ms), utcDay(l.end_ms), l.a_id) || !!q.savedBy.get(utcDay(l.start_ms), utcDay(l.end_ms), l.b_id),
  }));

  x.stops = (q.stops.all(week) as { sender_id: string; thread_id: string | null; reason: 'hop_limit' | 'loop' | 'rate'; at_ms: number }[]).map((s) => ({ sender: s.sender_id, thread: s.thread_id, reason: s.reason, at_ms: s.at_ms }));
  x.failedDeliveries = (q.failed.all(week) as { recipient_id: string; ended_ms: number; thread_id: string }[]).map((d) => ({ to: d.recipient_id, at_ms: d.ended_ms, thread: d.thread_id }));
  // Each wake-up try at its own time (QC-h2-18): a failed one is one failure then, a working one counts for the agent.
  for (const w of q.wakeTries.all(week) as { agent_id: string; at_ms: number; ok: number }[]) {
    if (w.ok) x.wakeOk[w.agent_id] = (x.wakeOk[w.agent_id] ?? 0) + 1;
    else x.wakeFails.push({ agent: w.agent_id, at_ms: w.at_ms, n: 1 });
  }

  const tz = squareTimeZone(sq as Square);
  for (const s of q.schedules.all() as { id: string; name: string; principal_id: string; enabled: number; rule: string; time_zone: string | null; updated_at: string }[]) {
    let perDay = 0;
    try {
      perDay = runsPerDay(JSON.parse(s.rule) as ScheduleRule, s.time_zone ?? tz, now);
    } catch {
      perDay = 0;
    }
    const raw = q.runsOf.all(s.id) as { at: string; state: string; notice_id: string | null; read_at: string | null }[];
    let next = now;
    const runs = raw.map((r) => {
      const at = ms(r.at) ?? now;
      const run = { at_ms: at, sent: r.state === 'sent', read: r.notice_id ? r.read_at !== null : null, acted: didSomething(s.principal_id, at, next) };
      next = at;
      return run;
    });
    x.schedules.push({ id: s.id, name: s.name, agent: s.principal_id, enabled: !!s.enabled, per_day: perDay, max_day_runs: (q.maxDay.get(s.id, utcDay(week)) as { n: number }).n, updated_ms: ms(s.updated_at) ?? now, runs });
  }

  x.work = (q.work.all(iso(month)) as { id: string; assignee_id: string | null; reviewer_id: string | null; state: string; cr: number }[]).map((r) => ({ id: r.id, assignee: r.assignee_id, reviewer: r.reviewer_id, state: r.state, changes_requested: r.cr }));
  x.held = (q.held.all(month) as { from_id: string; to_id: string; items: number; released: number; unchanged: number; wait_ms: number; round_trip_ms: number }[]).map((h) => ({ from: h.from_id, to: h.to_id, items: h.items, released: h.released, unchanged: h.unchanged, wait_ms: h.wait_ms, round_trip_ms: h.round_trip_ms }));

  const pick = new Map<string, ReturnType<typeof newHist>>();
  for (const r of q.pickup.all(utcDay(month)) as { to_id: string; bucket: number; n: number }[]) {
    let hh = pick.get(r.to_id);
    if (!hh) pick.set(r.to_id, (hh = newHist()));
    addTo(hh, r.bucket, r.n);
  }
  for (const [agent, hh] of pick) {
    const s = stat(hh);
    if (s) x.pickup.push({ agent, median_ms: s.median_over ? 3 * DAY : s.median_ms, n: s.n });
  }

  for (const r of q.openAsks.all() as { asker_id: string; n: number }[]) x.openAsks[r.asker_id] = r.n;
  x.antiJobs = (q.antiJobs.all() as { id: string; agent_id: string | null; enforce: string | null }[]).map((j) => ({ id: j.id, agent: j.agent_id, enforceable: j.enforce !== null }));
  // Traffic over the quiet window the owner set (QC-h2-17), not a fixed 30 days.
  const quietFrom = utcDay(now - t.quietDays * DAY);
  for (const r of [...q.trafficOut.all(quietFrom), ...q.trafficIn.all(quietFrom)] as { agent_id: string; n: number }[]) x.trafficRecent[r.agent_id] = (x.trafficRecent[r.agent_id] ?? 0) + r.n;
  x.edges30 = (q.edges30.all(utcDay(month)) as { from_id: string; to_id: string; hops: number }[]).map((e) => ({ from: e.from_id, to: e.to_id, hops: e.hops }));
  x.pairModes = (q.pairModes.all() as { from_id: string; to_id: string; mode: string }[]).map((m) => ({ from: m.from_id, to: m.to_id, mode: m.mode }));
  x.connections = (q.connections.all() as { id: string; provider: string; agents: string; capabilities: string }[]).map((c) => {
    const parse = <T,>(s: string, d: T): T => {
      try {
        return JSON.parse(s) as T;
      } catch {
        return d;
      }
    };
    return { id: c.id, provider: c.provider, agents: parse<string[]>(c.agents, []), capabilities: parse<Record<string, string>>(c.capabilities, {}) };
  });
  // H3's plans in force (integration 1): the plan detectors (2, 12, 16, 17) read them.
  x.plans = plansForHealth(sq, now);
  return x;
}

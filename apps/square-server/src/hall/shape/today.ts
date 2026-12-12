import type { Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { hallOn } from '../switch.js';
import { ladderView } from './ladder.js';

// What the Hall's plans tell the owner on Today (and tell the owner on Today"): a
// loop run stopped at a cap, a loop paused by its step-down, a trust ladder stepped down, and a rung on offer. Each stays
// until the owner says "Got it" on the plan's page (or for three days, for a run).

export interface HallTodayLine {
  key: string;
  level: 'info' | 'warn';
  title: string;
  detail: string;
  href: string;
}

const DAY = 86_400_000;

export function hallShapeToday(sq: Square): HallTodayLine[] {
  if (!hallOn(sq)) return [];
  const now = sq.now();
  const out: HallTodayLine[] = [];
  const runs = sq.db
    .prepare(
      `SELECT r.id, r.plan_id, r.end_reason, c.reached_ms, c.deadline_ms, c.turns_allowed, l.label, l.round_cap, l.minutes_cap FROM hall_loop_runs r
       JOIN hall_thread_caps c ON c.thread_id = r.thread_id AND c.ref_id = r.id LEFT JOIN hall_plan_loops l ON l.id = r.loop_id
       WHERE r.noted_ms IS NULL AND r.started_ms > ? AND (r.end_reason IN ('round_cap','time_cap') OR (r.ended_ms IS NULL AND (c.reached_ms IS NOT NULL OR c.deadline_ms <= ?)))
       ORDER BY r.started_ms DESC LIMIT 10`,
    )
    .all(now - 3 * DAY, now) as { id: string; plan_id: string; end_reason: string | null; reached_ms: number | null; deadline_ms: number; turns_allowed: number; label: string | null; round_cap: number | null; minutes_cap: number | null }[];
  for (const r of runs) {
    const time = r.end_reason === 'time_cap' || (r.end_reason === null && r.reached_ms === null);
    out.push({
      key: `hall-run:${r.id}`,
      level: 'warn',
      title: `The loop “${r.label ?? 'a loop'}” stopped at its ${time ? 'time' : 'round'} cap`,
      detail: time ? `Its ${r.minutes_cap ?? ''} minutes ran out before the reviewer accepted. Its conversation and run log are on the plan’s page.` : `All ${r.round_cap ?? ''} rounds (${r.turns_allowed} turns) were used before the reviewer accepted. Its conversation and run log are on the plan’s page.`,
      // Straight to that run (QC-h3-15).
      href: `/hall/plans/${r.plan_id}?show=loops&run=${r.id}`,
    });
  }
  const paused = sq.db.prepare("SELECT id, plan_id, label FROM hall_plan_loops WHERE state = 'paused' AND noted_ms IS NULL").all() as { id: string; plan_id: string; label: string }[];
  for (const l of paused)
    out.push({ key: `hall-loop-paused:${l.id}`, level: 'warn', title: `The loop “${l.label}” paused itself`, detail: '2 of its last 5 runs failed, so it stopped starting new ones. Resume it on the plan’s page when you are ready.', href: `/hall/plans/${l.plan_id}?show=loops` });
  const ladders = sq.db.prepare('SELECT agent_id, plan_id, stepped_ms, noted_ms FROM hall_ladders').all() as { agent_id: string; plan_id: string; stepped_ms: number | null; noted_ms: number | null }[];
  for (const l of ladders) {
    const v = ladderView(sq, l.agent_id);
    if (!v) continue;
    if (l.stepped_ms !== null && l.noted_ms === null)
      out.push({ key: `hall-rung-down:${l.agent_id}`, level: 'warn', title: `${v.agent.name} stepped down to rung ${v.rung} of its trust ladder`, detail: `2 of its last 5 runs failed: it may now have ${v.open_limit === 1 ? 'one question' : `${v.open_limit} questions`} open at a time.`, href: `/hall/plans/${l.plan_id}?show=ladders` });
    else if (v.offer) out.push({ key: `hall-rung-offer:${l.agent_id}`, level: 'info', title: `${v.agent.name} can move up to rung ${v.offer.to}`, detail: `${v.in_a_row} verified runs in a row. Raising it is your call: nothing changes until you do.`, href: `/hall/plans/${l.plan_id}?show=ladders` });
  }
  return out;
}

/** "Got it": the plan's lines leave Today. */
export function noteShape(sq: Square, owner: Principal, planId: string): { noted: true } {
  const now = sq.now();
  sq.db
    .transaction(() => {
      sq.db.prepare("UPDATE hall_loop_runs SET noted_ms = ? WHERE plan_id = ? AND noted_ms IS NULL AND (end_reason IN ('round_cap','time_cap') OR (ended_ms IS NULL AND EXISTS (SELECT 1 FROM hall_thread_caps c WHERE c.ref_id = hall_loop_runs.id AND (c.reached_ms IS NOT NULL OR c.deadline_ms <= ?))))").run(now, planId, now);
      sq.db.prepare("UPDATE hall_plan_loops SET noted_ms = ? WHERE plan_id = ? AND noted_ms IS NULL").run(now, planId);
      sq.db.prepare('UPDATE hall_ladders SET noted_ms = ? WHERE plan_id = ? AND noted_ms IS NULL').run(now, planId);
      sq.log({ type: 'hall.plan_noted', actor: owner.id, chain: [owner.id], subject: planId, payload: {} });
    })
    .immediate();
  return { noted: true };
}

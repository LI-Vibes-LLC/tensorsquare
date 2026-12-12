import { SquareError } from '@tensorsquare/contracts';
import { deniedOutright } from '@tensorsquare/policy';
import { getPrincipal, type Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { zonedDate } from '../../schedule/cron.js';
import { ownerZone } from '../budget.js';
import { hallOn } from '../switch.js';
import { ladderView } from './ladder.js';
import { loopRow, runRow } from './loops.js';
import { checkStopWords } from './apply.js';
import { agentOf, CHECKED_WORDS, STOP_WORDS, type PlanDoc, type Stop } from './plan.js';
import { antiJobsOf } from './seams.js';

// What an agent may read of the Hall: its own contracts, loop caps, ladder rung and anti-jobs, and
// nobody else's (AC-H21). Read-only: no tool lets an agent change a plan, a contract, a budget, a task or a suggestion
// (H-1). hall.read is allowed for the owner's agents unless a rule denies it (the action, its tag or everything).

/** An agent's anti-jobs (H2's, integration 1): its own and those for all agents, with whether each is enforced. */
export function antiJobsFor(sq: Pick<Square, 'db'>, agentId: string): { says: string; enforced: boolean }[] {
  return antiJobsOf(sq.db, agentId);
}

/** Whether an agent may read its Hall contract now: the Hall on, one of the owner's agents, hall.read not denied. */
export function mayReadContract(sq: Square, me: Principal): boolean {
  return hallOn(sq) && me.kind === 'agent' && me.status === 'active' && !deniedOutright(me.rules, 'hall.read');
}

function mustRead(sq: Square, me: Principal): void {
  if (!mayReadContract(sq, me)) throw new SquareError('NOT_FOUND', 'There is no Hall contract here.');
}

const KIND_WORDS = { transfer: 'a hand-off: the receiver owns the outcome', consult: 'a question: the asker keeps the outcome' } as const;
const THREAD_WORDS = { none: 'nothing of the conversation', summary: 'a summary of the conversation', all: 'the whole conversation' } as const;

export function contractFor(sq: Square, me: Principal): Record<string, unknown> {
  mustRead(sq, me);
  const name = (id: string) => getPrincipal(sq.db, id)?.name ?? 'an agent';
  const plans = sq.db.prepare("SELECT p.id, p.name, v.doc FROM hall_plans p JOIN hall_plan_versions v ON v.plan_id = p.id AND v.version = p.active_version WHERE p.state = 'active' ORDER BY p.name").all() as { id: string; name: string; doc: string }[];
  const ownerId = sq.ownerId();
  const out: Record<string, unknown>[] = [];
  for (const p of plans) {
    const doc = JSON.parse(p.doc) as PlanDoc;
    const agent = agentOf(doc);
    const who = (nodeId: string) => {
      const n = doc.nodes.find((x) => x.id === nodeId);
      return n?.who.kind === 'owner' ? ownerId : agent.get(nodeId);
    };
    const edges = doc.edges
      .filter((e) => who(e.from) === me.id || who(e.to) === me.id)
      .map((e) => {
        const from = who(e.from);
        const to = who(e.to);
        const other = from === me.id ? to : from;
        const capRow = from === me.id && to ? (sq.db.prepare('SELECT daily_cap, day, count FROM hall_edge_caps WHERE from_id = ? AND to_id = ?').get(me.id, to) as { daily_cap: number | null; day: string | null; count: number } | undefined) : undefined;
        const toOwner = from === ownerId || to === ownerId;
        return {
          direction: from === me.id ? 'you to them' : 'them to you',
          with: other === ownerId ? 'the owner' : other ? name(other) : 'a role not yet filled',
          kind: KIND_WORDS[e.kind],
          context: { thread: THREAD_WORDS[e.context.thread], tensorbank_projects: e.context.projects },
          autonomy: toOwner ? 'messages to and from the owner are never held' : STOP_WORDS[e.autonomy as Stop],
          checked_by: CHECKED_WORDS[e.checked_by],
          expected_minutes: e.expected_minutes,
          daily_cap: e.daily_cap,
          // M1-20: counted today only when the count is today's (in the owner's zone, as the gate counts it).
          ...(capRow?.daily_cap ? { sent_today_counted: capRow.day === zonedDate(sq.now(), ownerZone(sq.db)) ? capRow.count : 0 } : {}),
        };
      });
    const loops = (sq.db.prepare('SELECT id FROM hall_plan_loops WHERE plan_id = ?').all(p.id) as { id: string }[])
      .map((r) => loopRow(sq, r.id)!)
      .filter((l) => (JSON.parse(l.members) as string[]).includes(me.id))
      .map((l) => ({
        loop: l.label,
        you_are: l.writer_id === me.id ? 'the writer' : l.reviewer_id === me.id ? 'the reviewer' : 'a member',
        members: (JSON.parse(l.members) as string[]).map(name),
        stops_when: l.stop === 'reviewer_accepts' ? 'the reviewer accepts (hall_loop_accept)' : l.stop === 'check_passes' && l.check_json ? `the Square sees it done: ${checkStopWords(l.check_json, name).replace(/^when /, '')}` : l.stop === 'owner_done' ? 'the owner says done' : 'the round cap is reached',
        caps: { rounds: l.round_cap, minutes: l.minutes_cap, runs_a_day: l.daily_cap },
        starts: l.wake === 'run_now' ? 'when the owner runs it' : l.wake === 'schedule' ? `every day at ${l.wake_at} (the owner’s time)` : `when ${name(l.writer_id)} opens a new conversation with ${name(l.reviewer_id)}`,
        state: l.state === 'active' ? 'active' : 'paused by the owner’s plan',
      }));
    if (edges.length || loops.length) out.push({ plan: p.name, connections: edges, loops });
  }
  const ladder = ladderView(sq, me.id);
  return {
    hall: 'on',
    plans: out,
    trust_ladder: ladder ? { rung: ladder.rung, questions_open_at_once: ladder.open_limit, next: ladder.rung < 3 ? `the owner may raise it after ${5} verified runs in a row` : 'top rung' } : null,
    anti_jobs: antiJobsFor(sq, me.id),
    note: 'This is what the owner set for you. The Square enforces the caps, the rung and the loop limits when you send. You can read it, never change it.',
  };
}

/** A loop run's turns used and left, and its stop condition: only for a member of that loop. */
export function loopStatus(sq: Square, me: Principal, threadId: string): Record<string, unknown> {
  mustRead(sq, me);
  const cap = typeof threadId === 'string' && threadId.length <= 40 ? (sq.db.prepare("SELECT * FROM hall_thread_caps WHERE thread_id = ? AND kind = 'loop'").get(threadId) as { ref_id: string; turns_allowed: number; turns_used: number; deadline_ms: number; closed_ms: number | null } | undefined) : undefined;
  const run = cap ? runRow(sq, cap.ref_id) : null;
  // Who may read it, and as what, as the run began (QC-h3-2), whatever the loop says now.
  const members = run ? (JSON.parse(run.members) as string[]) : [];
  if (!cap || !run || !members.includes(me.id)) throw new SquareError('NOT_FOUND', 'No loop run of yours in that conversation.');
  const l = loopRow(sq, run.loop_id);
  return {
    loop: l?.label ?? 'a loop no longer in the plan',
    you_are: run.writer_id === me.id ? 'the writer' : run.reviewer_id === me.id ? 'the reviewer' : 'a member',
    turns_used: cap.turns_used,
    turns_left: Math.max(0, cap.turns_allowed - cap.turns_used),
    rounds: Math.round(cap.turns_allowed / Math.max(1, members.length)),
    ends_at: new Date(cap.deadline_ms).toISOString(),
    stops_when: run.stop,
    ended: run.ended_ms !== null ? { reason: run.end_reason } : null,
  };
}

/** square_doctor's Hall section: the same facts as hall_contract, when the agent may read it; nothing otherwise. */
export function doctorHall(sq: Square, me: Principal): Record<string, unknown> {
  if (!mayReadContract(sq, me)) return {};
  return { hall: contractFor(sq, me) };
}


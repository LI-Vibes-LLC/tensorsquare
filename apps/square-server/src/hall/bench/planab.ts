import { SquareError, type MediationMode } from '@tensorsquare/contracts';
import { getPrincipal } from '../../principals.js';
import type { Square } from '../../square.js';
import { desired, planRow, versionRow } from '../shape/apply.js';
import { CHECKED_WORDS, RUNG_LIMITS, STOP_WORDS, type CheckedBy, type PlanDoc } from '../shape/plan.js';

// Plans as an A/B kind (H8: stricter-or-equal only). A comparison's version
// may be a plan version (a contract field is compared as two versions of one plan). A version is allowed only when it is
// at least as strict as the Square's settings now, field by field, for every pair and edge it touches:
//  - a pair's mode: held or "I edit it first" is stricter than "secrets removed", which is stricter than "straight
//    through". A version that holds where the Square doesn't is tested by holding those copies inside the run's own
//    thread. "Secrets removed" where the Square lets messages straight through can't be tested that way (the Hall's one
//    send check only refuses or holds, H-14), so it is refused too, and says so;
//  - a line's daily cap (lower is stricter; none is the loosest); in a run it caps that pair's messages in its thread;
//  - a loop between two agents: its round and minute caps (lower is stricter); in a run its turns (rounds × members)
//    and minutes become the thread's turn and time caps, where both agents take part;
//  - a fan-out ladder (an agent on one has at most 1 question open at a time when it starts; none is the loosest);
//  - who checks a line (nobody, you afterwards, a reviewer or an automatic check): no weaker than the plan in force.
// A version that would loosen anything is refused when the comparison is made, naming the field. Each run applies its
// version only inside its own bench thread, through the bench's step of the one send check (sendcheck.ts): it can only
// refuse or hold more. Nothing else in the Square changes.

/** What a plan version adds inside one run's thread (stored on the run, then on its bench thread). */
export interface PlanRules {
  plan: string;
  /** Pairs ("from>to") whose copies are held for the owner inside the thread. */
  holds: string[];
  /** Per pair ("from>to"): at most this many messages in the thread. */
  caps: Record<string, number>;
  /** Per agent: at most this many questions open in the thread at a time. */
  rungs: Record<string, number>;
  /** Loops between two agents: their turn and minute caps, applied where both are in the run. */
  loops: { writer: string; reviewer: string; turns: number; minutes: number }[];
}

const RANK: Record<MediationMode, number> = { pass_through: 0, auto_redact: 1, hold: 2, owner_edits: 2 } as Record<MediationMode, number>;
const CHECK_RANK: Record<CheckedBy, number> = { nobody: 0, owner_after: 1, reviewer: 2, check: 2 };
const MODE_WORDS: Record<string, string> = { pass_through: 'go straight through', auto_redact: 'go through with secrets removed', hold: 'wait for your approval', owner_edits: 'wait for you to edit them' };
const NOW_WORDS: Record<string, string> = { pass_through: 'lets straight through', auto_redact: 'sends with secrets removed', hold: 'holds for your approval', owner_edits: 'holds for you to edit' };

const name = (sq: Square, id: string) => (id === sq.ownerId() ? 'you' : (getPrincipal(sq.db, id)?.name ?? 'a removed agent'));
const loosens = (what: string) => new SquareError('CONFLICT', `This version ${what}; comparisons can only test stricter plans.`);

/** The plan in force's strongest "checked by" for each pair of agents (one active plan at most holds a pair). */
function checksNow(sq: Square): Map<string, CheckedBy> {
  const out = new Map<string, CheckedBy>();
  const rows = sq.db.prepare("SELECT p.id, v.doc FROM hall_plans p JOIN hall_plan_versions v ON v.plan_id = p.id AND v.version = p.active_version WHERE p.state = 'active' LIMIT 200").all() as { id: string; doc: string }[];
  for (const r of rows) {
    const doc = JSON.parse(r.doc) as PlanDoc;
    const agent = new Map(doc.nodes.flatMap((n) => (n.who.kind === 'agent' ? [[n.id, n.who.agent_id] as const] : [])));
    for (const e of doc.edges) {
      const a = agent.get(e.from);
      const b = agent.get(e.to);
      if (a && b) out.set(`${a}>${b}`, e.checked_by);
    }
  }
  return out;
}

/**
 * The rules a plan version adds inside a run's thread, or why it can't be compared: it would loosen something the Square
 * holds today (a plain reason naming the field).
 */
export function planRules(sq: Square, planId: string, version: number): PlanRules & { name: string } {
  const p = planRow(sq, planId);
  const v = p ? versionRow(sq, planId, version) : null;
  if (!p || !v) throw new SquareError('NOT_FOUND', 'No such plan version.');
  if (p.state === 'retired') throw new SquareError('CONFLICT', `“${p.name}” is retired: compare a plan you could still apply.`);
  const doc = JSON.parse(v.doc) as PlanDoc;
  const d = desired(planId, doc, sq.ownerId());
  const rules: PlanRules = { plan: `${p.name} (version ${version})`, holds: [], caps: {}, rungs: {}, loops: [] };
  // Pair modes.
  for (const { from, to, mode } of d.modes.values()) {
    const now = sq.effectiveMediation(from, to)?.mode ?? 'pass_through';
    const pair = `${name(sq, from)}’s messages to ${name(sq, to)}`;
    if (RANK[mode] < RANK[now]) throw loosens(`lets ${pair} ${MODE_WORDS[mode]}, which your Square ${NOW_WORDS[now]} today`);
    if (RANK[mode] === 1 && RANK[now] === 0)
      throw new SquareError('CONFLICT', `This version has ${pair} go through with secrets removed. A test run can only hold or refuse inside its thread, so it can’t test that: compare holding them (“${STOP_WORDS[2]}”), or leave that line as it is today.`);
    // Every hold the version requires, even where the Square holds that pair today too (QC-b4-6): the run must hold it
    // whatever the Square's setting is by the night it runs.
    if (RANK[mode] === 2) rules.holds.push(`${from}>${to}`);
  }
  // Daily caps, for every pair the version touches (QC-b4-5): a line with no cap (desired() leaves it out) is the loosest
  // value, so a version that keeps a capped line but drops its cap is loosening, as one that raises it is.
  const agentOfNode = new Map(doc.nodes.flatMap((n) => (n.who.kind === 'agent' ? [[n.id, n.who.agent_id] as const] : [])));
  const touched = new Map<string, { from: string; to: string; cap: number | null }>();
  for (const e of doc.edges) {
    const a = agentOfNode.get(e.from);
    const to = agentOfNode.get(e.to) ?? (doc.nodes.find((n) => n.id === e.to)?.who.kind === 'owner' ? sq.ownerId() : null);
    if (a && to && !touched.has(`${a}>${to}`)) touched.set(`${a}>${to}`, { from: a, to, cap: null });
  }
  for (const { from, to, val } of d.caps.values()) touched.set(`${from}>${to}`, { from, to, cap: val.daily_cap });
  for (const { from, to, cap } of touched.values()) {
    const now = (sq.db.prepare('SELECT daily_cap FROM hall_edge_caps WHERE from_id = ? AND to_id = ?').get(from, to) as { daily_cap: number | null } | undefined)?.daily_cap ?? null;
    const pair = `${name(sq, from)} send ${name(sq, to)}`;
    if (cap === null) {
      if (now !== null) throw loosens(`lets ${pair} any number of messages a day, which your Square caps at ${now} today`);
      continue;
    }
    if (now !== null && cap > now) throw loosens(`lets ${pair} up to ${cap} messages a day, which your Square caps at ${now} today`);
    rules.caps[`${from}>${to}`] = cap;
  }
  // Who checks a line: no weaker than the plan in force has for that pair.
  const checks = checksNow(sq);
  for (const e of doc.edges) {
    const a = agentOfNode.get(e.from);
    const b = agentOfNode.get(e.to);
    if (!a || !b) continue;
    const now = checks.get(`${a}>${b}`);
    if (now && CHECK_RANK[e.checked_by] < CHECK_RANK[now]) throw loosens(`has ${name(sq, a)}’s messages to ${name(sq, b)} checked by ${CHECKED_WORDS[e.checked_by]}, where your plan in force has them checked by ${CHECKED_WORDS[now]}`);
  }
  // Loops between two agents, against the loop in force for the same writer and reviewer.
  for (const l of d.loops.values()) {
    const now = sq.db.prepare("SELECT label, round_cap, minutes_cap, members FROM hall_plan_loops WHERE writer_id = ? AND reviewer_id = ? AND state = 'active' LIMIT 1").get(l.writer_id, l.reviewer_id) as { label: string; round_cap: number; minutes_cap: number; members: string } | undefined;
    const who = `${name(sq, l.writer_id)} and ${name(sq, l.reviewer_id)}`;
    const turns = l.round_cap * Math.max(2, l.members.length);
    if (now && l.round_cap > now.round_cap) throw loosens(`gives the loop of ${who} ${l.round_cap} rounds, which your Square caps at ${now.round_cap} today`);
    if (now && l.minutes_cap > now.minutes_cap) throw loosens(`gives the loop of ${who} ${l.minutes_cap} minutes, which your Square caps at ${now.minutes_cap} today`);
    // As Apply judges a loop (shape/apply.ts, QC-b5-5): another member, or more turns in all (rounds × members), widens.
    if (now) {
      const members = JSON.parse(now.members) as string[];
      const added = l.members.find((m) => !members.includes(m));
      if (added) throw loosens(`adds ${name(sq, added)} to the loop of ${who}, which your Square keeps to ${members.map((m) => name(sq, m)).join(', ')} today`);
      const nowTurns = now.round_cap * members.length;
      if (turns > nowTurns) throw loosens(`gives the loop of ${who} ${turns} turns in all, which your Square caps at ${nowTurns} today`);
    }
    rules.loops.push({ writer: l.writer_id, reviewer: l.reviewer_id, turns, minutes: l.minutes_cap });
  }
  // Ladders: an agent the Square keeps on a ladder must stay on one; a version's ladder starts at 1 question at a time.
  for (const n of doc.nodes) {
    if (n.who.kind !== 'agent') continue;
    const id = n.who.agent_id;
    const now = sq.db.prepare('SELECT rung FROM hall_ladders WHERE agent_id = ?').get(id) as { rung: number } | undefined;
    const has = d.ladders.has(id);
    if (now && !has) throw loosens(`lets ${name(sq, id)} ask any number of agents at once, which your Square limits to ${RUNG_LIMITS[now.rung - 1] ?? 1} at a time today`);
    if (has) rules.rungs[id] = RUNG_LIMITS[0];
  }
  return { ...rules, name: rules.plan };
}

/**
 * A queued run of a plan version, checked again as it starts (QC-b4-6): the Square may have changed since the comparison
 * was made, so that the version would now loosen something, or ask what a run can't test. Why it can't run, or null.
 * Its stored rules (every hold the version requires, its caps) are what the run applies; this only fences it.
 */
export function planRunUnsupported(sq: Square, run: { plan_rules?: string | null; comparison_id: string | null; version?: string | null }): string | null {
  if (!run.plan_rules || !run.comparison_id) return null;
  const c = sq.db.prepare('SELECT a_spec, b_spec FROM hall_comparisons WHERE id = ?').get(run.comparison_id) as { a_spec: string; b_spec: string } | undefined;
  if (!c) return 'its comparison is gone';
  const spec = JSON.parse(run.version === 'B' ? c.b_spec : c.a_spec) as { plan_id?: string; version?: number };
  if (!spec.plan_id || spec.version === undefined) return null;
  try {
    planRules(sq, spec.plan_id, spec.version);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : 'its plan version can’t be tested now';
  }
}

/** The rules one run's thread takes: a loop's caps only where both its agents take part. */
export function threadRules(rules: PlanRules, members: readonly string[], caps: { turns: number; minutes: number }): { rules: PlanRules; turns: number; minutes: number } {
  const here = new Set(members);
  let turns = caps.turns;
  let minutes = caps.minutes;
  for (const l of rules.loops) {
    if (!here.has(l.writer) || !here.has(l.reviewer)) continue;
    turns = Math.min(turns, l.turns);
    minutes = Math.min(minutes, l.minutes);
  }
  return { rules, turns, minutes };
}

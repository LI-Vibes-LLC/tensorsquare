import { SquareError, type MediationMode } from '@tensorsquare/contracts';
import { getPrincipal, registerAgentStopped, registerNewAgentRules, type Principal } from '../principals.js';
import { stopAgentWorkTx } from './bench/teardown.js';
import { standingDeniesForNewAgent } from './health/antijobs.js';
import type { Square } from '../square.js';
import { createComparison, COMPARE } from './bench/compare.js';
import { heldOut } from './bench/tasks.js';
import { installDefaults, type BenchSeam, type PlanChanger, type PlanTarget, type ShapeableCard } from './improve/seams.js';
import { hallModeAllowed } from './outside.js';
import { applyPlan, desired, planRow, previewPlan, savePlan, undoPlan, versionRow } from './shape/apply.js';
import { agentOf, checkPlan, liveStop, STOP_WORDS, stopOf, type PlanDoc, type PlanEdge, type Stop } from './shape/plan.js';

// Integration 4: where H6's suggestion cards meet H3's plans and H4/H5's bench. Installed as the defaults of
// H6's seams (improve/seams.ts) when this module loads (square.ts imports it), so the server, the worker and the tests
// all have them; a test's stand-in still overrides them.
//
// Plans. A plan target's value is the whole plan document in force. A card changes it by applying a new version through
// H3's own rules: saved, previewed, applied in one transaction with the earlier values kept, a fresh confirmation where
// it widens (H-3, H-10). Undo uses H3's Undo when the plan is still at the version the card applied (settings changed
// since are left alone and reported), else applies the earlier document as a new version. A pair's mode that a plan in
// force sets is changed through that plan, so the Square and the plan never disagree. Plans create no deny rule (H3),
// so H2's deny ownership (hall_rule_needs) has nothing of theirs to own.
//
// The bench. "Try it on the bench first" for a card that swaps the agent doing some work: an A/B of the agent now
// against another on the agent's own ready tasks (not held out), admitted by the test budget like any comparison.

const sameDoc = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const nameOf = (sq: Square, id: string) => getPrincipal(sq.db, id)?.name ?? 'an agent';

/** The plan document in force for a plan, or null. */
function activeDoc(sq: Square, planId: string): PlanDoc | null {
  const p = planRow(sq, planId);
  if (!p || p.state !== 'active' || !p.active_version) return null;
  return JSON.parse(versionRow(sq, planId, p.active_version)!.doc) as PlanDoc;
}

/** Every active plan with its document. */
function activePlans(sq: Square): { id: string; name: string; doc: PlanDoc }[] {
  return (sq.db.prepare("SELECT p.id, p.name, v.doc FROM hall_plans p JOIN hall_plan_versions v ON v.plan_id = p.id AND v.version = p.active_version WHERE p.state = 'active' LIMIT 200").all() as { id: string; name: string; doc: string }[]).map((r) => ({ id: r.id, name: r.name, doc: JSON.parse(r.doc) as PlanDoc }));
}

/**
 * Whether a new plan document lets more happen without the owner than the old one: a slider up, a daily cap raised or
 * gone, a loop's caps raised or its writer, reviewer or members changed, step-down off, a loop that starts itself, a
 * ladder gone, a node given another agent. Conservative: anything uncertain counts (H3's apply asks again regardless).
 */
export function docWidens(from: PlanDoc | null, to: PlanDoc | null): boolean {
  if (!to) return !!from;
  if (!from) return true;
  const edgeKey = (e: PlanEdge) => `${e.from}>${e.to}`;
  const before = new Map(from.edges.map((e) => [edgeKey(e), e]));
  for (const e of to.edges) {
    const b = before.get(edgeKey(e));
    if (!b) {
      if (e.autonomy > 2) return true;
      continue;
    }
    if (e.autonomy > b.autonomy) return true;
    if (b.daily_cap !== null && (e.daily_cap === null || e.daily_cap > b.daily_cap)) return true;
  }
  const after = new Set(to.edges.map(edgeKey));
  for (const b of from.edges) if (!after.has(edgeKey(b)) && b.daily_cap !== null) return true;
  const loopsBefore = new Map(from.loops.map((l) => [l.id, l]));
  for (const l of to.loops) {
    const b = loopsBefore.get(l.id);
    if (!b) {
      if (l.wake !== 'run_now') return true;
      continue;
    }
    if (l.round_cap > b.round_cap || l.minutes_cap > b.minutes_cap || l.daily_cap > b.daily_cap || l.members.length > b.members.length) return true;
    if (l.writer !== b.writer || l.reviewer !== b.reviewer || (!l.step_down && b.step_down) || (l.wake !== 'run_now' && l.wake !== b.wake)) return true;
  }
  const loopsAfter = new Set(to.loops.map((l) => l.id));
  for (const b of from.loops) if (!loopsAfter.has(b.id) && b.wake === 'event') return true;
  const laddersAfter = new Set(to.ladders.map((l) => l.node));
  if (from.ladders.some((l) => !laddersAfter.has(l.node))) return true;
  const who = (d: PlanDoc) => new Map(d.nodes.map((n) => [n.id, JSON.stringify(n.who)]));
  const wb = who(from);
  for (const [id, w] of who(to)) if (wb.has(id) && wb.get(id) !== w) return true;
  return false;
}

/** A plan card no plan in force could make concrete (the finding is about work no plan covers): the owner shapes it. */
export const PLAN_BY_HAND = 'No plan in force covers this, so the Hall can’t make the change itself: add it to a plan in Plans.';

const planChanger: PlanChanger = {
  read(sq, t) {
    const planId = t.ref.plan;
    // QC-h8-3: a card no plan could make concrete names no plan: it is the owner's to make in the plan editor, and its
    // "I've done it" only records that (nothing to read, nothing written).
    if (!planId) return null;
    if (!planRow(sq, planId)) throw new SquareError('NOT_FOUND', 'That plan is no longer there.');
    return activeDoc(sq, planId);
  },
  write(sq, owner, t, value, confirm) {
    const planId = t.ref.plan;
    if (!planId) {
      if (value === null) return;
      throw new SquareError('CONFLICT', PLAN_BY_HAND);
    }
    const p = planRow(sq, planId);
    if (!p) throw new SquareError('NOT_FOUND', 'That plan is no longer there.');
    const ask = confirm ?? (() => undefined);
    const now = activeDoc(sq, p.id);
    if (sameDoc(now, value)) return;
    // QC-h8-1: a change that only narrows takes effect even when history can't be written, and is logged after (H3's
    // save, apply and undo, asked as restrictive); one that widens asks again and is logged first.
    const restrictive = !docWidens(now, value as PlanDoc | null);
    // Undo of what a card applied: the plan still at that version, the one before it the card's "before": H3's Undo
    // (earlier values put back, anything changed since left alone and reported).
    const v = p.active_version ? versionRow(sq, p.id, p.active_version) : null;
    const prev = v?.replaced_version ? versionRow(sq, p.id, v.replaced_version) : null;
    if (prev && sameDoc(JSON.parse(prev.doc), value)) {
      undoPlan(sq, owner, p.id, { confirm: ask, restrictive });
      return;
    }
    if (value === null) throw new SquareError('CONFLICT', 'A suggestion never takes a plan away: retire it in Plans.');
    // A plan with changes saved and not applied is the owner's work in progress: never written over.
    // (A latest version that was applied and then undone is history, not work in progress.)
    const latest = p.latest_version !== p.active_version ? versionRow(sq, p.id, p.latest_version) : null;
    if (latest && latest.applied_ms === null) throw new SquareError('CONFLICT', `“${p.name}” has changes saved and not applied yet. Apply or change them in Plans first.`);
    const saved = savePlan(sq, owner, { planId: p.id, doc: value as PlanDoc, expectRev: p.rev }, { confirm: ask, restrictive });
    const pre = previewPlan(sq, p.id);
    applyPlan(sq, owner, p.id, { version: saved.version, digest: pre.digest }, { confirm: ask, restrictive });
  },
  widens(_t, from, to) {
    return docWidens(from as PlanDoc | null, to as PlanDoc | null);
  },
  shape(sq, card) {
    return shapeCard(sq, card);
  },
};

type Shaped = ShapeableCard;
type AnyChange = Shaped['card']['changes'][number];

/** A plan change as a card's change: the plan before and after, and the words for it. */
function planChange(sq: Square, plan: { id: string; name: string; doc: PlanDoc }, after: PlanDoc, what: string, words: { what: string; before: string; after: string }): AnyChange {
  const target: PlanTarget = { kind: 'plan', what, ref: { plan: plan.id }, words: { ...words, what: `Plan “${plan.name}”: ${words.what}` } };
  return { target: target as unknown as AnyChange['target'], before: plan.doc, after };
}

/** The node of a plan that stands for an agent. */
const nodeOf = (doc: PlanDoc, agentId: string) => doc.nodes.find((n) => n.who.kind === 'agent' && n.who.agent_id === agentId)?.id ?? null;

/** The card made concrete, or as it was where the plans have nothing to add. */
function shapeCard(sq: Square, card: Shaped): Shaped | null {
  // QC-b1-1 (H-4): a card that would loosen a guest's or a Road's pair is never offered, plan or no plan.
  for (const c of card.card.changes) {
    const t = c.target as { kind: string; from?: string; to?: string };
    if (t.kind === 'pair_mode' && !hallModeAllowed(sq, t.from!, t.to!, c.after as MediationMode | null)) return null;
  }
  const plans = activePlans(sq);
  if (!plans.length) return card;
  const changes: AnyChange[] = [];
  let changed = false;
  for (const c of card.card.changes) {
    const t = c.target as { kind: string; from?: string; to?: string; what?: string; ref?: Record<string, string> };
    // A pair's mode a plan in force sets: changed in that plan (its edge's slider), not behind its back. If the plan can't
    // take the change (its checks refuse it), the card is not offered: never a raw pair change behind the plan (QC-b1-1).
    if (t.kind === 'pair_mode' && typeof c.after === 'string') {
      const holder = plans.find((p) => desired(p.id, p.doc, sq.ownerId()).modes.has(`${t.from!}>${t.to!}`));
      if (holder) {
        const agent = agentOf(holder.doc);
        const doc = JSON.parse(JSON.stringify(changes.find((x) => (x.target as { ref?: { plan?: string } }).ref?.plan === holder.id)?.after ?? holder.doc)) as PlanDoc;
        const e = doc.edges.find((x) => agent.get(x.from) === t.from! && agent.get(x.to) === t.to!) ?? doc.edges.find((x) => x.kind === 'consult' && agent.get(x.from) === t.to! && agent.get(x.to) === t.from!);
        if (e) {
          const stop = stopOf(c.after as never) as Stop;
          const wasStop = e.autonomy as Stop;
          e.autonomy = stop;
          if (stop === 3 && e.checked_by === 'nobody') e.checked_by = 'owner_after';
          if (checkPlan(sq, doc).errors.length === 0) {
            const prior = changes.findIndex((x) => (x.target as { ref?: { plan?: string } }).ref?.plan === holder.id);
            const pc = planChange(sq, holder, doc, 'edge_contract', { what: `${nameOf(sq, t.from!)} to ${nameOf(sq, t.to!)}: what passes without you`, before: `“${STOP_WORDS[wasStop]}”`, after: `“${STOP_WORDS[stop]}”` });
            if (prior >= 0) changes[prior] = pc;
            else changes.push(pc);
            changed = true;
            continue;
          }
        }
        return null;
      }
      changes.push(c);
      continue;
    }
    if (t.kind === 'plan' && c.before === null && c.after === null) {
      const made = concretePlanChange(sq, plans, t.what ?? '', t.ref ?? {});
      if (made) {
        changes.push(made);
        changed = true;
        continue;
      }
    }
    changes.push(c);
  }
  if (!changed) return card;
  // QC-h8-3: a card with every change made concrete is an ordinary card (its exact changes shown, Apply); only one that
  // still has a change no plan could make is the owner's to make in the plan editor.
  const placeholder = changes.some((c) => (c.target as { kind: string }).kind === 'plan' && c.before === null && c.after === null);
  const { plan: _wasPlaceholder, ...rest } = card.card;
  return { ...card, card: { ...rest, changes, ...(placeholder ? { plan: true } : {}) } };
}

/** A placeholder plan card (H6's, from a finding) made concrete, or null where only the owner can shape it. */
function concretePlanChange(sq: Square, plans: { id: string; name: string; doc: PlanDoc }[], what: string, ref: Record<string, string>): AnyChange | null {
  const byPrefix = (id: string) => plans.find((p) => id.startsWith(`${p.id}:`)) ?? null;
  // A plan line with no traffic (detector 16): take it out of the plan.
  if (what === 'edge_contract' && ref.edge) {
    const plan = byPrefix(ref.edge);
    if (!plan) return null;
    const edgeId = ref.edge.slice(plan.id.length + 1);
    const e = plan.doc.edges.find((x) => x.id === edgeId);
    if (!e) return null;
    const doc: PlanDoc = { ...plan.doc, edges: plan.doc.edges.filter((x) => x.id !== edgeId) };
    const names = new Map(plan.doc.nodes.map((n) => [n.id, n.who.kind === 'agent' ? nameOf(sq, n.who.agent_id) : n.who.kind === 'owner' ? 'you' : n.who.role]));
    return planChange(sq, plan, doc, 'edge_contract', { what: `${names.get(e.from)} to ${names.get(e.to)}`, before: 'In the plan', after: 'Taken out of the plan' });
  }
  // Traffic on a line a plan lacks (drift, detector 17): the line added to the plan that has both agents, held for you.
  if (what === 'edge_contract' && ref.from && ref.to) {
    const plan = plans.find((p) => nodeOf(p.doc, ref.from!) && nodeOf(p.doc, ref.to!));
    if (!plan) return null;
    const from = nodeOf(plan.doc, ref.from)!;
    const to = nodeOf(plan.doc, ref.to)!;
    // QC-h8-6: the plan sets this pair (its line, or the way back of a question) and its mediation drifted since the plan
    // was applied: the repair sets the pair back to the mode the plan in force sets, through the Square's own setter (the
    // plan document is unchanged, so there is no new version to apply). Widening back asks again, as any pair change does.
    const planned = desired(plan.id, plan.doc, sq.ownerId()).modes.get(`${ref.from}>${ref.to}`)?.mode ?? null;
    if (planned) {
      const live = sq.relationshipMode(ref.from, ref.to);
      if (planned === live || !hallModeAllowed(sq, ref.from, ref.to, planned)) return null;
      return { target: { kind: 'pair_mode', from: ref.from, to: ref.to } as AnyChange['target'], before: live, after: planned };
    }
    if (plan.doc.edges.some((x) => x.from === from && x.to === to)) return null;
    const ids = new Set([...plan.doc.nodes.map((n) => n.id), ...plan.doc.edges.map((x) => x.id), ...plan.doc.loops.map((l) => l.id)]);
    let n = 1;
    while (ids.has(`edge-${n}`)) n++;
    const stop = Math.min(2, liveStop(sq, ref.from, ref.to) ?? 2) as Stop;
    const edge: PlanEdge = { id: `edge-${n}`, from, to, kind: 'consult', context: { thread: 'all', projects: [] }, autonomy: stop, checked_by: 'nobody', expected_minutes: null, daily_cap: null };
    const doc: PlanDoc = { ...plan.doc, edges: [...plan.doc.edges, edge] };
    if (checkPlan(sq, doc).errors.length) return null;
    return planChange(sq, plan, doc, 'edge_contract', { what: `${nameOf(sq, ref.from)} to ${nameOf(sq, ref.to)}`, before: 'Not in the plan', after: `In the plan: “${STOP_WORDS[stop]}”` });
  }
  // A plan loop reviewed by its writer, or on the writer's vendor: a reviewer from another vendor.
  if (what === 'add_reviewer' && ref.subject) {
    const plan = byPrefix(ref.subject);
    if (!plan) return null;
    const loopId = ref.subject.slice(plan.id.length + 1);
    const loop = plan.doc.loops.find((l) => l.id === loopId);
    if (!loop) return null;
    const agent = agentOf(plan.doc);
    const writer = getPrincipal(sq.db, agent.get(loop.writer) ?? '');
    const oldReviewer = agent.get(loop.reviewer) ?? null;
    if (!writer) return null;
    const used = new Set(agent.values());
    const pick = (sq.db.prepare("SELECT id FROM principals WHERE kind = 'agent' AND status = 'active' AND id != ? AND COALESCE(vendor, '') != ? ORDER BY name LIMIT 50").all(writer.id, writer.vendor ?? '') as { id: string }[]).map((r) => r.id);
    const reviewer = pick.find((id) => used.has(id) && id !== oldReviewer) ?? pick.find((id) => !used.has(id));
    if (!reviewer) return null;
    const doc = JSON.parse(JSON.stringify(plan.doc)) as PlanDoc;
    let node = nodeOf(doc, reviewer);
    if (!node) {
      const ids = new Set(doc.nodes.map((x) => x.id));
      let n = 1;
      while (ids.has(`reviewer-${n}`)) n++;
      node = `reviewer-${n}`;
      doc.nodes.push({ id: node, who: { kind: 'agent', agent_id: reviewer } });
    }
    const l = doc.loops.find((x) => x.id === loopId)!;
    l.members = [...new Set([...l.members.filter((m) => m !== l.reviewer), node])];
    l.reviewer = node;
    if (!l.members.includes(l.writer)) l.members.unshift(l.writer);
    if (checkPlan(sq, doc).errors.length) return null;
    return planChange(sq, plan, doc, 'add_reviewer', { what: `loop “${loop.label}”: its reviewer`, before: oldReviewer ? nameOf(sq, oldReviewer) : 'none', after: nameOf(sq, reviewer) });
  }
  return null;
}

const bench: BenchSeam = {
  tryOnBench(sq: Square, owner: Principal, s: { id: string; kind: string; card: unknown }) {
    if (s.kind !== 'swap_agent') throw new SquareError('CONFLICT', 'The bench compares which agent does a task, or a brief: this change isn’t one of those, so it can’t be tried there.');
    const ev = ((s.card as { evidence?: Record<string, unknown> }).evidence ?? {}) as Record<string, unknown>;
    const a = typeof ev.agent === 'string' ? getPrincipal(sq.db, ev.agent) : null;
    if (!a || a.status !== 'active') throw new SquareError('CONFLICT', 'The agent this is about is no longer active.');
    // QC-b2-6: never a task an experiment holds out (whatever its flag says now).
    const held = heldOut(sq.db);
    const tasks = (sq.db.prepare("SELECT id FROM hall_tasks WHERE entry_id = ? AND state = 'ready' AND held_out = 0 ORDER BY id LIMIT 200").all(a.id) as { id: string }[]).map((t) => t.id).filter((t) => !held.hides(t)).slice(0, COMPARE.defaultTasks);
    if (tasks.length < COMPARE.minTasks) throw new SquareError('CONFLICT', `Add at least ${COMPARE.minTasks} ready bench tasks for ${a.name} first: the comparison runs on its own tasks.`);
    // The other agent: the one with the most passes on the bench, else another vendor's, else any other active agent.
    const others = sq.db.prepare("SELECT id, vendor FROM principals WHERE kind = 'agent' AND status = 'active' AND id != ? LIMIT 200").all(a.id) as { id: string; vendor: string | null }[];
    if (!others.length) throw new SquareError('CONFLICT', 'There is no other agent to compare it with.');
    const passes = new Map((sq.db.prepare('SELECT agent_id, SUM(passes) AS n FROM hall_agent_notes GROUP BY agent_id LIMIT 200').all() as { agent_id: string; n: number }[]).map((r) => [r.agent_id, r.n]));
    const b = [...others].sort((x, y) => (passes.get(y.id) ?? 0) - (passes.get(x.id) ?? 0) || Number((y.vendor ?? '') !== (a.vendor ?? '')) - Number((x.vendor ?? '') !== (a.vendor ?? '')))[0]!;
    const c = createComparison(sq, owner, { title: `Try another agent: ${a.name} or ${nameOf(sq, b.id)}`.slice(0, COMPARE.title), kind: 'agent', a: { entry_id: a.id }, b: { entry_id: b.id }, task_ids: tasks });
    return { comparison_id: c.id };
  },
};

installDefaults({ plans: planChanger, bench });
// QC-b1-3: every new agent takes the anti-jobs in force for all agents, in its own insert (principals.ts createAgent).
registerNewAgentRules((db) => standingDeniesForNewAgent(db));
// QC-b5-1: an agent disabled or removed takes its live Hall work with it, in the revocation's own transaction.
registerAgentStopped((db, id, now) => {
  stopAgentWorkTx(db, id, now);
});

export { planChanger as hallPlanChanger, bench as hallBenchSeam };

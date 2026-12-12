import * as z from 'zod';
import { SquareError, type MediationMode } from '@tensorsquare/contracts';
import { findSecrets, resolveMediation } from '@tensorsquare/policy';
import { getPrincipal, party, type Principal } from '../../principals.js';
import type { Square } from '../../square.js';

// A floor plan: one JSON document, schema hall.plan/1. Nodes are the owner, a named agent, or a role still to
// be filled ("a reviewer"); edges carry an edge contract, loops a loop contract, ladders one per fan-out
// node. Everything here is checked again on every save and every apply; nothing in a document is trusted because
// it was saved before.

export const TEMPLATES = ['chain', 'router', 'fan_out', 'orchestrator', 'writer_reviewer', 'council', 'loop'] as const;
export type Template = (typeof TEMPLATES)[number];

/** The autonomy slider's four stops, and the mediation mode each sets on the pair. */
export const STOP_MODES: Record<1 | 2 | 3 | 4, MediationMode> = { 1: 'owner_edits', 2: 'hold', 3: 'auto_redact', 4: 'pass_through' };
export const STOP_WORDS: Record<1 | 2 | 3 | 4, string> = {
  1: 'I edit it first',
  2: 'I approve it',
  3: 'It goes through with secrets removed',
  4: 'It goes straight through',
};
export type Stop = 1 | 2 | 3 | 4;
export const stopOf = (m: MediationMode): Stop => (m === 'owner_edits' ? 1 : m === 'hold' ? 2 : m === 'auto_redact' ? 3 : 4);

export const CHECKED_BY = ['nobody', 'owner_after', 'reviewer', 'check'] as const;
export type CheckedBy = (typeof CHECKED_BY)[number];
export const CHECKED_WORDS: Record<CheckedBy, string> = { nobody: 'nobody', owner_after: 'you, afterwards', reviewer: 'a reviewer who isn’t the writer', check: 'an automatic check' };
/** The cap by checkability [D]: nobody, stop 2; the owner afterwards, stop 3; a reviewer or an automatic check, stop 4. */
export const CAP_BY_CHECK: Record<CheckedBy, Stop> = { nobody: 2, owner_after: 3, reviewer: 4, check: 4 };
/** Any edge to or from a guest, a Road or another Square's agent stays at stop 2 or below (the Square's rule; H-4). */
export const OUTSIDE_KINDS = ['guest', 'road', 'road_agent'] as const;
export const OUTSIDE_CAP: Stop = 2;

export const LOOP_DEFAULTS = { round_cap: 5, minutes_cap: 60, daily_cap: 6 } as const;
export const LOOP_STOPS = ['reviewer_accepts', 'check_passes', 'owner_done', 'round_cap'] as const;
export const RUNG_LIMITS = [1, 3, 10] as const;

const NodeId = z.string().regex(/^[a-z0-9_-]{1,24}$/, 'ids are 1-24 lowercase letters, digits, "-" or "_"');
const Who = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('owner') }).strict(),
  z.object({ kind: z.literal('agent'), agent_id: z.string().min(1).max(40) }).strict(),
  z.object({ kind: z.literal('role'), role: z.string().trim().min(1).max(60) }).strict(),
]);
const Node = z.object({ id: NodeId, who: Who, x: z.number().int().min(0).max(4000).optional(), y: z.number().int().min(0).max(4000).optional() }).strict();
const Edge = z
  .object({
    id: NodeId,
    from: NodeId,
    to: NodeId,
    kind: z.enum(['transfer', 'consult']),
    context: z.object({ thread: z.enum(['none', 'summary', 'all']), projects: z.array(z.string().trim().min(1).max(80)).max(20) }).strict(),
    autonomy: z.number().int().min(1).max(4),
    checked_by: z.enum(CHECKED_BY),
    expected_minutes: z.number().int().min(1).max(10_080).nullable(),
    daily_cap: z.number().int().min(1).max(1000).nullable(),
  })
  .strict();
/**
 * What a loop that ends "when an automatic check passes" checks (QC-b5-9): a fact the Square verifies from its own rows,
 * as the bench's state checks are (bench/checks.ts), never an agent's word. In a loop's conversation: the question that
 * opened the run has been answered; or a hand-off to one of the loop's members has come back.
 */
export const LoopCheck = z.discriminatedUnion('kind', [z.object({ kind: z.literal('answered') }).strict(), z.object({ kind: z.literal('handoff_returned'), node: NodeId }).strict()]);
export type LoopCheck = z.infer<typeof LoopCheck>;
const Loop = z
  .object({
    id: NodeId,
    label: z.string().trim().min(1).max(60),
    brief: z.string().max(2000),
    members: z.array(NodeId).min(2).max(6),
    writer: NodeId,
    reviewer: NodeId,
    stop: z.enum(LOOP_STOPS),
    round_cap: z.number().int().min(1).max(20),
    minutes_cap: z.number().int().min(5).max(240),
    daily_cap: z.number().int().min(1).max(24),
    wake: z.enum(['run_now', 'schedule', 'event']),
    wake_at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable(),
    step_down: z.boolean(),
    /** Which check ends it, when it ends "when an automatic check passes" (QC-b5-9); ignored otherwise. */
    check: LoopCheck.nullable().optional(),
  })
  .strict();
export const PlanDocSchema = z
  .object({
    schema: z.literal('hall.plan/1'),
    name: z.string().trim().min(1).max(80),
    notes: z.string().max(2000),
    template: z.enum(TEMPLATES),
    nodes: z.array(Node).min(1).max(20),
    edges: z.array(Edge).max(60),
    loops: z.array(Loop).max(6),
    ladders: z.array(z.object({ node: NodeId }).strict()).max(10),
  })
  .strict();
export type PlanDoc = z.infer<typeof PlanDocSchema>;
export type PlanNode = PlanDoc['nodes'][number];
export type PlanEdge = PlanDoc['edges'][number];
export type PlanLoop = PlanDoc['loops'][number];

/** The document as sent, or why not (the first problem, in plain words). */
export const PLAN_CREDENTIAL_WORDS = 'Something in this plan looks like a password, key or token. Take it out: plans never hold credentials.';

/**
 * Refuses a plan (or a request carrying one) holding anything shaped like a credential, keys included, before any schema
 * diagnostic can name a part of it (QC-b6-5, as QC-b5-8 for packs): the reason echoes nothing.
 */
export function assertNoCredentials(raw: unknown): void {
  let text = '';
  try {
    text = JSON.stringify(raw ?? null) ?? '';
  } catch {
    throw new SquareError('INVALID_REQUEST', 'That isn’t a plan.');
  }
  if (findSecrets(text).length) throw new SquareError('INVALID_REQUEST', PLAN_CREDENTIAL_WORDS);
}

export function parseDoc(raw: unknown): PlanDoc {
  assertNoCredentials(raw);
  const r = PlanDocSchema.safeParse(raw);
  if (!r.success) {
    const i = r.error.issues[0];
    // Screened above; still bounded, so a diagnostic never repeats a long stretch of what was sent.
    throw new SquareError('INVALID_REQUEST', i ? `The plan’s ${(i.path.join('.') || 'document').slice(0, 80)}: ${i.message.slice(0, 120)}` : 'That isn’t a plan.');
  }
  return r.data;
}

export interface PlanCheck {
  errors: string[];
  warnings: string[];
}

/** Who a node is, for the words on screen ("Codex", "you", "a reviewer"). */
export function nodeName(sq: Pick<Square, 'db'>, n: PlanNode | undefined): string {
  if (!n) return 'someone';
  if (n.who.kind === 'owner') return 'you';
  if (n.who.kind === 'role') return n.who.role;
  return getPrincipal(sq.db, n.who.agent_id)?.name ?? 'a removed agent';
}

/** The principal a node stands for, if it names one that is still here. */
export function nodePrincipal(sq: Pick<Square, 'db'>, n: PlanNode | undefined): Principal | null {
  if (!n || n.who.kind !== 'agent') return null;
  const p = getPrincipal(sq.db, n.who.agent_id);
  return p && p.status !== 'removed' ? p : null;
}

const isOutside = (p: Principal | null) => !!p && (OUTSIDE_KINDS as readonly string[]).includes(p.kind);
const isOwnerNode = (n: PlanNode | undefined) => n?.who.kind === 'owner';

/** The highest stop an edge may have: its checker's cap, and stop 2 for anything touching a guest or a Road. */
export function edgeCap(sq: Pick<Square, 'db'>, doc: PlanDoc, e: PlanEdge): Stop {
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const outside = isOutside(nodePrincipal(sq, byId.get(e.from))) || isOutside(nodePrincipal(sq, byId.get(e.to)));
  return Math.min(CAP_BY_CHECK[e.checked_by], outside ? OUTSIDE_CAP : 4) as Stop;
}

/** The stop that applies to a pair now, from the Square's own mediation (the owner's pair row, else the defaults). */
export function liveStop(sq: Square, fromId: string, toId: string): Stop | null {
  const m = sq.effectiveMediation(fromId, toId);
  return m ? stopOf(m.mode) : null;
}

/** The stop the Square's defaults alone would give a pair (no pair row): what a pair row's removal goes back to. */
export function defaultStop(sq: Square, fromId: string, toId: string): Stop | null {
  const a = getPrincipal(sq.db, fromId);
  const b = getPrincipal(sq.db, toId);
  return a && b ? stopOf(resolveMediation(party(a), party(b), null).mode) : null;
}

/**
 * Every rule a plan must keep, worked out against the Square as it is now. Errors stop a save (and an apply);
 * warnings are said beside the item. Strings are the owner's words where they name something (screened, H-5).
 */
export function checkPlan(sq: Pick<Square, 'db'>, doc: PlanDoc, opts: { forApply?: boolean } = {}): PlanCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  const byId = new Map<string, PlanNode>();
  const name = (id: string) => nodeName(sq, byId.get(id));

  // Every string the caller sent, identifiers and references included (QC-b1-6): never something shaped like a
  // credential. Checked first, with nothing of the document echoed back, and nothing else is checked (no message below
  // can repeat a value that holds one).
  const texts = [doc.name, doc.notes, ...doc.nodes.map((n) => (n.who.kind === 'role' ? n.who.role : '')), ...doc.loops.flatMap((l) => [l.label, l.brief]), ...doc.edges.flatMap((e) => e.context.projects)];
  const ids = [...doc.nodes.flatMap((n) => [n.id, n.who.kind === 'agent' ? n.who.agent_id : '']), ...doc.edges.flatMap((e) => [e.id, e.from, e.to]), ...doc.loops.flatMap((l) => [l.id, l.writer, l.reviewer, ...l.members, l.wake_at ?? '']), ...doc.ladders.map((d) => d.node)];
  if ([...texts, ...ids].some((t) => t && findSecrets(t).length > 0) || findSecrets(JSON.stringify(doc)).length > 0)
    return { errors: ['Something in this plan looks like a password, key or token. Take it out: plans never hold credentials.'], warnings: [] };

  const agents = new Set<string>();
  let owners = 0;
  for (const n of doc.nodes) {
    if (byId.has(n.id)) errors.push(`Two parts of the plan share the id “${n.id}”.`);
    byId.set(n.id, n);
    if (n.who.kind === 'owner') owners++;
    if (n.who.kind === 'agent') {
      const p = getPrincipal(sq.db, n.who.agent_id);
      if (!p || p.status === 'removed' || p.kind === 'owner' || p.kind === 'member') errors.push('One of the plan’s agents is no longer here: choose another.');
      else {
        if (agents.has(p.id)) errors.push(`${p.name} appears twice in the plan.`);
        agents.add(p.id);
        if (opts.forApply && p.status !== 'active') errors.push(`${p.name} is disabled: enable it or choose another agent first.`);
      }
    }
    if (n.who.kind === 'role' && opts.forApply) errors.push(`Choose an agent for “${n.who.role}” first.`);
  }
  if (owners > 1) errors.push('You appear in the plan more than once.');

  const pairs = new Set<string>();
  for (const e of doc.edges) {
    if (pairs.has(e.id) || byId.has(e.id)) errors.push(`Two parts of the plan share the id “${e.id}”.`);
    pairs.add(e.id);
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    if (!a || !b) {
      errors.push('A connection in the plan joins something that isn’t in it.');
      continue;
    }
    if (e.from === e.to) errors.push(`${name(e.from)} can’t be connected to itself.`);
    const key = `${e.from}>${e.to}`;
    if (pairs.has(key)) errors.push(`${name(e.from)} → ${name(e.to)} is in the plan twice.`);
    pairs.add(key);
    // Edges to or from the owner are never mediated: no slider (the Square sends the owner everything).
    if (isOwnerNode(a) || isOwnerNode(b)) continue;
    const cap = edgeCap(sq, doc, e);
    if (e.autonomy > cap) {
      const outside = isOutside(nodePrincipal(sq, a)) || isOutside(nodePrincipal(sq, b));
      errors.push(
        outside && cap === OUTSIDE_CAP
          ? `${name(e.from)} → ${name(e.to)} involves a guest or another Square, so it can go no further than “${STOP_WORDS[2]}”.`
          : `${name(e.from)} → ${name(e.to)}: checked by ${CHECKED_WORDS[e.checked_by]}, it can go no further than “${STOP_WORDS[cap]}”.`,
      );
    }
  }

  const loopIds = new Set<string>();
  // M1-16: a writer's message to its reviewer starts the one loop woken by it; two such loops on the same pair would
  // compete for each message (the second taking the first's place), so a plan holds at most one.
  const eventPairs = new Map<string, string>();
  for (const l of doc.loops) {
    if (loopIds.has(l.id) || byId.has(l.id) || pairs.has(l.id)) errors.push(`Two parts of the plan share the id “${l.id}”.`);
    loopIds.add(l.id);
    if (l.wake === 'event') {
      const key = `${l.writer}\u0000${l.reviewer}`;
      const other = eventPairs.get(key);
      if (other !== undefined) errors.push(`The loops “${other}” and “${l.label}” both start when ${name(l.writer)} writes to ${name(l.reviewer)}: two loops can’t have the same writer and reviewer started that way. Start one on a schedule or by hand.`);
      else eventPairs.set(key, l.label);
    }
    const members = new Set(l.members);
    if (members.size !== l.members.length) errors.push(`The loop “${l.label}” lists someone twice.`);
    if (l.members.some((m) => !byId.has(m))) errors.push(`The loop “${l.label}” has a member who isn’t in the plan.`);
    if (l.members.some((m) => isOwnerNode(byId.get(m)))) errors.push(`The loop “${l.label}” is between agents: you take part by starting and stopping it, not as a member.`);
    if (!members.has(l.writer) || !members.has(l.reviewer)) errors.push(`The loop “${l.label}”: its writer and its reviewer must both be in it.`);
    // Never self-grading [D]: a reviewer must be a different agent from the writer.
    const w = byId.get(l.writer);
    const r = byId.get(l.reviewer);
    const wp = nodePrincipal(sq, w);
    const rp = nodePrincipal(sq, r);
    if (l.writer === l.reviewer || (wp && rp && wp.id === rp.id)) errors.push(`The loop “${l.label}”: the reviewer must be a different agent from the writer. An agent never grades its own work.`);
    else if (wp && rp && wp.vendor && wp.vendor === rp.vendor) warnings.push(`The loop “${l.label}”: ${wp.name} and ${rp.name} both run on ${wp.vendor}. A reviewer from another vendor catches more.`);
    if (l.wake === 'schedule' && !l.wake_at) errors.push(`The loop “${l.label}” starts on a schedule: say at what time.`);
    // QC-b5-9: an automatic check is one the Square verifies itself; the loop says which.
    if (l.stop === 'check_passes') {
      if (!l.check) errors.push(`The loop “${l.label}” ends when an automatic check passes: choose which check.`);
      else if (l.check.kind === 'handoff_returned' && (!l.members.includes(l.check.node) || isOwnerNode(byId.get(l.check.node)))) errors.push(`The loop “${l.label}”: its check waits for a hand-off to come back from one of its members.`);
    }
  }

  const ladderNodes = new Set<string>();
  for (const d of doc.ladders) {
    const n = byId.get(d.node);
    if (!n) errors.push('A trust ladder is on something that isn’t in the plan.');
    else if (isOwnerNode(n)) errors.push('Trust ladders are for agents that ask others: you have none.');
    if (ladderNodes.has(d.node)) errors.push(`${name(d.node)} has two trust ladders.`);
    ladderNodes.add(d.node);
  }
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

/** Throws the first error a plan has. */
export function assertPlan(sq: Pick<Square, 'db'>, doc: PlanDoc, opts: { forApply?: boolean } = {}): PlanCheck {
  const c = checkPlan(sq, doc, opts);
  if (c.errors.length) throw new SquareError('INVALID_REQUEST', c.errors[0]!);
  return c;
}

/** The agent each node stands for (nodes that are the owner or a role are left out). */
export function agentOf(doc: PlanDoc): Map<string, string> {
  return new Map(doc.nodes.flatMap((n) => (n.who.kind === 'agent' ? [[n.id, n.who.agent_id] as [string, string]] : [])));
}

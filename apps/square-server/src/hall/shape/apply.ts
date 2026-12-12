import { createHash } from 'node:crypto';
import { SquareError, newId, type MediationMode } from '@tensorsquare/contracts';
import { resolveMediation } from '@tensorsquare/policy';
import { DEFAULT_WORKSPACE } from '../../db.js';
import { getPrincipal, party, recountUnreadNotices, type Principal } from '../../principals.js';
import { roadMediation } from '../../roads/roads.js';
import type { Square } from '../../square.js';
import { notify } from '../../work/work.js';
import { hallOn } from '../switch.js';
import { assertHallMode, hallModeAllowed, OUTSIDE_HELD_WORDS } from '../outside.js';
import { closeRun, nextScheduledStart, withdrawRunWork } from './loops.js';
import { agentOf, assertPlan, parseDoc, STOP_MODES, STOP_WORDS, stopOf, type PlanDoc, type Stop } from './plan.js';

// Applying a plan: a preview of every setting it changes, each before and after, nothing hidden; a fresh
// confirmation when anything widens (H-3); history first, then every change in one IMMEDIATE transaction (H-8, H-10),
// with the earlier values kept with the version. Undo restores the earlier values of whatever is still as the plan left
// it, and leaves alone and reports anything changed since (H-10). The agents in the plan are told.
//
// What a plan sets in H3 (H3): a pair's mediation (the Square's own relationships row: an ordinary setting,
// kept if the plan is retired or the Hall turned off), and the Hall's own caps: a pair's daily cap, a fan-out node's trust
// ladder, the loop contracts.

export interface CapVal {
  plan_id: string;
  daily_cap: number | null;
  opens_loop: string | null;
}
export interface LadderVal {
  plan_id: string;
  rung: number;
}
export interface LoopVal {
  plan_id: string;
  label: string;
  brief: string;
  writer_id: string;
  reviewer_id: string;
  members: string[];
  stop: string;
  round_cap: number;
  minutes_cap: number;
  daily_cap: number;
  wake: 'run_now' | 'schedule' | 'event';
  wake_at: string | null;
  step_down: boolean;
  /** Which automatic check ends it (QC-b5-9): JSON naming the Square's agents ({ kind: 'answered' } or
   * { kind: 'handoff_returned', agent_id }), or null when it ends another way. */
  check?: string | null;
  /** Its run-time control as it was (QC-h3-4): kept with a before-value, so a loop Undo puts back is paused if it was.
   * Not part of the contract: never compared, never set by applying a plan. */
  control?: { state: 'active' | 'paused'; paused_ms: number | null };
}
export type Change =
  | { kind: 'pair_mode'; from: string; to: string; before: MediationMode | null; after: MediationMode | null }
  | { kind: 'edge_cap'; from: string; to: string; before: CapVal | null; after: CapVal | null }
  | { kind: 'ladder'; agent: string; before: LadderVal | null; after: LadderVal | null }
  | { kind: 'loop'; id: string; before: LoopVal | null; after: LoopVal | null };

export interface ChangeView {
  kind: Change['kind'];
  subject: string;
  before: string;
  after: string;
  widens: boolean;
}

interface Desired {
  modes: Map<string, { from: string; to: string; mode: MediationMode }>;
  caps: Map<string, { from: string; to: string; val: CapVal }>;
  ladders: Map<string, true>;
  loops: Map<string, LoopVal>;
}

const pairKey = (a: string, b: string) => `${a}>${b}`;
export const loopKey = (planId: string, loopId: string) => `${planId}:${loopId}`;

/** What a version of a plan sets, worked out from its document. */
/** A loop's automatic check, with its member node made the Square's agent (QC-b5-9): JSON, or null if it ends another way. */
export function loopCheckOf(l: PlanDoc['loops'][number], agent: ReadonlyMap<string, string>): string | null {
  if (l.stop !== 'check_passes' || !l.check) return null;
  if (l.check.kind === 'answered') return JSON.stringify({ kind: 'answered' });
  const a = agent.get(l.check.node);
  return a ? JSON.stringify({ kind: 'handoff_returned', agent_id: a }) : null;
}

/** "when …" for a loop's automatic check, for the preview and the contract. */
export function checkStopWords(check: string, name: (id: string) => string): string {
  const c = JSON.parse(check) as { kind: string; agent_id?: string };
  return c.kind === 'handoff_returned' && c.agent_id ? `when a hand-off to ${name(c.agent_id)} comes back` : 'when the question that opened the run has been answered';
}

export function desired(planId: string, doc: PlanDoc, ownerId: string | null = null): Desired {
  const agent = agentOf(doc);
  const modes: Desired['modes'] = new Map();
  const caps: Desired['caps'] = new Map();
  const explicit = new Set(doc.edges.map((e) => pairKey(e.from, e.to)));
  for (const e of doc.edges) {
    const a = agent.get(e.from);
    const b = agent.get(e.to);
    if (a && b) {
      const mode = STOP_MODES[e.autonomy as Stop];
      modes.set(pairKey(a, b), { from: a, to: b, mode });
      // A question's answer travels back: a consult sets the way back too, unless the plan has that edge itself.
      if (e.kind === 'consult' && !explicit.has(pairKey(e.to, e.from)) && !modes.has(pairKey(b, a))) modes.set(pairKey(b, a), { from: b, to: a, mode });
    }
    // Caps count what an agent sends (the owner's own messages are never capped).
    if (a && e.daily_cap !== null) {
      const to = b ?? (doc.nodes.find((n) => n.id === e.to)?.who.kind === 'owner' ? ownerId : null);
      if (to) caps.set(pairKey(a, to), { from: a, to, val: { plan_id: planId, daily_cap: e.daily_cap, opens_loop: null } });
    }
  }
  // An event-woken loop opens when its writer starts a conversation with its reviewer (the gate, on that pair).
  const loops: Desired['loops'] = new Map();
  for (const l of doc.loops) {
    const w = agent.get(l.writer);
    const r = agent.get(l.reviewer);
    const members = l.members.map((m) => agent.get(m)).filter((x): x is string => !!x);
    if (!w || !r) continue;
    const id = loopKey(planId, l.id);
    loops.set(id, { plan_id: planId, label: l.label, brief: l.brief, writer_id: w, reviewer_id: r, members, stop: l.stop, round_cap: l.round_cap, minutes_cap: l.minutes_cap, daily_cap: l.daily_cap, wake: l.wake, wake_at: l.wake === 'schedule' ? l.wake_at : null, step_down: l.step_down, check: loopCheckOf(l, agent) });
    if (l.wake === 'event') {
      const k = pairKey(w, r);
      const c = caps.get(k);
      caps.set(k, { from: w, to: r, val: { plan_id: planId, daily_cap: c?.val.daily_cap ?? null, opens_loop: id } });
    }
  }
  const ladders: Desired['ladders'] = new Map();
  for (const d of doc.ladders) {
    const a = agent.get(d.node);
    if (a) ladders.set(a, true);
  }
  return { modes, caps, ladders, loops };
}

// ---- Reading what is in force -----------------------------------------------------------------------------------------

const pairRow = (sq: Square, from: string, to: string) => ((sq.db.prepare('SELECT mode FROM relationships WHERE from_id = ? AND to_id = ?').get(from, to) as { mode: MediationMode } | undefined)?.mode ?? null);
const capRow = (sq: Square, from: string, to: string): CapVal | null => (sq.db.prepare('SELECT plan_id, daily_cap, opens_loop FROM hall_edge_caps WHERE from_id = ? AND to_id = ?').get(from, to) as CapVal | undefined) ?? null;
const ladderRow = (sq: Square, agent: string): LadderVal | null => (sq.db.prepare('SELECT plan_id, rung FROM hall_ladders WHERE agent_id = ?').get(agent) as LadderVal | undefined) ?? null;
function loopRow(sq: Square, id: string): LoopVal | null {
  const r = sq.db.prepare('SELECT * FROM hall_plan_loops WHERE id = ?').get(id) as (Omit<LoopVal, 'members' | 'step_down'> & { members: string; step_down: number }) | undefined;
  if (!r) return null;
  return { plan_id: r.plan_id, label: r.label, brief: r.brief, writer_id: r.writer_id, reviewer_id: r.reviewer_id, members: JSON.parse(r.members) as string[], stop: r.stop, round_cap: r.round_cap, minutes_cap: r.minutes_cap, daily_cap: r.daily_cap, wake: r.wake, wake_at: r.wake_at, step_down: !!r.step_down, check: (r as { check_json?: string | null }).check_json ?? null };
}
/** A loop's contract with its control as it is now, for a before-value (QC-h3-4). */
function loopWithControl(sq: Square, id: string): LoopVal | null {
  const v = loopRow(sq, id);
  if (!v) return null;
  const c = sq.db.prepare('SELECT state, paused_ms FROM hall_plan_loops WHERE id = ?').get(id) as { state: 'active' | 'paused'; paused_ms: number | null };
  return { ...v, control: { state: c.state, paused_ms: c.paused_ms } };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The value a change's setting has now. */
function current(sq: Square, c: Change): unknown {
  switch (c.kind) {
    case 'pair_mode':
      return pairRow(sq, c.from, c.to);
    case 'edge_cap':
      return capRow(sq, c.from, c.to);
    case 'ladder':
      return ladderRow(sq, c.agent);
    case 'loop':
      return loopRow(sq, c.id);
  }
}

/**
 * Whether a change's setting is still as the plan left it, so Undo may put it back (H-10). A pair's mode is the owner's
 * own setting too (Connections, the inbox): changed since and changed back to the same mode is still changed (QC-ab4-7),
 * so it must also be the row the plan wrote, at the time it was applied.
 */
function untouched(sq: Square, c: Change, v: VersionRow): boolean {
  if (!same(current(sq, c), c.after)) return false;
  if (c.kind !== 'pair_mode' || c.after === null || v.applied_ms === null) return true;
  const row = sq.db.prepare('SELECT updated_at FROM relationships WHERE from_id = ? AND to_id = ?').get(c.from, c.to) as { updated_at: string } | undefined;
  return row?.updated_at === new Date(v.applied_ms).toISOString();
}

/** The pairs and agents other active plans hold: one active plan at most for any pair of agents. */
function heldElsewhere(sq: Square, planId: string): { pairs: Map<string, string>; ladders: Map<string, string> } {
  const pairs = new Map<string, string>();
  const ladders = new Map<string, string>();
  const others = sq.db.prepare("SELECT p.id, p.name, v.doc FROM hall_plans p JOIN hall_plan_versions v ON v.plan_id = p.id AND v.version = p.active_version WHERE p.state = 'active' AND p.id != ?").all(planId) as { id: string; name: string; doc: string }[];
  for (const o of others) {
    const d = desired(o.id, JSON.parse(o.doc) as PlanDoc, sq.ownerId());
    for (const k of [...d.modes.keys(), ...d.caps.keys()]) pairs.set(k, o.name);
    for (const a of d.ladders.keys()) ladders.set(a, o.name);
  }
  return { pairs, ladders };
}

/** Every setting applying a version would change, against what is in force now. */
export function changesFor(sq: Square, planId: string, doc: PlanDoc): Change[] {
  const d = desired(planId, doc, sq.ownerId());
  const elsewhere = heldElsewhere(sq, planId);
  const name = (id: string) => getPrincipal(sq.db, id)?.name ?? 'an agent';
  for (const k of [...d.modes.keys(), ...d.caps.keys()]) {
    const other = elsewhere.pairs.get(k);
    if (other) {
      const [a, b] = k.split('>') as [string, string];
      throw new SquareError('CONFLICT', `${name(a)} → ${name(b)} is already in the active plan “${other}”. One plan at a time sets a pair: retire that plan or take the pair out of this one.`);
    }
  }
  for (const a of d.ladders.keys()) {
    const other = elsewhere.ladders.get(a);
    if (other) throw new SquareError('CONFLICT', `${name(a)}’s trust ladder is in the active plan “${other}”. Retire that plan or take the ladder out of this one.`);
  }
  const out: Change[] = [];
  for (const m of d.modes.values()) {
    const before = pairRow(sq, m.from, m.to);
    // No row, and the Square's own default already gives that stop: nothing to set (drift still watches it).
    if (before === null && effectiveStop(sq, m.from, m.to, null) === stopOf(m.mode)) continue;
    if (before !== m.mode) out.push({ kind: 'pair_mode', from: m.from, to: m.to, before, after: m.mode });
  }
  const capsNow = sq.db.prepare('SELECT from_id, to_id, plan_id, daily_cap, opens_loop FROM hall_edge_caps WHERE plan_id = ?').all(planId) as (CapVal & { from_id: string; to_id: string })[];
  for (const c of capsNow) if (!d.caps.has(pairKey(c.from_id, c.to_id))) out.push({ kind: 'edge_cap', from: c.from_id, to: c.to_id, before: { plan_id: c.plan_id, daily_cap: c.daily_cap, opens_loop: c.opens_loop }, after: null });
  for (const c of d.caps.values()) {
    const before = capRow(sq, c.from, c.to);
    if (!same(before, c.val)) out.push({ kind: 'edge_cap', from: c.from, to: c.to, before, after: c.val });
  }
  const laddersNow = sq.db.prepare('SELECT agent_id, plan_id, rung FROM hall_ladders WHERE plan_id = ?').all(planId) as (LadderVal & { agent_id: string })[];
  for (const l of laddersNow) if (!d.ladders.has(l.agent_id)) out.push({ kind: 'ladder', agent: l.agent_id, before: { plan_id: l.plan_id, rung: l.rung }, after: null });
  for (const a of d.ladders.keys()) {
    const before = ladderRow(sq, a);
    // A ladder this plan already has keeps the rung it earned; a new one starts at rung 1 [D].
    if (!before) out.push({ kind: 'ladder', agent: a, before: null, after: { plan_id: planId, rung: 1 } });
  }
  const loopsNow = sq.db.prepare('SELECT id FROM hall_plan_loops WHERE plan_id = ?').all(planId) as { id: string }[];
  for (const l of loopsNow) if (!d.loops.has(l.id)) out.push({ kind: 'loop', id: l.id, before: loopWithControl(sq, l.id), after: null });
  for (const [id, val] of d.loops) {
    const before = loopRow(sq, id);
    if (!same(before, val)) out.push({ kind: 'loop', id, before: before ? loopWithControl(sq, id) : null, after: val });
  }
  return out;
}

// ---- Words, and whether a change widens -------------------------------------------------------------------------------

function effectiveStop(sq: Square, from: string, to: string, stored: MediationMode | null): Stop | null {
  const a = getPrincipal(sq.db, from);
  const b = getPrincipal(sq.db, to);
  if (!a || !b) return null;
  return stopOf(resolveMediation(party(a), party(b), stored ?? roadMediation(sq, from, to)).mode);
}

const capWords = (v: CapVal | null) => (v?.daily_cap ? `at most ${v.daily_cap} message${v.daily_cap === 1 ? '' : 's'} a day` : 'no daily cap');
const rungWords = (r: number) => `rung ${r} (${RUNG_WORDS[r - 1]})`;
const RUNG_WORDS = ['one question open at a time', 'three questions open at once', 'ten questions open at once'];
const LOOP_STOP_WORDS: Record<string, string> = { reviewer_accepts: 'when the reviewer accepts', check_passes: 'when an automatic check passes', owner_done: 'when you say it is done', round_cap: 'at its round cap' };

/** Every field of a loop's contract, in words, in a fixed order (QC-h3-11: the preview hides none of them). */
function loopFields(sq: Square, v: LoopVal): [string, string][] {
  const name = (id: string) => getPrincipal(sq.db, id)?.name ?? 'a removed agent';
  const wake = v.wake === 'run_now' ? 'started by you' : v.wake === 'schedule' ? `started every day at ${v.wake_at}` : 'started when the writer opens a conversation with the reviewer';
  return [
    ['label', `named “${v.label}”`],
    ['writer', `${name(v.writer_id)} writes`],
    ['reviewer', `${name(v.reviewer_id)} reviews`],
    ['members', `taking part: ${v.members.map(name).join(', ')}`],
    ['stop', `it ends ${v.stop === 'check_passes' && v.check ? checkStopWords(v.check, name) : (LOOP_STOP_WORDS[v.stop] ?? v.stop)}`],
    ['round_cap', `at most ${v.round_cap} round${v.round_cap === 1 ? '' : 's'} (${v.round_cap * v.members.length} turns)`],
    ['minutes_cap', `${v.minutes_cap} minutes a run`],
    ['daily_cap', `${v.daily_cap} run${v.daily_cap === 1 ? '' : 's'} a day`],
    ['wake', wake],
    ['step_down', v.step_down ? 'pauses itself after 2 failed runs in 5' : 'never pauses itself after failed runs'],
    ['brief', v.brief.trim() ? `its brief: “${v.brief.trim()}”` : 'the Hall writes its brief'],
  ];
}

/** A loop before and after, in words: all of it when one side is none, else exactly the fields that differ. */
function loopWords(sq: Square, v: LoopVal | null, other: LoopVal | null): string {
  if (!v) return 'none';
  const mine = loopFields(sq, v);
  if (!other) return mine.map(([, w]) => w).join('; ');
  const theirs = new Map(loopFields(sq, other));
  const differ = mine.filter(([k, w]) => theirs.get(k) !== w);
  return (differ.length ? differ : mine).map(([, w]) => w).join('; ');
}

/** How many agent turns a run of the loop allows. */
const turnsOf = (v: LoopVal) => v.round_cap * v.members.length;

/** Whether a change lets more happen without the owner: a looser mode, a cap raised or removed, a loop added or loosened. */
export function widens(sq: Square, c: Change): boolean {
  switch (c.kind) {
    case 'pair_mode': {
      const b = effectiveStop(sq, c.from, c.to, c.before);
      const a = effectiveStop(sq, c.from, c.to, c.after);
      return a !== null && b !== null && a > b;
    }
    case 'edge_cap': {
      const b = c.before?.daily_cap ?? null;
      const a = c.after?.daily_cap ?? null;
      // A pair that opened an event loop and no longer does: the writer's new conversations with the reviewer go
      // uncapped, unpaused and unlogged (QC-h3-3).
      const loopGone = !!c.before?.opens_loop && c.before.opens_loop !== (c.after?.opens_loop ?? null);
      return loopGone || (b !== null && (a === null || a > b));
    }
    case 'ladder':
      return c.before !== null && (c.after === null || c.after.rung > c.before.rung);
    case 'loop': {
      // An event loop taken away lifts its runs-a-day, one-at-a-time and turn caps from the writer's new conversations
      // with the reviewer (QC-h3-3); a loop the owner or a schedule starts only stops starting.
      if (c.after === null) return c.before !== null && c.before.wake === 'event';
      if (c.before === null) return c.after.wake !== 'run_now';
      return (
        turnsOf(c.after) > turnsOf(c.before) ||
        c.after.round_cap > c.before.round_cap ||
        c.after.minutes_cap > c.before.minutes_cap ||
        c.after.daily_cap > c.before.daily_cap ||
        c.after.members.some((m) => !c.before!.members.includes(m)) ||
        (c.after.wake !== 'run_now' && c.after.wake !== c.before.wake) ||
        (!c.after.step_down && c.before.step_down) ||
        c.after.writer_id !== c.before.writer_id ||
        c.after.reviewer_id !== c.before.reviewer_id
      );
    }
  }
}

export function describe(sq: Square, c: Change): ChangeView {
  const name = (id: string) => getPrincipal(sq.db, id)?.name ?? 'a removed agent';
  switch (c.kind) {
    case 'pair_mode': {
      const b = effectiveStop(sq, c.from, c.to, c.before);
      const a = effectiveStop(sq, c.from, c.to, c.after);
      const words = (s: Stop | null, stored: MediationMode | null) => (s ? `“${STOP_WORDS[s]}”${stored ? '' : ' (your Square’s default)'}` : 'unknown');
      return { kind: c.kind, subject: `${name(c.from)} → ${name(c.to)}: how messages pass`, before: words(b, c.before), after: words(a, c.after), widens: widens(sq, c) };
    }
    case 'edge_cap':
      return { kind: c.kind, subject: `${name(c.from)} → ${name(c.to)}: daily cap${c.after?.opens_loop ?? c.before?.opens_loop ? ' (and the loop it starts)' : ''}`, before: capWords(c.before), after: c.after ? `${capWords(c.after)}${c.after.opens_loop ? ', and a new conversation starts the loop' : ''}` : 'no daily cap', widens: widens(sq, c) };
    case 'ladder':
      return { kind: c.kind, subject: `${name(c.agent)}: trust ladder for asking several at once`, before: c.before ? rungWords(c.before.rung) : 'no ladder (only your Square’s limit of 8 per message)', after: c.after ? rungWords(c.after.rung) : 'no ladder (only your Square’s limit of 8 per message)', widens: widens(sq, c) };
    case 'loop': {
      const v = c.after ?? c.before!;
      return { kind: c.kind, subject: `Loop “${v.label}”: ${name(v.writer_id)} writes, ${name(v.reviewer_id)} reviews`, before: loopWords(sq, c.before, c.after), after: loopWords(sq, c.after, c.before), widens: widens(sq, c) };
    }
  }
}

/** A digest of a change list: an apply names the preview it was confirmed from, and anything different is refused. */
export const digestOf = (changes: Change[]): string => createHash('sha256').update(JSON.stringify(changes)).digest('hex').slice(0, 32);

// ---- Plan rows ----------------------------------------------------------------------------------------------------------

export interface PlanRow {
  id: string;
  name: string;
  template: string;
  state: 'draft' | 'active' | 'retired';
  latest_version: number;
  rev: number;
  active_version: number | null;
  created_ms: number;
  updated_ms: number;
}
export interface VersionRow {
  plan_id: string;
  version: number;
  doc: string;
  saved_ms: number;
  applied_ms: number | null;
  undone_ms: number | null;
  replaced_version: number | null;
  changes: string | null;
}

export const planRow = (sq: Square, id: string): PlanRow | null => (typeof id === 'string' && id.length <= 40 ? ((sq.db.prepare('SELECT * FROM hall_plans WHERE id = ?').get(id) as PlanRow | undefined) ?? null) : null);
export const versionRow = (sq: Square, id: string, v: number): VersionRow | null => (sq.db.prepare('SELECT * FROM hall_plan_versions WHERE plan_id = ? AND version = ?').get(id, v) as VersionRow | undefined) ?? null;

function mustPlan(sq: Square, id: string): PlanRow {
  const p = planRow(sq, id);
  if (!p) throw new SquareError('NOT_FOUND', 'No such plan.');
  return p;
}

/** The agents a document names (told when their contract changes). */
const agentsIn = (doc: PlanDoc) => [...new Set(agentOf(doc).values())];

function tell(sq: Square, agents: Iterable<string>, planId: string, text: string): void {
  for (const a of new Set(agents)) {
    const p = getPrincipal(sq.db, a);
    if (p && p.kind === 'agent' && p.status !== 'removed') notify(sq, a, 'hall.contract_changed', planId, text);
  }
}

// ---- Preview, apply, undo, retire -------------------------------------------------------------------------------------

export interface Preview {
  plan_id: string;
  version: number;
  changes: ChangeView[];
  widens: boolean;
  digest: string;
  warnings: string[];
}

/** What applying the newest version would change. */
export function previewPlan(sq: Square, planId: string): Preview {
  const p = mustPlan(sq, planId);
  if (p.state === 'retired') throw new SquareError('CONFLICT', 'This plan is retired. Make a copy to use it again.');
  // The version in force can't be applied again (QC-h3-9): that would overwrite the record Undo puts things back from.
  if (p.active_version === p.latest_version) throw new SquareError('CONFLICT', 'This version is already in force. Change the plan to apply something new.');
  const v = versionRow(sq, planId, p.latest_version)!;
  const doc = parseDoc(JSON.parse(v.doc));
  const check = assertPlan(sq, doc, { forApply: true });
  const changes = changesFor(sq, planId, doc);
  const views = changes.map((c) => describe(sq, c));
  return { plan_id: planId, version: v.version, changes: views, widens: views.some((c) => c.widens), digest: digestOf(changes), warnings: check.warnings };
}

function writeChange(sq: Square, c: Change, to: 'after' | 'before', now: number): void {
  const val = c[to];
  switch (c.kind) {
    case 'pair_mode': {
      assertHallMode(sq, c.from, c.to, val as MediationMode | null); // QC-b1-1 (H-4): never looser for an outside pair
      const iso = new Date(now).toISOString();
      if (val === null) sq.db.prepare('DELETE FROM relationships WHERE from_id = ? AND to_id = ?').run(c.from, c.to);
      else sq.db.prepare("INSERT INTO relationships (id, workspace_id, from_id, to_id, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(from_id, to_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at").run(newId('relationship'), DEFAULT_WORKSPACE, c.from, c.to, val as MediationMode, iso, iso);
      return;
    }
    case 'edge_cap': {
      const v = val as CapVal | null;
      if (v === null) sq.db.prepare('DELETE FROM hall_edge_caps WHERE from_id = ? AND to_id = ?').run(c.from, c.to);
      else sq.db.prepare('INSERT INTO hall_edge_caps (from_id, to_id, plan_id, daily_cap, day, count, opens_loop) VALUES (?, ?, ?, ?, NULL, 0, ?) ON CONFLICT(from_id, to_id) DO UPDATE SET plan_id = excluded.plan_id, daily_cap = excluded.daily_cap, opens_loop = excluded.opens_loop').run(c.from, c.to, v.plan_id, v.daily_cap, v.opens_loop);
      return;
    }
    case 'ladder': {
      const v = val as LadderVal | null;
      if (v === null) sq.db.prepare('DELETE FROM hall_ladders WHERE agent_id = ?').run(c.agent);
      else sq.db.prepare('INSERT INTO hall_ladders (agent_id, plan_id, rung, since_ms) VALUES (?, ?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET plan_id = excluded.plan_id, rung = excluded.rung, since_ms = excluded.since_ms').run(c.agent, v.plan_id, v.rung, now);
      return;
    }
    case 'loop': {
      const v = val as LoopVal | null;
      if (v === null) {
        // Its open run ends: no more turns in it (restrictive).
        // M2-7: its open run ends, and what it left waiting is withdrawn with it (as Stop does).
        for (const r of sq.db.prepare('SELECT id, thread_id FROM hall_loop_runs WHERE loop_id = ? AND ended_ms IS NULL').all(c.id) as { id: string; thread_id: string | null }[]) if (closeRun(sq, r.id, 'plan_changed', null, now)) withdrawRunWork(sq, r.thread_id, now);
        sq.db.prepare('DELETE FROM hall_plan_loops WHERE id = ?').run(c.id);
        return;
      }
      const next = v.wake === 'schedule' && v.wake_at ? nextScheduledStart(sq, v.wake_at, now) : null;
      sq.db
        .prepare(
          `INSERT INTO hall_plan_loops (id, plan_id, label, brief, writer_id, reviewer_id, members, stop, round_cap, minutes_cap, daily_cap, wake, wake_at, step_down, state, paused_ms, next_ms, check_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET plan_id = excluded.plan_id, label = excluded.label, brief = excluded.brief, writer_id = excluded.writer_id, reviewer_id = excluded.reviewer_id, members = excluded.members, stop = excluded.stop,
             round_cap = excluded.round_cap, minutes_cap = excluded.minutes_cap, daily_cap = excluded.daily_cap, wake = excluded.wake, wake_at = excluded.wake_at, step_down = excluded.step_down, next_ms = excluded.next_ms, check_json = excluded.check_json`,
        )
        .run(c.id, v.plan_id, v.label, v.brief, v.writer_id, v.reviewer_id, JSON.stringify(v.members), v.stop, v.round_cap, v.minutes_cap, v.daily_cap, v.wake, v.wake_at, v.step_down ? 1 : 0, v.control?.state ?? 'active', v.control?.paused_ms ?? null, next, v.check ?? null);
      return;
    }
  }
}

const loosensMediation = (sq: Square, changes: Change[], to: 'after' | 'before') =>
  changes.some((c) => c.kind === 'pair_mode' && (effectiveStop(sq, c.from, c.to, c[to]) ?? 0) > (effectiveStop(sq, c.from, c.to, c[to === 'after' ? 'before' : 'after']) ?? 0));

/**
 * Applies the newest version: exactly the changes of the preview it names (digest), or nothing. A widening needs
 * a fresh confirmation first. History first, then one IMMEDIATE transaction.
 */
export function applyPlan(sq: Square, owner: Principal, planId: string, input: { version: number; digest: string }, opts: { confirm: () => void; restrictive?: boolean }): { applied: number; version: number; changes: ChangeView[] } {
  sq.assertNotPaused(owner);
  const preview = previewPlan(sq, planId);
  if (preview.version !== input.version || preview.digest !== input.digest) throw new SquareError('CONFLICT', 'The plan or a setting it changes was changed meanwhile. Look at the preview again.');
  if (preview.widens) {
    opts.confirm();
    sq.assertMayExpand();
  }
  const now = sq.now();
  // QC-h8-1, QC-b1-4: a change that only narrows (nothing widening in its own preview) takes effect even when history
  // can't be written, and is logged after, whoever asks for it (the Plans screen or a suggestion); widening is logged first.
  const after = !preview.widens;
  let pending: Parameters<Square['log']>[0] | null = null;
  const out = sq.db
    .transaction(() => {
      // QC-b1-5: decided with the switch as it is now, in the transaction that changes the pairs.
      if (!hallOn(sq)) throw new SquareError('NOT_FOUND', 'Not found.');
      const p = mustPlan(sq, planId);
      const v = versionRow(sq, planId, input.version);
      if (!v || p.latest_version !== input.version || p.state === 'retired') throw new SquareError('CONFLICT', 'The plan changed meanwhile. Look at the preview again.');
      const doc = parseDoc(JSON.parse(v.doc));
      assertPlan(sq, doc, { forApply: true });
      const changes = changesFor(sq, planId, doc);
      // Decided and committed together: anything different from what the owner saw is refused (AC-H14).
      if (digestOf(changes) !== input.digest) throw new SquareError('CONFLICT', 'A setting this plan changes was changed meanwhile. Look at the preview again.');
      const views = changes.map((c) => describe(sq, c));
      const event = { type: 'hall.plan_applied', actor: owner.id, chain: [owner.id], subject: planId, payload: { version: input.version, replaced: p.active_version, changes: views.map((c) => ({ kind: c.kind, subject: c.subject, before: c.before, after: c.after })) } };
      if (after) pending = event;
      else sq.log(event);
      for (const c of changes) writeChange(sq, c, 'after', now);
      sq.db.prepare('UPDATE hall_plan_versions SET applied_ms = ?, undone_ms = NULL, replaced_version = ?, changes = ? WHERE plan_id = ? AND version = ?').run(now, p.active_version, JSON.stringify(changes), planId, input.version);
      sq.db.prepare("UPDATE hall_plans SET state = 'active', active_version = ?, updated_ms = ? WHERE id = ?").run(input.version, now, planId);
      if (loosensMediation(sq, changes, 'after')) recountUnreadNotices(sq.db);
      const earlier = p.active_version ? versionRow(sq, planId, p.active_version) : null;
      tell(sq, [...agentsIn(doc), ...(earlier ? agentsIn(JSON.parse(earlier.doc) as PlanDoc) : [])], planId, `Your contract changed: the plan “${p.name}” was applied. Read it with hall_contract.`);
      return { applied: changes.length, version: input.version, changes: views };
    })
    .immediate();
  if (pending) sq.logAfterRestrictive(pending);
  return out;
}

export interface UndoView {
  restored: ChangeView[];
  left: (ChangeView & { why: string })[];
  widens: boolean;
  /** Why Undo can't be done now (another active plan holds what it would take back), or null. */
  blocked: string | null;
}

/**
 * Whether undoing would take back a pair or a ladder another active plan holds now (QC-h3-7): a setting put back, or the
 * version made active again. One plan at a time sets a pair, so Undo is refused then, and says which plan.
 */
function undoClash(sq: Square, planId: string, v: VersionRow, restoring: Change[]): string | null {
  const elsewhere = heldElsewhere(sq, planId);
  const name = (id: string) => getPrincipal(sq.db, id)?.name ?? 'an agent';
  const claims: [string, string][] = [];
  for (const c of restoring) {
    if (c.kind === 'pair_mode' || (c.kind === 'edge_cap' && c.before !== null)) claims.push([pairKey(c.from, c.to), `${name(c.from)} → ${name(c.to)}`]);
    if (c.kind === 'ladder' && c.before !== null) claims.push([`ladder:${c.agent}`, `${name(c.agent)}’s trust ladder`]);
  }
  const prev = v.replaced_version ? versionRow(sq, planId, v.replaced_version) : null;
  if (prev) {
    const d = desired(planId, JSON.parse(prev.doc) as PlanDoc, sq.ownerId());
    for (const k of [...d.modes.keys(), ...d.caps.keys()]) {
      const [a, b] = k.split('>') as [string, string];
      claims.push([k, `${name(a)} → ${name(b)}`]);
    }
    for (const a of d.ladders.keys()) claims.push([`ladder:${a}`, `${name(a)}’s trust ladder`]);
  }
  for (const [k, words] of claims) {
    const other = k.startsWith('ladder:') ? elsewhere.ladders.get(k.slice(7)) : elsewhere.pairs.get(k);
    if (other) return `Undo would take back ${words}, which the active plan “${other}” sets now. Retire that plan, or take it out of that plan, first.`;
  }
  return null;
}

/** What undoing the applied version would do: each change still as the plan left it is restored; the rest are left. */
export function undoPreview(sq: Square, planId: string): UndoView & { version: number } {
  const p = mustPlan(sq, planId);
  if (p.state !== 'active' || !p.active_version) throw new SquareError('CONFLICT', 'This plan isn’t applied, so there is nothing to undo.');
  const v = versionRow(sq, planId, p.active_version)!;
  const changes = (JSON.parse(v.changes ?? '[]') as Change[]).slice().reverse();
  const restored: ChangeView[] = [];
  const left: UndoView['left'] = [];
  const restoring: Change[] = [];
  for (const c of changes) {
    const back = { ...c, before: c.after, after: c.before } as Change;
    if (c.kind === 'pair_mode' && !hallModeAllowed(sq, c.from, c.to, c.before)) left.push({ ...describe(sq, back), why: OUTSIDE_HELD_WORDS });
    else if (untouched(sq, c, v)) {
      restored.push(describe(sq, back));
      restoring.push(c);
    } else left.push({ ...describe(sq, back), why: 'Changed since the plan was applied: left as it is now.' });
  }
  return { version: v.version, restored, left, widens: restored.some((c) => c.widens), blocked: undoClash(sq, planId, v, restoring) };
}

/** Undo (H-10): one action, one transaction; never overwrites a setting changed since. */
export function undoPlan(sq: Square, owner: Principal, planId: string, opts: { confirm: () => void; restrictive?: boolean }): UndoView {
  sq.assertNotPaused(owner);
  const pre = undoPreview(sq, planId);
  if (pre.blocked) throw new SquareError('CONFLICT', pre.blocked);
  if (pre.widens) {
    opts.confirm();
    sq.assertMayExpand();
  }
  const now = sq.now();
  // QC-h8-1, QC-b1-4: as applyPlan: an Undo that only narrows is logged after it takes effect, whoever asks for it.
  const after = !pre.widens;
  let pending: Parameters<Square['log']>[0] | null = null;
  const out = sq.db
    .transaction(() => {
      if (!hallOn(sq)) throw new SquareError('NOT_FOUND', 'Not found.'); // QC-b1-5
      const p = mustPlan(sq, planId);
      if (p.state !== 'active' || p.active_version !== pre.version) throw new SquareError('CONFLICT', 'The plan changed meanwhile. Look again.');
      const v = versionRow(sq, planId, pre.version)!;
      const changes = (JSON.parse(v.changes ?? '[]') as Change[]).slice().reverse();
      const restored: ChangeView[] = [];
      const left: UndoView['left'] = [];
      const done: Change[] = [];
      for (const c of changes) {
        const back = { ...c, before: c.after, after: c.before } as Change;
        if (c.kind === 'pair_mode' && !hallModeAllowed(sq, c.from, c.to, c.before)) left.push({ ...describe(sq, back), why: OUTSIDE_HELD_WORDS });
        else if (untouched(sq, c, v)) {
          restored.push(describe(sq, back));
          done.push(c);
        } else left.push({ ...describe(sq, back), why: 'Changed since the plan was applied: left as it is now.' });
      }
      // Confirmed for what the owner saw: something that would now widen and didn't before needs the owner again.
      if (restored.some((c) => c.widens) && !pre.widens) throw new SquareError('CONFLICT', 'A setting changed meanwhile. Look at Undo again.');
      // Decided under the write lock too (QC-h3-7): another plan applied meanwhile may hold what Undo would take back.
      const clash = undoClash(sq, planId, v, done);
      if (clash) throw new SquareError('CONFLICT', clash);
      const event = { type: 'hall.plan_undone', actor: owner.id, chain: [owner.id], subject: planId, payload: { version: pre.version, restored: restored.map((c) => c.subject), left: left.map((c) => c.subject) } };
      if (after) pending = event;
      else sq.log(event);
      for (const c of done) writeChange(sq, c, 'before', now);
      sq.db.prepare('UPDATE hall_plan_versions SET undone_ms = ? WHERE plan_id = ? AND version = ?').run(now, planId, pre.version);
      const prev = v.replaced_version ? versionRow(sq, planId, v.replaced_version) : null;
      sq.db.prepare('UPDATE hall_plans SET state = ?, active_version = ?, updated_ms = ? WHERE id = ?').run(prev ? 'active' : 'draft', prev ? prev.version : null, now, planId);
      if (loosensMediation(sq, done, 'before')) recountUnreadNotices(sq.db);
      tell(sq, agentsIn(JSON.parse(v.doc) as PlanDoc), planId, `Your contract changed: the plan “${p.name}” was undone. Read it with hall_contract.`);
      return { restored, left, widens: pre.widens, blocked: null };
    })
    .immediate();
  if (pending) sq.logAfterRestrictive(pending);
  return out;
}

/**
 * Retire (for one plan): the Hall's caps, ladders and loops of the plan stop; the pair modes it set are
 * ordinary Square settings and stay. Taking caps away widens, so it needs a fresh confirmation when there are any.
 */
export function retirePlan(sq: Square, owner: Principal, planId: string, opts: { confirm: () => void }): { retired: true } {
  const p = mustPlan(sq, planId);
  if (p.state === 'retired') return { retired: true };
  const now = sq.now();
  // What retiring takes away, as Apply judges each (QC-b5-6): a cap, a ladder or an event-woken loop (its cap gates the
  // pair's conversations) is a restriction removed: that widens (a fresh confirmation, history first). Scheduled and
  // Run-now loops only stop starting, and their runs end: purely restrictive, so it is done first and logged after, and a
  // history failure never keeps it from happening.
  const holds = sq.db.prepare("SELECT (SELECT COUNT(*) FROM hall_edge_caps WHERE plan_id = ?) + (SELECT COUNT(*) FROM hall_ladders WHERE plan_id = ?) + (SELECT COUNT(*) FROM hall_plan_loops WHERE plan_id = ? AND wake = 'event') AS n").get(planId, planId, planId) as { n: number };
  const widens = holds.n > 0;
  if (widens) {
    opts.confirm();
    sq.assertMayExpand();
  }
  const event = { type: 'hall.plan_retired', actor: owner.id, chain: [owner.id], subject: planId, payload: { version: p.active_version } };
  sq.db
    .transaction(() => {
      if (widens) sq.log(event);
      // M2-7: each open run ends and what it left waiting is withdrawn (as Stop does).
      for (const r of sq.db.prepare("SELECT r.id, r.thread_id FROM hall_loop_runs r WHERE r.plan_id = ? AND r.ended_ms IS NULL").all(planId) as { id: string; thread_id: string | null }[]) if (closeRun(sq, r.id, 'plan_changed', null, now)) withdrawRunWork(sq, r.thread_id, now);
      sq.db.prepare('DELETE FROM hall_edge_caps WHERE plan_id = ?').run(planId);
      sq.db.prepare('DELETE FROM hall_ladders WHERE plan_id = ?').run(planId);
      sq.db.prepare('DELETE FROM hall_plan_loops WHERE plan_id = ?').run(planId);
      sq.db.prepare("UPDATE hall_plans SET state = 'retired', active_version = NULL, updated_ms = ? WHERE id = ?").run(now, planId);
      const v = p.active_version ? versionRow(sq, planId, p.active_version) : null;
      if (v) tell(sq, agentsIn(JSON.parse(v.doc) as PlanDoc), planId, `Your contract changed: the plan “${p.name}” was retired. Read what applies now with hall_contract.`);
    })
    .immediate();
  if (!widens) sq.logAfterRestrictive(event);
  return { retired: true };
}

// ---- Saving drafts ------------------------------------------------------------------------------------------------------

/**
 * Saves a document as the plan's newest version: over the newest if it was never applied, else as a new one. A save
 * names the revision its edits began from (QC-h3-10): every save moves the revision on, so a second tab that began from
 * the same one is refused, never silently overwrites the first. Raising a slider above where it was (the version before,
 * or the pair's mode now for a new edge) needs a fresh confirmation (AC-H13); lowering never does.
 */
export function savePlan(sq: Square, owner: Principal, input: { planId?: string; doc: PlanDoc; expectRev?: number }, opts: { confirm: () => void; restrictive?: boolean }): { id: string; version: number; rev: number; warnings: string[] } {
  const doc = input.doc;
  const check = assertPlan(sq, doc);
  const now = sq.now();
  const p = input.planId ? mustPlan(sq, input.planId) : null;
  if (p?.state === 'retired') throw new SquareError('CONFLICT', 'This plan is retired. Make a copy to change it.');
  const stale = () => new SquareError('CONFLICT', 'This plan was changed meanwhile (in another tab?). Your changes weren’t saved: open it again to see the other changes.');
  if (p && (input.expectRev === undefined || p.rev !== input.expectRev)) throw stale();
  const prior = p ? (JSON.parse(versionRow(sq, p.id, p.latest_version)!.doc) as PlanDoc) : null;
  const raises = raisesSlider(sq, prior, doc);
  if (raises) opts.confirm();
  // QC-h8-1: saved as part of a restrictive change (a suggestion narrowing a plan): logged after.
  const after = !!opts.restrictive && !raises;
  let pending: Parameters<Square['log']>[0] | null = null;
  const id = p?.id ?? newId('hallPlan');
  const out = sq.db
    .transaction(() => {
      let version: number;
      let rev = 1;
      if (!p) {
        version = 1;
        sq.db.prepare("INSERT INTO hall_plans (id, name, template, state, latest_version, rev, active_version, created_ms, updated_ms) VALUES (?, ?, ?, 'draft', 1, 1, NULL, ?, ?)").run(id, doc.name, doc.template, now, now);
        sq.db.prepare('INSERT INTO hall_plan_versions (plan_id, version, doc, saved_ms) VALUES (?, 1, ?, ?)').run(id, JSON.stringify(doc), now);
      } else {
        const cur = mustPlan(sq, id);
        if (cur.rev !== input.expectRev) throw stale();
        const latest = versionRow(sq, id, cur.latest_version)!;
        if (latest.applied_ms === null) {
          version = cur.latest_version;
          sq.db.prepare('UPDATE hall_plan_versions SET doc = ?, saved_ms = ? WHERE plan_id = ? AND version = ?').run(JSON.stringify(doc), now, id, version);
        } else {
          version = cur.latest_version + 1;
          sq.db.prepare('INSERT INTO hall_plan_versions (plan_id, version, doc, saved_ms) VALUES (?, ?, ?, ?)').run(id, version, JSON.stringify(doc), now);
        }
        rev = cur.rev + 1;
        sq.db.prepare('UPDATE hall_plans SET name = ?, template = ?, latest_version = ?, rev = ?, updated_ms = ? WHERE id = ? AND rev = ?').run(doc.name, doc.template, version, rev, now, id, cur.rev);
      }
      const event = { type: 'hall.plan_saved', actor: owner.id, chain: [owner.id], subject: id, payload: { version, rev, template: doc.template, nodes: doc.nodes.length, edges: doc.edges.length, loops: doc.loops.length } };
      if (after) pending = event;
      else sq.log(event);
      return { id, version, rev, warnings: check.warnings };
    })
    .immediate();
  if (pending) sq.logAfterRestrictive(pending);
  return out;
}

/** Whether any edge's slider is higher than before: the same edge in the version before, or the pair's mode now. */
export function raisesSlider(sq: Square, prior: PlanDoc | null, doc: PlanDoc): boolean {
  const agent = agentOf(doc);
  const priorAgent = prior ? agentOf(prior) : new Map<string, string>();
  const priorStops = new Map<string, number>();
  for (const e of prior?.edges ?? []) {
    const a = priorAgent.get(e.from);
    const b = priorAgent.get(e.to);
    priorStops.set(a && b ? pairKey(a, b) : `node:${e.from}>${e.to}`, e.autonomy);
  }
  for (const e of doc.edges) {
    const a = agent.get(e.from);
    const b = agent.get(e.to);
    const fromNode = doc.nodes.find((n) => n.id === e.from);
    const toNode = doc.nodes.find((n) => n.id === e.to);
    if (fromNode?.who.kind === 'owner' || toNode?.who.kind === 'owner') continue;
    const key = a && b ? pairKey(a, b) : `node:${e.from}>${e.to}`;
    const was = priorStops.get(key) ?? (a && b ? (effectiveStop(sq, a, b, pairRow(sq, a, b)) ?? 2) : 2);
    if (e.autonomy > was) return true;
  }
  return false;
}

/** A draft that was never applied may be deleted; anything applied is kept for its record (retire it instead). */
export function deletePlan(sq: Square, owner: Principal, planId: string): { deleted: true } {
  const p = mustPlan(sq, planId);
  const applied = sq.db.prepare('SELECT 1 FROM hall_plan_versions WHERE plan_id = ? AND applied_ms IS NOT NULL').get(planId);
  if (applied || p.state !== 'draft') throw new SquareError('CONFLICT', 'A plan that was applied is kept for its record: retire it instead.');
  sq.db
    .transaction(() => {
      sq.log({ type: 'hall.plan_deleted', actor: owner.id, chain: [owner.id], subject: planId, payload: { name: p.name } });
      sq.db.prepare('DELETE FROM hall_plan_versions WHERE plan_id = ?').run(planId);
      sq.db.prepare('DELETE FROM hall_plans WHERE id = ?').run(planId);
    })
    .immediate();
  return { deleted: true };
}


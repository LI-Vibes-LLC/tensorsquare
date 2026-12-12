import { assertHallMode } from '../outside.js';
import { SquareError, type MediationMode } from '@tensorsquare/contracts';
import type { GrantRule } from '@tensorsquare/policy';
import { freshProof, getPrincipal, type Principal } from '../../principals.js';
import { updateSchedule } from '../../schedule/schedules.js';
import type { Square } from '../../square.js';
import { hallPatchAgent, needRule, releaseRule, RULES_MAX, type Release } from '../health/rules.js';
import { planChanger, type PlanTarget } from './seams.js';

// What a suggestion can change, and how (H6): each target is read and written only through the Square's own
// setter for it, so every rule of the Square still holds (H-4: a guest's or a Road's pair stays held, credentials are
// never passed through, humanOnly stays human-only), and each setter logs the change as the owner's as it always does.
// `confirm` is the owner's fresh confirmation: asked for where a change widens what happens without them (H-3).

export type Target =
  | { kind: 'pair_mode'; from: string; to: string }
  | { kind: 'agent_rule'; agent: string; rule: GrantRule }
  | { kind: 'agent_status'; agent: string }
  | { kind: 'schedule_enabled'; schedule: string }
  | { kind: 'schedule_runs_per_day'; schedule: string }
  | { kind: 'schedule_prompt'; schedule: string }
  | PlanTarget;

export interface Change {
  target: Target;
  before: unknown;
  after: unknown;
  /** The change in words, for the card: what it is, and the setting before and after. */
  words?: { what: string; before: string; after: string };
}

const RANK: Record<string, number> = { owner_edits: 0, hold: 1, auto_redact: 2, pass_through: 3 };
const same = (a: GrantRule, b: GrantRule) => a.effect === b.effect && a.action === b.action && a.target === b.target;

function scheduleRow(sq: Square, id: string): { rev: number; enabled: number; runs_per_day: number | null; prompt: string } {
  const s = sq.db.prepare('SELECT rev, enabled, runs_per_day, prompt FROM schedules WHERE id = ?').get(id) as { rev: number; enabled: number; runs_per_day: number | null; prompt: string } | undefined;
  if (!s) throw new SquareError('NOT_FOUND', 'That schedule is gone.');
  return s;
}

function agent(sq: Square, id: string): Principal {
  const p = getPrincipal(sq.db, id);
  if (!p || p.kind !== 'agent' || p.status === 'removed') throw new SquareError('NOT_FOUND', 'That agent is gone.');
  return p;
}

/** A target's value now, as a card's before and after are written. */
export function readTarget(sq: Square, t: Target): unknown {
  switch (t.kind) {
    case 'pair_mode':
      return sq.relationshipMode(t.from, t.to);
    case 'agent_rule':
      return agent(sq, t.agent).rules.some((r) => same(r, t.rule));
    case 'agent_status':
      return agent(sq, t.agent).status;
    case 'schedule_enabled':
      return !!scheduleRow(sq, t.schedule).enabled;
    case 'schedule_runs_per_day':
      return scheduleRow(sq, t.schedule).runs_per_day;
    case 'schedule_prompt':
      return scheduleRow(sq, t.schedule).prompt;
    case 'plan':
      return planChanger().read(sq, t);
  }
}

/** Whether going from one value to another widens what happens without the owner (then `confirm` is asked first). */
export function widens(t: Target, from: unknown, to: unknown): boolean {
  switch (t.kind) {
    case 'pair_mode':
      // A pair with no mode of its own follows the default (which holds across vendors): treat it as held.
      return (RANK[(to as string) ?? 'hold'] ?? 1) > (RANK[(from as string) ?? 'hold'] ?? 1);
    case 'agent_rule':
      // Taking a deny rule away, or adding an allow, lets it do more.
      return t.rule.effect === 'deny' ? from === true && to === false : from === false && to === true;
    case 'agent_status':
      return from !== 'active' && to === 'active';
    case 'schedule_enabled':
      return from === false && to === true;
    case 'schedule_runs_per_day':
      return to === null || (typeof from === 'number' && typeof to === 'number' && to > from);
    case 'schedule_prompt':
      return false;
    case 'plan':
      return planChanger().widens(t, from, to);
  }
}

/**
 * Sets a target to a value, through the Square's own setter (the caller holds the transaction and asked `confirm`). A deny
 * is needed or let go of by the suggestion (`needer`) through the Hall's record of who needs each deny (QC-h6-2): letting
 * go takes it back only where nothing else needs it and the agent is as the Hall left it; the answer says which.
 */
export function writeTarget(sq: Square, owner: Principal, t: Target, value: unknown, confirm: () => void, needer: string): Release | void {
  switch (t.kind) {
    case 'pair_mode':
      assertHallMode(sq, t.from, t.to, value as MediationMode | null); // QC-b1-1 (H-4)
      sq.setRelationship(owner, t.from, t.to, value as MediationMode | null, { confirmWidening: confirm });
      return;
    case 'agent_rule': {
      agent(sq, t.agent);
      if (t.rule.effect !== 'deny') throw new SquareError('INVALID_REQUEST', 'A suggestion only ever adds or takes back a deny.');
      if (value) {
        needRule(sq, owner, needer, t.agent, t.rule);
        return;
      }
      return releaseRule(sq, owner, needer, t.agent, t.rule, freshProof(confirm));
    }
    case 'agent_status':
      hallPatchAgent(sq, owner, t.agent, { status: value as 'active' | 'disabled' }, { proof: freshProof(confirm) });
      return;
    case 'schedule_enabled':
      updateSchedule(sq, owner, t.schedule, { expected_rev: scheduleRow(sq, t.schedule).rev, enabled: value as boolean });
      return;
    case 'schedule_runs_per_day':
      updateSchedule(sq, owner, t.schedule, { expected_rev: scheduleRow(sq, t.schedule).rev, runs_per_day: value as number | null });
      return;
    case 'schedule_prompt':
      updateSchedule(sq, owner, t.schedule, { expected_rev: scheduleRow(sq, t.schedule).rev, prompt: value as string });
      return;
    case 'plan':
      planChanger().write(sq, owner, t, value, confirm);
      return;
  }
}

export const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Everything the setters would refuse, checked for the whole card before anything changes (QC-h6-8): each agent can take
 * all the denies the card adds to it together, and each schedule and agent it names is still there.
 */
export function checkFits(sq: Square, changes: { target: Target; value: unknown }[]): void {
  const adds = new Map<string, number>();
  for (const c of changes) {
    if (c.target.kind === 'agent_rule' || c.target.kind === 'agent_status') {
      const p = agent(sq, c.target.agent);
      if (c.target.kind === 'agent_rule' && c.value === true && !p.rules.some((r) => same(r, (c.target as { rule: GrantRule }).rule))) adds.set(p.id, (adds.get(p.id) ?? 0) + 1);
    }
    if (c.target.kind === 'schedule_enabled' || c.target.kind === 'schedule_runs_per_day' || c.target.kind === 'schedule_prompt') scheduleRow(sq, c.target.schedule);
    // QC-b1-1 (H-4): never a looser mode on a guest's or a Road's pair, refused before anything changes.
    if (c.target.kind === 'pair_mode') assertHallMode(sq, c.target.from, c.target.to, c.value as MediationMode | null);
  }
  for (const [id, n] of adds) {
    const p = agent(sq, id);
    if (p.rules.length + n > RULES_MAX) throw new SquareError('INVALID_REQUEST', `${p.name} already has ${p.rules.length} permission rules and this adds ${n}: at most ${RULES_MAX}. Nothing was changed.`);
  }
}

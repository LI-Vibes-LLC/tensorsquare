import type { PrincipalKind } from '@tensorsquare/contracts';
import { ACTIONS, type ActionDef, type ActionId, type ActionTag } from './actions.js';

// Grants: rule rows per principal, "Also allow" and "Always deny". Deny wins; no matching allow is a deny.
// Actions marked humanOnly can never be allowed to anything but the owner or a member, whatever the rows say.

/** What a rule matches: one action, every action with a tag, or all of them. */
export type ActionMatcher = ActionId | `tag:${ActionTag}` | '*';
/** Whom it applies to as the other party: one principal, a vendor, a principal kind, or anyone. */
export type TargetMatcher = '*' | `prn_${string}` | `vendor:${string}` | `kind:${PrincipalKind}`;

export interface GrantRule {
  effect: 'allow' | 'deny';
  action: ActionMatcher;
  target: TargetMatcher;
}

export interface Party {
  id: string;
  kind: PrincipalKind;
  vendor: string | null;
}

export const HUMAN_KINDS: readonly PrincipalKind[] = ['owner', 'member'];

export function isHuman(p: { kind: PrincipalKind }): boolean {
  return HUMAN_KINDS.includes(p.kind);
}

function actionMatches(m: ActionMatcher, action: ActionId): boolean {
  if (m === '*') return true;
  if (m.startsWith('tag:')) return (ACTIONS[action].tags as readonly string[]).includes(m.slice(4));
  return m === action;
}

function targetMatches(m: TargetMatcher, target: Party | null): boolean {
  if (m === '*') return true;
  if (!target) return false;
  if (m.startsWith('vendor:')) return target.vendor !== null && target.vendor === m.slice(7);
  if (m.startsWith('kind:')) return target.kind === m.slice(5);
  return target.id === m;
}

export type Decision = { allowed: true } | { allowed: false; reason: 'human_only' | 'denied' | 'not_granted' };

/**
 * Whether `actor` may do `action` (towards `target`, when the action has one). Owners and members may do everything
 * in their own Square; everyone else needs an allow row and no deny row.
 */
export function decide(actor: Party, rules: readonly GrantRule[], action: ActionId, target: Party | null): Decision {
  if (isHuman(actor)) return { allowed: true };
  const def = ACTIONS[action] as ActionDef;
  if (def.humanOnly) return { allowed: false, reason: 'human_only' };
  if (def.onlyKinds && !(def.onlyKinds as readonly string[]).includes(actor.kind)) return { allowed: false, reason: 'not_granted' };
  // One decision for enforcement and every report (B3 design-1, design-16): any deny matching the action wins, whatever
  // it is towards; then only an allow naming the action itself, towards anyone.
  if (def.explicitOnly) {
    if (rules.some((r) => r.effect === 'deny' && actionMatches(r.action, action))) return { allowed: false, reason: 'denied' };
    return rules.some((r) => r.effect === 'allow' && r.action === action && r.target === '*') ? { allowed: true } : { allowed: false, reason: 'not_granted' };
  }
  let allowed = false;
  for (const r of rules) {
    if (!actionMatches(r.action, action) || !targetMatches(r.target, target)) continue;
    if (r.effect === 'deny') return { allowed: false, reason: 'denied' };
    allowed = true;
  }
  return allowed ? { allowed: true } : { allowed: false, reason: 'not_granted' };
}

/**
 * Whether the rules deny an action outright, whoever it is towards (QC63-4): for what the Square forwards elsewhere, such
 * as saves to TensorBank, an explicit deny (the action, its tag or everything) holds whatever else may allow it there.
 */
export function deniedOutright(rules: readonly GrantRule[], action: ActionId): boolean {
  return rules.some((r) => r.effect === 'deny' && actionMatches(r.action, action));
}

/** The preset a new agent starts with: it may see the roster, read its own threads, ask other agents and the owner,
 * reply and propose edits. */
export const DEFAULT_AGENT_RULES: readonly GrantRule[] = [
  { effect: 'allow', action: 'roster.read', target: '*' },
  { effect: 'allow', action: 'thread.read', target: '*' },
  { effect: 'allow', action: 'message.ask', target: 'kind:agent' },
  { effect: 'allow', action: 'message.ask', target: 'kind:owner' },
  { effect: 'allow', action: 'message.reply', target: '*' },
  { effect: 'allow', action: 'message.propose_edit', target: '*' },
];

const ACTION_MATCHER = /^(\*|tag:[a-z]+|[a-z_]+\.[a-z_]+)$/;
const TARGET_MATCHER = /^(\*|prn_[0-9a-z]{26}|vendor:[a-z0-9][a-z0-9.-]{0,39}|kind:[a-z_]+)$/;

/** Parses stored or submitted rules, refusing anything that isn't a known action, tag or target shape. */
export function parseRules(raw: unknown): GrantRule[] {
  if (!Array.isArray(raw)) throw new Error('rules must be a list');
  if (raw.length > 200) throw new Error('at most 200 rules');
  return raw.map((r, i) => {
    const o = r as Record<string, unknown>;
    const effect = o.effect;
    const action = o.action;
    const target = o.target;
    if (effect !== 'allow' && effect !== 'deny') throw new Error(`rule ${i + 1}: effect must be allow or deny`);
    if (typeof action !== 'string' || !ACTION_MATCHER.test(action)) throw new Error(`rule ${i + 1}: unknown action`);
    if (action.startsWith('tag:') ? !isTag(action.slice(4)) : action !== '*' && !(action in ACTIONS)) throw new Error(`rule ${i + 1}: unknown action`);
    if (typeof target !== 'string' || !TARGET_MATCHER.test(target)) throw new Error(`rule ${i + 1}: unknown target`);
    return { effect, action: action as ActionMatcher, target: target as TargetMatcher };
  });
}

function isTag(s: string): s is ActionTag {
  return ['read', 'write', 'deliver', 'share', 'external', 'approve', 'admin', 'bank'].includes(s);
}

/**
 * For the Add wizard's live preview (the "14 of 52 actions" line): the actions these rules allow towards at least one
 * principal of this Square's roster, or with no target at all.
 */
export function allowedActions(actor: Party, rules: readonly GrantRule[], roster: readonly Party[]): ActionId[] {
  return (Object.keys(ACTIONS) as ActionId[]).filter(
    (a) => decide(actor, rules, a, null).allowed || roster.some((t) => t.id !== actor.id && decide(actor, rules, a, t).allowed),
  );
}

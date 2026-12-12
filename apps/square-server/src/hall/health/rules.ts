import type { GrantRule } from '@tensorsquare/policy';
import type { DB } from '../../db.js';
import { getPrincipal, NO_SESSION, type OwnerProof, type Principal } from '../../principals.js';
import type { Square } from '../../square.js';

// Who needs each deny the Hall manages (QC round h6: QC-h6-2, -3, -9). One record for anti-jobs and suggestions alike:
//  - hall_rule_needs: each needer (an active anti-job, haj_; an applied suggestion, hsg_) and the deny it needs on an agent.
//  - hall_managed_rules: a deny the Hall itself added to an agent, with the agent's revision when the Hall last changed it.
// A deny is added when the first needer needs it and it isn't there (then the Hall manages it). It is taken back only
// when its last needer lets go, the Hall added it, the agent is exactly as the Hall left it (nobody else changed it
// since: an owner's own later edit is never erased), and it is still there. Otherwise it stays, and the caller says so.
// Every change the Hall makes to an agent moves on the revision of each managed deny that was current just before it,
// and only those: one already stale stays stale (QC-h6-3).
// Adding a deny narrows what an agent may do: the caller applies it first and logs after. Taking one back widens: the
// caller confirms and logs first. Both run inside the caller's transaction.

export const RULES_MAX = 200;

export const sameRule = (a: GrantRule, b: GrantRule): boolean => a.effect === b.effect && a.action === b.action && a.target === b.target;
export const ruleKey = (r: GrantRule): string => JSON.stringify([r.effect, r.action, r.target]);
export const fromKey = (k: string): GrantRule => {
  const [effect, action, target] = JSON.parse(k) as [GrantRule['effect'], GrantRule['action'], GrantRule['target']];
  return { effect, action, target };
};

/**
 * A change the Hall makes to an agent, through the Square's own setter; afterwards each managed deny whose revision was
 * the agent's revision just before it moves on with it.
 */
export function hallPatchAgent(sq: Square, owner: Principal, id: string, patch: Parameters<Square['patchAgent']>[2], opts: Parameters<Square['patchAgent']>[3]): void {
  const before = getPrincipal(sq.db, id)?.updated_at ?? null;
  sq.patchAgent(owner, id, patch, opts);
  const after = getPrincipal(sq.db, id)?.updated_at ?? null;
  if (before !== null && after !== null && after !== before) sq.db.prepare('UPDATE hall_managed_rules SET rev = ? WHERE agent_id = ? AND rev = ?').run(after, id, before);
}

/** Whether an agent can take one more rule (checked for every agent before anything changes: QC-h2-2, QC-h6-8). */
export function roomFor(sq: Pick<Square, 'db'>, agentId: string, rule: GrantRule, adding = 1): boolean {
  const p = getPrincipal(sq.db, agentId);
  return !!p && (p.rules.some((r) => sameRule(r, rule)) || p.rules.length + adding <= RULES_MAX);
}

/** A needer needs a deny on an agent: added if it isn't there (managed by the Hall from then), and the need recorded. */
export function needRule(sq: Square, owner: Principal, needer: string, agentId: string, rule: GrantRule): 'added' | 'present' {
  const key = ruleKey(rule);
  const p = getPrincipal(sq.db, agentId);
  let out: 'added' | 'present' = 'present';
  if (p && !p.rules.some((r) => sameRule(r, rule))) {
    hallPatchAgent(sq, owner, agentId, { rules: [...p.rules, rule] }, { proof: NO_SESSION('narrowing') });
    sq.db.prepare('INSERT OR REPLACE INTO hall_managed_rules (agent_id, rule, rev) VALUES (?, ?, ?)').run(agentId, key, getPrincipal(sq.db, agentId)!.updated_at);
    out = 'added';
  }
  sq.db.prepare('INSERT OR IGNORE INTO hall_rule_needs (needer, agent_id, rule) VALUES (?, ?, ?)').run(needer, agentId, key);
  return out;
}

export type Release = 'taken_back' | 'still_needed' | 'left_alone';

/** What letting go of a need would do, without doing it (to ask for a confirmation first when a deny would go). */
export function releasePlan(db: DB, needer: string, agentId: string, rule: GrantRule): Release {
  const key = ruleKey(rule);
  if (db.prepare('SELECT 1 FROM hall_rule_needs WHERE agent_id = ? AND rule = ? AND needer != ? LIMIT 1').get(agentId, key, needer)) return 'still_needed';
  const managed = db.prepare('SELECT rev FROM hall_managed_rules WHERE agent_id = ? AND rule = ?').get(agentId, key) as { rev: string } | undefined;
  const p = getPrincipal(db, agentId);
  const asLeft = !!p && p.status !== 'removed' && !!managed && p.updated_at === managed.rev && p.rules.some((r) => sameRule(r, rule));
  return asLeft ? 'taken_back' : 'left_alone';
}

/** A needer lets go of a deny (in the caller's transaction, after its confirmation and log): taken back only by the plan. */
export function releaseRule(sq: Square, owner: Principal, needer: string, agentId: string, rule: GrantRule, proof: OwnerProof): Release {
  const key = ruleKey(rule);
  const plan = releasePlan(sq.db, needer, agentId, rule);
  sq.db.prepare('DELETE FROM hall_rule_needs WHERE needer = ? AND agent_id = ? AND rule = ?').run(needer, agentId, key);
  if (plan === 'still_needed') return plan;
  if (plan === 'taken_back') {
    const cur = getPrincipal(sq.db, agentId)!;
    const i = cur.rules.findIndex((r) => sameRule(r, rule));
    // The Hall taking back its own managed deny widens what the agent may do: the owner's proof, handed down from the
    // caller that asked, is asked again here by the gate if the agent as stored now needs it (B3 class I, second consult).
    hallPatchAgent(sq, owner, agentId, { rules: cur.rules.filter((_, k) => k !== i) }, { proof });
  }
  // Taken back, or changed since by someone else: either way the Hall no longer manages it.
  sq.db.prepare('DELETE FROM hall_managed_rules WHERE agent_id = ? AND rule = ?').run(agentId, key);
  return plan;
}

/** The needs a needer has (an anti-job's, or an applied suggestion's). */
export const needsOf = (db: DB, needer: string): { agent_id: string; rule: GrantRule }[] =>
  (db.prepare('SELECT agent_id, rule FROM hall_rule_needs WHERE needer = ? ORDER BY agent_id').all(needer) as { agent_id: string; rule: string }[]).map((r) => ({ agent_id: r.agent_id, rule: fromKey(r.rule) }));


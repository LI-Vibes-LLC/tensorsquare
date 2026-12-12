import { SquareError } from '@tensorsquare/contracts';
import { ACTIONS, findSecrets, type ActionId, type GrantRule } from '@tensorsquare/policy';
import { freshProof, getPrincipal, type Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { hallId } from './ids.js';
import { needRule, needsOf, releasePlan, releaseRule, roomFor, RULES_MAX, sameRule, type Release } from './rules.js';

// Anti-jobs: the owner's "never" for one agent or all of them, in their own words. Where it can be enforced
// the owner picks its form, and the Hall adds it to the agent's grants as a deny rule (grants are deny-wins:
// packages/policy/src/grants.ts decide, so it can't be breached), through the Square's own change to an agent
// (Square.patchAgent). Otherwise it is advice: the Hall says so, and shows it wherever a schedule for that agent is made.
//
// QC round h2:
//  - A restriction takes effect even when history can't be written (QC-h2-1): the deny is applied first and logged after
//    (logAfterRestrictive, the Square's rule for restrictive controls, v0.2.1 AC-28).
//  - Adding and removing are each one transaction over every agent they touch (QC-h2-2): everything is checked first
//    (each agent can take one more rule), then all grants, the dependencies and the anti-job commit together, or none.
//  - Anti-jobs never defeat each other, a suggestion's deny, or an owner's newer decision (QC-h2-3, QC round h6): who
//    needs each deny is one record for anti-jobs and suggestions (hall/health/rules.ts). Removing an anti-job takes a
//    deny back only when nothing else needs it, the Hall added it, and the agent is as the Hall left it; otherwise the deny
//    stays and the answer says so. Taking a deny back widens what an agent may do: it needs a fresh confirmation (H-3) and
//    waits for history; removing one that takes nothing back is applied first and logged after.
//  - "Anything in TensorBank" (tag:bank) refuses reads too: the gateway checks it on every Bank call (QC-h2-4,
//    mcp/server.ts).
// Words shaped like a credential are refused, never stored (H-5).

export const WORDS_MAX = 280;
export const TAGS = ['read', 'write', 'deliver', 'share', 'external', 'approve', 'admin', 'bank'] as const;
export const RECIPIENT_KINDS = ['agent', 'guest', 'road_agent', 'owner', 'member'] as const;

export type Enforce = { kind: 'action'; action: ActionId } | { kind: 'tag'; tag: (typeof TAGS)[number] } | { kind: 'recipient'; target: string };

export interface AntiJob {
  id: string;
  agent_id: string | null;
  agent_name: string | null;
  words: string;
  enforce: Enforce | null;
  /** The deny it needs, per agent, and whether it is there now. */
  rules: { agent_id: string; agent_name: string; rule: GrantRule; present: boolean }[];
  created_ms: number;
}

/** The deny rule an enforceable form makes (and whether the form is one the Square knows). */
export function ruleFor(e: Enforce): GrantRule {
  if (e.kind === 'action') {
    if (!(e.action in ACTIONS)) throw new SquareError('INVALID_REQUEST', 'That isn’t an action the Square knows.');
    return { effect: 'deny', action: e.action, target: '*' };
  }
  if (e.kind === 'tag') {
    if (!(TAGS as readonly string[]).includes(e.tag)) throw new SquareError('INVALID_REQUEST', 'That isn’t a kind of action the Square knows.');
    return { effect: 'deny', action: `tag:${e.tag}`, target: '*' };
  }
  const t = e.target;
  const ok = /^prn_[0-9a-z]{26}$/.test(t) || /^vendor:[a-z0-9][a-z0-9.-]{0,39}$/.test(t) || (t.startsWith('kind:') && (RECIPIENT_KINDS as readonly string[]).includes(t.slice(5)));
  if (!ok) throw new SquareError('INVALID_REQUEST', 'A recipient is one of your roster, a vendor or a kind.');
  return { effect: 'deny', action: '*', target: t as GrantRule['target'] };
}

type Row = { id: string; agent_id: string | null; words: string; enforce: string | null; created_ms: number };

function view(sq: Pick<Square, 'db'>, r: Row): AntiJob {
  const deps = needsOf(sq.db, r.id);
  return {
    id: r.id,
    agent_id: r.agent_id,
    agent_name: r.agent_id ? (getPrincipal(sq.db, r.agent_id)?.name ?? null) : null,
    words: r.words,
    enforce: r.enforce ? (JSON.parse(r.enforce) as Enforce) : null,
    rules: deps.map((d) => {
      const p = getPrincipal(sq.db, d.agent_id);
      return { agent_id: d.agent_id, agent_name: p?.name ?? 'Removed agent', rule: d.rule, present: !!p && p.status !== 'removed' && p.rules.some((y) => sameRule(y, d.rule)) };
    }),
    created_ms: r.created_ms,
  };
}

export interface AntiJobsPage {
  anti_jobs: AntiJob[];
  /** The next page's cursor (QC-h2-19), or null. */
  next: string | null;
}

/** The anti-jobs in force, newest first, a page at a time: all of them, or those that bind one agent (its own and those for all). */
export function listAntiJobs(sq: Pick<Square, 'db'>, agent?: string, page: { before?: string; limit?: number } = {}): AntiJobsPage {
  const limit = Math.min(200, Math.max(1, page.limit ?? 100));
  const where = ['removed_ms IS NULL'];
  const args: unknown[] = [];
  if (agent) {
    where.push('(agent_id = ? OR agent_id IS NULL)');
    args.push(agent);
  }
  if (page.before) {
    // The cursor is the last row's (created_ms, id): the list's whole order (QC-h2-19).
    const [ms, id] = page.before.split('.') as [string, string];
    where.push('(created_ms < ? OR (created_ms = ? AND id < ?))');
    args.push(Number(ms), Number(ms), id ?? '');
  }
  const rows = sq.db.prepare(`SELECT id, agent_id, words, enforce, created_ms FROM hall_anti_jobs WHERE ${where.join(' AND ')} ORDER BY created_ms DESC, id DESC LIMIT ?`).all(...args, limit + 1) as Row[];
  const more = rows.length > limit;
  const shown = rows.slice(0, limit);
  const last = shown[shown.length - 1];
  return { anti_jobs: shown.map((r) => view(sq, r)), next: more && last ? `${last.created_ms}.${last.id}` : null };
}

export function addAntiJob(sq: Square, owner: Principal, input: { agent: string | null; words: string; enforce?: Enforce | null }): AntiJob {
  const words = input.words.trim();
  if (!words || words.length > WORDS_MAX) throw new SquareError('INVALID_REQUEST', `Say it in 1 to ${WORDS_MAX} characters.`);
  if (findSecrets(words).length) throw new SquareError('INVALID_REQUEST', 'That looks like a password, key or token: it isn’t stored. Say the rule without it.');
  const rule = input.enforce ? ruleFor(input.enforce) : null;
  const agents = input.agent
    ? (() => {
        const p = getPrincipal(sq.db, input.agent);
        if (!p || p.kind !== 'agent' || p.status === 'removed') throw new SquareError('NOT_FOUND', 'No such agent.');
        return [p];
      })()
    : (sq.db.prepare("SELECT id FROM principals WHERE kind = 'agent' AND status != 'removed'").all() as { id: string }[]).map((r) => getPrincipal(sq.db, r.id)!).filter(Boolean);
  // Everything checked before anything changes (QC-h2-2).
  if (rule && !input.agent) assertStandingRoom(sq.db);
  if (rule) {
    const full = agents.filter((p) => !roomFor(sq, p.id, rule));
    if (full.length) throw new SquareError('INVALID_REQUEST', `${full.map((p) => p.name).join(', ')} already ${full.length === 1 ? 'has' : 'have'} ${RULES_MAX} permission rules: remove one first. Nothing was changed.`);
  }
  const id = hallId('haj', sq.now());
  // A narrowing: applied at once, in one transaction over every agent, and logged after (QC-h2-1).
  sq.db
    .transaction(() => {
      if (rule && !input.agent) assertStandingRoom(sq.db); // again under the lock
      sq.db.prepare("INSERT INTO hall_anti_jobs (id, agent_id, words, enforce, rules_added, created_ms) VALUES (?, ?, ?, ?, '[]', ?)").run(id, input.agent, words, input.enforce ? JSON.stringify(input.enforce) : null, sq.now());
      if (rule) for (const p of agents) needRule(sq, owner, id, p.id, rule);
    })
    .immediate();
  sq.logAfterRestrictive({ type: 'hall.anti_job_added', actor: owner.id, chain: [owner.id], subject: input.agent, payload: { anti_job: id, enforce: input.enforce ?? null, agents: agents.length } });
  return view(sq, sq.db.prepare('SELECT id, agent_id, words, enforce, created_ms FROM hall_anti_jobs WHERE id = ?').get(id) as Row);
}

/**
 * Removes an anti-job in one transaction, letting go of each deny it needed (hall/health/rules.ts): taken back only where
 * nothing else needs it, the Hall added it, and the agent is as the Hall left it. Taking any back widens: a fresh
 * confirmation and history first. Otherwise nothing widens: applied first, logged after.
 */
export function removeAntiJob(sq: Square, owner: Principal, id: string, opts: { confirm: () => void }): { removed: true; rules_taken_back: number; left_alone: number; still_needed: number } {
  const row = sq.db.prepare('SELECT id, agent_id, words, enforce, created_ms FROM hall_anti_jobs WHERE id = ? AND removed_ms IS NULL').get(id) as Row | undefined;
  if (!row) throw new SquareError('NOT_FOUND', 'There is no such anti-job.');
  // A first look, only to decide whether to ask for the owner's confirmation first; the transaction reads them again.
  const plan = needsOf(sq.db, id).map((d) => releasePlan(sq.db, id, d.agent_id, d.rule));
  const widening = plan.includes('taken_back');
  const tally = (got: Release[]) => ({ rules_taken_back: got.filter((x) => x === 'taken_back').length, left_alone: got.filter((x) => x === 'left_alone').length, still_needed: got.filter((x) => x === 'still_needed').length });
  const event = (t: ReturnType<typeof tally>) => ({ type: 'hall.anti_job_removed', actor: owner.id, chain: [owner.id], subject: row.agent_id, payload: { anti_job: id, ...t } });
  if (widening) {
    opts.confirm();
    sq.log(event(tally(plan)));
  }
  const got = sq.db
    .transaction(() => {
      // The needs as stored now (B3 class I, third consult): an agent another process added meanwhile is counted. A
      // release that now widens still meets the owner's proof in patchAgent.
      const out = needsOf(sq.db, id).map((d) => releaseRule(sq, owner, id, d.agent_id, d.rule, freshProof(opts.confirm)));
      sq.db.prepare('UPDATE hall_anti_jobs SET removed_ms = ? WHERE id = ?').run(sq.now(), id);
      return out;
    })
    .immediate();
  if (!widening) sq.logAfterRestrictive(event(tally(got)));
  return { removed: true, ...tally(got) };
}
// ---- QC-b1-3: anti-jobs for all agents bind agents added later ----------------------------------------------------------

/**
 * At most this many enforced anti-jobs for all agents in force at once (QC-b3-4). An agent holds at most RULES_MAX
 * permission rules, so more distinct standing denies than that could never all apply; the cap is what lets a new agent
 * take every one of them, read whole in its own insert.
 */
export const STANDING_MAX = RULES_MAX;
const STANDING_SQL = 'SELECT id, words, enforce FROM hall_anti_jobs WHERE agent_id IS NULL AND removed_ms IS NULL AND enforce IS NOT NULL ORDER BY created_ms, id LIMIT ?';

function assertStandingRoom(db: Square['db']): void {
  const n = (db.prepare(STANDING_SQL).all(STANDING_MAX) as unknown[]).length;
  if (n >= STANDING_MAX) throw new SquareError('INVALID_REQUEST', `You already have ${STANDING_MAX} enforced anti-jobs for all agents, as many as an agent can hold: remove one first, or make this one for one agent. Nothing was changed.`);
}

/**
 * The denies a new agent takes from the anti-jobs in force for all agents, and the record of who needs each, written in
 * the agent's own insert (principals.ts createAgent, registered by hall/joins.ts). Every one of them, or none (QC-b3-4):
 * read whole (at most STANDING_MAX, the cap addAntiJob keeps), and if more are in force than that (a restore, an older
 * version) or one can't be read, the agent isn't added, saying why. Never a silent cut.
 */
export function standingDeniesForNewAgent(db: Square['db']): { rules: GrantRule[]; record: (agentId: string, updatedAt: string, added: readonly GrantRule[]) => void } {
  const rows = db.prepare(STANDING_SQL).all(STANDING_MAX + 1) as { id: string; words: string; enforce: string }[];
  if (rows.length > STANDING_MAX)
    throw new SquareError('CONFLICT', `More than ${STANDING_MAX} enforced anti-jobs for all agents are in force, more than an agent can hold, so a new agent couldn’t take them all: it wasn’t added. Remove some under TensorHall › Health › Anti-jobs first.`);
  const items = rows.map((r) => {
    try {
      return { needer: r.id, rule: ruleFor(JSON.parse(r.enforce) as Enforce) };
    } catch {
      throw new SquareError('CONFLICT', `The anti-job “${r.words.slice(0, 80)}” for all agents can’t be read as a permission rule, so a new agent couldn’t take it: it wasn’t added. Remove that anti-job under TensorHall › Health › Anti-jobs first.`);
    }
  });
  return {
    rules: items.map((i) => i.rule),
    record: (agentId, updatedAt, added) => {
      // Every anti-job's need is recorded; the Hall owns (and may later take back) only a deny it added here, never one the
      // agent came with (QC-b2-1: the owner's own).
      const addedKeys = new Set(added.map((r) => JSON.stringify([r.effect, r.action, r.target])));
      for (const i of items) {
        const key = JSON.stringify([i.rule.effect, i.rule.action, i.rule.target]);
        db.prepare('INSERT OR IGNORE INTO hall_rule_needs (needer, agent_id, rule) VALUES (?, ?, ?)').run(i.needer, agentId, key);
        if (addedKeys.has(key)) db.prepare('INSERT OR REPLACE INTO hall_managed_rules (agent_id, rule, rev) VALUES (?, ?, ?)').run(agentId, key, updatedAt);
      }
    },
  };
}

/**
 * Agents an anti-job for all agents doesn't bind yet (added before QC-b1-3, or while it was being made): the deny added
 * and the need recorded, a bounded batch each pass (the Hall's worker loop). A narrowing: applied, then logged after.
 */
export function reconcileStandingDenies(sq: Square, limit = 50): number {
  const owner = getPrincipal(sq.db, sq.ownerId());
  if (!owner) return 0;
  const rows = sq.db
    .prepare(
      "SELECT j.id AS needer, j.enforce, a.id AS agent_id FROM hall_anti_jobs j JOIN principals a ON a.kind = 'agent' AND a.status != 'removed' WHERE j.agent_id IS NULL AND j.removed_ms IS NULL AND j.enforce IS NOT NULL AND NOT EXISTS (SELECT 1 FROM hall_rule_needs n WHERE n.needer = j.id AND n.agent_id = a.id) LIMIT ?",
    )
    .all(limit) as { needer: string; enforce: string; agent_id: string }[];
  let n = 0;
  for (const r of rows) {
    let rule: GrantRule;
    try {
      rule = ruleFor(JSON.parse(r.enforce) as Enforce);
    } catch {
      continue;
    }
    if (!roomFor(sq, r.agent_id, rule)) continue;
    sq.db.transaction(() => needRule(sq, owner, r.needer, r.agent_id, rule)).immediate();
    sq.logAfterRestrictive({ type: 'hall.anti_job_applied', actor: owner.id, chain: [owner.id], subject: r.agent_id, payload: { anti_job: r.needer, agent: r.agent_id } });
    n++;
  }
  return n;
}

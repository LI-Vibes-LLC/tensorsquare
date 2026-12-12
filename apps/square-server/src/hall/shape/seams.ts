import { isSquareError } from '@tensorsquare/contracts';
import type { DB } from '../../db.js';
import type { Square } from '../../square.js';
import { getPrincipal } from '../../principals.js';
import { ruleFor, type Enforce } from '../health/antijobs.js';
import type { HealthInput } from '../health/detectors.js';
import { agentOf, STOP_MODES, type PlanDoc, type Stop } from './plan.js';

// Where H3 (plans) and H2 (health) meet (integration 1).
//  - H2's plan detectors (2 self-grading on a plan loop, 12 rung refusals, 16 a quiet plan edge, 17 drift) read the
//    active plans from here.
//  - The gate's refusals are counted after the send's transaction has rolled back, as H0's stops are: H2's detector 12
//    flags a node refused at its rung again and again. Counting never changes what Square.submit throws.

const DAY = 86_400_000;

/** What kind of refusal a gate error is: the gate tags its own errors (gate.ts hallRefusal). */
export type RefusalKind = 'rung' | 'thread_cap' | 'edge_cap' | 'loop' | 'bench';

/** Tags a refusal the gate throws, so it can be counted after the transaction has rolled back. */
export function tagRefusal<E extends Error>(e: E, kind: RefusalKind): E {
  return Object.assign(e, { hallRefusal: kind });
}

/** Counts a refusal of the Hall's gate. Best effort, outside any transaction: a busy or failing database counts nothing. */
export function noteRefusal(db: DB, e: unknown, senderId: string, atMs: number): void {
  try {
    if (!isSquareError(e)) return;
    const kind = (e as { hallRefusal?: RefusalKind }).hallRefusal;
    if (!kind) return;
    db.prepare('INSERT INTO hall_refusals (agent_id, kind, at_ms) VALUES (?, ?, ?)').run(senderId, kind, atMs);
  } catch {
    // not counted
  }
}

/**
 * The active plans as H2's detectors read them: each explicit connection between two agents with the mode its slider
 * sets; each loop contract in force; and the rung refusals of each fan-out node in the last 7 days.
 */
export function plansForHealth(sq: Pick<Square, 'db'>, now: number): HealthInput['plans'] {
  const db = sq.db;
  const edges: HealthInput['plans']['edges'] = [];
  const active = db.prepare("SELECT p.id, v.doc FROM hall_plans p JOIN hall_plan_versions v ON v.plan_id = p.id AND v.version = p.active_version WHERE p.state = 'active' LIMIT 200").all() as { id: string; doc: string }[];
  for (const p of active) {
    const doc = JSON.parse(p.doc) as PlanDoc;
    const agent = agentOf(doc);
    for (const e of doc.edges) {
      const a = agent.get(e.from);
      const b = agent.get(e.to);
      if (a && b) edges.push({ id: `${p.id}:${e.id}`, from: a, to: b, mode: STOP_MODES[e.autonomy as Stop] });
    }
  }
  const loops = (db.prepare('SELECT id, writer_id, reviewer_id FROM hall_plan_loops LIMIT 500').all() as { id: string; writer_id: string; reviewer_id: string }[]).map((l) => ({ id: l.id, writer: l.writer_id, reviewer: l.reviewer_id }));
  const rungRefusals = (
    db.prepare("SELECT r.agent_id AS node, COUNT(*) AS n FROM hall_ladders l CROSS JOIN hall_refusals r ON r.kind = 'rung' AND r.agent_id = l.agent_id AND r.at_ms > ? GROUP BY r.agent_id").all(now - 7 * DAY) as { node: string; n: number }[]
  );
  return { edges, loops, rungRefusals };
}

/**
 * H2's open "act" findings about an agent (H3's rung offer waits until there are none): those whose subject
 * names it, and (QC-h8-5) those about a schedule, work item, plan or pair whose evidence names it (its writer, reviewer,
 * the routine's agent): agent ids are unique, so the id in the evidence is the association.
 */
export function actFindingsAbout(db: DB, agentId: string): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM hall_findings WHERE state = 'open' AND severity = 'act' AND (instr(subject_id, ?) > 0 OR instr(evidence, ?) > 0)").get(agentId, agentId) as { n: number }).n;
}

/** An agent's anti-jobs from H2 (its own and those for all agents), as its contract shows them. */
export function antiJobsOf(db: DB, agentId: string): { says: string; enforced: boolean }[] {
  // QC-b1-3: enforced only where this agent really has the deny (an anti-job for all agents, or its own); otherwise the
  // contract says advice, whatever the anti-job asked for.
  const rules = getPrincipal(db, agentId)?.rules ?? [];
  const has = (enforce: string) => {
    try {
      const r = ruleFor(JSON.parse(enforce) as Enforce);
      return rules.some((x) => x.effect === r.effect && x.action === r.action && x.target === r.target);
    } catch {
      return false;
    }
  };
  return (db.prepare('SELECT words, enforce FROM hall_anti_jobs WHERE removed_ms IS NULL AND (agent_id = ? OR agent_id IS NULL) ORDER BY created_ms LIMIT 50').all(agentId) as { words: string; enforce: string | null }[]).map((j) => ({ says: j.words, enforced: j.enforce !== null && has(j.enforce) }));
}

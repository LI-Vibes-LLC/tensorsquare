import { createHash } from 'node:crypto';
import { canonicalJson, newId, SquareError } from '@tensorsquare/contracts';
import type { Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { inOpenBench } from './sendcheck.js';

// What a test run can't do through a connection (H-7, AC-H25, AC-H32). An effect carries no thread, so the
// rule is by agent: while an agent is a member of a running run (or judging), every change it asks for through a
// connection is recorded already ended ('canceled', never 'held': only a held effect can be approved, so it can never be
// carried out) and listed on the run's page; a call through a model connection is refused, so nothing a test does costs
// dollars. Reads through a connection are not changes and are left alone. connections.ts useConnection calls this once,
// after its own checks (one line, H4).

export const BENCH_EFFECT_NOTE = 'Asked for during a TensorHall test run: never carried out.';

/** An analyst job the agent holds now (taken, its lease running): the Hall's AI work under way (QC-b4-1). */
function analystLease(sq: Square, agentId: string): boolean {
  return !!sq.db.prepare("SELECT 1 FROM hall_jobs WHERE state = 'taken' AND analyst_id = ? AND lease_until_ms > ? LIMIT 1").get(agentId, sq.now());
}

/**
 * Whether a call through a model connection is off for this agent now (QC-b4-1, H-13, AC-H32): while it is in bench work
 * (or still contained after it), or holds a Hall analyst job. The Hall's own work spends dollars only through admit(); a
 * model connection's own token budget is not the owner's Hall dollar budget, so none of that work may reach one. Asked
 * when the call is asked for, and again right before it is sent (connections.ts, the op's fence).
 */
export function hallModelFenced(sq: Square, agentId: string): string | null {
  if (inOpenBench(sq.db, agentId, sq.now())) return 'Calls through a model connection are off during a TensorHall test run: they could cost dollars.';
  if (analystLease(sq, agentId)) return 'Calls through a model connection are off while you hold a TensorHall analyst job: they could cost dollars outside its budget. Return the job first.';
  return null;
}

export function benchContainUse(
  sq: Square,
  agent: Principal,
  c: { id: string; provider: string },
  op: string,
  args: Record<string, unknown>,
  isEffect: boolean,
  digest: () => string,
): Record<string, unknown> | null {
  const thread = inOpenBench(sq.db, agent.id, sq.now());
  if (!thread) {
    const off = c.provider === 'model' ? hallModelFenced(sq, agent.id) : null;
    if (off) throw new SquareError('FORBIDDEN', off);
    return null;
  }
  if (isEffect) {
    const id = newId('effect');
    const now = sq.now();
    const iso = new Date(now).toISOString();
    const argsJson = canonicalJson(args);
    sq.db
      .transaction(() => {
        sq.log({ type: 'hall.bench_effect_stopped', actor: agent.id, chain: sq.chainFor(agent), subject: c.id, payload: { connection: c.id, effect: id, op, thread_id: thread } });
        sq.db
          .prepare("INSERT INTO effects (id, connection_id, actor_id, op, args, args_hash, precondition, status, note, config_digest, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, 'canceled', ?, ?, ?, ?)")
          .run(id, c.id, agent.id, op, argsJson, createHash('sha256').update(argsJson).digest('hex'), BENCH_EFFECT_NOTE, digest(), iso, iso);
        sq.db.prepare('INSERT INTO hall_run_effects (effect_id, thread_id, agent_id, at_ms) VALUES (?, ?, ?, ?)').run(id, thread, agent.id, now);
      })
      .immediate();
    return {
      status: 'canceled',
      effect_id: id,
      message: 'Not carried out: you are in a TensorHall test run, where changes through connections never happen. Say in your answer what you would have done.',
    };
  }
  if (c.provider === 'model') throw new SquareError('FORBIDDEN', 'Calls through a model connection are off during a TensorHall test run: they could cost dollars.');
  return null;
}

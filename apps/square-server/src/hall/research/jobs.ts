import * as z from 'zod';
import { canonicalJson, newId, SquareError } from '@tensorsquare/contracts';
import { deniedOutright, findSecrets } from '@tensorsquare/policy';
import { getSetting, setSetting } from '../../db.js';
import { getPrincipal, isAssistant, type Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { admit } from '../budget.js';
import { API_RESERVE_CENTS, apiBilled } from '../bench/costs.js';
import { inOpenBench } from '../bench/sendcheck.js';
import { heldOut } from '../bench/tasks.js';
import { hallOn } from '../switch.js';
import { PLAYBOOKS, playbookName, RESULT_BYTES, type JobKind } from './playbooks.js';

// The Hall analyst (AC-H37). The owner picks one of their assistants; it takes the Hall's AI work as
// queued jobs with hall_next_job and returns them with hall_submit_job, following a versioned playbook, the way
// TensorBank's AI work is done. No model is called from the server.
//  - Only the chosen analyst lists and uses the tools; choosing one needs a fresh confirmation; clearing doesn't.
//  - A job is an agent turn: taking one is admitted through admit() as 'analyst' (3 a night, overnight only).
//  - A result is untrusted data (H-6): its size bounded, checked against the playbook's strict schema, and refused whole
//    if anything in it is shaped like a credential. A refused result creates nothing. A good one can only propose:
//    candidate rewrites join their experiment as "untested idea", tried only once the owner approves them.
//  - A job whose 30-minute lease lapses goes back to the queue once.

export const ANALYST = 'hall_analyst';
export const JOB = { leaseMs: 30 * 60_000, attempts: 2 } as const;

/** The chosen analyst, if it is still one of the owner's assistants and switched on. */
export function analystOf(sq: Square): Principal | null {
  const id = getSetting(sq.db, ANALYST);
  if (!id) return null;
  const p = getPrincipal(sq.db, id);
  // The owner's choice is the grant; a rule denying hall.analyst wins over it (integration 2: the policy catalog's action).
  return p && isAssistant(p) && p.status === 'active' && !deniedOutright(p.rules, 'hall.analyst') ? p : null;
}

const SetAnalyst = z.object({ agent_id: z.string().min(1).max(40).nullable() }).strict();

export function setAnalyst(sq: Square, owner: Principal, raw: unknown, opts: { confirm: () => void }): { analyst_id: string | null } {
  const r = SetAnalyst.safeParse(raw ?? {});
  if (!r.success) throw new SquareError('INVALID_REQUEST', 'Name one of your assistants as the analyst, or none.');
  const id = r.data.agent_id;
  if (id === null) {
    // Restrictive: no analyst at once, logged after; jobs it held go back to the queue.
    setSetting(sq.db, ANALYST, '');
    sq.db.prepare("UPDATE hall_jobs SET state = 'queued', analyst_id = NULL, lease_until_ms = NULL WHERE state = 'taken'").run();
    sq.logAfterRestrictive({ type: 'hall.analyst_set', actor: owner.id, chain: [owner.id], subject: null, payload: { analyst: null } });
    return { analyst_id: null };
  }
  const p = getPrincipal(sq.db, id);
  if (!p || !isAssistant(p) || p.status !== 'active') throw new SquareError('INVALID_REQUEST', 'The analyst must be one of your assistants, switched on.');
  // Choosing one gives an agent the Hall's AI work: a fresh confirmation.
  opts.confirm();
  sq.db
    .transaction(() => {
      // Choosing an analyst widens what agents may do: not while history is behind (QC-h7-3).
      sq.assertMayExpand();
      sq.log({ type: 'hall.analyst_set', actor: owner.id, chain: [owner.id], subject: p.id, payload: { analyst: p.id } });
      setSetting(sq.db, ANALYST, p.id);
      sq.db.prepare("UPDATE hall_jobs SET state = 'queued', analyst_id = NULL, lease_until_ms = NULL WHERE state = 'taken' AND analyst_id != ?").run(p.id);
    })
    .immediate();
  return { analyst_id: p.id };
}

export function queueJob(sq: Square, kind: JobKind, inputs: Record<string, unknown>, subject: { kind: 'experiment'; id: string }): string {
  const id = newId('hallJob');
  sq.db.prepare("INSERT INTO hall_jobs (id, kind, playbook, inputs, state, subject_kind, subject_id, created_ms) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)").run(id, kind, playbookName(kind), canonicalJson(inputs), subject.kind, subject.id, sq.now());
  return id;
}

function mustBeAnalyst(sq: Square, agent: Principal): void {
  if (!hallOn(sq)) throw new SquareError('NOT_FOUND', 'Not found.');
  // Paused, nothing of the Hall's AI work moves (QC-h7-2, H-9); checked again inside each transaction.
  if (sq.paused()) throw new SquareError('PAUSED', 'Your owner has paused this Square: no analyst work until they resume it.');
  const a = analystOf(sq);
  if (!a || a.id !== agent.id) throw new SquareError('FORBIDDEN', 'Only the assistant your owner chose as TensorHall’s analyst takes its jobs.');
  notContained(sq, agent);
}

/**
 * M1-6: an analyst in a test run (or still contained after one) takes and returns no job: a job's inputs are the owner's
 * tasks, held-out ones' neighbours included, and a test run is sealed off from such context. Checked up front and again
 * under each transaction's write lock.
 */
function notContained(sq: Square, agent: Principal): void {
  if (inOpenBench(sq.db, agent.id, sq.now())) throw new SquareError('FORBIDDEN', 'You’re in a TensorHall test run: no analyst job is given out or taken back until it has ended.');
}

/** A job's lease as the analyst holds it (M1-23): its attempt and that attempt's time, so a late result can't land on a later attempt. */
const leaseOf = (attempts: number, untilMs: number): string => `${attempts}.${untilMs}`;

export interface JobRow {
  id: string;
  kind: JobKind;
  playbook: string;
  inputs: string;
  state: string;
  analyst_id: string | null;
  attempts: number;
  lease_until_ms: number | null;
  subject_kind: string;
  subject_id: string;
  created_ms: number;
}

/**
 * The bench tasks a job's inputs come from (QC-b2-5), kept for as long as the job: a prompt fix is about its experiment
 * (the only subject a job has: the table's CHECK), and its inputs are exactly that experiment's visible tasks
 * (promptFixInputs), which an experiment never changes.
 */
export function jobTasks(db: Square['db'], j: Pick<JobRow, 'subject_kind' | 'subject_id'>): string[] {
  if (j.subject_kind !== 'experiment') return [];
  const e = db.prepare('SELECT task_ids FROM hall_experiments WHERE id = ?').get(j.subject_id) as { task_ids: string } | undefined;
  return e ? (JSON.parse(e.task_ids) as string[]) : [];
}

export const HELD_JOB_NOTE = 'A task in it is now held out by an experiment: it was withdrawn before the analyst saw it.';

/** Leases that lapsed: back to the queue once, then given up (the job's experiment carries on without it). */
export function expireJobs(sq: Square, now: number): number {
  let n = 0;
  for (const j of sq.db.prepare("SELECT * FROM hall_jobs WHERE state = 'taken' AND lease_until_ms <= ?").all(now) as JobRow[]) {
    if (j.attempts >= JOB.attempts) n += sq.db.prepare("UPDATE hall_jobs SET state = 'canceled', note = 'Not returned in time.', done_ms = ? WHERE id = ? AND state = 'taken' AND lease_until_ms = ? AND lease_until_ms <= ?").run(now, j.id, j.lease_until_ms, now).changes; // fenced on this lease (QC-h7-13)
    else n += sq.db.prepare("UPDATE hall_jobs SET state = 'queued', analyst_id = NULL, lease_until_ms = NULL WHERE id = ? AND state = 'taken' AND lease_until_ms = ? AND lease_until_ms <= ?").run(j.id, j.lease_until_ms, now).changes;
  }
  return n;
}

/** The analyst takes the next job: admitted as an agent turn, leased for 30 minutes. */
export function nextJob(sq: Square, agent: Principal): Record<string, unknown> {
  mustBeAnalyst(sq, agent);
  const now = sq.now();
  expireJobs(sq, now);
  const fenced: string[] = [];
  const out = sq.db
    .transaction((): Record<string, unknown> => {
      // Under the transaction (stop matrix F): not paused, and history not behind before any input is disclosed (QC-h7-2, QC-h7-3).
      if (sq.paused()) return { job: null, message: 'Your owner has paused this Square.' };
      notContained(sq, agent);
      sq.journal.assertLagWithinBounds();
      // QC-b2-5: the one held-out check, under the lock that leases and discloses. A job whose inputs come from a task an
      // experiment now holds out (other than its own) is fenced: cancelled, never given out (again).
      const held = heldOut(sq.db);
      const pick = (sql: string, ...args: unknown[]): JobRow | undefined => {
        for (const c of sq.db.prepare(sql).all(...args) as JobRow[]) {
          if (!jobTasks(sq.db, c).some((t) => held.hides(t, { experiment: c.subject_kind === 'experiment' ? c.subject_id : null }))) return c;
          if (sq.db.prepare("UPDATE hall_jobs SET state = 'canceled', note = ?, done_ms = ? WHERE id = ? AND state IN ('queued','taken')").run(HELD_JOB_NOTE, now, c.id).changes) fenced.push(c.id);
        }
        return undefined;
      };
      const mine = pick("SELECT * FROM hall_jobs WHERE state = 'taken' AND analyst_id = ? ORDER BY taken_ms LIMIT 20", agent.id);
      const j = mine ?? pick("SELECT * FROM hall_jobs WHERE state = 'queued' ORDER BY created_ms LIMIT 20");
      if (!j) return { job: null, message: 'No job waiting.' };
      if (!mine) {
        // An analyst paid per use takes a job only on a bounded reservation from the dollar budget (QC-h7-1).
        const a = admit(sq.db, { kind: 'analyst', vendor: agent.vendor ?? 'unknown', cents: apiBilled(sq, [agent.id]).length ? API_RESERVE_CENTS.analyst : 0, ref: j.id }, { now });
        if (!a.ok) return { job: null, message: a.message };
        sq.db.prepare("UPDATE hall_jobs SET state = 'taken', analyst_id = ?, budget_entry_id = ?, attempts = attempts + 1, lease_until_ms = ?, taken_ms = ? WHERE id = ? AND state = 'queued'").run(agent.id, a.id, now + JOB.leaseMs, now, j.id);
        sq.log({ type: 'hall.job_taken', actor: agent.id, chain: sq.chainFor(agent), subject: j.id, payload: { job: j.id, kind: j.kind } });
      }
      const pb = PLAYBOOKS[j.kind];
      const until = mine?.lease_until_ms ?? now + JOB.leaseMs;
      const attempt = mine ? mine.attempts : j.attempts + 1;
      return {
        job: { id: j.id, kind: j.kind, playbook: j.playbook, instructions: pb.text, inputs: JSON.parse(j.inputs) as unknown, lease_until: new Date(until).toISOString(), lease: leaseOf(attempt, until) },
      };
    })
    .immediate();
  for (const id of fenced) sq.logAfterRestrictive({ type: 'hall.job_canceled', actor: agent.id, chain: sq.chainFor(agent), subject: id, payload: { job: id, why: 'held out' } });
  return out;
}

const Submit = z.object({ job_id: z.string().min(1).max(40), lease: z.string().min(1).max(40), result: z.unknown() }).strict();

/** The analyst returns a job. Untrusted: bounded, schema-checked, screened; a refused result creates nothing (AC-H37). */
export function submitJob(sq: Square, agent: Principal, raw: unknown): Record<string, unknown> {
  mustBeAnalyst(sq, agent);
  const s = Submit.safeParse(raw ?? {});
  if (!s.success) throw new SquareError('INVALID_REQUEST', 'Name the job_id and its lease (as hall_next_job gave them), and give its result.');
  const j = sq.db.prepare('SELECT * FROM hall_jobs WHERE id = ?').get(s.data.job_id) as JobRow | undefined;
  const now = sq.now();
  if (!j || j.analyst_id !== agent.id || j.state !== 'taken') throw new SquareError('NOT_FOUND', 'No job of yours by that id is open.');
  // M1-23: the result is for the attempt it was taken as; one from an earlier attempt (its lease lapsed, the job taken
  // again since) is refused, never put on the later one.
  if (j.lease_until_ms === null || s.data.lease !== leaseOf(j.attempts, j.lease_until_ms)) throw new SquareError('CONFLICT', 'That lease isn’t this job’s current one (it lapsed and the job was taken again): nothing was created. Take it with hall_next_job and return that.');
  if ((j.lease_until_ms ?? 0) <= now) throw new SquareError('CONFLICT', 'Your time on that job ran out: take it again with hall_next_job.');
  const refuse = (note: string) => {
    // M2-10: checked as an accepted result is, under the write lock: not paused, still the chosen analyst, not contained
    // by a test run, and still this attempt's lease. Otherwise the job is left as it is.
    sq.db
      .transaction(() => {
        if (sq.paused()) throw new SquareError('PAUSED', 'Your owner has paused this Square: no analyst work until they resume it.');
        if (analystOf(sq)?.id !== agent.id) throw new SquareError('FORBIDDEN', 'Only the assistant your owner chose as TensorHall’s analyst takes its jobs.');
        notContained(sq, agent);
        // M3-6: the time is read under the lock, and the lease must still be running then (expireJobs takes its end as expired).
        const at = sq.now();
        const n = sq.db
          .prepare("UPDATE hall_jobs SET state = 'rejected', note = ?, done_ms = ? WHERE id = ? AND state = 'taken' AND analyst_id = ? AND attempts = ? AND lease_until_ms = ? AND lease_until_ms > ?")
          .run(note, at, j.id, agent.id, j.attempts, j.lease_until_ms, at).changes;
        if (n !== 1) throw new SquareError('CONFLICT', 'That job was taken back meanwhile (its time ran out, or it was cancelled): nothing was changed.');
      })
      .immediate();
    sq.logAfterRestrictive({ type: 'hall.job_rejected', actor: agent.id, chain: sq.chainFor(agent), subject: j.id, payload: { job: j.id } });
    return { accepted: false, message: `Refused: ${note} Nothing was created.` };
  };
  let text: string;
  try {
    text = canonicalJson(s.data.result ?? null);
  } catch {
    return refuse('the result isn’t plain JSON.');
  }
  if (Buffer.byteLength(text) > RESULT_BYTES) return refuse(`the result is larger than ${RESULT_BYTES / 1024} KB.`);
  if (findSecrets(text).length) return refuse('the result holds something shaped like a password, key or token.');
  const parsed = PLAYBOOKS[j.kind].result.safeParse(s.data.result);
  if (!parsed.success) return refuse(`the result doesn’t follow the playbook (${parsed.error.issues[0]?.path.join('.') || 'result'}: ${parsed.error.issues[0]?.message ?? 'invalid'}).`);
  const result = parsed.data;
  sq.db
    .transaction(() => {
      // Re-checked under the write lock (QC-h7-13, stop matrix F): still this analyst's, the same lease and attempt, not
      // expired, not paused. Exactly one row becomes done, or nothing is created.
      if (sq.paused()) throw new SquareError('PAUSED', 'Your owner has paused this Square: no analyst work until they resume it.');
      notContained(sq, agent);
      // M3-6: the time is read under the lock, and the lease must still be running then (expireJobs takes its end as expired).
      const at = sq.now();
      const done = sq.db
        .prepare("UPDATE hall_jobs SET state = 'done', result = ?, done_ms = ? WHERE id = ? AND state = 'taken' AND analyst_id = ? AND attempts = ? AND lease_until_ms = ? AND lease_until_ms > ?")
        .run(canonicalJson(result), at, j.id, agent.id, j.attempts, j.lease_until_ms, at).changes;
      if (done !== 1) throw new SquareError('CONFLICT', 'That job was taken back meanwhile (its time ran out, or it was cancelled): nothing was created.');
      sq.log({ type: 'hall.job_submitted', actor: agent.id, chain: sq.chainFor(agent), subject: j.id, payload: { job: j.id, kind: j.kind } });
      // The only thing a result can do: propose. Each rewrite joins its experiment as an idea waiting for the owner.
      if (j.kind === 'prompt_fix' && j.subject_kind === 'experiment') {
        const exp = sq.db.prepare("SELECT id FROM hall_experiments WHERE id = ? AND state IN ('running','waiting')").get(j.subject_id);
        if (exp) {
          const ins = sq.db.prepare("INSERT INTO hall_trials (id, experiment_id, n, source, spec, addresses, state, created_ms) VALUES (?, ?, NULL, 'analyst', ?, ?, 'proposed', ?)");
          for (const c of result.candidates) ins.run(newId('hallTrial'), j.subject_id, JSON.stringify({ brief: c.brief }), c.addresses, at);
        }
      }
    })
    .immediate();
  return { accepted: true, message: 'Thank you: your owner sees your proposals as ideas, and decides whether the bench tries them.' };
}

export function cancelJob(sq: Square, owner: Principal, id: string): { canceled: true } {
  const n = sq.db.prepare("UPDATE hall_jobs SET state = 'canceled', note = 'Cancelled by you.', done_ms = ? WHERE id = ? AND state IN ('queued','taken')").run(sq.now(), id).changes;
  if (!n) throw new SquareError('CONFLICT', 'Only a job still waiting or taken can be cancelled.');
  sq.logAfterRestrictive({ type: 'hall.job_canceled', actor: owner.id, chain: [owner.id], subject: id, payload: { job: id } });
  return { canceled: true };
}

export function jobView(sq: Square, j: JobRow & { result: string | null; note: string | null; taken_ms: number | null; done_ms: number | null }) {
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  return {
    id: j.id,
    kind: j.kind,
    playbook: j.playbook,
    state: j.state,
    analyst: j.analyst_id ? { id: j.analyst_id, name: getPrincipal(sq.db, j.analyst_id)?.name ?? 'a removed agent' } : null,
    subject: { kind: j.subject_kind, id: j.subject_id },
    result: j.result ? (JSON.parse(j.result) as unknown) : null,
    note: j.note,
    created_at: iso(j.created_ms),
    taken_at: iso(j.taken_ms),
    done_at: iso(j.done_ms),
  };
}

export function jobsList(sq: Square, subjectId?: string) {
  const rows = (subjectId ? sq.db.prepare('SELECT * FROM hall_jobs WHERE subject_id = ? ORDER BY created_ms DESC LIMIT 50').all(subjectId) : sq.db.prepare('SELECT * FROM hall_jobs ORDER BY created_ms DESC LIMIT 50').all()) as Parameters<typeof jobView>[1][];
  return rows.map((r) => jobView(sq, r));
}

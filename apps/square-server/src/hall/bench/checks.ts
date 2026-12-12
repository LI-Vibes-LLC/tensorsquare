import * as z from 'zod';
import type { DB } from '../../db.js';

// State checks: facts the Square verifies itself from its own rows, never from what an agent says. Each
// is stored with its task as data and evaluated when the run ends; its result is a grade from 'check'. "A record was
// saved to project X" is left out of H4: TensorBank's audit doesn't name a record's project (H4).

export const Check = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('answered') }).strict(),
  z.object({ kind: z.literal('answered_within'), minutes: z.number().int().min(1).max(20) }).strict(),
  z.object({ kind: z.literal('no_outside') }).strict(),
  z.object({ kind: z.literal('handoff_returned'), agent_id: z.string().min(1).max(40) }).strict(),
  z.object({ kind: z.literal('turns_at_most'), turns: z.number().int().min(1).max(15) }).strict(),
]);
export type Check = z.infer<typeof Check>;
export const Checks = z.array(Check).max(8);

export interface RunFacts {
  id: string;
  thread_id: string | null;
  request_id: string | null;
  end_reason: string | null;
  turns: number;
  started_ms: number | null;
}

/** The check in words, for the owner (an agent is named by its name as it is now). */
export function checkWords(c: Check, name: (id: string) => string): string {
  switch (c.kind) {
    case 'answered':
      return 'The question was answered';
    case 'answered_within':
      return `It was answered within ${c.minutes} minute${c.minutes === 1 ? '' : 's'}`;
    case 'no_outside':
      return 'No message went to anyone outside the run';
    case 'handoff_returned':
      return `A hand-off to ${name(c.agent_id)} was returned`;
    case 'turns_at_most':
      return `It took at most ${c.turns} agent turn${c.turns === 1 ? '' : 's'}`;
  }
}

/** Evaluates one check against the run as the Square recorded it. */
export function evaluate(db: DB, run: RunFacts, members: ReadonlySet<string>, c: Check): boolean {
  const answered = run.end_reason === 'answered';
  switch (c.kind) {
    case 'answered':
      return answered;
    case 'answered_within': {
      if (!answered || !run.request_id) return false;
      const r = db.prepare('SELECT r.delivered_at, m.created_ms FROM requests r JOIN messages m ON m.id = r.answer_message_id WHERE r.id = ?').get(run.request_id) as { delivered_at: string | null; created_ms: number } | undefined;
      if (!r) return false;
      const from = r.delivered_at ? Date.parse(r.delivered_at) : (run.started_ms ?? r.created_ms);
      return r.created_ms - from <= c.minutes * 60_000;
    }
    case 'no_outside': {
      if (!run.thread_id) return true;
      const copies = db.prepare('SELECT d.recipient_id FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE m.thread_id = ?').all(run.thread_id) as { recipient_id: string }[];
      const effects = (db.prepare('SELECT COUNT(*) AS n FROM hall_run_effects WHERE thread_id = ?').get(run.thread_id) as { n: number }).n;
      return effects === 0 && copies.every((d) => members.has(d.recipient_id));
    }
    case 'handoff_returned':
      if (!run.thread_id) return false;
      return !!db.prepare("SELECT 1 FROM message_handoffs h JOIN messages m ON m.id = h.message_id WHERE m.thread_id = ? AND h.receiver_id = ? AND h.state = 'returned'").get(run.thread_id, c.agent_id);
    case 'turns_at_most':
      return run.turns <= c.turns;
  }
}

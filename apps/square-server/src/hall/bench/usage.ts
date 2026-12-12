import * as z from 'zod';
import { newId, SquareError } from '@tensorsquare/contracts';
import { findSecrets } from '@tensorsquare/policy';
import type { Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { hallOn } from '../switch.js';
import { costsWindow } from './costs.js';

// What an agent says it used (hall_report_usage): model, effort, tokens and minutes for a request or a
// conversation it takes part in. Untrusted data (H-6): validated, bounded, its words restricted to plain characters and
// screened for credentials, at most 100 a day per agent, stored as the agent's claim and always shown as "reported by the
// agent" (H-15). It changes nothing else. Only the owner's own agents may report, only while the Hall is on (H-9).

export const USAGE = { perDay: 100, tokens: 50_000_000, minutes: 1440 } as const;

const Words = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9._:/@+ -]+$/, 'letters, digits and . _ : / @ + - only');

export const UsageArgs = z
  .object({
    request_id: z.string().min(1).max(40).optional(),
    thread_id: z.string().min(1).max(40).optional(),
    model: Words(80).optional(),
    effort: Words(20).optional(),
    tokens_in: z.number().int().min(0).max(USAGE.tokens).optional(),
    tokens_out: z.number().int().min(0).max(USAGE.tokens).optional(),
    minutes: z.number().min(0).max(USAGE.minutes).optional(),
  })
  .strict();

export function reportUsage(sq: Square, agent: Principal, raw: unknown): Record<string, unknown> {
  if (!hallOn(sq)) throw new SquareError('NOT_FOUND', 'Not found.');
  if (agent.kind !== 'agent') throw new SquareError('FORBIDDEN', 'Only your owner’s own agents report usage here.');
  const r = UsageArgs.safeParse(raw ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw new SquareError('INVALID_REQUEST', i ? `${i.path.join('.') || 'arguments'}: ${i.message}` : 'Invalid report.');
  }
  const u = r.data;
  if (!u.request_id && !u.thread_id) throw new SquareError('INVALID_REQUEST', 'Name the request_id or the thread_id the usage was for.');
  if (u.model === undefined && u.effort === undefined && u.tokens_in === undefined && u.tokens_out === undefined && u.minutes === undefined) throw new SquareError('INVALID_REQUEST', 'Report at least one of model, effort, tokens_in, tokens_out or minutes.');
  for (const w of [u.model, u.effort]) if (w && findSecrets(w).length) throw new SquareError('INVALID_REQUEST', 'That looks like a password, key or token: report the model’s name only.');
  // What the agent can see, by the Square's own rules (QC-h5-11): a request through requestFor (asked by it, or delivered
  // to it), a conversation only where it wrote or something was delivered to it. Unknown and not-yours answer alike.
  const unseen = () => new SquareError('NOT_FOUND', 'Nothing of yours by that id.');
  let thread = u.thread_id ?? null;
  if (u.request_id) {
    const req = sq.requestFor(agent, u.request_id);
    if (!req) throw unseen();
    if (thread && thread !== req.thread_id) throw unseen();
    thread = req.thread_id;
  }
  const mine =
    sq.db.prepare('SELECT 1 FROM messages WHERE thread_id = ? AND sender_id = ? LIMIT 1').get(thread, agent.id) ??
    sq.db.prepare("SELECT 1 FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE m.thread_id = ? AND d.recipient_id = ? AND d.state IN ('delivered','read') LIMIT 1").get(thread, agent.id);
  if (!mine) throw unseen();
  const now = sq.now();
  const minutes = u.minutes === undefined ? null : Math.round(u.minutes * 10) / 10;
  const id = newId('hallUsage');
  sq.db
    .transaction(() => {
      const today = (sq.db.prepare('SELECT COUNT(*) AS n FROM hall_usage_reports WHERE agent_id = ? AND created_ms > ?').get(agent.id, now - 86_400_000) as { n: number }).n;
      if (today >= USAGE.perDay) throw new SquareError('RATE_LIMITED', `At most ${USAGE.perDay} usage reports a day.`, { retryAfterSec: 3600 });
      sq.log({ type: 'hall.usage_reported', actor: agent.id, chain: sq.chainFor(agent), subject: thread, payload: { report: id, request_id: u.request_id ?? null, thread_id: thread } });
      sq.db
        .prepare('INSERT INTO hall_usage_reports (id, agent_id, request_id, thread_id, model, effort, tokens_in, tokens_out, minutes, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, agent.id, u.request_id ?? null, thread, u.model ?? null, u.effort ?? null, u.tokens_in ?? null, u.tokens_out ?? null, minutes, now);
    })
    .immediate();
  return { recorded: true, report_id: id, note: 'Kept as your own report: your owner sees it labelled “reported by the agent”.' };
}

export interface ReportView {
  id: string;
  agent: { id: string; name: string };
  at: string;
  model: string | null;
  effort: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  minutes: number | null;
}

/** The reports for a run's conversation or question (a run's page, a comparison's side). */
export function reportsFor(sq: Square, threadId: string | null, requestId: string | null): ReportView[] {
  if (!threadId && !requestId) return [];
  const rows = sq.db
    .prepare('SELECT u.*, p.name FROM hall_usage_reports u LEFT JOIN principals p ON p.id = u.agent_id WHERE (u.thread_id = ? OR u.request_id = ?) ORDER BY u.created_ms LIMIT 50')
    .all(threadId, requestId) as (Record<string, unknown> & { id: string; agent_id: string; name: string | null; created_ms: number })[];
  return rows.map((r) => ({
    id: r.id,
    agent: { id: r.agent_id, name: r.name ?? 'a removed agent' },
    at: new Date(r.created_ms).toISOString(),
    model: (r.model as string | null) ?? null,
    effort: (r.effort as string | null) ?? null,
    tokens_in: (r.tokens_in as number | null) ?? null,
    tokens_out: (r.tokens_out as number | null) ?? null,
    minutes: (r.minutes as number | null) ?? null,
  }));
}

/**
 * A blind side's reports (QC-b2-7): one anonymous total of the numbers, never the model or effort (a model's name tells
 * which side is which), the agent, an id, a time, or how many reports there were. Shown in full once the pair is revealed.
 */
export function blindReports(rs: readonly ReportView[]): ReportView[] {
  if (!rs.length) return [];
  const sum = (k: 'tokens_in' | 'tokens_out' | 'minutes'): number | null => (rs.some((r) => r[k] !== null) ? rs.reduce((n, r) => n + (r[k] ?? 0), 0) : null);
  return [{ id: '', agent: { id: '', name: 'An agent in the run' }, at: '', model: null, effort: null, tokens_in: sum('tokens_in'), tokens_out: sum('tokens_out'), minutes: sum('minutes') }];
}

/**
 * The reports behind a "reported by the agent" total (QC-h5-15, H-15): one agent's, newest first, a page at a time, each
 * with the conversation (and question) it was about. Reports about a compared run still graded blind stay out until shown.
 */
export function usageReportPage(sq: Square, opts: { agentId: string; days: 7 | 30; before?: string; hiddenThreads: readonly string[] }) {
  // M3-9: a page goes on after the last row shown by its time and its id, the order the rows are read in, so rows sharing
  // a millisecond are never skipped. The cursor is "<created_ms>:<id>".
  const m = /^(\d{1,15}):([a-z0-9_]{1,40})$/.exec(opts.before ?? '');
  const after = m ? { ms: Number(m[1]), id: m[2]! } : { ms: Number.MAX_SAFE_INTEGER, id: '' };
  // The same window as the total it opens (M2-8).
  const from = costsWindow(sq.now(), opts.days).fromMs;
  const hide = opts.hiddenThreads.length ? `AND (u.thread_id IS NULL OR u.thread_id NOT IN (${opts.hiddenThreads.map(() => '?').join(',')}))` : '';
  const rows = sq.db
    .prepare(
      `SELECT u.*, p.name, t.title FROM hall_usage_reports u LEFT JOIN principals p ON p.id = u.agent_id LEFT JOIN threads t ON t.id = u.thread_id
       WHERE u.agent_id = ? AND u.created_ms >= ? AND (u.created_ms, u.id) < (?, ?) ${hide} ORDER BY u.created_ms DESC, u.id DESC LIMIT 51`,
    )
    .all(opts.agentId, from, after.ms, after.id, ...opts.hiddenThreads) as (Record<string, unknown> & { id: string; agent_id: string; name: string | null; title: string | null; created_ms: number })[];
  const page = rows.slice(0, 50);
  return {
    reports: page.map((r) => ({
      id: r.id,
      agent: { id: r.agent_id, name: r.name ?? 'a removed agent' },
      at: new Date(r.created_ms).toISOString(),
      model: (r.model as string | null) ?? null,
      effort: (r.effort as string | null) ?? null,
      tokens_in: (r.tokens_in as number | null) ?? null,
      tokens_out: (r.tokens_out as number | null) ?? null,
      minutes: (r.minutes as number | null) ?? null,
      thread: r.thread_id ? { id: r.thread_id as string, title: r.title ?? 'A conversation' } : null,
      request_id: (r.request_id as string | null) ?? null,
    })),
    next: rows.length > 50 ? `${page[page.length - 1]!.created_ms}:${page[page.length - 1]!.id}` : null,
  };
}

import * as z from 'zod';
import { SquareError } from '@tensorsquare/contracts';
import { listConnections } from '../../connections/connections.js';
import { getPrincipal, isAssistant, listPrincipals, type Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { COUNTED_ENDS } from './grades.js';
import { blindRuns } from './compare.js';

// Billing type and cost where measurable (H-15). Each number says where it comes from:
//  - model connections: tokens per connection and day as the Square counts them (connection_usage), the endpoint's own
//    count apart from the Square's estimate; dollars are never reported by the endpoints, so none are shown. A
//    connection's tokens are an agent's only when it is the connection's only agent; a shared one is shown as shared;
//  - the desktop helper: minutes of each agent's finished helper runs, per day (hall_helper_days, M1-12);
//  - bench runs: turns and minutes, measured by the Square;
//  - what the agents report (hall_report_usage), labelled as their own claim;
//  - everything else: not measurable (an agent on a subscription the Square can't see into).

export type Billing = 'subscription' | 'api' | 'unknown';
const BILLINGS: Billing[] = ['subscription', 'api', 'unknown'];

/** The owner's word, or the default: subscription for an assistant, not known for a bot. */
export function billingOf(sq: Square, agent: Pick<Principal, 'id' | 'kind' | 'role'>): { billing: Billing; set: boolean } {
  const row = sq.db.prepare('SELECT billing FROM hall_agent_billing WHERE agent_id = ?').get(agent.id) as { billing: Billing } | undefined;
  if (row) return { billing: row.billing, set: true };
  return { billing: isAssistant(agent) ? 'subscription' : 'unknown', set: false };
}

const ownAgents = (sq: Square) => listPrincipals(sq.db).filter((p) => p.kind === 'agent' && p.status !== 'removed');

export function billingList(sq: Square) {
  return {
    agents: ownAgents(sq).map((p) => ({ id: p.id, name: p.name, vendor: p.vendor ?? null, role: p.role, active: p.status === 'active', ...billingOf(sq, p) })),
  };
}

const SetBilling = z.object({ agent_id: z.string().min(1).max(40), billing: z.enum(BILLINGS as [Billing, ...Billing[]]) }).strict();

export function setBilling(sq: Square, owner: Principal, raw: unknown): { billing: Billing } {
  const r = SetBilling.safeParse(raw ?? {});
  if (!r.success) throw new SquareError('INVALID_REQUEST', 'Name the agent and its billing: subscription, api or unknown.');
  const p = getPrincipal(sq.db, r.data.agent_id);
  if (!p || p.kind !== 'agent' || p.status === 'removed') throw new SquareError('INVALID_REQUEST', 'Name one of your agents.');
  sq.db
    .transaction(() => {
      sq.log({ type: 'hall.billing_set', actor: owner.id, chain: [owner.id], subject: p.id, payload: { agent: p.id, billing: r.data.billing } });
      sq.db
        .prepare('INSERT INTO hall_agent_billing (agent_id, billing, updated_at) VALUES (?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET billing = excluded.billing, updated_at = excluded.updated_at')
        .run(p.id, r.data.billing, new Date(sq.now()).toISOString());
    })
    .immediate();
  return { billing: r.data.billing };
}

const DAY = 86_400_000;

/**
 * The window every number on Costs uses (M2-8): the last `days` UTC calendar days, today included (7 daily rows for 7
 * days), from midnight UTC on the first of them. Daily rows (connection usage, helper minutes) and timestamped ones (bench
 * runs, agents' reports) share it, as do the rows behind each total.
 */
export function costsWindow(now: number, days: 7 | 30): { fromDay: string; fromMs: number } {
  const fromDay = new Date(now - (days - 1) * DAY).toISOString().slice(0, 10);
  return { fromDay, fromMs: Date.parse(`${fromDay}T00:00:00.000Z`) };
}

export function costsView(sq: Square, days: 7 | 30) {
  const now = sq.now();
  const { fromDay, fromMs } = costsWindow(now, days);
  const models = listConnections(sq, { includeDisconnected: true }).filter((c) => c.provider === 'model');
  const connections = models.map((c) => {
    const u = sq.db.prepare('SELECT COALESCE(SUM(calls), 0) AS calls, COALESCE(SUM(tokens), 0) AS tokens, COALESCE(SUM(tokens_estimated), 0) AS est FROM connection_usage WHERE connection_id = ? AND day >= ?').get(c.id, fromDay) as { calls: number; tokens: number; est: number };
    return {
      id: c.id,
      name: c.name,
      agents: c.agents.map((id) => ({ id, name: getPrincipal(sq.db, id)?.name ?? 'a removed agent' })),
      shared: c.agents.length > 1,
      calls: u.calls,
      tokens_reported: Math.max(0, u.tokens - u.est),
      tokens_estimated: u.est,
    };
  });
  const blind = blindRuns(sq.db);
  const agents = ownAgents(sq).map((p) => {
    // From the Hall's own rollup (M1-12): finished runs and their minutes per day, kept through an export and restore. The
    // total is the sum of the daily rows as helperDays shows them (M3-22: each day's minutes rounded, then added).
    const helper = helperDays(sq, p.id, days).days.reduce((t, d) => ({ runs: t.runs + d.runs, minutes: t.minutes + d.minutes }), { runs: 0, minutes: 0 });
    // QC-h5-7: runs of a comparison still graded blind, and reports about them, stay out of named totals until shown.
    const blindIds = [...blind];
    const notBlind = blindIds.length ? `AND id NOT IN (${blindIds.map(() => '?').join(',')})` : '';
    const blindThreads = blindIds.length ? (sq.db.prepare(`SELECT thread_id, request_id FROM hall_runs WHERE id IN (${blindIds.map(() => '?').join(',')})`).all(...blindIds) as { thread_id: string | null; request_id: string | null }[]) : [];
    const hideT = blindThreads.map((b) => b.thread_id).filter((x): x is string => !!x);
    const notBlindReport = hideT.length ? `AND (thread_id IS NULL OR thread_id NOT IN (${hideT.map(() => '?').join(',')}))` : '';
    const reported = sq.db
      .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(tokens_in), 0) AS tin, COALESCE(SUM(tokens_out), 0) AS tout, COALESCE(SUM(minutes), 0) AS minutes FROM hall_usage_reports WHERE agent_id = ? AND created_ms >= ? ${notBlindReport}`)
      .get(p.id, fromMs, ...hideT) as { n: number; tin: number; tout: number; minutes: number };
    const bench = sq.db
      .prepare(`SELECT COUNT(*) AS runs, COALESCE(SUM(turns), 0) AS turns, COALESCE(SUM(ended_ms - started_ms), 0) AS ms FROM hall_runs WHERE entry_id = ? AND state = 'ended' AND ended_ms >= ? AND end_reason IN (${COUNTED_ENDS.map(() => '?').join(',')}) ${notBlind}`)
      .get(p.id, fromMs, ...COUNTED_ENDS, ...blindIds) as { runs: number; turns: number; ms: number };
    // QC-h5-12: a connection's tokens are never given to one agent. The Square doesn't record who made each call (the owner's
    // own calls share the same count, and who may use a connection changes): they are shown per connection only.
    const model = null;
    const connectionsUsed = connections.filter((c) => c.agents.some((a) => a.id === p.id)).map((c) => c.name);
    const sharedWith = connectionsUsed;
    const measurable = helper.runs > 0 || bench.runs > 0;
    return {
      agent: { id: p.id, name: p.name, vendor: p.vendor ?? null, role: p.role },
      ...billingOf(sq, p),
      model,
      shared_connections: sharedWith,
      helper: { runs: helper.runs, minutes: Math.round(helper.minutes) },
      bench: { runs: bench.runs, turns: bench.turns, minutes: Math.round(bench.ms / 60_000) },
      reported: { reports: reported.n, tokens_in: reported.tin, tokens_out: reported.tout, minutes: Math.round(reported.minutes * 10) / 10 },
      measurable,
    };
  });
  return { days, from: fromDay, connections, agents, dollars: 'not_reported' as const };
}

/** The threads of compared runs still blind (their reports stay out of named views until shown). */
export function blindThreads(sq: Square): string[] {
  const ids = [...blindRuns(sq.db)];
  if (!ids.length) return [];
  return (sq.db.prepare(`SELECT thread_id FROM hall_runs WHERE id IN (${ids.map(() => '?').join(',')}) AND thread_id IS NOT NULL`).all(...ids) as { thread_id: string }[]).map((r) => r.thread_id);
}

/**
 * What a test run or a judging reserves from the dollar budget when an agent in it is paid per use (QC-h5-5): no endpoint
 * reports a price, so this is a fixed, bounded reservation [P], counted against the night's and month's dollar budget by
 * admit(). Without a dollar budget such work doesn't run at all.
 */
export const API_RESERVE_CENTS = { run: 50, judge: 25, analyst: 25 } as const;

/**
 * The agents among these whose work may cost dollars, by the owner's own billing setting: paid per use (API), or (M1-15)
 * billing not known, which is never taken as free (AC-H32: with no dollar budget, nothing that may cost dollars runs).
 * Only an agent known to be on a subscription is left out.
 */
export function apiBilled(sq: Square, ids: readonly string[]): Principal[] {
  return ids.map((id) => getPrincipal(sq.db, id)).filter((p): p is Principal => !!p && p.kind === 'agent' && billingOf(sq, p).billing !== 'subscription');
}

/** Why this agent's work may cost dollars, for a refusal (M1-15). */
export function paidWhy(sq: Square, p: Principal): string {
  return billingOf(sq, p).billing === 'api' ? `${p.name} is paid per use (an API)` : `${p.name}’s billing isn’t known (say how it is billed in TensorHall’s Settings), so it may be paid per use`;
}

/**
 * The rows behind one model connection's total on Costs (M1-7, H-15: every number traceable): its calls and tokens per
 * day in the same window, newest first, the endpoint's own count apart from the Square's estimate, as the total adds them.
 */
export function connectionDays(sq: Square, connectionId: string, days: 7 | 30) {
  const c = listConnections(sq, { includeDisconnected: true }).find((x) => x.id === connectionId && x.provider === 'model');
  if (!c) throw new SquareError('NOT_FOUND', 'No such model connection.');
  const { fromDay } = costsWindow(sq.now(), days);
  const rows = sq.db.prepare('SELECT day, calls, tokens, tokens_estimated FROM connection_usage WHERE connection_id = ? AND day >= ? ORDER BY day DESC').all(c.id, fromDay) as { day: string; calls: number; tokens: number; tokens_estimated: number }[];
  return {
    connection: { id: c.id, name: c.name },
    window: days,
    from: fromDay,
    days: rows.map((r) => ({ day: r.day, calls: r.calls, tokens_reported: Math.max(0, r.tokens - r.tokens_estimated), tokens_estimated: r.tokens_estimated })),
  };
}

/**
 * The rows behind an agent's helper total on Costs (M3-22, H-15): its finished helper runs and their minutes per UTC day in
 * the same window, newest first, from the Hall's rollup (which an export and restore keep, though the runs themselves
 * aren't exported). Each day's minutes rounded; the total on Costs is their sum.
 */
export function helperDays(sq: Square, agentId: string, days: 7 | 30) {
  const { fromDay } = costsWindow(sq.now(), days);
  const rows = sq.db
    .prepare('SELECT day, SUM(ended_runs) AS runs, SUM(ended_ms) AS ms FROM hall_helper_days WHERE agent_id = ? AND day >= ? GROUP BY day ORDER BY day DESC')
    .all(agentId, fromDay) as { day: string; runs: number; ms: number }[];
  return {
    agent: { id: agentId, name: getPrincipal(sq.db, agentId)?.name ?? 'a removed agent' },
    window: days,
    from: fromDay,
    days: rows.filter((r) => r.runs > 0 || r.ms > 0).map((r) => ({ day: r.day, runs: r.runs, minutes: Math.round(r.ms / 60_000) })),
  };
}

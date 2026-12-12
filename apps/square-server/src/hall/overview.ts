import { ownerPrincipalId } from '../auth/owner.js';
import type { Square } from '../square.js';
import { budgetMeter, type BudgetMeter } from './budget.js';
import { DAY_MS, HOP_KEEP_DAYS, ingestBehind, utcDay } from './ingest.js';
import { hallChoice } from './switch.js';
import { hallGlance, type HallGlance } from './see/map.js';

// What the Hall's H0 screens show: numbers read from the day rollups (hall_edge_days), never from
// raw messages, each with whether it is approximate (rows rebuilt from before the Hall began). The words are the web
// app's.

export interface HallOverview {
  /** Everything recorded so far. */
  recorded: { hops: number; approx: number; agents: number; pairs: number; days: number; first_day: string | null; last_day: string | null; stops: number };
  /** The last seven days (UTC days, today included). */
  week: { from: string; hops: number; approx: number; pairs: number; with_you: number; held: number; answered: number; stops: number };
  /** What the Hall needs before its map means anything: two agents and some traffic between them. */
  needs: { agents: number; agent_traffic: boolean };
  /** Messages held for the owner now (a4-16). */
  held_now: number;
  /** The ingest still has rows to read (a large Square's first passes): the numbers are still growing. */
  building: boolean;
  budget: BudgetMeter;
  /** H1: the week in sentences (hall/see/map.ts hallGlance). */
  see: HallGlance;
}

export function hallOverview(sq: Square): HallOverview {
  const db = sq.db;
  const now = sq.now();
  const owner = ownerPrincipalId(db) ?? '';
  const from = utcDay(now - 6 * DAY_MS);
  const totals = db.prepare('SELECT COALESCE(SUM(hops), 0) AS hops, COALESCE(SUM(approx), 0) AS approx, COUNT(DISTINCT day) AS days, MIN(day) AS first, MAX(day) AS last FROM hall_edge_days').get() as {
    hops: number;
    approx: number;
    days: number;
    first: string | null;
    last: string | null;
  };
  const agents = (db.prepare('SELECT COUNT(*) AS n FROM (SELECT from_id AS id FROM hall_edge_days UNION SELECT to_id FROM hall_edge_days) WHERE id != ?').get(owner) as { n: number }).n;
  // Pairs of agents (the owner left out), whichever way their messages went.
  const pairsSince = (day: string) =>
    (
      db
        .prepare('SELECT COUNT(*) AS n FROM (SELECT DISTINCT MIN(from_id, to_id) AS a, MAX(from_id, to_id) AS b FROM hall_edge_days WHERE day >= ? AND from_id != ? AND to_id != ? AND from_id != to_id)')
        .get(day, owner, owner) as { n: number }
    ).n;
  const week = db
    .prepare(
      'SELECT COALESCE(SUM(hops), 0) AS hops, COALESCE(SUM(approx), 0) AS approx, COALESCE(SUM(held), 0) AS held, COALESCE(SUM(answered + returned), 0) AS answered, COALESCE(SUM(CASE WHEN from_id = ? OR to_id = ? THEN hops ELSE 0 END), 0) AS with_you FROM hall_edge_days WHERE day >= ?',
    )
    .get(owner, owner, from) as { hops: number; approx: number; held: number; answered: number; with_you: number };
  const stops = (since: number) => (db.prepare('SELECT COUNT(*) AS n FROM hall_stops WHERE at_ms >= ?').get(since) as { n: number }).n;
  const activeAgents = (db.prepare("SELECT COUNT(*) AS n FROM principals WHERE kind = 'agent' AND status = 'active'").get() as { n: number }).n;
  // Between two of the owner's own agents (a4-14): not the owner, a guest or a Road's agent.
  const agentTraffic = !!db
    .prepare("SELECT 1 FROM hall_edge_days e JOIN principals a ON a.id = e.from_id AND a.kind = 'agent' JOIN principals b ON b.id = e.to_id AND b.kind = 'agent' WHERE e.from_id != e.to_id LIMIT 1")
    .get();
  // Messages held for the owner now, decided or not this week (a4-16: the week's sentence counts decided waits only).
  // Counted once per message, as Today counts them (a4-rc-11: a message held for two recipients is one).
  const heldNow = (db.prepare("SELECT COUNT(DISTINCT message_id) AS n FROM deliveries WHERE state = 'held'").get() as { n: number }).n;
  return {
    recorded: { hops: totals.hops, approx: totals.approx, agents, pairs: pairsSince('0000-00-00'), days: totals.days, first_day: totals.first, last_day: totals.last, stops: stops(0) },
    week: { from, hops: week.hops, approx: week.approx, pairs: pairsSince(from), with_you: week.with_you, held: week.held, answered: week.answered, stops: stops(Date.parse(`${from}T00:00:00.000Z`)) },
    needs: { agents: activeAgents, agent_traffic: agentTraffic },
    held_now: heldNow,
    building: ingestBehind(db),
    budget: budgetMeter(db, now),
    see: hallGlance(sq),
  };
}

/** Why a send was stopped, as hall_stops records it. */
export const STOP_REASONS = ['hop_limit', 'loop', 'rate'] as const;

export interface HallStop {
  id: number;
  at: string;
  sender_id: string;
  sender: string | null;
  reason: (typeof STOP_REASONS)[number];
  thread_id: string | null;
  thread_title: string | null;
}

/**
 * The sends the Square's own limits stopped, newest first, from a day on (UTC, as the counts are), a page at a time
 * (QC-h0-11: every count the Hall shows opens the rows behind it, H-15). The rows are the Hall's own (the sends rolled
 * back, so no message exists); a conversation is named only where it exists.
 */
export function hallStops(sq: Square, q: { since?: string; before?: number; limit?: number }): { stops: HallStop[]; total: number; next: number | null } {
  const from = q.since ? Date.parse(`${q.since}T00:00:00.000Z`) : 0;
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 100);
  const before = q.before ?? Number.MAX_SAFE_INTEGER;
  const rows = sq.db
    .prepare(
      `SELECT s.id, s.at_ms, s.sender_id, p.name AS sender, s.reason, t.id AS thread_id, t.title AS thread_title
       FROM hall_stops s LEFT JOIN principals p ON p.id = s.sender_id LEFT JOIN threads t ON t.id = s.thread_id
       WHERE s.at_ms >= ? AND s.id < ? ORDER BY s.id DESC LIMIT ?`,
    )
    .all(from, before, limit + 1) as { id: number; at_ms: number; sender_id: string; sender: string | null; reason: HallStop['reason']; thread_id: string | null; thread_title: string | null }[];
  const total = (sq.db.prepare('SELECT COUNT(*) AS n FROM hall_stops WHERE at_ms >= ?').get(from) as { n: number }).n;
  const page = rows.slice(0, limit);
  return {
    stops: page.map((r) => ({ id: r.id, at: new Date(r.at_ms).toISOString(), sender_id: r.sender_id, sender: r.sender, reason: r.reason, thread_id: r.thread_id, thread_title: r.thread_title })),
    total,
    next: rows.length > limit ? page[page.length - 1]!.id : null,
  };
}

export interface HallSettingsView {
  on: boolean;
  choice: 'on' | 'off';
  /** What the Hall records, and for how long. */
  records: { hop_days: number; rollups: 'life'; history_days: number; text: false; while_off: true };
  budget: BudgetMeter;
}

export function hallSettings(sq: Square): HallSettingsView {
  return {
    on: true,
    choice: hallChoice(sq.db),
    records: { hop_days: HOP_KEEP_DAYS, rollups: 'life', history_days: sq.config.retentionDays, text: false, while_off: true },
    budget: budgetMeter(sq.db, sq.now()),
  };
}

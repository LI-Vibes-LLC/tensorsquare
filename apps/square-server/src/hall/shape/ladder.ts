import { SquareError, newId } from '@tensorsquare/contracts';
import { getPrincipal, type Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { notify } from '../../work/work.js';
import { RUNG_LIMITS } from './plan.js';
import { actFindingsAbout } from './seams.js';

// The trust ladder for fan-out : a fan-out node starts at rung 1 (one question open at a time), rung 2
// allows 3, rung 3 allows 10 (open questions across messages; the Square's own 8 recipients per message stays). The Hall
// offers the next rung after 5 verified runs in a row at the current rung with no "act" findings; only the owner raises
// it, with a fresh confirmation (H-2, H-3). After 2 failures in the last 5 runs at a rung it steps down one and the
// owner is told [P, Q6]. A run is one of the node's conversations where it asked others: the owner marks it good
// (verified) or not; the bench (H4) records its own.

export interface LadderRow {
  agent_id: string;
  plan_id: string;
  rung: number;
  since_ms: number;
  stepped_ms: number | null;
  noted_ms: number | null;
}

export const ladderRow = (sq: Pick<Square, 'db'>, agentId: string): LadderRow | null => (typeof agentId === 'string' && agentId.length <= 40 ? ((sq.db.prepare('SELECT * FROM hall_ladders WHERE agent_id = ?').get(agentId) as LadderRow | undefined) ?? null) : null);

/** "Act" findings about this agent: H2's open findings that name it (integration 1). */
export function actFindingsFor(sq: Pick<Square, 'db'>, agentId: string): number {
  return actFindingsAbout(sq.db, agentId);
}

export interface LadderView {
  agent: { id: string; name: string };
  plan_id: string;
  rung: number;
  open_limit: number;
  runs: { ref: string; verified: boolean; source: string; at: number }[];
  in_a_row: number;
  offer: { to: number; open_limit: number } | null;
  /** Why no offer yet, in words. */
  waiting_for: string | null;
  stepped_down_at: number | null;
}

/** The runs at the node's current rung (since it got there), newest first. */
function runsAtRung(sq: Pick<Square, 'db'>, l: LadderRow): { ref: string; verified: number; source: string; at_ms: number }[] {
  return sq.db.prepare('SELECT ref, verified, source, at_ms FROM hall_ladder_runs WHERE agent_id = ? AND rung = ? AND at_ms >= ? ORDER BY at_ms DESC, rowid DESC LIMIT 20').all(l.agent_id, l.rung, l.since_ms) as { ref: string; verified: number; source: string; at_ms: number }[];
}

/**
 * QC-ab4-18: the verified runs in a row at the current rung, counted whole (not from a bounded page): those after the
 * newest unverified one at the rung, in the ladder's own order (time, then the order recorded).
 */
function streakAtRung(sq: Pick<Square, 'db'>, l: LadderRow): number {
  const brk = sq.db.prepare('SELECT at_ms, rowid AS rid FROM hall_ladder_runs WHERE agent_id = ? AND rung = ? AND at_ms >= ? AND verified = 0 ORDER BY at_ms DESC, rowid DESC LIMIT 1').get(l.agent_id, l.rung, l.since_ms) as { at_ms: number; rid: number } | undefined;
  const from = brk ?? { at_ms: l.since_ms - 1, rid: Number.MAX_SAFE_INTEGER };
  return (
    sq.db
      .prepare('SELECT COUNT(*) AS n FROM hall_ladder_runs WHERE agent_id = ? AND rung = ? AND at_ms >= ? AND verified = 1 AND (at_ms > ? OR (at_ms = ? AND rowid > ?))')
      .get(l.agent_id, l.rung, Math.max(l.since_ms, from.at_ms), from.at_ms, from.at_ms, from.rid) as { n: number }
  ).n;
}

export const LADDER_RUN_PAGE = 20;

/** QC-ab4-18: the runs at the current rung, newest first, a page at a time (every run the streak counts can be read). */
export function ladderRunsPage(sq: Pick<Square, 'db'>, agentId: string, opts: { before?: { ms: number; rid: number }; limit?: number } = {}) {
  const l = ladderRow(sq, agentId);
  if (!l) throw new SquareError('NOT_FOUND', 'No ladder for that agent.');
  const limit = Math.max(1, Math.min(50, opts.limit ?? LADDER_RUN_PAGE));
  const rows = (
    opts.before
      ? sq.db
          .prepare('SELECT rowid AS rid, ref, verified, source, at_ms FROM hall_ladder_runs WHERE agent_id = ? AND rung = ? AND at_ms >= ? AND (at_ms < ? OR (at_ms = ? AND rowid < ?)) ORDER BY at_ms DESC, rowid DESC LIMIT ?')
          .all(l.agent_id, l.rung, l.since_ms, opts.before.ms, opts.before.ms, opts.before.rid, limit + 1)
      : sq.db.prepare('SELECT rowid AS rid, ref, verified, source, at_ms FROM hall_ladder_runs WHERE agent_id = ? AND rung = ? AND at_ms >= ? ORDER BY at_ms DESC, rowid DESC LIMIT ?').all(l.agent_id, l.rung, l.since_ms, limit + 1)
  ) as { rid: number; ref: string; verified: number; source: string; at_ms: number }[];
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return { rung: l.rung, runs: page.map((r) => ({ ref: r.ref, verified: !!r.verified, source: r.source, at: r.at_ms })), next: rows.length > limit && last ? `${last.at_ms}:${last.rid}` : null };
}

export function ladderView(sq: Pick<Square, 'db'>, agentId: string): LadderView | null {
  const l = ladderRow(sq, agentId);
  if (!l) return null;
  const runs = runsAtRung(sq, l);
  const inARow = streakAtRung(sq, l);
  const acts = actFindingsFor(sq, agentId);
  const ready = l.rung < 3 && inARow >= 5 && acts === 0;
  return {
    agent: { id: agentId, name: getPrincipal(sq.db, agentId)?.name ?? 'a removed agent' },
    plan_id: l.plan_id,
    rung: l.rung,
    open_limit: RUNG_LIMITS[l.rung - 1]!,
    runs: runs.slice(0, 10).map((r) => ({ ref: r.ref, verified: !!r.verified, source: r.source, at: r.at_ms })),
    in_a_row: inARow,
    offer: ready ? { to: l.rung + 1, open_limit: RUNG_LIMITS[l.rung]! } : null,
    waiting_for:
      l.rung >= 3
        ? null
        : acts > 0
          ? `${acts} finding${acts === 1 ? '' : 's'} that need${acts === 1 ? 's' : ''} you first`
          : `${5 - Math.min(5, inARow)} more verified run${5 - Math.min(5, inARow) === 1 ? '' : 's'} in a row`,
    stepped_down_at: l.stepped_ms,
  };
}

/**
 * Records a run (in the caller's transaction or its own) and steps the rung down after 2 failures in the last 5 at it.
 * A step down is the safe direction (H-2): it is automatic, and the owner is told on Today.
 */
export function recordLadderRun(sq: Square, agentId: string, ref: string, verified: boolean, source: 'owner' | 'loop' | 'bench', now = sq.now()): { stepped_down: boolean } {
  const l = ladderRow(sq, agentId);
  if (!l) return { stepped_down: false };
  // A conversation marked again (M2-17): within the period at this rung, a correction (its place in the order kept); marked
  // first in an earlier period (a lower or higher rung, or before a step), it is new work at this rung and counts here, at
  // its new time. (Every mark is in history as hall.ladder_run_marked; the row is what the ladder counts.)
  sq.db
    .prepare(
      `INSERT INTO hall_ladder_runs (id, agent_id, rung, ref, verified, source, at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, ref) DO UPDATE SET verified = excluded.verified, source = excluded.source,
         at_ms = CASE WHEN hall_ladder_runs.rung = excluded.rung AND hall_ladder_runs.at_ms >= ? THEN hall_ladder_runs.at_ms ELSE excluded.at_ms END,
         rung = excluded.rung`,
    )
    .run(newId('hallLadderRun'), agentId, l.rung, ref, verified ? 1 : 0, source, now, l.since_ms);
  const last5 = runsAtRung(sq, l).slice(0, 5);
  if (l.rung > 1 && last5.filter((r) => !r.verified).length >= 2) {
    // Restrictive: stepped down first, logged after, even if history can't be written then (QC-h3-5).
    sq.db.prepare('UPDATE hall_ladders SET rung = rung - 1, since_ms = ?, stepped_ms = ?, noted_ms = NULL WHERE agent_id = ?').run(now, now, agentId);
    sq.logAfterRestrictive({ type: 'hall.rung_stepped_down', actor: 'system', chain: ['system'], subject: agentId, payload: { from: l.rung, to: l.rung - 1 } });
    notify(sq, agentId, 'hall.contract_changed', l.plan_id, `Your trust ladder stepped down to rung ${l.rung - 1}: at most ${RUNG_LIMITS[l.rung - 2]} question${l.rung - 1 === 1 ? '' : 's'} open at a time. Read it with hall_contract.`);
    return { stepped_down: true };
  }
  return { stepped_down: false };
}

/** The owner marks one of the node's conversations good (verified) or not. */
export function markLadderRun(sq: Square, owner: Principal, agentId: string, threadId: string, verified: boolean): { stepped_down: boolean } {
  if (!ladderRow(sq, agentId)) throw new SquareError('NOT_FOUND', 'No such trust ladder.');
  if (typeof threadId !== 'string' || threadId.length > 40 || !sq.db.prepare("SELECT 1 FROM messages WHERE thread_id = ? AND sender_id = ? AND kind = 'ask' LIMIT 1").get(threadId, agentId)) throw new SquareError('NOT_FOUND', 'That conversation isn’t one where it asked others.');
  return sq.db
    .transaction(() => {
      // M1-8: only work at the rung it is on counts towards the next: a conversation where it asked others since then.
      const l = ladderRow(sq, agentId);
      if (!l) throw new SquareError('NOT_FOUND', 'No such trust ladder.');
      if (!sq.db.prepare("SELECT 1 FROM messages WHERE thread_id = ? AND sender_id = ? AND kind = 'ask' AND created_ms >= ? LIMIT 1").get(threadId, agentId, l.since_ms)) {
        throw new SquareError('CONFLICT', `That conversation is from before it reached rung ${l.rung}: only work since then counts towards the next.`);
      }
      sq.log({ type: 'hall.ladder_run_marked', actor: owner.id, chain: [owner.id], subject: agentId, payload: { thread: threadId, verified } });
      return recordLadderRun(sq, agentId, threadId, verified, 'owner');
    })
    .immediate();
}

/** The owner accepts the offer: one rung up, only when offered, with a fresh confirmation (never automatic). */
export function raiseRung(sq: Square, owner: Principal, agentId: string, opts: { confirm: () => void }): { rung: number } {
  const v = ladderView(sq, agentId);
  if (!v) throw new SquareError('NOT_FOUND', 'No such trust ladder.');
  if (!v.offer) throw new SquareError('CONFLICT', v.rung >= 3 ? 'It is on the top rung already.' : `Not offered yet: it needs ${v.waiting_for}.`);
  opts.confirm();
  sq.assertMayExpand();
  const now = sq.now();
  return sq.db
    .transaction(() => {
      const l = ladderRow(sq, agentId);
      if (!l || l.rung !== v.rung) throw new SquareError('CONFLICT', 'The ladder changed meanwhile. Look again.');
      // M3-23: still offered now, under the lock: the same rung, its period's runs and no finding that needs the owner
      // first (one may have come in since the offer was read and confirmed).
      const now2 = ladderView(sq, agentId);
      if (!now2?.offer || now2.rung !== v.rung) throw new SquareError('CONFLICT', `Not offered any more: it needs ${now2?.waiting_for ?? 'more verified runs'}. Look again.`);
      sq.log({ type: 'hall.rung_raised', actor: owner.id, chain: [owner.id], subject: agentId, payload: { from: l.rung, to: l.rung + 1 } });
      sq.db.prepare('UPDATE hall_ladders SET rung = rung + 1, since_ms = ? WHERE agent_id = ?').run(now, agentId);
      notify(sq, agentId, 'hall.contract_changed', l.plan_id, `The owner raised your trust ladder to rung ${l.rung + 1}: at most ${RUNG_LIMITS[l.rung]} questions open at a time. Read it with hall_contract.`);
      return { rung: l.rung + 1 };
    })
    .immediate();
}

/** The owner lowers it (restrictive: at once, no confirmation). */
export function lowerRung(sq: Square, owner: Principal, agentId: string): { rung: number } {
  const l = ladderRow(sq, agentId);
  if (!l) throw new SquareError('NOT_FOUND', 'No such trust ladder.');
  if (l.rung <= 1) return { rung: 1 };
  const now = sq.now();
  sq.db.prepare('UPDATE hall_ladders SET rung = rung - 1, since_ms = ?, noted_ms = ? WHERE agent_id = ?').run(now, now, agentId);
  sq.logAfterRestrictive({ type: 'hall.rung_lowered', actor: owner.id, chain: [owner.id], subject: agentId, payload: { from: l.rung, to: l.rung - 1 } });
  notify(sq, agentId, 'hall.contract_changed', l.plan_id, `The owner lowered your trust ladder to rung ${l.rung - 1}. Read it with hall_contract.`);
  return { rung: l.rung - 1 };
}

/** The node's recent conversations where it asked others, to mark (newest first), each with its mark if it has one. */
export function ladderThreads(sq: Pick<Square, 'db'>, agentId: string): { thread_id: string; title: string; asked: number; last_at: number; verified: boolean | null }[] {
  const rows = sq.db
    .prepare(
      `SELECT m.thread_id, t.title, COUNT(*) AS asked, MAX(m.created_ms) AS last_at, (SELECT verified FROM hall_ladder_runs r WHERE r.agent_id = ? AND r.ref = m.thread_id) AS verified
       FROM messages m JOIN threads t ON t.id = m.thread_id WHERE m.sender_id = ? AND m.kind = 'ask' GROUP BY m.thread_id ORDER BY last_at DESC LIMIT 8`,
    )
    .all(agentId, agentId) as { thread_id: string; title: string; asked: number; last_at: number; verified: number | null }[];
  return rows.map((r) => ({ ...r, verified: r.verified === null ? null : !!r.verified }));
}

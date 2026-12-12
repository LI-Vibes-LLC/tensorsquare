import type { DB } from './db/db.js';
import { commitmentCounts, listCommitments } from './commitments.js';
import { listPrincipals } from './principals.js';
import { listWatches } from './watches.js';
import { latestBriefings } from './briefings.js';
import { upcomingEvents } from './google/calendar.js';

// The Today page: what changed since the owner last looked, and what is waiting for them. Each part
// is a short list with a count; the screens behind it (Library, Review, Agents) hold the rest. Other
// features add their parts (commitments due, watched questions, the morning briefing).

export interface TodayItem {
  id: string;
  title: string;
  kind: string;
  type: string;
  project: string | null;
  source: string;
  review_state: string;
  change: 'new' | 'updated';
  at: string;
}

const ITEM_SQL = `SELECT id, title, kind, type, project, source, review_state, created_at, updated_at FROM records`;

type Row = Omit<TodayItem, 'change' | 'at'> & { created_at: string; updated_at: string };

function item(r: Row, since: string): TodayItem {
  const created = r.created_at >= since;
  return { id: r.id, title: r.title, kind: r.kind, type: r.type, project: r.project, source: r.source, review_state: r.review_state, change: created ? 'new' : 'updated', at: created ? r.created_at : r.updated_at };
}

export function todayData(db: DB, since: string, limit = 12) {
  const active = "lifecycle_state = 'active'";
  const changed = `${active} AND (created_at >= ? OR updated_at >= ?)`;
  const count = (where: string, ...args: unknown[]) => (db.prepare(`SELECT COUNT(*) AS n FROM records WHERE ${where}`).get(...args) as { n: number }).n;
  const list = (where: string, order: string, n: number, ...args: unknown[]) => db.prepare(`${ITEM_SQL} WHERE ${where} ORDER BY ${order} LIMIT ?`).all(...args, n) as Row[];

  const newWhere = `${changed} AND kind = 'source'`;
  const resultsWhere = `${changed} AND kind = 'derived'`;
  const reviewWhere = `${active} AND origin_kind IN ('ai', 'agent') AND review_state IN ('unreviewed', 'suggested')`;
  const staleWhere = `${active} AND stale = 1`;

  const bots = listPrincipals(db)
    .filter((p) => p.kind === 'agent' && p.status === 'active')
    .map((p) => {
      const a = db
        .prepare(
          `SELECT COALESCE(SUM(action = 'memory.search'), 0) AS searches, COALESCE(SUM(action = 'memory.fetch'), 0) AS reads,
             COALESCE(SUM(action = 'memory.save' AND outcome = 'ok'), 0) AS saves, MAX(at) AS last_at
           FROM audit_log WHERE actor = ? AND at >= ? AND action LIKE 'memory.%'`,
        )
        .get(p.id, since) as { searches: number; reads: number; saves: number; last_at: string | null };
      return { id: p.id, name: p.name, ...a };
    });

  return {
    since,
    // Google Calendar events under way or in the next day and a half (none until a calendar is collected).
    events: upcomingEvents(db),
    new: {
      total: count(newWhere, since, since),
      by_source: db.prepare(`SELECT source, COUNT(*) AS n FROM records WHERE ${newWhere} GROUP BY source ORDER BY n DESC`).all(since, since) as { source: string; n: number }[],
      items: list(newWhere, 'updated_at DESC', limit, since, since).map((r) => item(r, since)),
    },
    results: { total: count(resultsWhere, since, since), items: list(resultsWhere, 'updated_at DESC', 6, since, since).map((r) => item(r, since)) },
    review: { total: count(reviewWhere), items: list(reviewWhere, 'created_at DESC', 5).map((r) => item(r, since)) },
    stale: { total: count(staleWhere), items: list(staleWhere, 'updated_at DESC', 5).map((r) => item(r, since)) },
    pinned: list(`${active} AND pinned = 1`, 'updated_at DESC', 8).map((r) => item(r, since)),
    // Open commitments due within a week (overdue first) and decisions made since.
    commitments: {
      counts: commitmentCounts(db),
      due: listCommitments(db, { kind: 'commitment', status: 'open', dueWithinDays: 7, limit: 8 }, 'owner'),
      decisions: listCommitments(db, { kind: 'decision', status: 'all', limit: 50 }, 'owner').filter((d) => d.created_at >= since).slice(0, 5),
    },
    briefings: latestBriefings(db),
    // Watched questions with what turned up since the owner last looked at them.
    watches: listWatches(db).map((w) => ({ ...w, hits: w.hits.slice(0, 3) })),
    bots,
  };
}

import type { DB } from './db/db.js';
import { nowIso } from './util.js';

// The duplicate finder (Review → Duplicates): pairs of active records that say the same thing, by
// meaning (the vector index's neighbours at DUP_LIMITS.sim or closer) or word for word (the same
// text). The owner merges one into the other (review.ts mergeInto: superseded, tags carried over,
// nothing deleted) or marks the pair as not duplicates, which is remembered.

export const DUP_LIMITS = { sim: 0.95, max: 100, previewChars: 300 };

export interface DupSide {
  id: string;
  revision_id: string | null;
  title: string;
  type: string;
  project: string | null;
  source: string;
  review_state: string;
  created_at: string;
  preview: string;
}

export interface DupPair {
  a: DupSide;
  b: DupSide;
  sim: number;
  same_text: boolean;
}

const PAIRS = `
  SELECT a, b, MAX(sim) AS sim, MAX(same) AS same FROM (
    SELECT CASE WHEN n.record_id < n.neighbor_id THEN n.record_id ELSE n.neighbor_id END AS a,
           CASE WHEN n.record_id < n.neighbor_id THEN n.neighbor_id ELSE n.record_id END AS b, n.sim AS sim, 0 AS same
    FROM record_neighbors n WHERE n.sim >= ?
    UNION ALL
    -- The same text: each record paired with the first of its group (not every pair: a group of n gives
    -- n - 1 pairs, so a thousand copies of one note can't blow up).
    SELECT g.first, y.id, 1.0, 1 FROM (
      SELECT body_sha256, kind, MIN(id) AS first FROM records
      WHERE lifecycle_state = 'active' AND length(body_md) >= 40 AND type NOT IN ('digest-part', 'commitments')
      GROUP BY body_sha256, kind HAVING COUNT(*) > 1
    ) g JOIN records y ON y.body_sha256 = g.body_sha256 AND y.kind = g.kind AND y.id > g.first
    WHERE y.lifecycle_state = 'active' AND y.type NOT IN ('digest-part', 'commitments')
  ) p
  JOIN records ra ON ra.id = p.a JOIN records rb ON rb.id = p.b
  WHERE ra.lifecycle_state = 'active' AND rb.lifecycle_state = 'active' AND ra.kind = rb.kind
    AND ra.type NOT IN ('digest-part', 'commitments') AND rb.type NOT IN ('digest-part', 'commitments')
    AND NOT EXISTS (SELECT 1 FROM duplicate_dismissals d WHERE d.a_id = p.a AND d.b_id = p.b)
  GROUP BY a, b`;

export function duplicateCount(db: DB): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM (${PAIRS})`).get(DUP_LIMITS.sim) as { n: number }).n;
}

export function duplicatePairs(db: DB): DupPair[] {
  const rows = db.prepare(`${PAIRS} ORDER BY same DESC, sim DESC LIMIT ?`).all(DUP_LIMITS.sim, DUP_LIMITS.max) as { a: string; b: string; sim: number; same: number }[];
  // With the version shown: a merge is refused if either record has new text since (review.ts mergeInto).
  const side = db.prepare('SELECT id, current_revision_id AS revision_id, title, type, project, source, review_state, created_at, substr(body_md, 1, ?) AS preview FROM records WHERE id = ?');
  return rows.map((r) => ({
    a: side.get(DUP_LIMITS.previewChars, r.a) as DupSide,
    b: side.get(DUP_LIMITS.previewChars, r.b) as DupSide,
    sim: Math.round(r.sim * 1000) / 1000,
    same_text: r.same === 1,
  }));
}

/** The owner says these two are not duplicates: the pair isn't suggested again. */
export function dismissDuplicate(db: DB, x: string, y: string): void {
  const [a, b] = x < y ? [x, y] : [y, x];
  db.prepare('INSERT OR IGNORE INTO duplicate_dismissals (a_id, b_id, created_at) VALUES (?, ?, ?)').run(a, b, nowIso());
}

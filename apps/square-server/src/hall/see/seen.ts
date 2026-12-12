import type { DB } from '../../db.js';

// The attention beacon ("Human review time"): the web app says when something that waits for the owner was on
// screen in a visible tab. Only the first time counts. Accepted only for items that are waiting now: a held copy of a
// message, a held effect (an action through a connection), an open change card. Anything else is ignored, so a beacon
// can't plant a time. It measures and changes nothing, so it writes no history event (H1). Attention is then
// the time from first seen to the decision, capped at ATTENTION_CAP_MS.

export const SEEN_KINDS = ['held_message', 'effect', 'change_card'] as const;
export type SeenKind = (typeof SEEN_KINDS)[number];
export const SEEN_MAX_ITEMS = 50;
export const ATTENTION_CAP_MS = 10 * 60_000;

const WAITING: Record<SeenKind, string> = {
  held_message: "SELECT 1 FROM deliveries WHERE message_id = ? AND state = 'held' LIMIT 1",
  effect: "SELECT 1 FROM effects WHERE id = ? AND status = 'held'",
  change_card: "SELECT 1 FROM change_cards WHERE id = ? AND status = 'open'",
};

/** Records the first time each item was seen; returns how many were new. */
export function recordSeen(db: DB, now: number, items: { kind: SeenKind; id: string }[]): number {
  return db
    .transaction(() => {
      let n = 0;
      const ins = db.prepare('INSERT OR IGNORE INTO hall_seen (kind, item_id, seen_ms) VALUES (?, ?, ?)');
      for (const it of items.slice(0, SEEN_MAX_ITEMS)) {
        if (!db.prepare(WAITING[it.kind]).get(it.id)) continue;
        n += ins.run(it.kind, it.id, now).changes;
      }
      return n;
    })
    .immediate();
}

/** One decision's attention: first seen (no earlier than it began waiting) to decided, capped; null if never seen. */
export function attentionMs(r: { wait_from_ms: number; seen_ms: number | null; decided_ms: number }): number | null {
  if (r.seen_ms === null || r.seen_ms > r.decided_ms) return null;
  return Math.min(ATTENTION_CAP_MS, Math.max(0, r.decided_ms - Math.max(r.seen_ms, r.wait_from_ms)));
}

/**
 * One row per owner decision (QC-h1-10): a held message to several recipients is one decision, released once, though
 * the Hall keeps a waiting row per recipient; human review time counts it once.
 */
export function byDecision<T extends { item?: string; message_id: string; decided_ms: number }>(rows: T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const k = `${r.item ?? ''}|${r.message_id}|${r.decided_ms}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

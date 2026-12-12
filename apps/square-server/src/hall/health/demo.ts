import type { Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import type { DemoAgents } from '../demo.js';
import { addAntiJob } from './antijobs.js';
import { runDetectors } from './findings.js';
import { runWeekly } from './weekly.js';
import { getPrincipal } from '../../principals.js';
import { actOnSuggestion, makeSuggestions, watchApplied } from '../improve/suggestions.js';
import { DAY } from './detectors.js';

// The demo Square's H2 state (dev/demo-hc.mjs only; never a real Square): two anti-jobs, one only advice (on the agent
// with a schedule, so the "at risk" finding shows) and one enforced as a deny rule. The findings and the weekly report
// come from the worker's own pass over the seeded traffic (hall/health/weekly.ts runHealth), as on a real Square.

export function seedHealthDemo(sq: Square, owner: Principal, a: DemoAgents): void {
  addAntiJob(sq, owner, { agent: a.digest, words: 'Never posts a digest on a weekend.' });
  addAntiJob(sq, owner, { agent: a.grok, words: 'Never shares anything outside this Square.', enforce: { kind: 'tag', tag: 'external' } });
}

/**
 * Demo only: once the seeded traffic is in the record, the findings checked again and this week's report made again
 * from it (the worker's first passes ran before the seeding, and a real Square makes one report a week).
 */
export function refreshHealthDemo(sq: Square): void {
  runDetectors(sq, { force: true });
  makeSuggestions(sq);
  sq.db.prepare('DELETE FROM hall_reports').run();
  sq.db.prepare("DELETE FROM bank_outbox WHERE kind = 'hall_report'").run();
  runWeekly(sq, { force: true });
}

/**
 * Demo only (H6): two narrowing suggestions applied (a pair held, a routine paused), so Applied has a card measured (its
 * Apply moved eight days back, then the watch run: QC round h6's spans show) and one still watching.
 */
export function applyDemoSuggestion(sq: Square): void {
  const owner = getPrincipal(sq.db, sq.ownerId());
  const picks = sq.db.prepare("SELECT id FROM hall_suggestions WHERE state = 'new' AND kind IN ('autonomy', 'schedule_pause', 'disable_agent') ORDER BY CASE kind WHEN 'autonomy' THEN 0 ELSE 1 END, created_ms LIMIT 2").all() as { id: string }[];
  if (!owner) return;
  picks.forEach((s, i) => {
    try {
      actOnSuggestion(sq, owner, s.id, 'apply', { confirm: () => undefined });
      if (i === 0) {
        const back = 8 * DAY;
        const r = sq.db.prepare('SELECT applied_ms, baseline FROM hall_suggestions WHERE id = ?').get(s.id) as { applied_ms: number; baseline: string };
        const b = JSON.parse(r.baseline) as { from_ms?: number; to_ms?: number };
        sq.db.prepare('UPDATE hall_suggestions SET applied_ms = ?, baseline = ? WHERE id = ?').run(r.applied_ms - back, JSON.stringify({ ...b, from_ms: (b.from_ms ?? r.applied_ms) - back, to_ms: (b.to_ms ?? r.applied_ms) - back }), s.id);
        watchApplied(sq);
      }
    } catch {
      // the demo goes on without it
    }
  });
}

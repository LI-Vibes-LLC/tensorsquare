import { newId, SquareError } from '@tensorsquare/contracts';
import { proposeFromResearch } from '../improve/suggestions.js';
import type { Square } from '../../square.js';

// The seam between H7 and H6's suggestion cards (lane A). Research ends in a draft: what it found, the evidence as
// numbers and ids, the exact change as before and after text, and its label ("tested" only when it won on the visible
// tasks and held on the held-out ones). Nothing here applies a draft; no agent can write one (only experiments
// do, on the owner's program). Integration 4: it also makes H6's suggestion card (improve/suggestions.ts proposeFromResearch).

export interface Draft {
  source: 'experiment' | 'analyst';
  kind: 'prompt_fix' | 'agent_for_tasks';
  subject: { kind: 'experiment'; id: string };
  title: string;
  evidence: Record<string, unknown>;
  before: string;
  after: string;
  label: 'tested' | 'untested idea';
}

export function proposeSuggestion(sq: Square, d: Draft): string {
  const id = newId('hallDraft');
  sq.db
    .prepare('INSERT INTO hall_suggestion_drafts (id, source, kind, subject_kind, subject_id, title, evidence, change_before, change_after, label, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, d.source, d.kind, d.subject.kind, d.subject.id, d.title.slice(0, 200), JSON.stringify(d.evidence), d.before, d.after, d.label, sq.now());
  // Integration 4: the result also becomes a suggestion card (H6), through its analyst gate (bounded, screened, labelled
  // "untested idea" unless tested). The draft stays the experiment's own record; a card the gate refuses is not made.
  try {
    proposeFromResearch(sq, { kind: d.kind, experiment: d.subject.id, title: d.title, evidence: d.evidence, before: d.before, after: d.after, label: d.label });
  } catch (e) {
    if (!(e instanceof SquareError)) throw e;
  }
  return id;
}

export function draftsFor(sq: Square, subjectKind: string, subjectId: string) {
  return (sq.db.prepare('SELECT * FROM hall_suggestion_drafts WHERE subject_kind = ? AND subject_id = ? ORDER BY created_ms').all(subjectKind, subjectId) as Record<string, unknown>[]).map((r) => ({
    id: r.id as string,
    kind: r.kind as string,
    title: r.title as string,
    evidence: JSON.parse(r.evidence as string) as Record<string, unknown>,
    before: r.change_before as string,
    after: r.change_after as string,
    label: r.label as string,
    at: new Date(r.created_ms as number).toISOString(),
  }));
}

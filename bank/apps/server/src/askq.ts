import { audit } from './audit.js';
import type { DB } from './db/db.js';
import { loadPlaybook } from './playbooks.js';
import { refuseCredentials } from './records.js';
import { createWorkItem } from './work.js';
import { nowIso } from './util.js';
import { ownerAppReadSql } from './memory.js';
import { HL_END, HL_START, searchRecords, type SearchHit } from './search/search.js';
import type { VectorIndex } from './vectors/index.js';

// The evidence for a question asked in Ask mode (admin/ask.ts) or by a repeatable job (jobs.ts): the records that best
// match it, as the owner's apps may read them (lineage included), so nothing is chosen that the work queue would
// refuse to deliver.

export const ASK_EVIDENCE = 8;

export async function askEvidence(db: DB, vectors: VectorIndex | undefined, question: string, project: string | null): Promise<{ evidence: SearchHit[]; mode: string }> {
  const semantic = await vectors?.nearest(question);
  const search = (anyTerm: boolean) =>
    searchRecords(db, {
      q: question,
      project: project || undefined,
      lifecycle: 'active',
      excludeReview: ['rejected'],
      extraWhere: ownerAppReadSql(),
      semantic,
      anyTerm,
      limit: ASK_EVIDENCE,
    });
  // Meaning-based hits may all be filtered out (another project, an excluded source): then fall back to matching any
  // word, with the same filters.
  let found = search(!semantic?.length);
  if (found.items.length === 0 && semantic?.length) found = search(true);
  const clean = (s: string) => s.replaceAll(HL_START, '').replaceAll(HL_END, '');
  return { evidence: found.items.map((h) => ({ ...h, snippet: clean(h.snippet), title_hl: null })), mode: found.query.mode };
}

/**
 * The prompt the owner can paste into ChatGPT to get the answer now. For a queued question it
 * completes that work item (its evidence, the answer playbook, submit_result), so the answer is
 * saved in TensorBank; with nothing queued it asks for an answer in chat only.
 */
export function chatgptPrompt(question: string, opts: { workId?: string | null; project?: string | null } = {}): string {
  if (opts.workId) {
    return [
      `Use TensorBank to answer the question I queued. Call tensorbank_next_work with task "answer" and work_id "${opts.workId}",`,
      'follow the playbook it returns using only that item\'s records, then save the answer with tensorbank_submit_result.',
      '',
      `Question (for reference): ${question}`,
    ].join('\n');
  }
  const scope = opts.project ? ` Use only records in the project "${opts.project}".` : '';
  return `Use TensorBank to answer this question. Search TensorBank, fetch the most relevant records, and answer only from them with [rec_...] citations; mark anything not confirmed by me as unconfirmed, and say what's missing.${scope}\n\nQuestion: ${question}`;
}

export type QueuedQuestion =
  | { queued: true; id: string; evidence: SearchHit[]; mode: string }
  | { queued: false; message: string; chatgpt_prompt: string };

/**
 * Queues a question for an answer (Ask mode; the guided first workflow, firstrun.ts): its evidence found now, the
 * answer written by a connected app as it next does TensorBank work. Nothing queued when no record matches.
 */
export async function queueQuestion(db: DB, vectors: VectorIndex | undefined, playbooksDir: string, q: { question: string; project: string | null }): Promise<QueuedQuestion> {
  refuseCredentials([q.question, q.project]); // the question is stored and sent to the app that answers it
  loadPlaybook(playbooksDir, 'answer'); // fail early if the playbook is missing
  // A deletion asked for while the evidence is found (the wait for its meaning): the question may quote what is being
  // deleted, and deletion clears only questions already stored (deletion.ts). Refused then, to be asked again (QC403-1).
  const startedAt = nowIso();
  const { evidence, mode } = await askEvidence(db, vectors, q.question, q.project);
  if (evidence.length === 0) {
    audit(db, { actor: 'owner', action: 'ask.create', outcome: 'rejected', detail: { reason: 'no_evidence' } });
    return { queued: false, chatgpt_prompt: chatgptPrompt(q.question, { project: q.project }), message: 'No records match this question yet, so there is nothing to answer from.' };
  }
  const id = db.transaction(() => {
    // Asked for, or purged, since this began (a purge clears the questions stored by then).
    const deleting = db.prepare('SELECT 1 FROM deletions WHERE requested_at >= ? OR completed_at >= ? LIMIT 1').get(startedAt, startedAt);
    if (deleting) return null;
    return createWorkItem(
      db,
      'answer',
      evidence.map((e) => e.id),
      evidence.every((e) => e.is_fixture === 1),
      { question: q.question, project: q.project },
    );
  })();
  if (!id) {
    audit(db, { actor: 'owner', action: 'ask.create', outcome: 'rejected', detail: { reason: 'deletion_meanwhile' } });
    return { queued: false, chatgpt_prompt: chatgptPrompt(q.question, { project: q.project }), message: 'A record was being deleted while this was asked: ask again.' };
  }
  audit(db, { actor: 'owner', action: 'ask.create', target: id, outcome: 'ok', detail: { evidence: evidence.length, mode } });
  return { queued: true, id, evidence, mode };
}

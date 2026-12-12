import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { RecordError } from '../records.js';
import { chatgptPrompt, queueQuestion } from '../askq.js';
import { currentWorkId } from '../work.js';

export { chatgptPrompt };

// Ask mode (design: "retrieve evidence before generation"). TensorBank finds the evidence at once;
// the answer is written by ChatGPT through the plugin (the owner's subscription, GPT-6.1 Sol per the
// answer playbook) when it next does TensorBank work, or right away if the owner pastes the prompt
// into ChatGPT. Answers are derived records that cite only the evidence and go stale with it.

const AskBody = z.object({
  question: z.string().trim().min(3).max(500),
  project: z.string().trim().max(80).optional(),
});

interface AskRow {
  id: string;
  status: 'pending' | 'done' | 'cancelled';
  input_record_ids: string;
  params: string | null;
  is_fixture: 0 | 1;
  result_record_id: string | null;
  rejected_submissions: number;
  created_at: string;
  completed_at: string | null;
}

export function askRoutes(r: Router, deps: AppDeps): void {
  const { db } = deps;

  const view = (w: AskRow) => {
    const params = w.params ? (JSON.parse(w.params) as { question?: string; project?: string | null }) : {};
    const evidenceIds = JSON.parse(w.input_record_ids) as string[];
    const evidence = evidenceIds.length
      ? (db
          .prepare(
            `SELECT id, title, type, kind, project, source, origin_kind, review_state, lifecycle_state FROM records WHERE id IN (SELECT value FROM json_each(?))
               AND lifecycle_state NOT IN ('deleted', 'deletion_pending')`,
          )
          .all(JSON.stringify(evidenceIds)) as { id: string }[])
      : [];
    const order = new Map(evidenceIds.map((id, i) => [id, i]));
    evidence.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    const answer = w.result_record_id
      ? (db
          .prepare(
            `SELECT r.id, r.title, r.body_md, r.review_state, r.stale, r.created_at, e.model_reported, e.playbook_version
             FROM records r LEFT JOIN enrichments e ON e.record_id = r.id WHERE r.id = ? AND r.lifecycle_state NOT IN ('deleted', 'deletion_pending')`,
          )
          .get(w.result_record_id) as Record<string, unknown> | undefined)
      : undefined;
    return {
      id: w.id,
      question: params.question ?? '',
      project: params.project ?? null,
      status: w.status,
      fixture: w.is_fixture === 1,
      rejected_submissions: w.rejected_submissions,
      created_at: w.created_at,
      completed_at: w.completed_at,
      evidence,
      answer: answer ?? null,
      chatgpt_prompt: chatgptPrompt(params.question ?? '', { workId: w.status === 'pending' ? w.id : null, project: params.project ?? null }),
    };
  };

  r.post('/ask', async (req, res) => {
    const b = AskBody.parse(req.body);
    const q = await queueQuestion(db, deps.vectors, deps.config.playbooksDir, { question: b.question, project: b.project || null });
    if (!q.queued) return res.json({ queued: false, evidence: [], chatgpt_prompt: q.chatgpt_prompt, message: q.message });
    res.status(201).json({ queued: true, ask: view(db.prepare("SELECT * FROM work_items WHERE id = ? AND task = 'answer'").get(q.id) as AskRow), evidence: q.evidence });
  });

  r.get('/ask', (_req, res) => {
    // A question replaced because its evidence changed (work.ts) is listed once, as the item that replaced it.
    const rows = db
      .prepare("SELECT * FROM work_items WHERE task = 'answer' AND json_extract(params, '$.replaced_by') IS NULL ORDER BY created_at DESC LIMIT 50")
      .all() as AskRow[];
    res.json({ asks: rows.map(view) });
  });

  r.get('/ask/:id', (req, res) => {
    const w = db.prepare("SELECT * FROM work_items WHERE id = ? AND task = 'answer'").get(currentWorkId(db, String(req.params.id))) as AskRow | undefined;
    if (!w) throw new RecordError('Question not found', 'not_found');
    res.json(view(w));
  });

  r.delete('/ask/:id', (req, res) => {
    const id = currentWorkId(db, String(req.params.id));
    const changes = db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'owner', updated_at = ? WHERE id = ? AND task = 'answer' AND status = 'pending'").run(new Date().toISOString(), id).changes;
    if (!changes) throw new RecordError('Only a pending question can be withdrawn', 'conflict');
    audit(db, { actor: 'owner', action: 'ask.cancel', target: id, outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true });
  });
}

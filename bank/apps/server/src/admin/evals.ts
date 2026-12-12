import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import {
  addCandidate,
  addCase,
  cancelRun,
  deleteCase,
  discardCandidate,
  EVAL_LIMITS,
  EvalError,
  evalOverview,
  evaluableTasks,
  getCandidate,
  promoteCandidate,
  revertPromoted,
  runView,
  setVerdict,
  startRun,
  updateCase,
} from '../evals.js';
import { RecordError } from '../records.js';

// Evaluations: the owner's side of per-playbook evaluation sets (evals.ts): cases made from finished work, candidate
// playbook versions, runs comparing them with the playbook in use, verdicts, promotion and reverting to the file.

const CaseBody = z.object({ work_id: z.string().max(64), name: z.string().max(EVAL_LIMITS.nameMax).optional(), expectation: z.string().max(EVAL_LIMITS.expectationMax).nullable().optional() });
const CasePatch = z.object({ name: z.string().max(EVAL_LIMITS.nameMax).optional(), expectation: z.string().max(EVAL_LIMITS.expectationMax).nullable().optional() });
const CandidateBody = z.object({ text: z.string().max(EVAL_LIMITS.playbookMax), note: z.string().max(EVAL_LIMITS.noteMax).nullable().optional() });
const RunBody = z.object({ candidate_id: z.string().max(64) });
const VerdictBody = z.object({ pick: z.enum(['current', 'candidate', 'same']).nullable(), note: z.string().max(EVAL_LIMITS.noteMax).nullable().optional() });

/** An evaluation error as the admin API reports it. */
function evals<T>(f: () => T): T {
  try {
    return f();
  } catch (err) {
    if (!(err instanceof EvalError)) throw err;
    throw new RecordError(err.message, err.code === 'not_found' ? 'not_found' : err.code === 'conflict' ? 'conflict' : 'invalid');
  }
}

export function evalRoutes(r: Router, deps: AppDeps): void {
  const { db } = deps;
  const dir = deps.config.playbooksDir;

  r.get('/evals', (_req, res) => {
    res.json({ tasks: evaluableTasks(dir) });
  });

  r.get('/evals/:task', (req, res) => {
    res.json(evals(() => evalOverview(db, dir, req.params.task)));
  });

  r.post('/evals/:task/cases', (req, res) => {
    const b = CaseBody.parse(req.body);
    const c = evals(() => addCase(db, dir, req.params.task, b));
    audit(db, { actor: 'owner', action: 'eval.case_add', target: c.id, outcome: 'ok', detail: { task: c.task } });
    res.status(201).json(c);
  });

  r.patch('/evals/cases/:id', (req, res) => {
    res.json(evals(() => updateCase(db, req.params.id, CasePatch.parse(req.body))));
  });

  r.delete('/evals/cases/:id', (req, res) => {
    evals(() => deleteCase(db, req.params.id));
    audit(db, { actor: 'owner', action: 'eval.case_delete', target: req.params.id, outcome: 'ok' });
    res.json({ ok: true });
  });

  r.post('/evals/:task/candidates', (req, res) => {
    const b = CandidateBody.parse(req.body);
    const c = evals(() => addCandidate(db, dir, req.params.task, b));
    audit(db, { actor: 'owner', action: 'eval.candidate_add', target: c.id, outcome: 'ok', detail: { task: c.task, version: c.version } });
    res.status(201).json(c);
  });

  r.delete('/evals/candidates/:id', (req, res) => {
    evals(() => discardCandidate(db, req.params.id));
    audit(db, { actor: 'owner', action: 'eval.candidate_discard', target: req.params.id, outcome: 'ok' });
    res.json({ ok: true });
  });

  r.post('/evals/candidates/:id/promote', (req, res) => {
    const c = evals(() => promoteCandidate(db, dir, req.params.id));
    audit(db, { actor: 'owner', action: 'eval.promote', target: c.id, outcome: 'ok', detail: { task: c.task, version: c.version } });
    res.json(c);
  });

  r.delete('/evals/:task/promoted', (req, res) => {
    evals(() => evalOverview(db, dir, req.params.task)); // a playbook that exists
    const reverted = revertPromoted(db, req.params.task);
    audit(db, { actor: 'owner', action: 'eval.revert', target: req.params.task, outcome: 'ok', detail: { reverted } });
    res.json({ ok: true, reverted });
  });

  r.post('/evals/runs', (req, res) => {
    const b = RunBody.parse(req.body);
    const run = evals(() => startRun(db, dir, b.candidate_id));
    audit(db, { actor: 'owner', action: 'eval.run', target: run.id, outcome: 'ok', detail: { task: run.task, candidate: getCandidate(db, b.candidate_id).version } });
    res.status(201).json(run);
  });

  r.get('/evals/runs/:id', (req, res) => {
    res.json(evals(() => runView(db, req.params.id)));
  });

  r.delete('/evals/runs/:id', (req, res) => {
    evals(() => cancelRun(db, req.params.id));
    audit(db, { actor: 'owner', action: 'eval.cancel', target: req.params.id, outcome: 'ok' });
    res.json({ ok: true });
  });

  r.put('/evals/runs/:id/verdicts/:caseId', (req, res) => {
    const b = VerdictBody.parse(req.body);
    evals(() => setVerdict(db, req.params.id, req.params.caseId, b.pick, b.note));
    res.json({ ok: true });
  });
}

import type { Request, Response, Router } from 'express';
import { httpStatusFor, isSquareError } from '@tensorsquare/contracts';
import type { OwnerReq } from '../../api.js';
import type { Square } from '../../square.js';
import { editFailure, failureList, gradeByOwner, markThread, removeFailure } from './grades.js';
import { cancelComparison, createComparison, gradePair, rerunComparison } from './compare.js';
import { comparisonList, comparisonPage } from './compare-views.js';
import { billingList, blindThreads, connectionDays, costsView, helperDays, setBilling } from './costs.js';
import { usageReportPage } from './usage.js';
import { setJudge } from './judge.js';
import { agentNotes, removeNote, setOwnerNote } from './notes.js';
import { cancelRun, queueRuns } from './runs.js';
import { archiveTask, createTask, draftFrom, taskView, updateTask } from './tasks.js';
import { benchView, runList, runPage, runSaves, taskPage, threadAgents } from './views.js';

// The bench's owner API (tasks and task sets, runs, grades, failures, agent notes), mounted on the Hall's
// router after its gate (hall/routes.ts: the Hall on, the owner's session and CSRF, an agent's key refused with 403).
// Every change is the owner's, through these routes only, and is in history (H-1, H-12). Lists are paged and bounded.

function h(fn: (req: OwnerReq, res: Response) => unknown | Promise<unknown>) {
  return (req: OwnerReq, res: Response) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .then((out) => {
        if (!res.headersSent && out !== undefined) res.json(out);
      })
      .catch((e: unknown) => {
        if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
        console.error(JSON.stringify({ level: 'error', msg: 'hall bench api', error: e instanceof Error ? e.name : 'unknown' }));
        res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong.' });
      });
  };
}

const id = (req: Request, k = 'id') => String(req.params[k] ?? '').slice(0, 40);
const num = (v: unknown) => (typeof v === 'string' && /^\d{1,16}$/.test(v) ? Number(v) : undefined);
// QC-ab4-20: a page cursor as the list gave it ("ms:id", or a time alone from before); checked again by pageCursor.
const cur = (v: unknown) => (typeof v === 'string' && v.length <= 60 ? v : undefined);

export function benchRoutes(r: Router, sq: Square): void {
  r.get('/api/v1/hall/bench', h(() => benchView(sq)));
  r.put('/api/v1/hall/bench/judge', h((req) => setJudge(sq, req.owner!, req.body)));

  r.post('/api/v1/hall/tasks', h((req) => ({ task: taskView(sq, createTask(sq, req.owner!, req.body)) })));
  r.post('/api/v1/hall/tasks/from', h((req) => ({ task: taskView(sq, draftFrom(sq, req.owner!, req.body)) })));
  r.get('/api/v1/hall/tasks/:id', h((req) => taskPage(sq, id(req))));
  r.put('/api/v1/hall/tasks/:id', h((req) => ({ task: taskView(sq, updateTask(sq, req.owner!, id(req), req.body)) })));
  r.post('/api/v1/hall/tasks/:id/archive', h((req) => archiveTask(sq, req.owner!, id(req))));

  r.post('/api/v1/hall/runs', h((req) => queueRuns(sq, req.owner!, req.body)));
  r.get('/api/v1/hall/runs', h((req) => runList(sq, { before: cur(req.query.before), limit: num(req.query.limit) })));
  r.get('/api/v1/hall/runs/:id', h((req) => runPage(sq, id(req))));
  r.get('/api/v1/hall/runs/:id/saves', h((req) => runSaves(sq, id(req), { before: num(req.query.before) })));
  r.post('/api/v1/hall/runs/:id/cancel', h((req) => cancelRun(sq, req.owner!, id(req))));
  r.post('/api/v1/hall/runs/:id/grade', h((req) => gradeByOwner(sq, req.owner!, id(req), req.body)));

  r.get('/api/v1/hall/failures', h((req) => failureList(sq, { before: cur(req.query.before), limit: num(req.query.limit) })));
  r.patch('/api/v1/hall/failures/:id', h((req) => editFailure(sq, req.owner!, id(req), req.body)));
  r.delete('/api/v1/hall/failures/:id', h((req) => removeFailure(sq, req.owner!, id(req))));
  r.get('/api/v1/hall/threads/:id/agents', h((req) => threadAgents(sq, id(req))));
  r.post('/api/v1/hall/threads/:id/mark', h((req) => markThread(sq, req.owner!, id(req), req.body)));

  r.get('/api/v1/hall/notes', h(() => ({ notes: agentNotes(sq) })));
  r.put('/api/v1/hall/notes', h((req) => setOwnerNote(sq, req.owner!, req.body)));
  r.post('/api/v1/hall/notes/remove', h((req) => removeNote(sq, req.owner!, req.body)));

  // H5: A/B comparisons, billing type per agent, cost where measurable.
  r.get('/api/v1/hall/comparisons', h((req) => comparisonList(sq, { before: cur(req.query.before) })));
  r.post('/api/v1/hall/comparisons', h((req) => ({ comparison: { id: createComparison(sq, req.owner!, req.body).id } })));
  r.get('/api/v1/hall/comparisons/:id', h((req) => comparisonPage(sq, id(req))));
  r.post('/api/v1/hall/comparisons/:id/cancel', h((req) => cancelComparison(sq, req.owner!, id(req))));
  r.post('/api/v1/hall/comparisons/:id/grade', h((req) => gradePair(sq, req.owner!, id(req), req.body)));
  r.post('/api/v1/hall/comparisons/:id/rerun', h((req) => ({ comparison: { id: rerunComparison(sq, req.owner!, id(req)).id } })));
  r.get('/api/v1/hall/billing', h(() => billingList(sq)));
  r.put('/api/v1/hall/billing', h((req) => setBilling(sq, req.owner!, req.body)));
  r.get('/api/v1/hall/costs', h((req) => costsView(sq, req.query.days === '30' ? 30 : 7)));
  // M1-7: the daily rows behind a model connection's total.
  r.get('/api/v1/hall/costs/connections/:id/days', h((req) => connectionDays(sq, String(req.params.id ?? '').slice(0, 40), req.query.days === '30' ? 30 : 7)));
  // M3-22: the daily rows behind an agent's helper total.
  r.get('/api/v1/hall/costs/agents/:id/helper-days', h((req) => helperDays(sq, String(req.params.id ?? '').slice(0, 40), req.query.days === '30' ? 30 : 7)));
  r.get('/api/v1/hall/costs/reports', h((req) => usageReportPage(sq, { agentId: String(req.query.agent ?? '').slice(0, 40), days: req.query.days === '30' ? 30 : 7, before: typeof req.query.before === 'string' ? req.query.before.slice(0, 60) : undefined, hiddenThreads: blindThreads(sq) })));
}

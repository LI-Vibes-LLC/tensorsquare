import type { Request, Response, Router } from 'express';
import { httpStatusFor, isSquareError } from '@tensorsquare/contracts';
import type { OwnerReq } from '../../api.js';
import { requireFresh } from '../../auth/sessions.js';
import { isAssistant, listPrincipals } from '../../principals.js';
import type { Square } from '../../square.js';
import { createExperiment, decideCandidates, experimentList, experimentPage, stopExperiment } from './experiments.js';
import { analystOf, cancelJob, jobsList, setAnalyst } from './jobs.js';
import { DOLLAR_CEILINGS, dollarBudgetOf, setDollarBudget } from './money.js';

// TensorHall H7's owner API (jobs, experiments, the analyst, the dollar budget), on the Hall's router after its
// gate (the Hall on, the owner's session and CSRF, an agent's key refused with 403). Choosing the analyst and setting or
// raising the dollar budget need a fresh confirmation.

function h(fn: (req: OwnerReq, res: Response) => unknown | Promise<unknown>) {
  return (req: OwnerReq, res: Response) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .then((out) => {
        if (!res.headersSent && out !== undefined) res.json(out);
      })
      .catch((e: unknown) => {
        if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
        console.error(JSON.stringify({ level: 'error', msg: 'hall research api', error: e instanceof Error ? e.name : 'unknown' }));
        res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong.' });
      });
  };
}
const id = (req: Request) => String(req.params.id ?? '').slice(0, 40);

export function researchRoutes(r: Router, sq: Square): void {
  r.get('/api/v1/hall/research', h(() => {
    const a = analystOf(sq);
    return {
      analyst: a ? { id: a.id, name: a.name, vendor: a.vendor ?? null } : null,
      assistants: listPrincipals(sq.db).filter((p) => isAssistant(p) && p.status === 'active').map((p) => ({ id: p.id, name: p.name, vendor: p.vendor ?? null })),
      jobs: jobsList(sq),
      experiments: experimentList(sq),
      dollars: { budget: dollarBudgetOf(sq), ceilings: DOLLAR_CEILINGS },
    };
  }));
  r.put('/api/v1/hall/analyst', h((req) => setAnalyst(sq, req.owner!, req.body, { confirm: () => requireFresh(req.session) })));
  r.post('/api/v1/hall/jobs/:id/cancel', h((req) => cancelJob(sq, req.owner!, id(req))));
  r.put('/api/v1/hall/budget/dollars', h((req) => setDollarBudget(sq, req.owner!, req.body, { confirm: () => requireFresh(req.session) })));
  r.post('/api/v1/hall/experiments', h((req) => ({ experiment: { id: createExperiment(sq, req.owner!, req.body).id } })));
  r.get('/api/v1/hall/experiments/:id', h((req) => ({ ...experimentPage(sq, id(req)), jobs: jobsList(sq, id(req)) })));
  r.post('/api/v1/hall/experiments/:id/candidates', h((req) => decideCandidates(sq, req.owner!, id(req), req.body)));
  r.post('/api/v1/hall/experiments/:id/stop', h((req) => stopExperiment(sq, req.owner!, id(req))));
}

import express, { type Response, type Router } from 'express';
import { httpStatusFor, isSquareError } from '@tensorsquare/contracts';
import { ownerGate, type OwnerReq } from '../api.js';
import { requireFresh } from '../auth/sessions.js';
import { refuseFeedAgents } from '../shell.js';
import type { Square } from '../square.js';
import { acknowledgeChanges, cardView, changesView, confirmCard, declineCard, helpLevel, openCards, setHelpLevel, undoChange } from './help.js';

// "Help with settings" (S4), the owner's side: an assistant's level, the cards assistants draft (confirmed or declined
// here, never in a chat), and the changes made with an assistant, each with Undo. Owner session only: an agent's key on
// these routes is refused outright (403), as on the feeds' settings.

function h(fn: (req: OwnerReq, res: Response) => unknown) {
  return (req: OwnerReq, res: Response) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .then((out) => {
        if (!res.headersSent && out !== undefined) res.json(out);
      })
      .catch((e: unknown) => {
        if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
        console.error(JSON.stringify({ level: 'error', msg: 'help api', error: e instanceof Error ? e.name : 'unknown' }));
        res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong.' });
      });
  };
}

export function helpRouter(sq: Square): Router {
  const r = express.Router();
  const { requireOwner, stillOwner } = ownerGate(sq);
  const gate = [refuseFeedAgents, requireOwner, express.json({ limit: '16kb', inflate: false }), stillOwner];
  r.use(['/api/v1/cards', '/api/v1/assistant-changes'], ...gate);
  const id = (req: OwnerReq) => String(req.params.id ?? '');
  const confirm = (req: OwnerReq) => () => requireFresh(req.session);
  // The gate on the routes themselves (QC1-1 of S4): whatever case or trailing slash Express matches, it is checked.
  r.get('/api/v1/agents/:id/help', ...gate, h((req) => ({ level: helpLevel(sq, id(req)) })));
  r.put('/api/v1/agents/:id/help', ...gate, h((req) => setHelpLevel(sq, req.owner!, id(req), req.body, { confirm: confirm(req) })));
  // Every open card (round-1 QC1-5 of hill climb 2): what waits for the owner, whole, not read off a page of history.
  r.get('/api/v1/cards', h(() => ({ cards: openCards(sq) })));
  r.get('/api/v1/cards/:id', h((req) => cardView(sq, id(req))));
  r.post('/api/v1/cards/:id/confirm', h((req) => confirmCard(sq, req.owner!, id(req), req.body, { confirm: confirm(req) })));
  r.post('/api/v1/cards/:id/decline', h((req) => declineCard(sq, req.owner!, id(req))));
  r.get('/api/v1/assistant-changes', h((req) => ({ changes: changesView(sq, typeof req.query.agent === 'string' ? req.query.agent : undefined, typeof req.query.before === 'string' ? req.query.before : undefined) })));
  r.post('/api/v1/assistant-changes/ack', h((req) => acknowledgeChanges(sq, req.body)));
  r.post('/api/v1/assistant-changes/:id/undo', h((req) => undoChange(sq, req.owner!, id(req), { confirm: confirm(req) })));
  return r;
}

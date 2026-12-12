import express, { type Response, type Router } from 'express';
import { httpStatusFor, isSquareError, SquareError } from '@tensorsquare/contracts';
import { WIRE_LIMIT } from '../a2a/server.js';
import { ownerGate, type OwnerReq } from '../api.js';
import type { Square } from '../square.js';
import { decodeContent, getVersion, MEDIA_TYPES, putVersion, artifactOf, versionBytes, type MediaType } from './artifacts.js';
import { decideProposal, listProposals } from './proposals.js';
import { acceptResult, changeWork, createWork, exportWork, listWork, setWorkState, workFor, workView } from './work.js';
import { act, closeSession, inspect, observe, sessionsOf, startSession, transferControl } from './workbench.js';

// /api/v1/work: the owner's side of the work layer (Work screen). Mounted before the rest of /api/v1, behind the same
// gate (session; CSRF and same origin for changes).

const ID = /^[a-z]{3}_[0-9a-z]{26}$/;

function id(req: OwnerReq, name: string): string {
  const v = req.params[name];
  if (typeof v !== 'string' || !ID.test(v)) throw new SquareError('NOT_FOUND', 'Not found.');
  return v;
}

function h(fn: (req: OwnerReq, res: Response) => unknown | Promise<unknown>) {
  return (req: OwnerReq, res: Response) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .then((out) => {
        if (!res.headersSent) res.json(out ?? { ok: true });
      })
      .catch((e: unknown) => {
        if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
        console.error(JSON.stringify({ level: 'error', msg: 'work api', error: e instanceof Error ? e.name : 'unknown' }));
        res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong.' });
      });
  };
}

export function workRouter(sq: Square): Router {
  const r = express.Router();
  const { requireOwner, stillOwner } = ownerGate(sq);
  r.use(['/api/v1/work', '/api/v1/proposals', '/api/v1/workbench'], (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  }, requireOwner, express.json({ limit: WIRE_LIMIT, inflate: false }), stillOwner);

  r.get('/api/v1/work', h((req) => listWork(sq, req.owner!, { ...(typeof req.query.state === 'string' ? { state: req.query.state } : {}), ...(typeof req.query.before === 'string' && req.query.before.length <= 80 ? { before: req.query.before } : {}) })));
  r.post('/api/v1/work', h((req) => ({ work: workView(sq, req.owner!, createWork(sq, req.owner!, req.body)) })));
  r.get(
    '/api/v1/work/:id',
    h((req) => {
      const w = workFor(sq, req.owner!, id(req, 'id'));
      return { work: workView(sq, req.owner!, w), sessions: sessionsOf(sq, w.id), proposals: listProposals(sq, req.owner!, { workId: w.id, state: 'pending' }) };
    }),
  );
  r.patch('/api/v1/work/:id', h((req) => ({ work: workView(sq, req.owner!, changeWork(sq, req.owner!, id(req, 'id'), req.body)) })));
  r.post('/api/v1/work/:id/accept', h((req) => ({ work: workView(sq, req.owner!, acceptResult(sq, req.owner!, id(req, 'id'), req.body)) })));
  r.post('/api/v1/work/:id/cancel', h((req) => ({ work: workView(sq, req.owner!, setWorkState(sq, req.owner!, id(req, 'id'), 'canceled', Number((req.body as { expected_rev?: unknown })?.expected_rev))) })));
  r.post('/api/v1/work/:id/reopen', h((req) => ({ work: workView(sq, req.owner!, setWorkState(sq, req.owner!, id(req, 'id'), 'reopen', Number((req.body as { expected_rev?: unknown })?.expected_rev))) })));
  r.get('/api/v1/work/:id/export', h((req, res) => {
    const out = exportWork(sq, req.owner!, id(req, 'id'));
    res.setHeader('Content-Disposition', `attachment; filename="work-${out.work.id}.json"`);
    return out;
  }));
  // The owner adds an artifact (or a version of one) from the Work screen.
  r.post(
    '/api/v1/work/:id/artifacts',
    h((req) => {
      const w = workFor(sq, req.owner!, id(req, 'id'));
      const b = (req.body ?? {}) as { name?: string; artifact_id?: string; parent_id?: string | null; media_type?: string; text?: string; base64?: string; note?: string };
      if (!MEDIA_TYPES.includes(b.media_type as MediaType)) throw new SquareError('INVALID_REQUEST', 'Unsupported kind of file.');
      const v = putVersion(sq, req.owner!, { workId: w.id, ...(b.name ? { name: b.name } : {}), ...(b.artifact_id ? { artifactId: b.artifact_id } : {}), parentId: b.parent_id ?? null, mediaType: b.media_type as MediaType, bytes: decodeContent(b, b.media_type!), note: b.note ?? null });
      return { version: v };
    }),
  );
  // A version's bytes (text inline, or base64) and what this host can check of it.
  r.get(
    '/api/v1/work/:id/versions/:vid',
    h((req) => {
      const w = workFor(sq, req.owner!, id(req, 'id'));
      const v = getVersion(sq, id(req, 'vid'));
      const a = v ? artifactOf(sq, v.artifact_id) : null;
      if (!v || !a || a.work_id !== w.id) throw new SquareError('NOT_FOUND', 'No such version.');
      const bytes = versionBytes(sq, v);
      const text = v.media_type.startsWith('text/') || v.media_type === 'application/json';
      return { version: v, ...(text ? { text: bytes.toString('utf8') } : { base64: bytes.toString('base64') }), inspection: inspect(sq, req.owner!, v) };
    }),
  );

  r.get('/api/v1/proposals', h((req) => {
    const q = req.query as Record<string, unknown>;
    const list = listProposals(sq, req.owner!, { ...(typeof q.state === 'string' ? { state: q.state } : {}), ...(q.kind === 'message' || q.kind === 'artifact' ? { kind: q.kind } : {}), ...(typeof q.before === 'string' && q.before.length <= 80 ? { before: q.before } : {}), limit: 50 });
    const last = list[list.length - 1];
    return { proposals: list, next_before: list.length === 50 && last ? `${last.created_at}|${last.id}` : null };
  }));
  r.post('/api/v1/proposals/:id/decide', h((req) => ({ proposal: decideProposal(sq, req.owner!, id(req, 'id'), req.body) })));

  r.post('/api/v1/work/:id/workbench', h((req) => ({ session: startSession(sq, req.owner!, id(req, 'id'), req.body) })));
  r.get('/api/v1/workbench/:id', h((req) => observe(sq, req.owner!, id(req, 'id'), Number(req.query.after ?? 0) || 0)));
  r.post('/api/v1/workbench/:id/act', h((req) => act(sq, req.owner!, id(req, 'id'), req.body)));
  r.post('/api/v1/workbench/:id/takeover', h((req) => ({ session: transferControl(sq, req.owner!, id(req, 'id'), req.owner!.id) })));
  r.post('/api/v1/workbench/:id/handover', h((req) => ({ session: transferControl(sq, req.owner!, id(req, 'id'), String((req.body as { to?: unknown })?.to ?? '')) })));
  r.post('/api/v1/workbench/:id/close', h((req) => ({ session: closeSession(sq, req.owner!, id(req, 'id')) })));
  return r;
}

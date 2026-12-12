import path from 'node:path';
import Database from 'better-sqlite3';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { httpStatusFor, isSquareError, SquareError } from '@tensorsquare/contracts';
import { ownerGate, type OwnerReq } from '../api.js';
import { requireFresh } from '../auth/sessions.js';
import type { Square } from '../square.js';
import {
  admissionRefusal,
  checkSenderId,
  createIntake,
  deleteSubmission,
  EXPORT_FORMAT,
  exportPage,
  heldAction,
  intakeForKey,
  knownReceipt,
  listIntakes,
  listSubmissions,
  NoRoom,
  noteExport,
  readFields,
  receiveSubmission,
  removeIntake,
  replaceKey,
  revokeKey,
  updateIntake,
} from './intake.js';

// The site intake's routes (B3): the one public endpoint websites post to, and the owner's API.

/** As the signed-out shell answers any /api/v1 caller (shell.ts signedOutApis): an unknown intake key tells nothing more. */
const SIGNED_OUT = { error: 'UNAUTHENTICATED', message: 'Sign in again.' };
/** Uploads read at once across all intakes (as the MCP and Road paths bound theirs). */
const UPLOADS_AT_ONCE = 4;
/** An export streams for at most this long; past it, it ends without its completeness mark. */
const EXPORT_DEADLINE_MS = 5 * 60_000;

/** Answers a refusal (no room: 503; a Square error: its status); false for anything else. */
function refusal(res: Response, e: unknown): boolean {
  if (e instanceof NoRoom) res.status(503).json({ error: 'NO_ROOM', message: e.message });
  else if (isSquareError(e)) res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
  else return false;
  return true;
}

function h<R extends Request>(fn: (req: R, res: Response) => unknown, status = 200) {
  return (req: R, res: Response) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .then((out) => {
        if (!res.headersSent && out !== undefined) res.status(status).json(out);
      })
      .catch((e: unknown) => {
        if (res.headersSent) return void res.end();
        if (refusal(res, e)) return;
        console.error(JSON.stringify({ level: 'error', msg: 'intake api', error: e instanceof Error ? e.name : 'unknown' }));
        res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong.' });
      });
  };
}

/**
 * The public endpoint: `POST /api/v1/intake/submissions`, key in the Authorization header only. Any other method, and
 * any request without a working key, gets the signed-out shell's own answer (r2-18, design-24): an anonymous caller
 * can't tell a Square with intakes from one without, or from a host with no Square. Once a key is known good, its
 * answers are its own: a retry's receipt, its form's limits.
 */
export function intakePublicRouter(sq: Square): Router {
  const r = express.Router();
  const limits = sq.config.intake;
  let uploading = 0;
  const signedOut = (_req: Request, res: Response) => void res.set('Cache-Control', 'no-store').status(401).json(SIGNED_OUT);
  r.post(
    '/api/v1/intake/submissions',
    (req: Request, res: Response, next: NextFunction) => {
      res.set('Cache-Control', 'no-store');
      // The Bearer scheme in any case, as the Square's other bearer routes read it (verify-25); no scheme, no key.
      const auth = req.get('authorization') ?? '';
      const intake = intakeForKey(sq, /^bearer /i.test(auth) ? auth.slice(7).trim() || undefined : undefined);
      if (!intake) return void res.status(401).json(SIGNED_OUT);
      // Closed for a cutover: nothing from outside changes the state under review (QC-b3-29).
      if (sq.config.cutoverClosed) return void res.status(503).json({ error: 'CUTOVER_CLOSED', message: 'This Square is closed for its cutover: try again once it opens.' });
      // The key travels in a header, never in the address (an address is logged by proxies and browsers).
      if (Object.keys(req.query).length) return void res.status(400).json({ error: 'INVALID_REQUEST', message: 'Send no query string: the key goes in the Authorization header.' });
      try {
        const sender = checkSenderId(req.get('idempotency-key') ?? undefined, sq.now());
        // Before anything is read (QC-b3-16): a retry is answered with what is stored; a declared size over the cap, a
        // spent quota or a full store, refused. The exact size is charged inside the insert's transaction.
        const had = knownReceipt(sq, intake, sender);
        if (had) return void res.status(200).json({ id: had, stored: 'already' });
        if (Number(req.get('content-length') ?? '0') > limits.maxBytes) return void res.status(413).json({ error: 'PAYLOAD_TOO_LARGE', message: `A submission is at most ${limits.maxBytes} bytes.` });
        const refused = admissionRefusal(sq, intake, limits, null);
        if (refused) return void refusal(res, refused);
        if (uploading >= UPLOADS_AT_ONCE) return void res.status(429).json({ error: 'RATE_LIMITED', message: 'Busy: try again in a moment.' });
        res.locals.intake = intake;
        res.locals.sender = sender;
      } catch (e) {
        if (refusal(res, e)) return;
        throw e;
      }
      uploading++;
      res.once('close', () => void uploading--);
      next();
    },
    // The size limit is on the raw bytes as they stream, before anything is parsed or stored.
    express.raw({ type: () => true, limit: limits.maxBytes, inflate: false }),
    h((req, res) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const fields = readFields(raw, req.get('content-type'));
      const out = receiveSubmission(sq, res.locals.intake, fields, res.locals.sender as string, limits);
      res.status(out.created ? 201 : 200).json({ id: out.id, stored: out.created ? 'new' : 'already' });
    }),
  );
  r.all('/api/v1/intake/submissions', signedOut);
  // A body over the limit (raised by express.raw): refused, nothing stored.
  r.use('/api/v1/intake/submissions', (err: { type?: string }, _req: Request, res: Response, next: NextFunction) => {
    if (err?.type === 'entity.too.large') return void res.status(413).json({ error: 'PAYLOAD_TOO_LARGE', message: `A submission is at most ${limits.maxBytes} bytes.` });
    if (err?.type === 'encoding.unsupported') return void res.status(415).json({ error: 'INVALID_REQUEST', message: 'Send the body without compression.' });
    next(err);
  });
  return r;
}

/** The owner's API for intakes and their submissions. */
export function intakeRouter(sq: Square): Router {
  const r = express.Router();
  const { requireOwner, stillOwner, sessionLive } = ownerGate(sq);
  r.use('/api/v1/intakes', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  r.use('/api/v1/intakes', requireOwner, express.json({ limit: '8kb', inflate: false }), stillOwner);
  // A fresh proof (a passkey tap, or password and code) before anything that deletes visitors' data, makes a key, or
  // lets agents read again.
  const fresh = (req: OwnerReq) => ({ confirm: () => requireFresh(req.session) });
  r.get('/api/v1/intakes', h<OwnerReq>(() => listIntakes(sq)));
  r.post('/api/v1/intakes', h<OwnerReq>((req) => createIntake(sq, req.owner!, req.body, fresh(req)), 201));
  r.patch('/api/v1/intakes/:id', h<OwnerReq>((req) => updateIntake(sq, req.owner!, String(req.params.id), req.body, fresh(req))));
  r.post('/api/v1/intakes/:id/key', h<OwnerReq>((req) => replaceKey(sq, req.owner!, String(req.params.id), fresh(req))));
  r.delete('/api/v1/intakes/:id/key', h<OwnerReq>((req) => revokeKey(sq, req.owner!, String(req.params.id))));
  r.delete('/api/v1/intakes/:id', h<OwnerReq>((req) => removeIntake(sq, req.owner!, String(req.params.id), fresh(req))));
  r.get('/api/v1/intakes/:id/submissions', h<OwnerReq>((req) => listSubmissions(sq, String(req.params.id), req.query)));
  r.delete('/api/v1/intakes/:id/submissions/:sid', h<OwnerReq>((req) => deleteSubmission(sq, req.owner!, String(req.params.id), String(req.params.sid), fresh(req))));
  r.post('/api/v1/intakes/:id/held', h<OwnerReq>((req) => heldAction(sq, req.owner!, String(req.params.id), req.body, fresh(req))));
  // The export (design-6, design-7): one snapshot of square.db, pinned by a first read before anything is sent, read up
  // to one cutoff on every page; the owner's session checked before each row, after every wait and before the end;
  // a closed connection, an error or the deadline ends it without `"complete": true`. One at a time per Square.
  let exporting = false;
  // A HEAD would run the whole export with its body thrown away, and record it (final-7): refused, nothing opened.
  r.head('/api/v1/intakes/:id/export', (_req, res) => void res.status(405).set('Allow', 'GET').end());
  r.get(
    '/api/v1/intakes/:id/export',
    h<OwnerReq>(async (req, res) => {
      const id = String(req.params.id);
      if (exporting) throw new SquareError('CONFLICT', 'An export is being made: wait for it.');
      exporting = true;
      let snap: Database.Database | undefined;
      const alive = sessionLive(req);
      let stop = false;
      const ended = () => {
        stop = true;
        wake();
      };
      let wake = () => {};
      const timer = setTimeout(() => {
        ended();
        res.destroy();
      }, EXPORT_DEADLINE_MS);
      res.once('close', ended);
      res.once('error', ended);
      // Recorded once (final-6): complete only once the response finished with the mark; a close before that, an error
      // or a failed read, the first one included (QC-b2-3: opening the snapshot and reading the intake), is an
      // interruption. A missing intake keeps its ordinary answer. Rows count when handed to the response.
      let sent = 0;
      let marked = false;
      let recorded = false;
      const record = (complete: boolean) => {
        if (recorded) return;
        recorded = true;
        noteExport(sq, req.owner!, id, complete, sent);
      };
      try {
        snap = new Database(path.join(sq.config.dataDir, 'square.db'), { readonly: true, fileMustExist: true });
        snap.pragma('busy_timeout = 5000');
        snap.exec('BEGIN');
        const form = snap.prepare('SELECT id, name FROM intakes WHERE id = ? AND removed_at IS NULL').get(id) as { id: string; name: string } | undefined;
        if (!form) throw new SquareError('NOT_FOUND', 'That intake is not here (removed, or never made).');
        const cutoff = new Date(sq.now()).toISOString();
        res.status(200).set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="intake-${id}.json"` });
        res.once('finish', () => record(marked));
        res.once('close', () => record(false));
        // True once `s` is on its way and the session still holds; false once the export must stop.
        const write = async (s: string, row = false): Promise<boolean> => {
          if (stop || !alive()) return false;
          const flushed = res.write(s);
          if (row) sent++;
          if (!flushed) {
            await new Promise<void>((ok) => {
              wake = ok;
              res.once('drain', ok);
            });
            res.off('drain', wake);
          }
          return !stop && alive();
        };
        try {
          let ok = await write(`${JSON.stringify({ format: EXPORT_FORMAT, intake: form, exported_at: cutoff }).slice(0, -1)},"submissions":[`);
          let after: string | null = null;
          while (ok) {
            const page = exportPage(snap!, id, cutoff, after);
            for (const item of page.items) {
              ok = await write(`${sent ? ',' : ''}${JSON.stringify(item)}`, true);
              if (!ok) break;
            }
            after = page.next;
            if (!after) break;
          }
          if (ok && !stop && alive()) {
            marked = true;
            res.end('],"complete":true}');
          } else if (!res.destroyed) res.end();
        } catch (e) {
          record(false);
          throw e;
        }
        return undefined;
      } catch (e) {
        if (!(isSquareError(e) && e.code === 'NOT_FOUND')) record(false);
        throw e;
      } finally {
        clearTimeout(timer);
        res.off('close', ended);
        res.off('error', ended);
        snap?.close();
        exporting = false;
      }
    }),
  );
  // Unknown intake paths end here, not in the shell.
  r.use('/api/v1/intakes', (_req, res) => void res.status(404).json({ error: 'NOT_FOUND', message: 'No such intake route.' }));
  return r;
}

import express, { type Response, type Router } from 'express';
import fs from 'node:fs';
import { httpStatusFor, isSquareError, SquareError } from '@tensorsquare/contracts';
import { ownerGate, type OwnerReq } from '../api.js';
import type { Square } from '../square.js';
import { emergencyStop } from './emergency.js';
import { createExport, exportFile, listExports } from './export.js';
import { backupAndPrune, listBackups, verifyBackup } from './backups.js';
import { requireFresh } from '../auth/sessions.js';
import { recoveryPointFile, recoveryView, takeRecoveryKey } from './recovery.js';

// /api/v1/exports and /api/v1/emergency: the owner's export (Settings → Export) and emergency stop. Behind the same
// gate as the rest of /api/v1. Restoring is done on the server (`tensorsquare <handle> restore <file>`), into a fresh
// Square that has no owner yet.

function h(fn: (req: OwnerReq, res: Response) => unknown | Promise<unknown>) {
  return (req: OwnerReq, res: Response) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .then((out) => {
        if (!res.headersSent && out !== undefined) res.json(out);
      })
      .catch((e: unknown) => {
        if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
        console.error(JSON.stringify({ level: 'error', msg: 'backup api', error: e instanceof Error ? e.name : 'unknown' }));
        res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong.' });
      });
  };
}

export function backupRouter(sq: Square): Router {
  const r = express.Router();
  const { requireOwner, stillOwner, sessionLive } = ownerGate(sq);
  r.use(['/api/v1/exports', '/api/v1/emergency', '/api/v1/backups', '/api/v1/recovery'], (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  }, requireOwner, express.json({ limit: '16kb', inflate: false }), stillOwner);
  r.get('/api/v1/exports', h(() => ({ exports: listExports(sq) })));
  // A copy of everything leaving the Square (N1 item 8): a recent proof of who is signed in first.
  r.post(
    '/api/v1/exports',
    h(async (req) => {
      requireFresh(req.session);
      return { manifest: await createExport(sq, req.owner!, { include_unscreened: (req.body as { include_unscreened?: unknown } | undefined)?.include_unscreened === true }) };
    }),
  );
  r.get(
    '/api/v1/exports/:id/download',
    h((req, res) => {
      // The whole Square leaving it (N1 item 8, QC3-3): a recent proof, as making the export needed.
      requireFresh(req.session);
      const id = String(req.params.id ?? '');
      const file = exportFile(sq, id);
      sq.log({ type: 'export.downloaded', actor: req.owner!.id, chain: [req.owner!.id], subject: id, payload: {} });
      // Gone between the check and the read (expired meanwhile), or failing part way: an answer, never a crash (QC23-5).
      const stream = fs.createReadStream(file);
      // Only while the session that asked stays signed in (QC75-2): checked before anything is sent and every few
      // seconds while it streams; signed out, both ends are closed. A reader that goes closes the file.
      const live = sessionLive(req);
      const watch = setInterval(() => {
        if (live()) return;
        clearInterval(watch);
        stream.destroy();
        res.destroy();
      }, 5000);
      watch.unref();
      res.once('close', () => {
        clearInterval(watch);
        stream.destroy();
      });
      stream.on('error', () => {
        if (!res.headersSent) res.status(404).json({ error: 'NOT_FOUND', message: 'No such export (they are kept for a day).' });
        else res.destroy();
      });
      stream.on('open', () => {
        if (!live()) {
          stream.destroy();
          return void res.status(401).json({ error: 'UNAUTHENTICATED', message: 'Sign in again.' });
        }
        res.setHeader('Content-Type', 'application/gzip');
        res.setHeader('Content-Disposition', `attachment; filename="tensorsquare-${sq.config.handle}-${id}.json.gz"`);
        stream.pipe(res);
      });
      return undefined;
    }),
  );
  r.post('/api/v1/emergency', h((req) => emergencyStop(sq, req.owner!, req.body)));
  // Backups (backups.ts, B10): the list, one now, and checking one.
  r.get('/api/v1/backups', h(() => ({ backups: listBackups(sq) })));
  // Verified whole, its history too, before any older one is removed (M1-5).
  r.post('/api/v1/backups', h((req) => backupAndPrune(sq, req.owner!.id)));
  r.post('/api/v1/backups/:id/verify', h((req) => verifyBackup(sq, String(req.params.id ?? ''))));
  // Recovery points (recovery.ts, A3, the container): the list; one point, and the key once, each leaving the Square
  // only after a recent proof (as an export does) and recorded in history.
  r.get('/api/v1/recovery', h(() => recoveryView(sq)));
  r.get(
    '/api/v1/recovery/points/:name',
    h((req, res) => {
      requireFresh(req.session);
      const name = String(req.params.name ?? '');
      const file = recoveryPointFile(sq, name);
      sq.log({ type: 'recovery.point_downloaded', actor: req.owner!.id, chain: [req.owner!.id], subject: name, payload: {} });
      const stream = fs.createReadStream(file);
      const live = sessionLive(req);
      const watch = setInterval(() => {
        if (live()) return;
        clearInterval(watch);
        stream.destroy();
        res.destroy();
      }, 5000);
      watch.unref();
      res.once('close', () => {
        clearInterval(watch);
        stream.destroy();
      });
      stream.on('error', () => {
        if (!res.headersSent) res.status(404).json({ error: 'NOT_FOUND', message: 'No such recovery point (the newest 48 are kept).' });
        else res.destroy();
      });
      stream.on('open', () => {
        if (!live()) {
          stream.destroy();
          return void res.status(401).json({ error: 'UNAUTHENTICATED', message: 'Sign in again.' });
        }
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="tensorsquare-${sq.config.handle}-${name}"`);
        stream.pipe(res);
      });
      return undefined;
    }),
  );
  r.post(
    '/api/v1/recovery/key',
    // The page saves it as a file (no-store, like everything here); asked again, a refusal that says where the key is.
    h((req) => {
      requireFresh(req.session);
      return { key: takeRecoveryKey(sq, req.owner!), file: `tensorsquare-${sq.config.handle}-recovery-key.txt` };
    }),
  );
  r.use(['/api/v1/exports', '/api/v1/emergency', '/api/v1/backups', '/api/v1/recovery'], () => {
    throw new SquareError('NOT_FOUND', 'Not found.');
  });
  return r;
}

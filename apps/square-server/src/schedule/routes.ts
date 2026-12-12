import express, { type Response, type Router } from 'express';
import { httpStatusFor, isSquareError } from '@tensorsquare/contracts';
import { ownerGate, type OwnerReq } from '../api.js';
import { kickBankTimeZone } from '../bank/timezone.js';
import type { Square } from '../square.js';
import { createSchedule, deleteSchedule, listSchedules, runScheduleNow, setScheduleSettings, updateSchedule } from './schedules.js';

// /api/v1/schedules (B21, schedules.ts): the owner's schedules that wake their agents, and the time zone and quiet hours
// they keep. Behind the same gate as the rest of /api/v1.

function h(fn: (req: OwnerReq, res: Response) => unknown | Promise<unknown>) {
  return (req: OwnerReq, res: Response) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .then((out) => {
        if (!res.headersSent && out !== undefined) res.json(out);
      })
      .catch((e: unknown) => {
        if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
        console.error(JSON.stringify({ level: 'error', msg: 'schedule api', error: e instanceof Error ? e.name : 'unknown' }));
        res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong.' });
      });
  };
}

export function scheduleRouter(sq: Square): Router {
  const r = express.Router();
  const { requireOwner, stillOwner } = ownerGate(sq);
  r.use(['/api/v1/schedules', '/api/v1/schedule-settings'], (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  }, requireOwner, express.json({ limit: '16kb', inflate: false }), stillOwner);
  r.get('/api/v1/schedules', h(() => listSchedules(sq)));
  r.post('/api/v1/schedules', h((req) => ({ schedule: createSchedule(sq, req.owner!, req.body) })));
  r.patch('/api/v1/schedules/:id', h((req) => ({ schedule: updateSchedule(sq, req.owner!, String(req.params.id ?? ''), req.body) })));
  r.delete('/api/v1/schedules/:id', h((req) => deleteSchedule(sq, req.owner!, String(req.params.id ?? ''))));
  r.post('/api/v1/schedules/:id/run', h((req) => runScheduleNow(sq, req.owner!, String(req.params.id ?? ''))));
  // The owner's time zone is the Bank's too (its briefings and built-in schedules keep it).
  r.put(
    '/api/v1/schedule-settings',
    h((req) => {
      const out = setScheduleSettings(sq, req.owner!, req.body);
      kickBankTimeZone(sq);
      return out;
    }),
  );
  return r;
}

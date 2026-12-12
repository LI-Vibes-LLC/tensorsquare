import type { Router } from 'express';
import * as z from 'zod';
import type { AppDeps } from '../deps.js';
import { sealKey } from '../google/index.js';
import { RecordError } from '../records.js';
import { posterFromFetch } from '../safefetch.js';
import {
  auditSchedule,
  bankTimeZone,
  createSchedule,
  deleteSchedule,
  getSchedule,
  listRuns,
  listSchedules,
  quietHours,
  releaseRun,
  runScheduleNow,
  ScheduleError,
  setBankTimeZone,
  setQuietHours,
  stopRun,
  updateSchedule,
} from '../scheduler.js';
import { listDeliveries, wakeRoutes } from '../wake.js';
import { listSubscriptions, removeSubscription } from '../events.js';

// Operations → Schedules (scheduler.ts): every time-based job and wake, their runs and the wake delivery log; and the
// bank's time zone and quiet hours (Settings).

const Rule = z.union([
  z.object({ type: z.literal('interval'), minutes: z.number().int() }),
  z.object({ type: z.literal('daily'), at: z.string().max(5), days: z.array(z.number().int()).max(7).optional() }),
  z.object({ type: z.literal('cron'), expr: z.string().max(120) }),
]);
const Route = z.object({ kind: z.string().max(30), ref: z.string().max(60).nullable().optional() });
const Fields = {
  rule: Rule.optional(),
  time_zone: z.string().max(64).nullable().optional(),
  missed: z.enum(['catchup', 'skip']).optional(),
  jitter_sec: z.number().int().optional(),
  quiet: z.boolean().optional(),
  runs_per_day: z.number().int().nullable().optional(),
  items_per_run: z.number().int().nullable().optional(),
  only_if_pending: z.boolean().optional(),
  no_show_minutes: z.number().int().optional(),
  enabled: z.boolean().optional(),
};
const Create = z.object({ ...Fields, name: z.string().max(60), rule: Rule, principal_id: z.string().max(60), route: Route });
const Update = z.object({ ...Fields, name: z.string().max(60).optional(), principal_id: z.string().max(60).optional(), route: Route.optional() });
const Settings = z.object({
  time_zone: z.string().max(64).optional(),
  quiet: z.object({ start: z.string().max(5), end: z.string().max(5) }).nullable().optional(),
});

export function scheduleRoutes(r: Router, deps: AppDeps): void {
  const { db, config } = deps;
  const ctx = () => ({ sealKey: () => sealKey(config), playbooksDir: config.playbooksDir, poster: deps.fetch ? posterFromFetch(deps.fetch) : undefined });
  const guard = <T>(run: () => T): T => {
    try {
      return run();
    } catch (err) {
      if (err instanceof ScheduleError) throw new RecordError(err.message, 'invalid');
      throw err;
    }
  };

  r.get('/schedules', (_req, res) => {
    res.json({ schedules: listSchedules(db), routes: wakeRoutes(), time_zone: bankTimeZone(db), quiet: quietHours(db) });
  });

  r.post('/schedules', (req, res) => {
    const b = Create.parse(req.body);
    const s = guard(() => createSchedule(db, b));
    auditSchedule(db, 'create', s.id, { name: s.name, route: s.route?.kind, connection: s.principal_id, rule: s.rule_text }, req.ip ?? null);
    res.status(201).json(s);
  });

  r.put('/schedules/:id', (req, res) => {
    const b = Update.parse(req.body);
    const s = guard(() => updateSchedule(db, String(req.params.id), b));
    if (!s) throw new RecordError('No such schedule.', 'not_found');
    auditSchedule(db, b.enabled === false ? 'pause' : b.enabled === true && Object.keys(b).length === 1 ? 'resume' : 'update', s.id, { rule: s.rule_text, enabled: s.enabled }, req.ip ?? null);
    res.json(s);
  });

  r.delete('/schedules/:id', (req, res) => {
    const id = String(req.params.id);
    if (!guard(() => deleteSchedule(db, id))) throw new RecordError('No such schedule.', 'not_found');
    auditSchedule(db, 'delete', id, {}, req.ip ?? null);
    res.json({ ok: true });
  });

  r.post('/schedules/:id/run', async (req, res) => {
    const id = String(req.params.id);
    let out;
    try {
      out = await runScheduleNow(db, id, ctx());
    } catch (err) {
      if (err instanceof ScheduleError) throw new RecordError(err.message, 'not_found');
      throw err;
    }
    auditSchedule(db, 'run', id, { state: out?.state ?? 'busy' }, req.ip ?? null);
    if (!out) throw new RecordError('It is running already; try again in a moment.', 'conflict');
    res.json({ ...out, schedule: getSchedule(db, id) });
  });

  r.get('/schedules/:id/runs', (req, res) => {
    const id = String(req.params.id);
    if (!getSchedule(db, id)) throw new RecordError('No such schedule.', 'not_found');
    res.json({ runs: listRuns(db, id, Number(req.query.limit ?? 50) || 50), deliveries: listDeliveries(db, { scheduleId: id, limit: 50 }) });
  });

  r.post('/schedule-runs/:id/stop', (req, res) => {
    const run = guard(() => stopRun(db, String(req.params.id)));
    auditSchedule(db, 'stop', run.id, { schedule: run.schedule_id, items_handed: run.items_handed }, req.ip ?? null);
    res.json(run);
  });

  r.post('/schedule-runs/:id/release', (req, res) => {
    const run = guard(() => releaseRun(db, String(req.params.id)));
    auditSchedule(db, 'release', run.id, { schedule: run.schedule_id }, req.ip ?? null);
    res.json(run);
  });

  // MCP event subscriptions apps and bots made (events.ts): listed, and removable (the app subscribes again if it wants).
  r.get('/event-subscriptions', (_req, res) => {
    res.json({ subscriptions: listSubscriptions(db) });
  });

  r.delete('/event-subscriptions/:id', (req, res) => {
    const id = String(req.params.id);
    if (!removeSubscription(db, id)) throw new RecordError('No such subscription.', 'not_found');
    auditSchedule(db, 'unsubscribe', id, {}, req.ip ?? null);
    res.json({ ok: true });
  });

  r.get('/wake-deliveries', (req, res) => {
    res.json({ deliveries: listDeliveries(db, { limit: Number(req.query.limit ?? 100) || 100 }) });
  });

  r.get('/schedule-settings', (_req, res) => {
    res.json({ time_zone: bankTimeZone(db), quiet: quietHours(db) });
  });

  r.put('/schedule-settings', (req, res) => {
    const b = Settings.parse(req.body);
    guard(() => {
      if (b.time_zone !== undefined) setBankTimeZone(db, b.time_zone);
      if (b.quiet !== undefined) setQuietHours(db, b.quiet);
    });
    auditSchedule(db, 'settings', 'bank', { time_zone: bankTimeZone(db), quiet: quietHours(db) }, req.ip ?? null);
    res.json({ time_zone: bankTimeZone(db), quiet: quietHours(db) });
  });
}

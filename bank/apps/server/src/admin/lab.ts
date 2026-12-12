import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { evaluableTasks } from '../evals.js';
import { sealKey } from '../google/index.js';
import { cancelTrial, LAB_LIMITS, LabError, labMetrics, listTrials, OPENROUTER_EFFORTS, setTrialVerdict, startTrial, trialView, getTrial } from '../lab.js';
import { currentMonth, monthSpend, openRouterSettings, openRouterTrial, openRouterTrialRunning } from '../openrouter.js';
import { listPrincipals } from '../principals.js';
import { RecordError } from '../records.js';
import { openRouterWorker } from '../routing.js';
import { safeErrorText } from '../secrets.js';

// Operations → Model Lab (lab.ts): the metrics of the work done, by task, model and effort; and trials, where recent
// finished work is done again by another model and compared blind with what was produced in use.

const TrialBody = z.object({
  task: z.string().max(40),
  via: z.enum(['openrouter', 'worker']),
  model: z.string().max(140).nullable().optional(),
  effort: z.string().max(20).nullable().optional(),
  worker_id: z.string().max(64).nullable().optional(),
  label: z.string().max(LAB_LIMITS.labelMax).nullable().optional(),
  size: z.number().int().optional(),
});
const VerdictBody = z.object({ pick: z.enum(['A', 'B', 'same']).nullable(), note: z.string().max(LAB_LIMITS.noteMax).nullable().optional() });

function lab<T>(f: () => T): T {
  try {
    return f();
  } catch (err) {
    if (!(err instanceof LabError)) throw err;
    throw new RecordError(err.message, err.code === 'not_found' ? 'not_found' : err.code === 'conflict' ? 'conflict' : 'invalid');
  }
}

export function labRoutes(r: Router, deps: AppDeps): void {
  const { db, config } = deps;
  const fetchImpl = deps.fetch ?? fetch;

  /** An OpenRouter trial's calls, made in the background (the screen refreshes as results come in). */
  const runTrial = (id: string) => {
    void openRouterTrial(db, id, { sealKey: () => sealKey(config), playbooksDir: config.playbooksDir, fetchImpl })
      .catch((err: unknown) => console.error(JSON.stringify({ level: 'error', msg: 'lab trial failed', error: safeErrorText(err) })));
  };

  r.get('/lab/metrics', (req, res) => {
    const days = Number(typeof req.query.days === 'string' ? req.query.days : 30);
    res.json(labMetrics(db, Number.isInteger(days) ? days : 30));
  });

  r.get('/lab/trials', (_req, res) => {
    const or = openRouterSettings(db);
    const orId = openRouterWorker(db);
    // Who may do a trial: the owner's own active apps, not limited (OpenRouter is chosen as a way of its own).
    const workers = listPrincipals(db)
      .filter((p) => p.kind !== 'agent' && p.status === 'active' && !p.removed_at && !p.read_limits && p.id !== orId)
      .map((p) => ({ id: p.id, name: p.name, kind: p.kind }));
    const month = currentMonth();
    res.json({
      tasks: evaluableTasks(config.playbooksDir),
      workers,
      openrouter: { has_key: or.has_key, default_model: or.default_model, monthly_cap_usd: or.monthly_cap_usd, spent_usd: monthSpend(db, month), no_data_retention: or.no_data_retention },
      efforts: OPENROUTER_EFFORTS,
      limits: { size_max: LAB_LIMITS.trialMax, size_default: LAB_LIMITS.trialDefault },
      trials: listTrials(db).map((t) => ({ ...t, running_now: openRouterTrialRunning(t.id) })),
    });
  });

  r.post('/lab/trials', (req, res) => {
    const b = TrialBody.parse(req.body);
    const t = lab(() => startTrial(db, config.playbooksDir, b));
    audit(db, { actor: 'owner', action: 'lab.trial_start', target: t.id, outcome: 'ok', detail: { task: t.task, via: t.via, model: t.model, effort: t.effort, worker: t.worker_id } });
    if (t.via === 'openrouter') runTrial(t.id);
    res.status(201).json(t);
  });

  /** An OpenRouter trial stopped (the cap, an error, a restart) is continued from its pending items. */
  r.post('/lab/trials/:id/continue', (req, res) => {
    const t = lab(() => getTrial(db, req.params.id));
    if (t.via !== 'openrouter') throw new RecordError('Only a trial run through OpenRouter is continued from here; the connection it waits for takes its items when it next works.', 'conflict');
    if (t.status !== 'running') throw new RecordError('This trial is not running.', 'conflict');
    runTrial(t.id);
    res.json({ ok: true });
  });

  r.get('/lab/trials/:id', (req, res) => {
    res.json({ ...lab(() => trialView(db, req.params.id)), running_now: openRouterTrialRunning(req.params.id) });
  });

  r.delete('/lab/trials/:id', (req, res) => {
    lab(() => cancelTrial(db, req.params.id));
    audit(db, { actor: 'owner', action: 'lab.trial_cancel', target: req.params.id, outcome: 'ok' });
    res.json({ ok: true });
  });

  r.put('/lab/trials/:id/verdicts/:workId', (req, res) => {
    const b = VerdictBody.parse(req.body);
    lab(() => setTrialVerdict(db, req.params.id, req.params.workId, b.pick, b.note));
    res.json({ ok: true });
  });
}

import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { listPlaybookTasks, loadPlaybook } from '../playbooks.js';
import { listPrincipals, type Principal } from '../principals.js';
import { RecordError } from '../records.js';
import { getRoute, openRouterMayDo, openRouterWorker, OWNER_CONTEXT_TASKS, RoutingError, saveRoute } from '../routing.js';
import { mayDoTask } from '../work.js';

// Operations → Workers: for each kind of AI work, which connections do it, in what order, and how long
// an item waits before the next one may take it; with each worker's recent activity.

const Body = z.object({ workers: z.array(z.string().max(60)).max(8), fallback_minutes: z.number().int() });

export function workerRoutes(r: Router, deps: AppDeps): void {
  const { db, config } = deps;
  /** Connections that may do AI work: the owner's apps (bots never do). */
  const workers = () => listPrincipals(db).filter((p) => p.kind !== 'agent' && p.status === 'active' && !p.removed_at);
  /**
   * Whether a worker may be given a task: a memory import is ChatGPT's alone; OpenRouter never does some, and a limited
   * connection never gets one that carries the owner's context (routing.ts).
   */
  const eligible = (p: Principal, task: string) =>
    mayDoTask(p, task) && (openRouterMayDo(task) || p.id !== openRouterWorker(db)) && !(p.read_limits && OWNER_CONTEXT_TASKS.has(task));

  r.get('/workers', (_req, res) => {
    const pending = new Map(
      (db.prepare("SELECT task, COUNT(*) AS n, MIN(created_at) AS oldest FROM work_items WHERE status = 'pending' GROUP BY task").all() as { task: string; n: number; oldest: string }[]).map((t) => [t.task, t]),
    );
    const tasks = listPlaybookTasks(config.playbooksDir).map((task) => {
      let title = task;
      try {
        title = loadPlaybook(config.playbooksDir, task).title;
      } catch {
        // a playbook that doesn't load still shows by its task name
      }
      // Who may be given it at all (a memory import is ChatGPT's alone).
      return { task, title, pending: pending.get(task)?.n ?? 0, oldest: pending.get(task)?.oldest ?? null, route: getRoute(db, task), eligible: workers().filter((p) => eligible(p, task)).map((p) => p.id) };
    });
    const activity = new Map(
      (
        db
          .prepare("SELECT actor, COUNT(*) AS n, MAX(at) AS last_at FROM audit_log WHERE action = 'work.submit' AND outcome = 'ok' AND at >= ? GROUP BY actor")
          .all(new Date(Date.now() - 7 * 86400_000).toISOString()) as { actor: string; n: number; last_at: string }[]
      ).map((a) => [a.actor, a]),
    );
    res.json({
      tasks,
      workers: workers().map((p) => ({ id: p.id, name: p.name, kind: p.kind, done_week: activity.get(p.id)?.n ?? 0, last_at: activity.get(p.id)?.last_at ?? null })),
    });
  });

  r.put('/workers/:task', (req, res) => {
    const b = Body.parse(req.body);
    const task = String(req.params.task);
    if (!listPlaybookTasks(config.playbooksDir).includes(task)) throw new RecordError('No such task.', 'not_found');
    const ids = new Set(workers().filter((p) => eligible(p, task)).map((p) => p.id));
    try {
      const route = saveRoute(db, task, b.workers, b.fallback_minutes, (w) => ids.has(w));
      audit(db, { actor: 'owner', action: 'work.route', target: task, outcome: 'ok', detail: { workers: route.workers, fallback_minutes: route.fallback_minutes } });
      res.json(route);
    } catch (err) {
      if (err instanceof RoutingError) throw new RecordError(err.message, 'invalid');
      throw err;
    }
  });
}

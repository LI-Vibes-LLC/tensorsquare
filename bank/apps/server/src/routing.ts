import type { DB } from './db/db.js';
import { nowIso } from './util.js';

// Worker routing (Operations → Workers): which worker does each kind of AI work. A task's route is an
// ordered list of workers (connection ids; OpenRouter, TensorBank calling models itself, is a connection too) and a
// fallback delay: an item is the first worker's at once, the second's once it has waited one delay, the
// third's after two, and so on, so work never stalls on a worker that isn't running. A task with no route
// is anyone's (any connection that may do AI work), as before.

export const ROUTING_LIMITS = { workers: 8, fallbackMaxMinutes: 7 * 24 * 60 };

export interface Route {
  task: string;
  workers: string[];
  fallback_minutes: number;
  updated_at: string | null;
}

export class RoutingError extends Error {}

/**
 * Tasks the OpenRouter worker never does (openrouter.ts): a memory import (ChatGPT recalling what it knows), a voice
 * distillation and a playbook evaluation (voice material and the owner's evaluations stay with the owner's own apps).
 * Here, a leaf module, so routing, the worker list and openrouter.ts share it.
 */
const NOT_FOR_OPENROUTER = new Set(['memory-import', 'voice-distill', 'playbook-eval']);

export function openRouterMayDo(task: string): boolean {
  return !NOT_FOR_OPENROUTER.has(task);
}

/**
 * Tasks whose every item carries the owner's own words or chosen context, which no record bounds (work.ts
 * carriesOwnerContext): a connection the owner limited is never given them.
 */
export const OWNER_CONTEXT_TASKS = new Set(['answer', 'bot-index', 'librarian', 'memory-import', 'briefing', 'voice-distill', 'playbook-eval']);

/** A model id as OpenRouter names them ("anthropic/claude-sonnet-5.5", "openai/gpt-6.1:floor"). */
export function validModel(m: string): boolean {
  return /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]{0,120}$/i.test(m);
}

/** The OpenRouter worker's connection id, if it has one. */
export function openRouterWorker(db: DB): string | null {
  return (db.prepare('SELECT principal_id FROM openrouter WHERE id = 1').get() as { principal_id: string | null } | undefined)?.principal_id ?? null;
}

export function getRoute(db: DB, task: string): Route {
  const row = db.prepare('SELECT * FROM work_routing WHERE task = ?').get(task) as { task: string; workers: string; fallback_minutes: number; updated_at: string } | undefined;
  if (!row) return { task, workers: [], fallback_minutes: 60, updated_at: null };
  let workers: string[] = [];
  try {
    const v = JSON.parse(row.workers) as unknown;
    workers = Array.isArray(v) ? v.filter((w): w is string => typeof w === 'string') : [];
  } catch {
    workers = [];
  }
  // A worker on the route of a task it can never be given is left out (a route of such workers alone is anyone's), so
  // the work never waits for it: the OpenRouter worker for a task it never does, a limited connection for one that
  // carries the owner's context (its limits may have been set after the route was).
  const or = openRouterMayDo(task) ? null : openRouterWorker(db);
  const limited = OWNER_CONTEXT_TASKS.has(task)
    ? new Set((db.prepare("SELECT id FROM principals WHERE read_limits IS NOT NULL AND read_limits <> ''").all() as { id: string }[]).map((p) => p.id))
    : new Set<string>();
  // A removed connection never works again (reconnecting makes a new one): it is left out too.
  const removed = new Set(
    (db.prepare('SELECT id FROM principals WHERE removed_at IS NOT NULL AND id IN (SELECT value FROM json_each(?))').all(JSON.stringify(workers)) as { id: string }[]).map((p) => p.id),
  );
  return { ...row, workers: workers.filter((w) => w !== or && !limited.has(w) && !removed.has(w)) };
}

/**
 * A connection removed (principals.ts removePrincipal): it leaves every route it was on, and a route left with no
 * worker is anyone's, as a task with no route is. Returns the tasks changed.
 */
export function dropFromRoutes(db: DB, principalId: string): string[] {
  const changed: string[] = [];
  for (const r of db.prepare('SELECT task, workers FROM work_routing').all() as { task: string; workers: string }[]) {
    let list: unknown;
    try {
      list = JSON.parse(r.workers);
    } catch {
      continue;
    }
    if (!Array.isArray(list) || !list.includes(principalId)) continue;
    db.prepare('UPDATE work_routing SET workers = ?, updated_at = ? WHERE task = ?').run(JSON.stringify(list.filter((w) => w !== principalId)), nowIso(), r.task);
    changed.push(r.task);
  }
  return changed;
}

export function listRoutes(db: DB): Route[] {
  return (db.prepare('SELECT task FROM work_routing ORDER BY task').all() as { task: string }[]).map((r) => getRoute(db, r.task));
}

export function saveRoute(db: DB, task: string, workers: string[], fallbackMinutes: number, known: (worker: string) => boolean): Route {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(task)) throw new RoutingError('Not a task.');
  const list = [...new Set(workers)];
  if (list.length > ROUTING_LIMITS.workers) throw new RoutingError(`At most ${ROUTING_LIMITS.workers} workers.`);
  for (const w of list) if (!known(w)) throw new RoutingError('One of those workers is not a connection that may do AI work.');
  if (!Number.isInteger(fallbackMinutes) || fallbackMinutes < 1 || fallbackMinutes > ROUTING_LIMITS.fallbackMaxMinutes) throw new RoutingError('The fallback is 1 minute to a week.');
  db.prepare(
    `INSERT INTO work_routing (task, workers, fallback_minutes, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (task) DO UPDATE SET workers = excluded.workers, fallback_minutes = excluded.fallback_minutes, updated_at = excluded.updated_at`,
  ).run(task, JSON.stringify(list), fallbackMinutes, nowIso());
  return getRoute(db, task);
}

/**
 * Whether a worker may take an item of this task now: anyone when the task has no route; otherwise a
 * worker on the route once the item has waited its place's delay (the first at once). Workers not on
 * the route never do.
 */
export function mayTake(route: Route, worker: string, itemCreatedAt: string, nowMs = Date.now()): boolean {
  if (!route.workers.length) return true;
  const place = route.workers.indexOf(worker);
  if (place < 0) return false;
  return nowMs - Date.parse(itemCreatedAt) >= place * route.fallback_minutes * 60_000;
}

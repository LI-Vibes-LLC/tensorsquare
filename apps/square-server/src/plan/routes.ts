import express, { type Request, type Response, type Router } from 'express';
import * as z from 'zod';
import { httpStatusFor, isSquareError, newId, SquareError } from '@tensorsquare/contracts';
import { ownerGate, type OwnerReq } from '../api.js';
import { requireFresh } from '../auth/sessions.js';
import { getSetting, setSetting } from '../db.js';
import type { Square } from '../square.js';
import { officialAuthorizeUrl } from './official.js';
import { modelNameOk, pkce, randomToken } from './route.js';
import { chooseModel, currentSignin, dropDevice, dropIncoming, effectiveModel, hasIncoming, hostId, planSealer, saveIncoming } from './store.js';
import { askCounts, askOutcomes, enqueueRun, outcomeView, runQueue } from './asks.js';
// Never plan/worker.ts or plan/tokens.ts: the server knows the sign-in only from the worker's status record (consult 4).
import { blocker, endAttempts, hourlyCap, PLAN, PLAN_BACKGROUND_OFFERED, PLAN_LIMITS, PLAN_TASKS, planGen, readStatus, retryAt } from './status.js';

// The ChatGPT plan's owner API and the official route's loopback callback. Every /api/v1/plan route is
// the owner's (session, CSRF); the server never opens tokens.v1, or looks for it (OS-12): it starts attempts, stages hand-offs and records
// the owner's choices for the worker. A change that lets the plan do more is admitted to history first, within the
// custody bound, and takes effect only then; stopping and signing out always work (QC-b2-24).

export { PLAN_TASKS } from './status.js';

function h<R extends Request>(fn: (req: R, res: Response) => unknown) {
  return (req: R, res: Response) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .then((out) => {
        if (!res.headersSent && out !== undefined) res.json(out);
      })
      .catch((e: unknown) => {
        if (res.headersSent) return void res.end();
        if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
        console.error(JSON.stringify({ level: 'error', msg: 'plan api', error: e instanceof Error ? e.name : 'unknown' }));
        res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong.' });
      });
  };
}

const FORWARDED = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-forwarded-prefix', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip', 'via'];

/**
 * This Square is reached at 127.0.0.1, as OpenAI's loopback callback needs (QC-b2-31): the deployment says so (its
 * public address is http://127.0.0.1:<port>, as install.sh and a loopback-published container set it), the request
 * names exactly that address, and no proxy says it passed the request on. The TCP peer isn't used: a container sees its
 * bridge, not loopback. A forwarding header disqualifies; it never qualifies.
 */
export function onLoopback(sq: Square, req: Request): boolean {
  const pub = new URL(sq.config.publicUrl);
  if (pub.protocol !== 'http:' || pub.hostname !== '127.0.0.1') return false;
  if (FORWARDED.some((k) => req.get(k) !== undefined)) return false;
  return (req.get('host') ?? '').toLowerCase() === pub.host;
}

function list(sq: Square, k: string): string[] {
  try {
    const v = JSON.parse(getSetting(sq.db, k) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

const LIVE_ATTEMPT = "state IN ('pending', 'code_received', 'awaiting_upload', 'uploaded', 'exchanging', 'awaiting_confirm', 'device_starting', 'device_waiting', 'failed')";

export function planView(sq: Square, req: Request) {
  const uncertain = sq.db.prepare("SELECT work_id, task, finished_at FROM plan_calls WHERE state = 'uncertain' AND finished_at > ? ORDER BY finished_at DESC LIMIT 20").all(new Date(sq.now() - PLAN_LIMITS.uncertainHoldMs).toISOString()) as { work_id: string; task: string; finished_at: string }[];
  const attempt = sq.db.prepare(`SELECT id, route, state, user_code, verify_url, error, expires_ms, account_label, helper_id FROM plan_attempts WHERE ${LIVE_ATTEMPT} AND gen = ? ORDER BY created_ms DESC LIMIT 1`).get(planGen(sq)) as
    | { id: string; route: string; state: string; user_code: string | null; verify_url: string | null; error: string | null; expires_ms: number; account_label: string | null; helper_id: string | null }
    | undefined;
  // An imported account waiting for the owner, looked for on its own: a newer attempt never hides it (rc2-25).
  const confirming = sq.db.prepare("SELECT id, account_label FROM plan_attempts WHERE state = 'awaiting_confirm' AND gen = ? AND expires_ms > ? ORDER BY created_ms DESC LIMIT 1").get(planGen(sq), sq.now()) as { id: string; account_label: string | null } | undefined;
  // Signed in as the worker last published it (consult 4: the server never reads the token file).
  const status = readStatus(sq);
  const signedIn = status.signin === 'yes';
  // The model, one answer for the card and the worker (consult U), for the sign-in held.
  const em = effectiveModel(sq);
  // The one reason the plan can't work now: the same function the worker's readiness reads (consult 3, class U).
  const b = blocker(sq);
  const state = b ?? { state: 'ok' as const, detail: '', at: null };
  const principal = getSetting(sq.db, PLAN.principal);
  const assistant = principal ? (sq.db.prepare('SELECT status FROM principals WHERE id = ?').get(principal) as { status: string } | undefined) : undefined;
  const live = attempt && attempt.expires_ms > sq.now() ? attempt : null;
  const wait = retryAt(sq);
  return {
    // The route the owner wants (the PUT's); until they choose, the route signed in, if any (consult U: never the same setting).
    route: (getSetting(sq.db, PLAN.route) as 'official' | 'codex' | null) ?? (signedIn ? (currentSignin(sq)?.route ?? null) : null),
    codex_acknowledged: getSetting(sq.db, PLAN.codexAck) === '1',
    // Signed in once the account is the owner's confirmed one (an import waits for that, QC-b2-6).
    signed_in: signedIn,
    signing_in: hasIncoming(sq),
    sign_out_pending: getSetting(sq.db, PLAN.signOut) === '1',
    sign_out_result: (() => {
      try {
        return JSON.parse(getSetting(sq.db, PLAN.signOutResult) ?? 'null') as { remote: boolean | 'not_supported'; route: string | null; at: string } | null;
      } catch {
        return null;
      }
    })(),
    // As the worker last published it, while signed in (rc5-9); the last one known otherwise.
    account: status.account ?? (getSetting(sq.db, PLAN.account) || null),
    restored: !!getSetting(sq.db, PLAN.restoredAt) && status.signin === 'no',
    state,
    // A wait only while signed in: a sign-in that ended is never tried again (rc6-9).
    retry_at: wait > sq.now() && status.signin === 'yes' ? new Date(wait).toISOString() : null,
    paused: sq.paused(),
    assistant: assistant ? { id: principal, active: assistant.status === 'active' } : null,
    // Background work isn't offered in this release (consult W): the card shows no switch while this is false.
    background_offered: PLAN_BACKGROUND_OFFERED,
    background: PLAN_BACKGROUND_OFFERED && getSetting(sq.db, PLAN.background) === '1',
    tasks: PLAN_BACKGROUND_OFFERED ? list(sq, PLAN.tasks) : [],
    available_tasks: PLAN_TASKS,
    hourly_cap: hourlyCap(sq),
    // The model a call uses now and where it comes from (the owner's choice, the route's default, or none yet), the
    // suggestions, and whether OpenAI refused it: the same function the worker uses.
    model: signedIn ? em.model : null,
    model_source: signedIn ? em.source : 'none',
    models: signedIn ? em.choices : [],
    model_refused: signedIn && em.refused,
    // The sign-in the model shown belongs to: a choice is saved only under it (rc3-16).
    model_key: signedIn ? em.key : null,
    welcomed: getSetting(sq.db, PLAN.welcomed) === '1',
    // Asks, not calls: done and not done, each ask once (consult 3, class U).
    last_30_days: askCounts(sq),
    uncertain,
    // The owner's asks not yet attempted, and the ones that ended, each read from the journal now (consult 3, class M).
    queued: runQueue(sq),
    outcomes: askOutcomes(sq).map((o) => outcomeView(sq, o)),
    attempt: live ? { id: live.id, route: live.route, state: live.state, user_code: live.user_code, verify_url: live.verify_url, error: live.error, helper: !!live.helper_id } : null,
    confirm: confirming ? { attempt: confirming.id, account: confirming.account_label } : null,
    // The official sign-in needs this Square reached at 127.0.0.1 (OpenAI's loopback callback); elsewhere, the owner
    // signs in on their own computer and the sign-in is moved here (Option A).
    local: onLoopback(sq, req),
    usage_url: 'https://chatgpt.com/settings/usage',
  };
}

interface BankWork {
  id: string;
  task: string;
  status: string;
  is_fixture: number;
  created_at: string;
}

/**
 * What the card shows from the Bank (one look each time it is opened; never a token): pending items the plan could do
 * now with "Do this now with my plan" (QC-b2-12), and, for each ticked task, whether OpenRouter (paid) would also take
 * it, with the routing that keeps it for the plan alone (QC-b2-10: the overlap warning).
 */
/** Whether the plan's TensorBank connection has read limits: 'unknown' when TensorBank didn't answer (never a yes or a no). */
export type Limits = 'none' | 'limited' | 'unknown';

/**
 * The built-in assistant's read limits in TensorBank. With limits, TensorBank leaves it out of a route for items with the
 * owner's context, and a route left empty is anyone's (rc3-2), so "only my plan" can't be promised.
 */
async function planLimits(sq: Square, me: string | null): Promise<Limits> {
  if (!sq.bank || !me) return 'unknown';
  const r = await sq.bank.admin('GET', '/connections').catch(() => null);
  if (!r || r.status !== 200) return 'unknown';
  // A missing body, list or field is unknown, never "no limits" (rc5-2).
  const list = (r.body as { connections?: unknown } | null)?.connections;
  const c = Array.isArray(list) ? (list as { id?: unknown; read_limits?: unknown }[]).find((x) => x && x.id === me) : undefined;
  if (!c || !('read_limits' in c)) return 'unknown';
  return c.read_limits === null || c.read_limits === '' ? 'none' : typeof c.read_limits === 'string' ? 'limited' : 'unknown';
}

/**
 * The plan alone does this task, as TensorBank will honour it: the task's route is exactly the built-in assistant, and
 * its connection is known to have no read limits. Proven, never assumed (consult 4): `/route-only` and the card both ask
 * this, and anything that can't be checked is not proven.
 */
export function provenPlanOnly(workers: readonly string[] | null, me: string | null, limits: Limits): boolean {
  return !!me && !!workers && workers.length === 1 && workers[0] === me && limits === 'none';
}

/**
 * What the card shows from the Bank (one look each time it is opened; never a token): pending items the plan could do
 * now with "Do this now with my plan" (QC-b2-12); the tasks proven to be the plan's alone; and the paid warning, for
 * every pending task OpenRouter (paid) is on for, or might be, that isn't proven the plan's alone (consult 4). A read that
 * fails is "unknown" and shown as such; without the work list there is nothing to show.
 */
async function bankSide(sq: Square): Promise<{ pending: { work_id: string; task: string; created_at: string }[]; window_full: boolean; overlap: string[]; plan_only: string[]; limits: Limits; paid: 'on' | 'off' | 'unknown' } | null> {
  if (!sq.bank) return null;
  const bank = sq.bank;
  const read = (path: string) => bank.admin('GET', path).then((r) => (r.status === 200 ? r.body : null)).catch(() => null);
  const me = getSetting(sq.db, PLAN.principal);
  const [w, routes, or, limits] = await Promise.all([read('/work'), read('/workers'), read('/openrouter'), planLimits(sq, me)]);
  if (!w) return null;
  // TensorBank's list holds its 200 newest items, whatever their state: every pending one there, oldest first. When
  // the list is full, older pending items may be beyond it (the card says so; a paged list is an upstream item).
  // A work answer without its list is no list (rc5-2): an empty one would prove nothing waits.
  const items = (w as { items?: unknown }).items;
  if (!Array.isArray(items)) return null;
  const all = items as BankWork[];
  const pending = all
    .filter((i) => !!i && i.status === 'pending' && !i.is_fixture && PLAN_TASKS.includes(i.task))
    .sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')))
    .map((i) => ({ work_id: i.id, task: i.task, created_at: i.created_at }));
  const s = or as { settings?: { enabled?: unknown; has_key?: unknown }; tasks?: unknown } | null;
  // A missing field is unknown, never "off" (rc5-2).
  const en = s?.settings?.enabled;
  const key = s?.settings?.has_key;
  const paid: 'on' | 'off' | 'unknown' = typeof en !== 'boolean' ? 'unknown' : en === false ? 'off' : typeof key !== 'boolean' ? 'unknown' : key ? 'on' : 'off';
  // The tasks OpenRouter takes: without the list, or a task without its field, any task may be (rc5-2).
  const orList = Array.isArray(s?.tasks) ? (s!.tasks as { task?: unknown; effective?: unknown }[]) : null;
  // A row that doesn't name its task (none, or blank) may be any task's (rc7-1, QC-b4-2).
  const orOpen = (task: string) => !orList || orList.some((x) => !x || typeof x !== 'object' || ((typeof x.task !== 'string' || !x.task.trim() || x.task === task) && (!('effective' in x) || !!x.effective)));
  // A route without its worker list is unknown: never the plan's alone.
  const routeList = (routes as { tasks?: unknown } | null)?.tasks;
  const byTask = new Map<string, string[] | null>(
    (Array.isArray(routeList) ? (routeList as { task?: unknown; route?: { workers?: unknown } }[]) : [])
      .filter((x) => typeof x?.task === 'string')
      .map((x) => [x.task as string, Array.isArray(x.route?.workers) ? (x.route!.workers as string[]) : null]),
  );
  const planOnly = PLAN_TASKS.filter((x) => provenPlanOnly(byTask.get(x) ?? null, me, limits));
  const overlap = [...new Set(pending.map((i) => i.task))].filter((x) => !planOnly.includes(x) && (paid === 'unknown' || (paid === 'on' && orOpen(x))));
  // No "nothing moves to a paid key" beyond OpenRouter known off (the card reads `paid`): TensorBank lists only its 200
  // newest items, and another agent may pay with its own key, so nothing more can be proven (round b2-rc6 triage).
  return { pending, window_full: all.length >= 200, overlap, plan_only: planOnly, limits, paid };
}

const Put = z
  .object({
    route: z.enum(['official', 'codex']).optional(),
    acknowledge_risk: z.boolean().optional(),
    background: z.boolean().optional(),
    tasks: z.array(z.string().max(40)).max(20).optional(),
    hourly_cap: z.number().int().min(1).max(PLAN_LIMITS.maxCap).optional(),
    model: z.string().refine(modelNameOk).nullable().optional(),
    // The sign-in the card showed the model for (rc3-16): a change made under another one is refused.
    model_key: z.string().max(64).nullable().optional(),
    welcomed: z.literal(true).optional(),
  })
  .strict();

/** A sign-in made on the owner's own computer (the card's import, or the desktop helper's plan-signin), for one attempt. */
export const Credential = z
  .object({
    attempt: z.string().regex(/^pla_[0-9a-z]{26}$/),
    access_token: z.string().min(10).max(8000).optional(),
    refresh_token: z.string().min(10).max(8000),
    id_token: z.string().max(16000).nullable().optional(),
    client_id: z.string().regex(/^[A-Za-z0-9_-]{3,80}$/),
    expires_at_ms: z.number().int().optional(),
    scopes: z.array(z.string().max(80)).max(20).optional(),
  })
  .strict();

/**
 * One upload for one import attempt (QC-b2-5): the owner started it on the card with a fresh proof, it is still
 * waiting, of this sign-in session, and (from a helper) bound to that helper. It is consumed by the upload. Only the
 * refresh token and client id are kept: OpenAI names the account when the worker refreshes it (QC-b2-6).
 */
export function acceptUpload(sq: Square, body: unknown, by: { helper: string | null; actor: string }): { imported: true; attempt: string } {
  const b = Credential.safeParse(body);
  if (!b.success) throw new SquareError('INVALID_REQUEST', 'That isn’t a ChatGPT sign-in TensorSquare can use.');
  const a = sq.db.prepare("SELECT id, helper_id FROM plan_attempts WHERE id = ? AND route = 'import' AND state = 'awaiting_upload' AND gen = ? AND expires_ms > ?").get(b.data.attempt, planGen(sq), sq.now()) as { id: string; helper_id: string | null } | undefined;
  if (!a || (a.helper_id ?? null) !== by.helper) throw new SquareError('CONFLICT', 'That sign-in isn’t expected here: start “Sign in on your computer” on your Square’s ChatGPT plan card, then try again.');
  // Admitted to history first: no record, no hand-off (QC-b2-24).
  sq.assertMayExpand();
  sq.log({ type: 'plan.sign_in_imported', actor: by.actor, chain: [by.actor], subject: null, payload: { attempt: a.id, ...(by.helper ? { via: 'desktop helper', helper: by.helper } : {}) } });
  // Staged first, then made consumable (QC-b2-rc-5): the worker never finds the attempt uploaded without its hand-off.
  try {
    saveIncoming(sq, { kind: 'import', attempt: a.id, tokens: { refresh_token: b.data.refresh_token, client_id: b.data.client_id } });
  } catch {
    throw new SquareError('CONFLICT', 'That sign-in was already sent.');
  }
  if (!sq.db.prepare("UPDATE plan_attempts SET state = 'uploaded' WHERE id = ? AND state = 'awaiting_upload'").run(a.id).changes) {
    dropIncoming(sq, a.id);
    throw new SquareError('CONFLICT', 'That sign-in was already sent.');
  }
  return { imported: true, attempt: a.id };
}

/** The official route's loopback callback (public path, loopback only, guarded by a live attempt's single-use state). */
export function planCallbackRouter(sq: Square): Router {
  const r = express.Router();
  r.get('/auth/callback', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const page = (status: number, text: string) => void res.status(status).type('html').send(`<!doctype html><meta charset="utf-8"><title>TensorSquare</title><p>${text}</p>`);
    if (!onLoopback(sq, req)) return page(404, 'Not found.');
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const a = sq.db.prepare("SELECT * FROM plan_attempts WHERE id = ? AND route = 'official' AND state = 'pending' AND gen = ? AND expires_ms > ?").get(state, planGen(sq), sq.now()) as
      | { id: string; nonce: string; verifier_sealed: string; redirect_uri: string; client_id: string | null }
      | undefined;
    if (!a) return page(400, 'This sign-in is no longer waiting. Start again from TensorSquare.');
    // Single use, whatever happens next.
    sq.db.prepare("UPDATE plan_attempts SET state = 'failed', error = 'used', verifier_sealed = NULL WHERE id = ? AND state = 'pending'").run(a.id);
    if (typeof req.query.error === 'string') {
      sq.db.prepare('UPDATE plan_attempts SET error = ? WHERE id = ?').run(req.query.error === 'access_denied' ? 'cancelled' : 'failed', a.id);
      return page(200, 'The sign-in was cancelled. You can close this tab.');
    }
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const issued = typeof req.query.client_id === 'string' ? req.query.client_id : a.client_id;
    // A callback naming another client than the one this attempt asked as is refused.
    if (!code || !issued || (a.client_id && issued !== a.client_id)) return page(400, 'This sign-in could not be finished. Start again from TensorSquare.');
    saveIncoming(sq, { kind: 'code', attempt: a.id, code, verifier: planSealer(sq).open(a.verifier_sealed, `plan:verifier:${a.id}`), client_id: issued, nonce: a.nonce, redirect_uri: a.redirect_uri });
    sq.db.prepare("UPDATE plan_attempts SET state = 'code_received', error = NULL WHERE id = ?").run(a.id);
    return page(200, 'Signed in. TensorSquare is finishing the sign-in; you can close this tab.');
  });
  return r;
}

/** The owner's own model choice for the sign-in held, or null (the default, or none). */
function chosenModel(sq: Square): string | null {
  const em = effectiveModel(sq);
  return em.source === 'chosen' ? em.model : null;
}

/** Whether these settings let the plan do more than before (a route, background on, a new task, more calls, a model). */
function widens(sq: Square, d: z.infer<typeof Put>): boolean {
  if (d.route && d.route !== getSetting(sq.db, PLAN.route)) return true;
  if (d.background === true && getSetting(sq.db, PLAN.background) !== '1') return true;
  if (d.tasks && d.tasks.some((t) => !list(sq, PLAN.tasks).includes(t))) return true;
  if (d.hourly_cap !== undefined && d.hourly_cap > hourlyCap(sq)) return true;
  return d.model !== undefined && (d.model ?? null) !== chosenModel(sq);
}

export function planRouter(sq: Square): Router {
  const r = express.Router();
  const { requireOwner, stillOwner, sessionLive } = ownerGate(sq);
  r.use('/api/v1/plan', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  r.use('/api/v1/plan', requireOwner, express.json({ limit: '64kb', inflate: false }), stillOwner);
  r.get(
    '/api/v1/plan',
    h<OwnerReq>(async (req) => {
      const v = planView(sq, req);
      // ?brief=1: the view alone (the Agents page asks which agent is built in), without asking the Bank.
      return req.query.brief === '1' ? v : { ...v, bank: await bankSide(sq) };
    }),
  );
  r.put(
    '/api/v1/plan',
    h<OwnerReq>((req) => {
      const b = Put.safeParse(req.body);
      if (!b.success) throw new SquareError('INVALID_REQUEST', 'Those plan settings aren’t valid.');
      const d = b.data;
      // Route 2 only with the risk wording ticked (OS-18).
      if (d.route === 'codex' && d.acknowledge_risk !== true && getSetting(sq.db, PLAN.codexAck) !== '1') throw new SquareError('INVALID_REQUEST', 'Tick that you understand the risk of the Codex sign-in first.');
      // Only items the owner asks for run on the plan in this release (consult W).
      if (!PLAN_BACKGROUND_OFFERED && (d.background === true || d.tasks)) throw new SquareError('INVALID_REQUEST', 'Background work isn’t offered yet: choose items on the card and do them with your plan.');
      // A model is chosen for the account signed in (consult U): it is kept with that sign-in and ignored under another.
      const signin = currentSignin(sq);
      if (d.model !== undefined && (!signin || readStatus(sq).signin !== 'yes')) throw new SquareError('CONFLICT', 'Sign in first: the model is chosen for the account signed in.');
      // Always for the sign-in the card showed (rc3-16, rc4-14): a request without it is refused too.
      if (d.model !== undefined && d.model_key !== signin?.key) throw new SquareError('CONFLICT', 'You signed in another way since this page loaded: check the model again.');
      const event = { type: 'plan.settings_changed', actor: req.owner!.id, chain: [req.owner!.id], subject: null, payload: { route: d.route ?? null, background: d.background ?? null, tasks: d.tasks?.length ?? null, hourly_cap: d.hourly_cap ?? null, model: d.model === undefined ? null : 'changed' } };
      const wider = widens(sq, d);
      if (wider) {
        sq.assertMayExpand();
        sq.log(event);
      }
      const routeChanged = !!d.route && d.route !== getSetting(sq.db, PLAN.route);
      if (d.route === 'codex') setSetting(sq.db, PLAN.codexAck, '1');
      if (d.route) setSetting(sq.db, PLAN.route, d.route);
      // Another route chosen: the old route's pending sign-ins end (QC-b2-23), and so does its sign-in (QC-b2-rc-4): the
      // worker revokes and forgets it; work waits for a sign-in on the route chosen.
      if (routeChanged) {
        // The worker signs out whatever is signed in (nothing, if nothing is: it then reports nothing).
        setSetting(sq.db, PLAN.signOut, '1');
        endAttempts(sq, 'cancelled');
      }
      if (d.background !== undefined) setSetting(sq.db, PLAN.background, d.background ? '1' : '0');
      if (d.tasks) setSetting(sq.db, PLAN.tasks, JSON.stringify(d.tasks.filter((t) => PLAN_TASKS.includes(t))));
      if (d.hourly_cap !== undefined) setSetting(sq.db, PLAN.cap, String(d.hourly_cap));
      if (d.model !== undefined && signin) chooseModel(sq, signin.key, d.model);
      if (d.welcomed) setSetting(sq.db, PLAN.welcomed, '1');
      if (!wider) sq.logAfterRestrictive(event);
      return planView(sq, req);
    }),
  );
  r.post(
    '/api/v1/plan/sign-in',
    h<OwnerReq>((req) => {
      const how = z.object({ on_my_computer: z.boolean().optional() }).strict().safeParse(req.body ?? {});
      if (!how.success) throw new SquareError('INVALID_REQUEST', 'Say how to sign in.');
      const route = getSetting(sq.db, PLAN.route) ?? 'official';
      const id = newId('planAttempt');
      const now = sq.now();
      const gen = planGen(sq);
      const log = (kind: string) => {
        sq.assertMayExpand();
        sq.log({ type: 'plan.sign_in_started', actor: req.owner!.id, chain: [req.owner!.id], subject: null, payload: { attempt: id, kind } });
      };
      if (route === 'codex') {
        if (getSetting(sq.db, PLAN.codexAck) !== '1') throw new SquareError('INVALID_REQUEST', 'Choose the Codex sign-in and tick the risk wording first.');
        log('codex');
        sq.db.prepare("INSERT INTO plan_attempts (id, route, state, gen, created_ms, expires_ms) VALUES (?, 'codex', 'device_starting', ?, ?, ?)").run(id, gen, now, now + PLAN_LIMITS.attemptMs);
        return { attempt: id, route };
      }
      if (how.data.on_my_computer || !onLoopback(sq, req)) {
        // A sign-in made on the owner's computer and moved here (Option A): only one the owner started now, with a
        // fresh proof, is accepted, once, within 10 minutes (QC-b2-5).
        requireFresh(req.session);
        log('import');
        sq.db.prepare("UPDATE plan_attempts SET state = 'cancelled', error = 'replaced' WHERE route = 'import' AND state = 'awaiting_upload'").run();
        sq.db.prepare("INSERT INTO plan_attempts (id, route, state, gen, created_ms, expires_ms) VALUES (?, 'import', 'awaiting_upload', ?, ?, ?)").run(id, gen, now, now + PLAN_LIMITS.attemptMs);
        return { attempt: id, route: 'import' };
      }
      log('official');
      const { verifier, challenge } = pkce();
      const nonce = randomToken();
      const redirectUri = `${sq.config.publicUrl}/auth/callback`;
      const clientId = getSetting(sq.db, PLAN.clientId);
      sq.db.prepare("INSERT INTO plan_attempts (id, route, state, gen, nonce, verifier_sealed, redirect_uri, client_id, created_ms, expires_ms) VALUES (?, 'official', 'pending', ?, ?, ?, ?, ?, ?, ?)").run(id, gen, nonce, planSealer(sq).seal(verifier, `plan:verifier:${id}`), redirectUri, clientId, now, now + PLAN_LIMITS.attemptMs);
      return { attempt: id, route, url: officialAuthorizeUrl(sq, { state: id, nonce, challenge, redirectUri, clientId, hostId: hostId(sq) }) };
    }),
  );
  r.get(
    '/api/v1/plan/sign-in/:id',
    h<OwnerReq>((req) => {
      const a = sq.db.prepare('SELECT id, route, state, user_code, verify_url, error, expires_ms FROM plan_attempts WHERE id = ?').get(String(req.params.id)) as Record<string, unknown> | undefined;
      if (!a) throw new SquareError('NOT_FOUND', 'No such sign-in.');
      return { ...a, expired: (a.expires_ms as number) <= sq.now() };
    }),
  );
  r.post(
    '/api/v1/plan/sign-in/:id/cancel',
    h<OwnerReq>((req) => {
      // Stopping a sign-in always works (restrictive: applied, then recorded).
      const id = String(req.params.id);
      const n = sq.db.prepare("UPDATE plan_attempts SET state = 'cancelled', error = 'cancelled', verifier_sealed = NULL, device_sealed = NULL WHERE id = ? AND state NOT IN ('done', 'failed', 'expired', 'cancelled')").run(id).changes;
      if (!n) throw new SquareError('NOT_FOUND', 'That sign-in isn’t under way.');
      try {
        dropIncoming(sq, id);
        // A device sign-in's grant goes with it (rc2-21).
        dropDevice(sq, id);
      } catch {
        // not an attempt id: nothing staged
      }
      sq.logAfterRestrictive({ type: 'plan.sign_in_cancelled', actor: req.owner!.id, chain: [req.owner!.id], subject: null, payload: { attempt: id } });
      return { cancelled: true };
    }),
  );
  r.post(
    '/api/v1/plan/credentials',
    h<OwnerReq>((req) => {
      // The card's own import: a fresh proof again, for the attempt the owner started (not one bound to a helper).
      requireFresh(req.session);
      return acceptUpload(sq, req.body, { helper: null, actor: req.owner!.id });
    }),
  );
  r.post(
    '/api/v1/plan/confirm',
    h<OwnerReq>((req) => {
      const b = z.object({ attempt: z.string().regex(/^pla_[0-9a-z]{26}$/), use: z.boolean() }).strict().safeParse(req.body);
      if (!b.success) throw new SquareError('INVALID_REQUEST', 'Name the sign-in and say whether to use it.');
      const a = sq.db.prepare("SELECT id, account_label FROM plan_attempts WHERE id = ? AND state = 'awaiting_confirm' AND gen = ? AND expires_ms > ?").get(b.data.attempt, planGen(sq), sq.now()) as { id: string; account_label: string | null } | undefined;
      if (!a) throw new SquareError('CONFLICT', 'That sign-in is no longer waiting for you. Sign in again.');
      // Never an account the owner can't tell apart (QC-b2-rc-23).
      if (b.data.use && !a.account_label) throw new SquareError('CONFLICT', 'OpenAI didn’t say which account this is, so it can’t be used. Sign in again.');
      if (b.data.use) {
        // Using an account is admitted to history first (QC-b2-24); the worker adopts it on its next pass.
        sq.assertMayExpand();
        sq.log({ type: 'plan.account_confirmed', actor: req.owner!.id, chain: [req.owner!.id], subject: null, payload: { attempt: a.id } });
        sq.db.prepare("UPDATE plan_attempts SET state = 'done' WHERE id = ? AND state = 'awaiting_confirm'").run(a.id);
      } else {
        sq.db.prepare("UPDATE plan_attempts SET state = 'cancelled', error = 'refused' WHERE id = ?").run(a.id);
        sq.logAfterRestrictive({ type: 'plan.account_refused', actor: req.owner!.id, chain: [req.owner!.id], subject: null, payload: { attempt: a.id } });
      }
      return { confirmed: b.data.use };
    }),
  );
  r.post(
    '/api/v1/plan/sign-out',
    h<OwnerReq>((req) => {
      // Restrictive: applied at once, whatever history's state. Every pending sign-in of this session ends with it
      // (QC-b2-23); the worker revokes and forgets the tokens.
      setSetting(sq.db, PLAN.signOut, '1');
      endAttempts(sq, 'cancelled');
      sq.logAfterRestrictive({ type: 'plan.sign_out_asked', actor: req.owner!.id, chain: [req.owner!.id], subject: null, payload: {} });
      return { sign_out_pending: true };
    }),
  );
  r.post(
    '/api/v1/plan/run',
    h<OwnerReq>(async (req) => {
      const b = z.object({ work_ids: z.array(z.string().regex(/^wrk_[a-z0-9]+$/)).min(1).max(20) }).strict().safeParse(req.body);
      if (!b.success) throw new SquareError('INVALID_REQUEST', 'Name the work items to do (20 at most).');
      // Spending the plan on these: admitted to history first (QC-b2-24).
      sq.assertMayExpand();
      sq.log({ type: 'plan.run_asked', actor: req.owner!.id, chain: [req.owner!.id], subject: null, payload: { items: b.data.work_ids.length } });
      // Only recorded (consult M): the worker makes the one claim for each, in turn, and the card shows how each ended.
      const { taken, refused } = enqueueRun(sq, b.data.work_ids);
      return { accepted: taken, refused, queued: runQueue(sq).length };
    }),
  );
  r.post(
    '/api/v1/plan/route-only',
    h<OwnerReq>(async (req) => {
      // "Only my plan does this" (QC-b2-10): the Bank's own routing names the built-in assistant alone for the
      // task, so OpenRouter (paid) no longer takes what the plan leaves. It can also give the built-in assistant a task it
      // couldn't take before, so it is admitted to history first (QC-b2-rc-19).
      const b = z.object({ task: z.string().max(40) }).strict().safeParse(req.body);
      if (!b.success || !PLAN_TASKS.includes(b.data.task)) throw new SquareError('INVALID_REQUEST', 'Name a task the plan does.');
      const me = getSetting(sq.db, PLAN.principal);
      if (!sq.bank || !me) throw new SquareError('CONFLICT', 'Sign in to your ChatGPT plan first.');
      // A limited connection is left out of a route for items with the owner's context, and a route left empty is
      // anyone's: TensorBank couldn't keep the task for the plan alone (rc3-2; consult 3, the owner's default).
      // Only what the card could then claim (provenPlanOnly): the connection known to have no read limits.
      const limits = await planLimits(sq, me);
      if (limits !== 'none') throw new SquareError('CONFLICT', limits === 'limited' ? 'Your plan’s TensorBank connection has read limits, so TensorBank can’t keep this work for your plan alone. Remove the limits in TensorBank’s Access screen first.' : 'TensorBank didn’t answer about read limits, so this can’t be promised: try again.');
      // The session as it is after that wait (rc4-6).
      if (!sessionLive(req)()) throw new SquareError('UNAUTHENTICATED', 'Sign in again.');
      sq.assertMayExpand();
      sq.log({ type: 'plan.routed_to_plan', actor: req.owner!.id, chain: [req.owner!.id], subject: null, payload: { task: b.data.task } });
      const out = await sq.bank.admin('PUT', `/workers/${b.data.task}`, { workers: [me], fallback_minutes: 60 });
      // What TensorBank kept, read back: success only when the route is now the plan's alone (rc5-2).
      const back = out.status === 200 ? await sq.bank.admin('GET', '/workers').catch(() => null) : null;
      const kept = back?.status === 200 ? ((back.body as { tasks?: { task: string; route?: { workers?: unknown } }[] } | null)?.tasks ?? []).find((x) => x.task === b.data.task)?.route?.workers : null;
      if (!Array.isArray(kept) || kept.length !== 1 || kept[0] !== me) {
        sq.logAfterRestrictive({ type: 'plan.route_only_failed', actor: req.owner!.id, chain: [req.owner!.id], subject: null, payload: { task: b.data.task } });
        throw new SquareError('CONFLICT', 'TensorBank didn’t take that routing. Set it in TensorBank’s Workers screen.');
      }
      return { task: b.data.task, plan_only: true };
    }),
  );
  r.use('/api/v1/plan', (_req, res) => void res.status(404).json({ error: 'NOT_FOUND', message: 'No such plan route.' }));
  return r;
}

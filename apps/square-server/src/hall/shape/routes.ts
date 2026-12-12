import type { Request, Response, Router } from 'express';
import * as z from 'zod';
import { httpStatusFor, isSquareError, SquareError } from '@tensorsquare/contracts';
import type { OwnerReq } from '../../api.js';
import { requireFresh } from '../../auth/sessions.js';
import { listPrincipals } from '../../principals.js';
import type { Square } from '../../square.js';
import { applyPlan, deletePlan, planRow, previewPlan, retirePlan, savePlan, undoPlan, undoPreview, versionRow, type Preview, type UndoView } from './apply.js';
import { attachmentDrift, draftFromMap, planDrift } from './drift.js';
import { ladderRunsPage, ladderThreads, ladderView, lowerRung, markLadderRun, raiseRung } from './ladder.js';
import { endRunByOwner, judgeRun, loopRow, runsToday, setLoopState, startRun, type LoopRow, type RunRow } from './loops.js';
import { agentOf, assertNoCredentials, checkPlan, LOOP_DEFAULTS, OUTSIDE_KINDS, parseDoc, RUNG_LIMITS, TEMPLATES, type PlanDoc } from './plan.js';
import { draftFromTemplate, pick, TEMPLATE_INFO } from './templates.js';
import { hallShapeToday, noteShape } from './today.js';

// The Hall's plans, over the owner API (plans, versions, preview, apply, undo; loops; ladders), mounted inside
// hall/routes.ts's router, so the Hall's gate holds for every one: the Hall on, the owner's session, the CSRF token and
// this Square's own page on a change, an agent's key refused with 403 (H-1). Inputs checked with zod; lists bounded.

function h(fn: (req: OwnerReq, res: Response) => unknown | Promise<unknown>) {
  return (req: OwnerReq, res: Response) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .then((out) => {
        if (!res.headersSent && out !== undefined) res.json(out);
      })
      .catch((e: unknown) => {
        if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message, ...(e.retryAfterSec !== undefined ? { retry_after_sec: e.retryAfterSec } : {}) });
        console.error(JSON.stringify({ level: 'error', msg: 'hall plans api', error: e instanceof Error ? e.name : 'unknown' }));
        res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong.' });
      });
  };
}

function body<T>(schema: z.ZodType<T>, req: Request): T {
  const r = schema.safeParse(req.body ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw new SquareError('INVALID_REQUEST', i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'Invalid request');
  }
  return r.data;
}

const fresh = (req: OwnerReq) => () => requireFresh(req.session);
const param = (req: Request, k: string): string => {
  const v = req.params[k];
  if (typeof v !== 'string' || v.length === 0 || v.length > 80) throw new SquareError('NOT_FOUND', 'Not found.');
  return v;
};

const NewPlan = z.discriminatedUnion('from', [
  z.object({ from: z.literal('template'), template: z.enum(TEMPLATES), agents: z.array(z.string().max(40)).max(12).default([]), name: z.string().trim().min(1).max(80).optional() }).strict(),
  z.object({ from: z.literal('map') }).strict(),
]);
/** A save names the revision its edits began from (QC-h3-10). */
const SavePlan = z.object({ doc: z.unknown(), rev: z.number().int().min(1) }).strict();
const Apply = z.object({ version: z.number().int().min(1), digest: z.string().regex(/^[0-9a-f]{32}$/) }).strict();
const RunNow = z.object({ text: z.string().max(4000).optional() }).strict();
const LoopState = z.object({ state: z.enum(['active', 'paused']) }).strict();
const EndRun = z.object({ how: z.enum(['done', 'stop']) }).strict();
const Verdict = z.object({ verdict: z.enum(['good', 'failed']) }).strict();
const Mark = z.object({ thread_id: z.string().min(1).max(40), verified: z.boolean() }).strict();
const RunsQuery = z
  .object({
    before: z.string().regex(/^\d{1,15}:[a-z0-9_]{1,40}$/).optional(),
    limit: z.string().regex(/^\d{1,2}$/).transform(Number).optional(),
  })
  .strict();

// QC-ab4-18: a ladder's runs at its rung, a page at a time (before: the cursor the last page gave, time:order).
const LadderRunsQuery = z
  .object({
    before: z.string().regex(/^\d{1,15}:\d{1,15}$/).optional(),
    limit: z.string().regex(/^\d{1,2}$/).transform(Number).optional(),
  })
  .strict();

/** One plan's summary for the list. */
function summary(sq: Square, p: { id: string; name: string; template: string; state: string; latest_version: number; rev: number; active_version: number | null; updated_ms: number }) {
  const v = versionRow(sq, p.id, p.latest_version);
  const doc = v ? (JSON.parse(v.doc) as PlanDoc) : null;
  const agents = doc ? [...agentOf(doc).values()].map((id) => sq.db.prepare('SELECT name FROM principals WHERE id = ?').get(id) as { name: string } | undefined).filter(Boolean).map((x) => x!.name) : [];
  return {
    id: p.id,
    name: p.name,
    template: p.template,
    template_name: TEMPLATE_INFO[p.template as keyof typeof TEMPLATE_INFO]?.name ?? p.template,
    state: p.state,
    version: p.latest_version,
    rev: p.rev,
    active_version: p.active_version,
    changed_since_applied: p.state === 'active' && p.active_version !== p.latest_version,
    updated_ms: p.updated_ms,
    agents,
    roles_unfilled: doc ? doc.nodes.filter((n) => n.who.kind === 'role').length : 0,
    loops: doc?.loops.length ?? 0,
  };
}

type RunJoined = RunRow & { turns_used: number | null; turns_allowed: number | null; deadline_ms: number | null; title: string | null };
const RUN_SELECT = 'SELECT r.*, c.turns_used, c.turns_allowed, c.deadline_ms, t.title FROM hall_loop_runs r LEFT JOIN hall_thread_caps c ON c.thread_id = r.thread_id AND c.ref_id = r.id LEFT JOIN threads t ON t.id = r.thread_id';
const nameOf = (sq: Square, id: string) => (sq.db.prepare('SELECT name FROM principals WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? 'a removed agent';

/** One run as the run log shows it, with who took part as the run began (QC-h3-2). */
function runView(sq: Square, r: RunJoined) {
  return {
    id: r.id,
    loop_id: r.loop_id,
    plan_id: r.plan_id,
    thread_id: r.thread_id,
    title: r.title,
    writer: { id: r.writer_id, name: nameOf(sq, r.writer_id) },
    reviewer: { id: r.reviewer_id, name: nameOf(sq, r.reviewer_id) },
    stop: r.stop,
    started_by: r.started_by,
    started_ms: r.started_ms,
    ended_ms: r.ended_ms,
    end_reason: r.end_reason,
    verdict: r.verdict,
    turns_used: r.turns_used,
    turns_allowed: r.turns_allowed,
    deadline_ms: r.deadline_ms,
  };
}

export const RUN_PAGE = 10;

/**
 * A loop's run log, newest first, a page at a time (QC-h3-15): every run can be opened, however many there are. The
 * cursor is the last row's start and id.
 */
export function runsPage(sq: Square, loopId: string, opts: { before?: { ms: number; id: string }; limit?: number } = {}) {
  const limit = Math.max(1, Math.min(50, opts.limit ?? RUN_PAGE));
  const rows = (
    opts.before
      ? sq.db.prepare(`${RUN_SELECT} WHERE r.loop_id = ? AND (r.started_ms < ? OR (r.started_ms = ? AND r.id < ?)) ORDER BY r.started_ms DESC, r.id DESC LIMIT ?`).all(loopId, opts.before.ms, opts.before.ms, opts.before.id, limit + 1)
      : sq.db.prepare(`${RUN_SELECT} WHERE r.loop_id = ? ORDER BY r.started_ms DESC, r.id DESC LIMIT ?`).all(loopId, limit + 1)
  ) as RunJoined[];
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return { runs: page.map((r) => runView(sq, r)), next: rows.length > limit && last ? `${last.started_ms}:${last.id}` : null };
}

/** One run, for its own page and for links from Today (QC-h3-15). */
export function runDetail(sq: Square, runId: string) {
  const r = typeof runId === 'string' && runId.length <= 40 ? (sq.db.prepare(`${RUN_SELECT} WHERE r.id = ?`).get(runId) as RunJoined | undefined) : undefined;
  if (!r) throw new SquareError('NOT_FOUND', 'No such run.');
  const loop = sq.db.prepare('SELECT label FROM hall_plan_loops WHERE id = ?').get(r.loop_id) as { label: string } | undefined;
  return { run: { ...runView(sq, r), members: (JSON.parse(r.members) as string[]).map((id) => ({ id, name: nameOf(sq, id) })), loop_label: loop?.label ?? null } };
}

function loopView(sq: Square, l: LoopRow) {
  const name = (id: string) => nameOf(sq, id);
  const first = runsPage(sq, l.id);
  return {
    id: l.id,
    label: l.label,
    writer: { id: l.writer_id, name: name(l.writer_id) },
    reviewer: { id: l.reviewer_id, name: name(l.reviewer_id) },
    members: (JSON.parse(l.members) as string[]).map((id) => ({ id, name: name(id) })),
    stop: l.stop,
    round_cap: l.round_cap,
    minutes_cap: l.minutes_cap,
    daily_cap: l.daily_cap,
    runs_today: runsToday(sq, l.id, sq.now()),
    wake: l.wake,
    wake_at: l.wake_at,
    next_ms: l.next_ms,
    step_down: !!l.step_down,
    state: l.state,
    paused_ms: l.paused_ms,
    runs: first.runs,
    runs_next: first.next,
  };
}

export async function planDetail(sq: Square, id: string) {
  const p = planRow(sq, id);
  if (!p) throw new SquareError('NOT_FOUND', 'No such plan.');
  const latest = versionRow(sq, id, p.latest_version)!;
  const doc = JSON.parse(latest.doc) as PlanDoc;
  const activeDoc = p.active_version ? (JSON.parse(versionRow(sq, id, p.active_version)!.doc) as PlanDoc) : null;
  const versions = sq.db.prepare('SELECT version, saved_ms, applied_ms, undone_ms FROM hall_plan_versions WHERE plan_id = ? ORDER BY version DESC LIMIT 20').all(id);
  const check = checkPlan(sq, doc, { forApply: true });
  let preview: Preview | null = null;
  let previewError: string | null = null;
  // Any version that isn't the one in force may be applied: a draft, or one undone (QC-h3-14).
  if (p.state !== 'retired' && p.active_version !== p.latest_version) {
    try {
      preview = previewPlan(sq, id);
    } catch (e) {
      previewError = isSquareError(e) ? e.message : 'The preview couldn’t be worked out.';
    }
  }
  let undo: (UndoView & { version: number }) | null = null;
  if (p.state === 'active') undo = undoPreview(sq, id);
  const loops = (sq.db.prepare('SELECT * FROM hall_plan_loops WHERE plan_id = ? ORDER BY label').all(id) as LoopRow[]).map((l) => loopView(sq, l));
  const attach = activeDoc ? await attachmentDrift(sq, activeDoc) : { items: [], unread: false };
  const ladders = (sq.db.prepare('SELECT agent_id FROM hall_ladders WHERE plan_id = ?').all(id) as { agent_id: string }[]).map((l) => ({ ...ladderView(sq, l.agent_id)!, threads: ladderThreads(sq, l.agent_id) }));
  return {
    plan: summary(sq, p),
    doc,
    active_doc: activeDoc,
    versions,
    check,
    preview,
    preview_error: previewError,
    undo,
    drift: [...(activeDoc ? planDrift(sq, id, activeDoc) : []), ...attach.items],
    // TensorBank couldn't be read (or not all of it) for the records hand-offs attached: said, not hidden (QC-h3-12).
    drift_unread: attach.unread,
    loops,
    ladders,
    rung_limits: RUNG_LIMITS,
    loop_defaults: LOOP_DEFAULTS,
    today: hallShapeToday(sq).filter((t) => t.href.startsWith(`/hall/plans/${id}?`)),
  };
}

/** The agents a plan may name, with what the editor needs to keep its sliders within their caps. */
function roster(sq: Square) {
  return listPrincipals(sq.db)
    .filter((p) => p.status !== 'removed' && p.kind !== 'owner' && p.kind !== 'member')
    .map((p) => ({ id: p.id, name: p.name, vendor: p.vendor, kind: p.kind, role: p.role ?? null, status: p.status, outside: (OUTSIDE_KINDS as readonly string[]).includes(p.kind) }));
}

/** The pairs' stops now, for the editor ("now: It goes straight through"). */
function liveStops(sq: Square) {
  const out: Record<string, number> = {};
  const agents = listPrincipals(sq.db).filter((p) => p.status !== 'removed' && p.kind !== 'owner' && p.kind !== 'member');
  if (agents.length > 40) return out;
  for (const a of agents)
    for (const b of agents) {
      if (a.id === b.id) continue;
      const m = sq.effectiveMediation(a.id, b.id);
      if (m) out[`${a.id}>${b.id}`] = { owner_edits: 1, hold: 2, auto_redact: 3, pass_through: 4 }[m.mode];
    }
  return out;
}

export function registerShapeRoutes(r: Router, sq: Square): void {
  r.get(
    '/api/v1/hall/plans',
    h(() => {
      const plans = sq.db.prepare("SELECT * FROM hall_plans ORDER BY CASE state WHEN 'active' THEN 0 WHEN 'draft' THEN 1 ELSE 2 END, updated_ms DESC LIMIT 100").all() as Parameters<typeof summary>[1][];
      const traffic = !!sq.db.prepare("SELECT 1 FROM hall_edge_days WHERE kind IN ('ask','post','handoff') LIMIT 1").get();
      return { plans: plans.map((p) => summary(sq, p)), templates: Object.values(TEMPLATE_INFO).sort((a, b) => a.rank - b.rank), from_map: traffic, roster: roster(sq) };
    }),
  );
  r.get(
    '/api/v1/hall/plans/pick',
    h((req) => {
      const q = req.query;
      const agents = Number(q.agents);
      if (![1, 2, 3].includes(agents)) throw new SquareError('INVALID_REQUEST', 'agents: 1, 2 or 3');
      return pick({ agents: agents as 1 | 2 | 3, check: q.check === 'yes', repeats: q.repeats === 'yes' });
    }),
  );
  r.post(
    '/api/v1/hall/plans',
    h((req) => {
      const b = body(NewPlan, req);
      const doc = b.from === 'map' ? draftFromMap(sq) : draftFromTemplate(sq, b.template, b.agents, b.name);
      if (b.from === 'map' && doc.edges.length === 0) throw new SquareError('CONFLICT', 'There is no traffic between your agents in the last 30 days to make a plan from.');
      // A new draft never widens (it starts no looser than now), so it needs no fresh confirmation.
      return savePlan(sq, req.owner!, { doc }, { confirm: () => undefined });
    }),
  );
  r.get('/api/v1/hall/plans/:id', h(async (req) => ({ ...(await planDetail(sq, param(req, 'id'))), roster: roster(sq), live_stops: liveStops(sq) })));
  r.put(
    '/api/v1/hall/plans/:id',
    h((req) => {
      assertNoCredentials(req.body); // QC-b6-5: before the envelope's own diagnostics, too
      const b = body(SavePlan, req);
      return savePlan(sq, req.owner!, { planId: param(req, 'id'), doc: parseDoc(b.doc), expectRev: b.rev }, { confirm: fresh(req) });
    }),
  );
  r.delete('/api/v1/hall/plans/:id', h((req) => deletePlan(sq, req.owner!, param(req, 'id'))));
  r.get('/api/v1/hall/plans/:id/preview', h((req) => previewPlan(sq, param(req, 'id'))));
  r.post('/api/v1/hall/plans/:id/apply', h((req) => applyPlan(sq, req.owner!, param(req, 'id'), body(Apply, req), { confirm: fresh(req) })));
  r.post('/api/v1/hall/plans/:id/undo', h((req) => undoPlan(sq, req.owner!, param(req, 'id'), { confirm: fresh(req) })));
  r.post('/api/v1/hall/plans/:id/retire', h((req) => retirePlan(sq, req.owner!, param(req, 'id'), { confirm: fresh(req) })));
  r.post('/api/v1/hall/plans/:id/noted', h((req) => noteShape(sq, req.owner!, param(req, 'id'))));

  r.post(
    '/api/v1/hall/loops/:id/run',
    h((req) => {
      const b = body(RunNow, req);
      const id = param(req, 'id');
      if (!loopRow(sq, id)) throw new SquareError('NOT_FOUND', 'No such loop.');
      return startRun(sq, req.owner!, id, { text: b.text, by: 'owner' });
    }),
  );
  r.post('/api/v1/hall/loops/:id/state', h((req) => setLoopState(sq, req.owner!, param(req, 'id'), body(LoopState, req).state, { confirm: fresh(req) })));
  r.get(
    '/api/v1/hall/loops/:id/runs',
    h((req) => {
      const id = param(req, 'id');
      if (!loopRow(sq, id) && !sq.db.prepare('SELECT 1 FROM hall_loop_runs WHERE loop_id = ? LIMIT 1').get(id)) throw new SquareError('NOT_FOUND', 'No such loop.');
      const q = RunsQuery.safeParse(req.query);
      if (!q.success) throw new SquareError('INVALID_REQUEST', 'before is a cursor the run log gave; limit is 1 to 50.');
      const [ms, rid] = q.data.before ? (q.data.before.split(':') as [string, string]) : [];
      return runsPage(sq, id, { before: ms && rid ? { ms: Number(ms), id: rid } : undefined, limit: q.data.limit });
    }),
  );
  r.get('/api/v1/hall/loop-runs/:id', h((req) => runDetail(sq, param(req, 'id'))));
  r.post('/api/v1/hall/loop-runs/:id/end', h((req) => endRunByOwner(sq, req.owner!, param(req, 'id'), body(EndRun, req).how)));
  r.post('/api/v1/hall/loop-runs/:id/verdict', h((req) => judgeRun(sq, req.owner!, param(req, 'id'), body(Verdict, req).verdict)));
  r.post(
    '/api/v1/hall/ladders/:agent/marks',
    h((req) => {
      const b = body(Mark, req);
      return markLadderRun(sq, req.owner!, param(req, 'agent'), b.thread_id, b.verified);
    }),
  );
  r.get(
    '/api/v1/hall/ladders/:agent/runs',
    h((req) => {
      const q = LadderRunsQuery.safeParse(req.query);
      if (!q.success) throw new SquareError('INVALID_REQUEST', 'before is a cursor the ladder gave; limit is 1 to 50.');
      const [ms, rid] = q.data.before ? q.data.before.split(':').map(Number) : [];
      return ladderRunsPage(sq, param(req, 'agent'), { before: ms !== undefined && rid !== undefined ? { ms, rid } : undefined, limit: q.data.limit });
    }),
  );
  r.post('/api/v1/hall/ladders/:agent/raise', h((req) => raiseRung(sq, req.owner!, param(req, 'agent'), { confirm: fresh(req) })));
  r.post('/api/v1/hall/ladders/:agent/lower', h((req) => lowerRung(sq, req.owner!, param(req, 'agent'))));
}

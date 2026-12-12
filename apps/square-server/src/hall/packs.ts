import type { Request, Response, Router } from 'express';
import * as z from 'zod';
import { httpStatusFor, isSquareError, SquareError } from '@tensorsquare/contracts';
import { findSecrets, redactSecrets } from '@tensorsquare/policy';
import type { OwnerReq } from '../api.js';
import { requireFresh } from '../auth/sessions.js';
import { getPrincipal, type Principal } from '../principals.js';
import type { Square } from '../square.js';
import { Check } from './bench/checks.js';
import { createTask, heldOut, LIMITS, Skill, type TaskRow } from './bench/tasks.js';
import { planRow, savePlan, versionRow } from './shape/apply.js';
import { assertPlan, PlanDocSchema, type PlanDoc } from './shape/plan.js';

// Hall packs (AC-H43; H8): a plan, its contracts and some bench tasks as one portable file.
// Nothing in a pack only makes sense in this Square, and nothing in it is secret:
//  - every agent becomes a role named after it (the owner fills the roles after import); the owner stays the owner;
//  - an edge's project names, a task's TensorBank records and a "hand-off returned" check's agent are left out, and the
//    pack says how many;
//  - every text is screened (anything shaped like a credential redacted), and the finished file is screened again, with
//    a check that no Square id is left in it, before it leaves (fail closed).
// Import makes drafts only: one draft plan, and draft tasks with no agent chosen, in one transaction, after a fresh
// confirmation (H-3). A pack that is malformed, oversized, of another schema, names an agent, or carries anything shaped
// like a credential creates nothing.

export const PACK_SCHEMA = 'hall.pack/1';
export const PACK_LIMITS = { bytes: 256 * 1024, tasks: 50 } as const;
/** A Square id: a short prefix and a 26-character ULID (newId). None may be left in a pack. */
const SQUARE_ID = /\b[a-z]{2,10}_[0-9a-z]{26}\b/;

const PackCheck = Check.refine((c) => c.kind !== 'handoff_returned', 'a pack’s checks name no agent');
const PackTask = z
  .object({
    title: z.string().trim().min(1).max(LIMITS.title),
    instruction: z.string().trim().min(1).max(LIMITS.instruction),
    good_result: z.string().trim().max(LIMITS.good).default(''),
    checks: z.array(PackCheck).max(8).default([]),
    skill: Skill.nullable().default(null),
    held_out: z.boolean().default(false),
    /** The plan node the task goes to, if it is one of the plan's (a role after import). */
    node: z.string().max(24).nullable().default(null),
  })
  .strict();
const PackPlan = PlanDocSchema.refine((d) => d.nodes.every((n) => n.who.kind !== 'agent'), 'a pack’s plan names roles, never agents');
const Pack = z
  .object({
    schema: z.literal(PACK_SCHEMA),
    name: z.string().trim().min(1).max(80),
    made: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    plan: PackPlan,
    tasks: z.array(PackTask).max(PACK_LIMITS.tasks),
    left_out: z.record(z.string().max(40), z.number().int().min(0).max(100_000)).default({}),
  })
  .strict();
export type HallPack = z.infer<typeof Pack>;

const nameOf = (sq: Square, id: string) => getPrincipal(sq.db, id)?.name ?? 'An agent';

/** The pack for a plan (its latest saved version) and, if asked, bench tasks. */
export function exportPack(sq: Square, owner: Principal, planId: string, opts: { tasks: 'none' | 'plan' | 'all' }): HallPack {
  const p = planRow(sq, planId);
  if (!p) throw new SquareError('NOT_FOUND', 'No such plan.');
  const doc = JSON.parse(versionRow(sq, p.id, p.latest_version)!.doc) as PlanDoc;
  const left = { agents_made_roles: 0, project_names: 0, task_records: 0, task_agents: 0, handoff_checks: 0, redacted: 0, held_out_tasks: 0 };
  const clean = (s: string) => {
    if (!findSecrets(s).length) return s;
    left.redacted++;
    return redactSecrets(s).body;
  };
  // Agents become roles named after them (unique within the plan: a second "Codex" is "Codex 2").
  const used = new Map<string, number>();
  const roleFor = new Map<string, string>();
  const nodes = doc.nodes.map((n) => {
    if (n.who.kind === 'owner') return { ...n };
    let role = n.who.kind === 'role' ? n.who.role : nameOf(sq, n.who.agent_id);
    if (n.who.kind === 'agent') left.agents_made_roles++;
    role = clean(role).slice(0, 60);
    const k = role.toLowerCase();
    const seen = used.get(k) ?? 0;
    used.set(k, seen + 1);
    if (seen) role = `${role.slice(0, 56)} ${seen + 1}`;
    if (n.who.kind === 'agent') roleFor.set(n.who.agent_id, n.id);
    return { ...n, who: { kind: 'role' as const, role } };
  });
  const edges = doc.edges.map((e) => {
    left.project_names += e.context.projects.length;
    return { ...e, context: { ...e.context, projects: [] } };
  });
  const plan: PlanDoc = { ...doc, name: clean(doc.name), notes: clean(doc.notes), nodes, edges, loops: doc.loops.map((l) => ({ ...l, label: clean(l.label), brief: clean(l.brief) })) };
  const nodeAgents = new Set(roleFor.keys());
  const reserved = heldOut(sq.db);
  const rows =
    opts.tasks === 'none'
      ? []
      : (sq.db.prepare("SELECT * FROM hall_tasks WHERE state != 'archived' ORDER BY created_at, id LIMIT ?").all(PACK_LIMITS.tasks * 20) as TaskRow[])
          .filter((t) => opts.tasks === 'all' || (t.entry_id !== null && nodeAgents.has(t.entry_id)))
          // QC-h8-7: a task an experiment holds out (until its final score) never leaves in a pack: left out, and counted.
          .filter((t) => (reserved.hides(t.id) ? (left.held_out_tasks++, false) : true))
          .slice(0, PACK_LIMITS.tasks);
  const tasks = rows.map((t) => {
    const records = JSON.parse(t.records) as string[];
    const others = JSON.parse(t.others) as string[];
    const checks = (JSON.parse(t.checks) as Check[]).filter((c): c is Exclude<Check, { kind: 'handoff_returned' }> => {
      if (c.kind !== 'handoff_returned') return true;
      left.handoff_checks++;
      return false;
    });
    left.task_records += records.length;
    left.task_agents += others.length + (t.entry_id && !roleFor.has(t.entry_id) ? 1 : 0);
    return { title: clean(t.title), instruction: clean(t.instruction), good_result: clean(t.good_result), checks, skill: t.skill, held_out: !!t.held_out, node: t.entry_id ? (roleFor.get(t.entry_id) ?? null) : null };
  });
  const pack: HallPack = { schema: PACK_SCHEMA, name: plan.name, made: new Date(sq.now()).toISOString().slice(0, 10), plan, tasks, left_out: Object.fromEntries(Object.entries(left).filter(([, n]) => n > 0)) };
  // Fail closed: the finished file is checked as a whole, as it will leave.
  const text = JSON.stringify(pack);
  if (findSecrets(text).length || SQUARE_ID.test(text)) throw new SquareError('CONFLICT', 'This plan couldn’t be packed without something private in it. Nothing was exported.');
  // QC-h8-8: in UTF-8 bytes, as the file is downloaded (compact, exactly this text) and read back.
  if (Buffer.byteLength(text, 'utf8') > PACK_LIMITS.bytes) throw new SquareError('CONFLICT', 'This pack would be larger than 256 KB: choose fewer tasks.');
  Pack.parse(pack);
  sq.db.transaction(() => sq.log({ type: 'hall.pack_exported', actor: owner.id, chain: [owner.id], subject: p.id, payload: { plan: p.id, version: p.latest_version, tasks: tasks.length, left_out: pack.left_out } })).immediate();
  return pack;
}

/** A pack checked as a whole: its shape, its size, its words, its plan. Nothing is written. */
export function readPack(sq: Square, raw: unknown): HallPack {
  let text: string;
  try {
    text = JSON.stringify(raw ?? null);
  } catch {
    throw new SquareError('INVALID_REQUEST', 'That isn’t a Hall pack.');
  }
  if (Buffer.byteLength(text, 'utf8') > PACK_LIMITS.bytes) throw new SquareError('INVALID_REQUEST', 'That pack is larger than 256 KB: nothing was imported.');
  if ((raw as { schema?: unknown } | null)?.schema !== PACK_SCHEMA) throw new SquareError('INVALID_REQUEST', `That isn’t a Hall pack (${PACK_SCHEMA}): nothing was imported.`);
  // Screened whole first (QC-b5-8): a diagnostic below names a place in the pack (a key, a path), so nothing reaches one
  // before every key and value has been screened.
  if (findSecrets(text).length) throw new SquareError('INVALID_REQUEST', 'That pack contains something shaped like a password, key or token: nothing was imported.');
  if (SQUARE_ID.test(text)) throw new SquareError('INVALID_REQUEST', 'That pack names something from another Square: nothing was imported.');
  const r = Pack.safeParse(raw);
  if (!r.success) {
    const i = r.error.issues[0];
    const where = i ? (i.path.join('.') || 'pack').slice(0, 80) : '';
    throw new SquareError('INVALID_REQUEST', `That pack isn’t valid (${i ? `${where}: ${i.message.slice(0, 120)}` : 'its shape'}): nothing was imported.`);
  }
  const nodes = new Set(r.data.plan.nodes.map((n) => n.id));
  if (r.data.tasks.some((t) => t.node !== null && !nodes.has(t.node))) throw new SquareError('INVALID_REQUEST', 'A task in that pack goes to a node its plan doesn’t have: nothing was imported.');
  assertPlan(sq, r.data.plan);
  return r.data;
}

/** What a pack holds, in words for the owner before importing. */
export function previewPack(sq: Square, raw: unknown) {
  const p = readPack(sq, raw);
  const role = new Map(p.plan.nodes.map((n) => [n.id, n.who.kind === 'role' ? n.who.role : 'you']));
  return {
    name: p.name,
    made: p.made,
    roles: p.plan.nodes.flatMap((n) => (n.who.kind === 'role' ? [n.who.role] : [])),
    lines: p.plan.edges.length,
    loops: p.plan.loops.length,
    tasks: p.tasks.map((t) => ({ title: t.title, for: t.node ? (role.get(t.node) ?? null) : null, held_out: t.held_out })),
    left_out: p.left_out,
  };
}

/** Imports a pack as drafts: a draft plan whose roles the owner fills, and draft tasks with no agent chosen. */
export function importPack(sq: Square, owner: Principal, raw: unknown, opts: { confirm: () => void }): { plan_id: string; task_ids: string[]; roles: string[] } {
  const p = readPack(sq, raw);
  opts.confirm();
  const taken = (n: string) => !!sq.db.prepare("SELECT 1 FROM hall_plans WHERE name = ? AND state != 'retired' LIMIT 1").get(n);
  const name = taken(p.plan.name) ? `${p.plan.name.slice(0, 69)} (imported)` : p.plan.name;
  return sq.db
    .transaction(() => {
      const saved = savePlan(sq, owner, { doc: { ...p.plan, name } }, { confirm: opts.confirm });
      const task_ids = p.tasks.map((t) => createTask(sq, owner, { title: t.title, instruction: t.instruction, entry_id: null, good_result: t.good_result, checks: t.checks, skill: t.skill, held_out: t.held_out, state: 'draft' }).id);
      sq.log({ type: 'hall.pack_imported', actor: owner.id, chain: [owner.id], subject: saved.id, payload: { plan: saved.id, tasks: task_ids.length, name } });
      return { plan_id: saved.id, task_ids, roles: p.plan.nodes.flatMap((n) => (n.who.kind === 'role' ? [n.who.role] : [])) };
    })
    .immediate();
}

// ---- Routes (on the Hall's router: the Hall on, the owner's session, CSRF, agents refused: H-1) -------------------------

function h(fn: (req: OwnerReq, res: Response) => unknown) {
  return (req: OwnerReq, res: Response) => {
    try {
      const out = fn(req, res);
      if (!res.headersSent && out !== undefined) res.json(out);
    } catch (e) {
      if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
      console.error(JSON.stringify({ level: 'error', msg: 'hall packs api', error: e instanceof Error ? e.name : 'unknown' }));
      res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong.' });
    }
  };
}
const ExportQuery = z.object({ plan: z.string().min(1).max(40), tasks: z.enum(['none', 'plan', 'all']).default('plan') }).strict();
const PackBody = z.object({ pack: z.unknown() }).strict();
const packOf = (req: Request) => {
  const r = PackBody.safeParse(req.body ?? {});
  if (!r.success) throw new SquareError('INVALID_REQUEST', 'Send the pack as { pack }.');
  return r.data.pack;
};

export function packRoutes(r: Router, sq: Square): void {
  r.get(
    '/api/v1/hall/packs/export',
    h((req, res) => {
      const q = ExportQuery.safeParse(req.query);
      if (!q.success) throw new SquareError('INVALID_REQUEST', 'Name the plan to export, and which tasks (none, plan or all).');
      const pack = exportPack(sq, req.owner!, q.data.plan, { tasks: q.data.tasks });
      const slug = pack.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'plan';
      res.set('Content-Disposition', `attachment; filename="hall-pack-${slug}.json"`);
      return pack;
    }),
  );
  r.post('/api/v1/hall/packs/preview', h((req) => previewPack(sq, packOf(req))));
  r.post('/api/v1/hall/packs/import', h((req) => importPack(sq, req.owner!, packOf(req), { confirm: () => requireFresh(req.session) })));
}

import { getPrincipal } from '../../principals.js';
import type { Square } from '../../square.js';
import { DAY_MS } from '../ingest.js';
import { rangeOf } from '../see/map.js';
import { desired } from './apply.js';
import { agentOf, edgeCap, liveStop, STOP_WORDS, stopOf, type PlanDoc, type PlanEdge, type PlanNode, type Stop } from './plan.js';

// Drift [P] (detector 17): the plan is what the owner intended, the record is what happened. Read from H0's
// day rollups (hall_edge_days: numbers only), never from message text. And "Make a plan from what my agents do now"
//: the last 30 days of real edges as a draft.

export interface DriftItem {
  kind: 'unplanned_edge' | 'mode_changed' | 'wrong_kind' | 'quiet_edge' | 'outside_project';
  says: string;
  /** For the owner to open: the pair's agents. */
  from: string;
  to: string;
  count?: number;
}

const ASKISH = new Set(['ask', 'post']);

interface EdgeSum {
  from_id: string;
  to_id: string;
  kind: string;
  hops: number;
}

/**
 * Totals per pair and kind over one of the map's windows (integration 1): H1's `rangeOf` decides which UTC days a
 * window reads, so "the last 7 days" on a plan's page is the map's 7 days exactly.
 */
function sums(sq: Pick<Square, 'db'>, days: 7 | 30, now: number): EdgeSum[] {
  const range = rangeOf(days === 7 ? '7d' : '30d', now);
  return sq.db.prepare("SELECT from_id, to_id, kind, SUM(hops) AS hops FROM hall_edge_days WHERE day >= ? AND day <= ? AND kind IN ('ask','post','handoff') GROUP BY from_id, to_id, kind").all(range.days[0], range.days[range.days.length - 1]) as EdgeSum[];
}

/** What differs between an active plan and the last 7 days of traffic (and the pair modes in force now). */
export function planDrift(sq: Square, planId: string, doc: PlanDoc, now = sq.now()): DriftItem[] {
  const out: DriftItem[] = [];
  const name = (id: string) => getPrincipal(sq.db, id)?.name ?? 'an agent';
  const d = desired(planId, doc, sq.ownerId());
  const agent = agentOf(doc);
  const inPlan = new Set(agent.values());
  // The pairs the plan covers, either way (a question's answer travels back).
  const covered = new Set<string>();
  const edgeKinds = new Map<string, PlanEdge['kind']>();
  for (const e of doc.edges) {
    const a = agent.get(e.from);
    const b = agent.get(e.to);
    if (!a || !b) continue;
    covered.add(`${a}>${b}`);
    covered.add(`${b}>${a}`);
    edgeKinds.set(`${a}>${b}`, e.kind);
  }
  const week = sums(sq, 7, now);
  const byPair = new Map<string, Map<string, number>>();
  for (const s of week) {
    const k = `${s.from_id}>${s.to_id}`;
    const m = byPair.get(k) ?? new Map<string, number>();
    m.set(s.kind, (m.get(s.kind) ?? 0) + s.hops);
    byPair.set(k, m);
  }
  for (const [k, kinds] of byPair) {
    const [a, b] = k.split('>') as [string, string];
    if (!inPlan.has(a) || !inPlan.has(b)) continue;
    const total = [...kinds.values()].reduce((x, y) => x + y, 0);
    if (!covered.has(k)) {
      out.push({ kind: 'unplanned_edge', from: a, to: b, count: total, says: `${name(a)} sent ${name(b)} ${total} message${total === 1 ? '' : 's'} in the last 7 days, and the plan has no such connection.` });
      continue;
    }
    const planned = edgeKinds.get(k);
    const handoffs = kinds.get('handoff') ?? 0;
    const asks = [...kinds].filter(([kd]) => ASKISH.has(kd)).reduce((x, [, n]) => x + n, 0);
    if (planned === 'consult' && handoffs > 0) out.push({ kind: 'wrong_kind', from: a, to: b, count: handoffs, says: `${name(a)} handed work to ${name(b)} ${handoffs} time${handoffs === 1 ? '' : 's'} in the last 7 days; the plan says ${name(a)} asks and keeps the outcome.` });
    if (planned === 'transfer' && asks > 0 && handoffs === 0) out.push({ kind: 'wrong_kind', from: a, to: b, count: asks, says: `${name(a)} asked ${name(b)} questions ${asks} time${asks === 1 ? '' : 's'} in the last 7 days; the plan says ${name(a)} hands the work over.` });
  }
  // Modes changed outside the plan since it was applied.
  for (const m of d.modes.values()) {
    const now2 = liveStop(sq, m.from, m.to);
    const want = stopOf(m.mode);
    if (now2 !== null && now2 !== want) out.push({ kind: 'mode_changed', from: m.from, to: m.to, says: `${name(m.from)} → ${name(m.to)} is set to “${STOP_WORDS[now2]}”; the plan says “${STOP_WORDS[want]}”. It was changed outside the plan.` });
  }
  // Planned connections with no traffic in 30 days (detector 16's plan half).
  const month = new Set(sums(sq, 30, now).map((s) => `${s.from_id}>${s.to_id}`));
  for (const e of doc.edges) {
    const a = agent.get(e.from);
    const b = agent.get(e.to);
    if (a && b && !month.has(`${a}>${b}`) && !month.has(`${b}>${a}`)) out.push({ kind: 'quiet_edge', from: a, to: b, says: `${name(a)} and ${name(b)} haven’t exchanged anything in 30 days.` });
  }
  return out;
}

/**
 * A draft from the last 30 days of real traffic between the owner's agents (and from the owner): each pair with traffic
 * becomes an edge, a question or a hand-off by what was used most, at the lower of its mode now and the cap of being
 * checked by the owner afterwards (the owner raises "checked by" to allow more). Nothing here widens anything (H-2).
 */
export function draftFromMap(sq: Square, now = sq.now()): PlanDoc {
  const ownerId = sq.ownerId();
  const month = sums(sq, 30, now);
  const pairs = new Map<string, { from: string; to: string; asks: number; handoffs: number; total: number }>();
  for (const s of month) {
    const a = getPrincipal(sq.db, s.from_id);
    const b = getPrincipal(sq.db, s.to_id);
    if (!a || !b || a.status !== 'active' || b.status !== 'active') continue;
    if (b.id === ownerId || b.kind === 'member') continue; // answers and posts to the owner aren't connections to plan
    if (a.kind !== 'agent' && a.id !== ownerId) continue;
    if (b.kind !== 'agent') continue;
    const k = `${a.id}>${b.id}`;
    const p = pairs.get(k) ?? { from: a.id, to: b.id, asks: 0, handoffs: 0, total: 0 };
    if (s.kind === 'handoff') p.handoffs += s.hops;
    else p.asks += s.hops;
    p.total += s.hops;
    pairs.set(k, p);
  }
  const top = [...pairs.values()].sort((x, y) => y.total - x.total).slice(0, 30);
  const ids = new Set<string>();
  for (const p of top) {
    if (p.from !== ownerId) ids.add(p.from);
    ids.add(p.to);
  }
  const agents = [...ids].slice(0, 19);
  const nodeId = new Map<string, string>([[ownerId, 'you']]);
  const nodes: PlanNode[] = [{ id: 'you', who: { kind: 'owner' }, x: 340, y: 50 }];
  agents.forEach((id, i) => {
    const nid = `agent-${i + 1}`;
    nodeId.set(id, nid);
    nodes.push({ id: nid, who: { kind: 'agent', agent_id: id }, x: 60 + Math.round(((i % 4) + 0.5) * 190), y: 170 + Math.floor(i / 4) * 120 });
  });
  const doc: PlanDoc = { schema: 'hall.plan/1', name: 'What my agents do now', notes: '', template: 'chain', nodes, edges: [], loops: [], ladders: [] };
  let n = 0;
  for (const p of top) {
    const from = nodeId.get(p.from);
    const to = nodeId.get(p.to);
    if (!from || !to) continue;
    const e: PlanEdge = { id: `edge-${++n}`, from, to, kind: p.handoffs > p.asks ? 'transfer' : 'consult', context: { thread: 'all', projects: [] }, autonomy: 2, checked_by: 'owner_after', expected_minutes: null, daily_cap: null };
    const live = p.from === ownerId ? 2 : (liveStop(sq, p.from, p.to) ?? 2);
    e.autonomy = Math.min(live, edgeCap(sq, doc, e)) as Stop;
    doc.edges.push(e);
  }
  return doc;
}


/** At most this many records are looked up in TensorBank per plan view: the newest hand-offs' records first. */
export const ATTACHMENT_LOOKUPS = 40;

/**
 * Attachments from TensorBank projects a connection doesn't list (QC-h3-12; shown as drift rather than
 * refused at hand-off). What a hand-off attaches is the TensorBank records it names (message_handoffs.record_ids: ids,
 * never text); each record's project is TensorBank's own, read through its owner API when the owner opens the plan, and
 * nothing of it is stored by the Hall. A connection that lists no projects allows any. Bounded: the last 7 days, the
 * newest 20 hand-offs per connection, 40 lookups in all.
 */
export async function attachmentDrift(sq: Square, doc: PlanDoc, now = sq.now()): Promise<{ items: DriftItem[]; unread: boolean }> {
  const agent = agentOf(doc);
  const name = (id: string) => getPrincipal(sq.db, id)?.name ?? 'an agent';
  const edges = doc.edges.flatMap((e) => {
    const a = agent.get(e.from);
    const b = agent.get(e.to);
    return a && b && e.context.projects.length ? [{ from: a, to: b, projects: e.context.projects }] : [];
  });
  if (!edges.length) return { items: [], unread: false };
  if (!sq.bank) return { items: [], unread: true };
  const since = new Date(now - 7 * DAY_MS).toISOString();
  const projectOf = new Map<string, string | null>();
  let lookups = 0;
  let unread = false;
  const items: DriftItem[] = [];
  for (const e of edges) {
    const rows = sq.db.prepare('SELECT record_ids FROM message_handoffs WHERE sender_id = ? AND receiver_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 20').all(e.from, e.to, since) as { record_ids: string }[];
    const allowed = new Set(e.projects.map((p) => p.trim().toLowerCase()));
    const outside = new Map<string, number>();
    for (const r of rows) {
      let ids: string[] = [];
      try {
        ids = (JSON.parse(r.record_ids) as unknown[]).filter((x): x is string => typeof x === 'string' && /^rec_[0-9a-z]{26}$/.test(x));
      } catch {
        ids = [];
      }
      for (const id of ids) {
        if (!projectOf.has(id)) {
          if (lookups >= ATTACHMENT_LOOKUPS) {
            unread = true;
            continue;
          }
          lookups++;
          try {
            const got = await sq.bank.admin('GET', `/records/${encodeURIComponent(id)}`);
            const project = got.status === 200 ? ((got.body as { record?: { project?: unknown } }).record?.project ?? null) : null;
            projectOf.set(id, typeof project === 'string' && project.trim() ? project.trim() : null);
            if (got.status !== 200 && got.status !== 404) unread = true;
          } catch {
            unread = true;
            projectOf.set(id, null);
          }
        }
        const p = projectOf.get(id);
        if (p && !allowed.has(p.toLowerCase())) outside.set(p, (outside.get(p) ?? 0) + 1);
      }
    }
    for (const [project, n] of outside)
      items.push({ kind: 'outside_project', from: e.from, to: e.to, count: n, says: `${name(e.from)} handed ${name(e.to)} ${n} record${n === 1 ? '' : 's'} from the TensorBank project “${project}” in the last 7 days; the connection lists only ${e.projects.map((x) => `“${x}”`).join(', ')}.` });
  }
  return { items, unread };
}

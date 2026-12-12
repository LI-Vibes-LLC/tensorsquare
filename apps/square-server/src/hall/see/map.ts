import { SquareError } from '@tensorsquare/contracts';
import { findSecrets } from '@tensorsquare/policy';
import { ownerPrincipalId } from '../../auth/owner.js';
import type { DB } from '../../db.js';
import type { Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { DAY_MS, ingestBehind, measures, MEASURES, utcDay } from '../ingest.js';
import { attentionMs, byDecision } from './seen.js';
import { addDuration, addTo, merge, newHist, stat, type Hist, type Stat } from './stats.js';

// The Hall's map and what reads it: who sends to whom over a window, each edge with every lens's number, loops
// as counters, memory traffic, the owner's saved layout; an edge's and an agent's sheet; a day-by-day replay; and the
// Overview's sentences. Every number comes from the Hall's own tables (rollups for days, hops for the last 24 hours),
// never from message text. Durations are read from histograms: estimates, which the screens say ("about", H-15).
//
// Edges are between nodes: the owner, each person, each agent (grouped by vendor past MAX_NODES agents), "Outside" (guests
// and other Squares' agents, together), TensorBank (memory traffic) and each desktop helper. Answers aren't edges: an
// answer is counted on the question it answers (its outcome and answer time), so a question doesn't make a two-way pair.

export const WINDOWS = ['24h', '7d', '30d', '90d'] as const;
export type HallWindow = (typeof WINDOWS)[number];
const WINDOW_DAYS: Record<HallWindow, number> = { '24h': 1, '7d': 7, '30d': 30, '90d': 90 };
/** Past this many agents the map groups them by vendor. */
export const MAX_NODES = 40;
/** The lenses' thresholds (each legend says them in words). Durations in ms, failures as a share. */
export const LENS_THRESHOLDS = {
  speed: { ok: 15 * 60_000, warn: 2 * 3_600_000 },
  wait: { ok: 30 * 60_000, warn: 4 * 3_600_000 },
  failures: { ok: 0.05, warn: 0.2 },
} as const;
const OUTSIDE = 'outside';
const BANK = 'bank';
const ENDED_BADLY = ['failed', 'rejected', 'expired', 'declined'] as const;
const OUTCOMES = ['answered', 'returned', 'read', 'delivered', 'waiting', 'failed', 'rejected', 'expired', 'declined', 'canceled'] as const;
type Measure = (typeof MEASURES)[number];

export interface Range {
  window: HallWindow;
  from_ms: number;
  to_ms: number;
  /** The UTC days the window reads (for 24 hours: the two it touches). */
  days: string[];
}

export function rangeOf(window: HallWindow, now: number): Range {
  if (window === '24h') {
    const from = now - DAY_MS;
    return { window, from_ms: from, to_ms: now, days: [...new Set([utcDay(from), utcDay(now)])] };
  }
  const n = WINDOW_DAYS[window];
  const days = Array.from({ length: n }, (_, i) => utcDay(now - (n - 1 - i) * DAY_MS));
  return { window, from_ms: Date.parse(`${days[0]}T00:00:00.000Z`), to_ms: now, days };
}

// ---- Who is who --------------------------------------------------------------------------------------------------------

type Kind = 'owner' | 'person' | 'agent' | 'outside' | 'group' | 'bank' | 'helper';
interface Who {
  id: string;
  kind: string;
  name: string;
  role: string | null;
  vendor: string | null;
  status: string;
}

export interface Roster {
  owner: string;
  all: Map<string, Who>;
  grouped: boolean;
  /** The node a principal is drawn as. */
  node: (id: string) => string;
}

export function roster(db: DB, agentIdsInUse: Iterable<string> = []): Roster {
  const owner = ownerPrincipalId(db) ?? '';
  const all = new Map<string, Who>();
  for (const p of db.prepare('SELECT id, kind, name, role, vendor, status FROM principals').all() as Who[]) all.set(p.id, p);
  const agents = new Set<string>();
  for (const p of all.values()) if (p.kind === 'agent' && p.status === 'active') agents.add(p.id);
  for (const id of agentIdsInUse) if (all.get(id)?.kind === 'agent') agents.add(id);
  const grouped = agents.size > MAX_NODES;
  const node = (id: string) => {
    const p = all.get(id);
    if (!p) return id;
    if (p.kind === 'guest' || p.kind === 'road_agent' || p.kind === 'road') return OUTSIDE;
    if (p.kind === 'agent' && grouped) return `vendor:${p.vendor ?? 'other'}`;
    return p.id;
  };
  return { owner, all, grouped, node };
}

/** The roster as the map draws it for a window (grouped by vendor when the agents in it, or active, pass MAX_NODES). */
export function rosterFor(db: DB, r: Range): Roster {
  const ids = db.prepare("SELECT DISTINCT from_id AS a, to_id AS b FROM hall_edge_days WHERE day >= ?").all(r.days[0]) as { a: string; b: string }[];
  return roster(db, ids.flatMap((x) => [x.a, x.b]));
}

/** The principals a node stands for (one, or a vendor's agents, or everyone outside). */
function membersOf(r: Roster, nodeId: string): string[] {
  const out: string[] = [];
  for (const id of r.all.keys()) if (r.node(id) === nodeId) out.push(id);
  if (!out.length && !r.all.has(nodeId)) return [];
  return out;
}

// ---- Edges -----------------------------------------------------------------------------------------------------------------

interface EdgeAgg {
  from: string;
  to: string;
  hops: number;
  kinds: Record<string, number>;
  out: Record<string, number>;
  held: number;
  approx: number;
  hist: Record<Measure, Hist>;
}

const newAgg = (from: string, to: string): EdgeAgg => ({ from, to, hops: 0, kinds: {}, out: {}, held: 0, approx: 0, hist: { pickup: newHist(), answer: newHist(), owner_wait: newHist(), round_trip: newHist() } });

/** Raw edges (principal to principal) over the window, answers left out. */
function rawEdges(db: DB, r: Range, filter?: { from: string[]; to: string[] }): Map<string, EdgeAgg> {
  const edges = new Map<string, EdgeAgg>();
  const get = (from: string, to: string) => {
    const k = `${from}>${to}`;
    let e = edges.get(k);
    if (!e) edges.set(k, (e = newAgg(from, to)));
    return e;
  };
  const inList = (col: string, ids: string[]) => `${col} IN (${ids.map(() => '?').join(', ')})`;
  const where = filter ? ` AND ${inList('from_id', filter.from)} AND ${inList(r.window === '24h' ? 'recipient_id' : 'to_id', filter.to)}` : '';
  const args = filter ? [...filter.from, ...filter.to] : [];
  if (filter && (!filter.from.length || !filter.to.length)) return edges;
  if (r.window === '24h') {
    const rows = db.prepare(`SELECT * FROM hall_hops WHERE created_ms >= ? AND kind != 'answer'${where}`).iterate(r.from_ms, ...args) as IterableIterator<Parameters<typeof measures>[0] & { from_id: string; recipient_id: string; approx: number }>;
    for (const h of rows) {
      const e = get(h.from_id, h.recipient_id);
      e.hops++;
      e.kinds[h.kind] = (e.kinds[h.kind] ?? 0) + 1;
      const o = h.outcome === 'needs_input' ? 'answered' : h.outcome === 'held' ? 'waiting' : h.outcome;
      e.out[o] = (e.out[o] ?? 0) + 1;
      if (h.held_ms !== null) e.held++;
      if (h.approx) e.approx++;
      for (const [m, v] of Object.entries(measures(h)) as [Measure, number | null][]) if (v !== null) addDuration(e.hist[m], v);
    }
    return edges;
  }
  const from = r.days[0]!;
  const sums = OUTCOMES.map((o) => `SUM(${o}) AS ${o}`).join(', ');
  for (const row of db.prepare(`SELECT from_id, to_id, kind, SUM(hops) AS hops, SUM(held) AS held, SUM(approx) AS approx, ${sums} FROM hall_edge_days WHERE day >= ? AND kind != 'answer'${where} GROUP BY from_id, to_id, kind`).all(from, ...args) as ({ from_id: string; to_id: string; kind: string; hops: number; held: number; approx: number } & Partial<Record<(typeof OUTCOMES)[number], number>>)[]) {
    const e = get(row.from_id, row.to_id);
    e.hops += row.hops;
    e.kinds[row.kind] = (e.kinds[row.kind] ?? 0) + row.hops;
    e.held += row.held;
    e.approx += row.approx;
    for (const o of OUTCOMES) if (row[o]) e.out[o] = (e.out[o] ?? 0) + row[o]!;
  }
  for (const row of db.prepare(`SELECT from_id, to_id, measure, bucket, SUM(n) AS n FROM hall_edge_hist WHERE day >= ? AND kind != 'answer'${where} GROUP BY from_id, to_id, measure, bucket`).all(from, ...args) as { from_id: string; to_id: string; measure: Measure; bucket: number; n: number }[]) {
    addTo(get(row.from_id, row.to_id).hist[row.measure], row.bucket, row.n);
  }
  return edges;
}

/** Raw edges folded onto the nodes they are drawn between (a group's own traffic inside it left out). */
function nodeEdges(raw: Map<string, EdgeAgg>, r: Roster): Map<string, EdgeAgg> {
  const out = new Map<string, EdgeAgg>();
  for (const e of raw.values()) {
    const from = r.node(e.from);
    const to = r.node(e.to);
    // Within one node: only a vendor group's own traffic (among its agents) is kept, as a line to itself (QC-h1-8).
    if (from === to && !from.startsWith('vendor:')) continue;
    const k = `${from}>${to}`;
    let n = out.get(k);
    if (!n) out.set(k, (n = newAgg(from, to)));
    n.hops += e.hops;
    n.held += e.held;
    n.approx += e.approx;
    for (const [kk, v] of Object.entries(e.kinds)) n.kinds[kk] = (n.kinds[kk] ?? 0) + v;
    for (const [kk, v] of Object.entries(e.out)) n.out[kk] = (n.out[kk] ?? 0) + v;
    for (const m of MEASURES) merge(n.hist[m], e.hist[m]);
  }
  return out;
}

export interface MapEdge {
  id: string;
  from: string;
  to: string;
  hops: number;
  kinds: Record<string, number>;
  answered: number;
  failed: number;
  waiting: number;
  held: number;
  approx: number;
  failure_share: number;
  speed: Stat | null;
  wait: Stat | null;
  pickup: Stat | null;
  round_trip: Stat | null;
  /** Cost where measurable: nothing measures it per message yet (H5). */
  cost: null;
}

function toEdge(e: EdgeAgg): MapEdge {
  const answered = (e.out.answered ?? 0) + (e.out.returned ?? 0);
  const failed = ENDED_BADLY.reduce((s, o) => s + (e.out[o] ?? 0), 0);
  return {
    id: `${e.from}>${e.to}`,
    from: e.from,
    to: e.to,
    hops: e.hops,
    kinds: e.kinds,
    answered,
    failed,
    waiting: e.out.waiting ?? 0,
    held: e.held,
    approx: e.approx,
    failure_share: e.hops ? failed / e.hops : 0,
    speed: stat(e.hist.answer),
    wait: stat(e.hist.owner_wait),
    pickup: stat(e.hist.pickup),
    round_trip: stat(e.hist.round_trip),
    cost: null,
  };
}

// ---- Loops -----------------------------------------------------------------------------------------------------------------

export interface MapLoop {
  /** The two nodes, in id order. */
  a: string;
  b: string;
  /** Loops between them that began in the window. */
  times: number;
  rounds_avg: number;
  rounds_max: number;
  stopped: number;
  approx: number;
}

function loopsIn(db: DB, r: Range, ro: Roster, pair?: { a: string[]; b: string[] }): MapLoop[] {
  const out = new Map<string, MapLoop & { rounds: number }>();
  for (const l of db.prepare('SELECT a_id, b_id, rounds, ended, approx FROM hall_loops WHERE start_ms >= ? AND start_ms <= ?').iterate(r.from_ms, r.to_ms) as IterableIterator<{ a_id: string; b_id: string; rounds: number; ended: string; approx: number }>) {
    if (pair && !((pair.a.includes(l.a_id) && pair.b.includes(l.b_id)) || (pair.a.includes(l.b_id) && pair.b.includes(l.a_id)))) continue;
    const x = ro.node(l.a_id);
    const y = ro.node(l.b_id);
    if (x === y && !x.startsWith('vendor:')) continue;
    const [a, b] = x < y ? [x, y] : [y, x];
    const k = `${a}~${b}`;
    let m = out.get(k);
    if (!m) out.set(k, (m = { a, b, times: 0, rounds_avg: 0, rounds_max: 0, stopped: 0, approx: 0, rounds: 0 }));
    m.times++;
    m.rounds += l.rounds;
    m.rounds_max = Math.max(m.rounds_max, l.rounds);
    if (l.ended === 'stopped') m.stopped++;
    if (l.approx) m.approx++;
  }
  return [...out.values()].map(({ rounds, ...m }) => ({ ...m, rounds_avg: Math.round((rounds / m.times) * 10) / 10 }));
}

// ---- The map ------------------------------------------------------------------------------------------------------------------

export interface MapNode {
  id: string;
  kind: Kind;
  name: string;
  role: string | null;
  vendor: string | null;
  status: string | null;
  /** A vendor group's or Outside's count of members. */
  members: number;
  /** Schedules on (a clock badge). */
  schedules: number;
  /** Sends by it the Square's own limits stopped in the window. */
  stops: number;
}

export interface MemoryEdge {
  agent: string;
  reads: number;
  saves: number;
}

export interface HelperEdge {
  helper: string;
  agent: string;
  runs: number;
}

export interface HallMap {
  range: Range;
  owner: string;
  grouped: boolean;
  nodes: MapNode[];
  edges: MapEdge[];
  loops: MapLoop[];
  memory: MemoryEdge[];
  helpers: HelperEdge[];
  /** Saved positions, by node id (the owner's own arrangement; the rest is laid out on the screen). */
  layout: Record<string, { x: number; y: number }>;
  thresholds: typeof LENS_THRESHOLDS;
  /** Counters kept by day (memory traffic, helper, wake and schedule runs) start at this UTC day: for 24 hours, yesterday
   * and today (QC-h1-7; the screens say so). */
  counters_from: string;
  /** The first day the Hall has a record of, if any. */
  since: string | null;
  building: boolean;
}

export function parseWindow(v: unknown): HallWindow {
  if (v === undefined) return '7d';
  if (typeof v === 'string' && (WINDOWS as readonly string[]).includes(v)) return v as HallWindow;
  throw new SquareError('INVALID_REQUEST', 'window: one of 24h, 7d, 30d, 90d.');
}

export function hallMap(sq: Pick<Square, 'db' | 'now'>, window: HallWindow): HallMap {
  const db = sq.db;
  const range = rangeOf(window, sq.now());
  const raw = rawEdges(db, range);
  const ro = rosterFor(db, range);
  const edges = [...nodeEdges(raw, ro).values()].map(toEdge).sort((a, b) => b.hops - a.hops || a.id.localeCompare(b.id));
  const loops = loopsIn(db, range, ro);
  const memory = (db.prepare('SELECT agent_id, SUM(reads) AS reads, SUM(saves) AS saves FROM hall_bank_days WHERE day >= ? GROUP BY agent_id').all(range.days[0]) as { agent_id: string; reads: number; saves: number }[])
    .filter((m) => m.reads + m.saves > 0)
    .map((m) => ({ agent: ro.node(m.agent_id), reads: m.reads, saves: m.saves }));
  const memByNode = new Map<string, MemoryEdge>();
  for (const m of memory) {
    const x = memByNode.get(m.agent);
    if (x) {
      x.reads += m.reads;
      x.saves += m.saves;
    } else memByNode.set(m.agent, { ...m });
  }
  // Helper runs from the Hall's own rollup (QC-h1-12: it is exported; helper_runs isn't), by day like the other counters (QC-h1-7).
  const helperRuns = db.prepare('SELECT helper_id, agent_id, SUM(runs) AS runs FROM hall_helper_days WHERE day >= ? GROUP BY helper_id, agent_id').all(range.days[0]) as { helper_id: string; agent_id: string; runs: number }[];
  const helperRows = db.prepare('SELECT id, name, revoked_at FROM helpers').all() as { id: string; name: string; revoked_at: string | null }[];
  const schedules = new Map((db.prepare('SELECT principal_id AS id, COUNT(*) AS n FROM schedules WHERE enabled = 1 GROUP BY principal_id').all() as { id: string; n: number }[]).map((r) => [r.id, r.n]));
  const stops = new Map<string, number>();
  for (const s of db.prepare('SELECT sender_id, COUNT(*) AS n FROM hall_stops WHERE at_ms >= ? GROUP BY sender_id').all(range.from_ms) as { sender_id: string; n: number }[]) {
    const k = ro.node(s.sender_id);
    stops.set(k, (stops.get(k) ?? 0) + s.n);
  }

  // The nodes: the owner, every active agent, anyone in an edge, and what memory, helpers and stops add.
  const ids = new Set<string>([ro.owner]);
  for (const p of ro.all.values()) if (p.kind === 'agent' && p.status === 'active') ids.add(ro.node(p.id));
  for (const e of edges) {
    ids.add(e.from);
    ids.add(e.to);
  }
  for (const m of memByNode.keys()) ids.add(m);
  const nodes: MapNode[] = [];
  const counts = new Map<string, number>();
  for (const id of ro.all.keys()) counts.set(ro.node(id), (counts.get(ro.node(id)) ?? 0) + 1);
  for (const id of ids) {
    if (!id) continue;
    const p = ro.all.get(id);
    const schedulesOf = id.startsWith('vendor:') ? membersOf(ro, id).reduce((s, m) => s + (schedules.get(m) ?? 0), 0) : (schedules.get(id) ?? 0);
    if (id === OUTSIDE) nodes.push({ id, kind: 'outside', name: 'Outside', role: null, vendor: null, status: null, members: counts.get(id) ?? 0, schedules: 0, stops: stops.get(id) ?? 0 });
    else if (id.startsWith('vendor:')) nodes.push({ id, kind: 'group', name: id.slice(7), role: null, vendor: id.slice(7), status: null, members: counts.get(id) ?? 0, schedules: schedulesOf, stops: stops.get(id) ?? 0 });
    else
      nodes.push({
        id,
        kind: id === ro.owner ? 'owner' : p?.kind === 'member' || p?.kind === 'owner' ? 'person' : 'agent',
        name: p?.name ?? 'Unknown',
        role: p?.kind === 'agent' ? p.role : null,
        vendor: p?.vendor ?? null,
        status: p?.status ?? null,
        members: 1,
        schedules: schedulesOf,
        stops: stops.get(id) ?? 0,
      });
  }
  if (memByNode.size) nodes.push({ id: BANK, kind: 'bank', name: 'TensorBank', role: null, vendor: null, status: null, members: 0, schedules: 0, stops: 0 });
  const helpers: HelperEdge[] = [];
  const liveHelpers = new Set(helperRows.filter((h) => !h.revoked_at).map((h) => h.id));
  for (const hr of helperRuns) {
    const agent = ro.node(hr.agent_id);
    if (!ids.has(agent)) continue;
    const x = helpers.find((y) => y.helper === hr.helper_id && y.agent === agent);
    if (x) x.runs += hr.runs;
    else helpers.push({ helper: hr.helper_id, agent, runs: hr.runs });
  }
  const named = new Map(helperRows.map((h) => [h.id, h]));
  for (const id of new Set([...liveHelpers, ...helpers.map((x) => x.helper)])) {
    const h = named.get(id);
    // A helper only the Hall's record still knows (after a restore, say): shown by what it did, without a name.
    nodes.push({ id: `helper:${id}`, kind: 'helper', name: h?.name ?? 'A desktop helper', role: null, vendor: null, status: h ? (h.revoked_at ? 'revoked' : 'active') : 'removed', members: 0, schedules: 0, stops: 0 });
  }
  const layout: Record<string, { x: number; y: number }> = {};
  for (const l of db.prepare("SELECT node_id, x, y FROM hall_layout WHERE view = 'map'").all() as { node_id: string; x: number; y: number }[]) layout[l.node_id] = { x: l.x, y: l.y };
  const since = (db.prepare('SELECT MIN(day) AS d FROM hall_edge_days').get() as { d: string | null }).d;
  return {
    range,
    owner: ro.owner,
    grouped: ro.grouped,
    nodes,
    edges,
    loops,
    memory: [...memByNode.values()],
    helpers: helpers.map((h) => ({ ...h, helper: `helper:${h.helper}` })),
    layout,
    thresholds: LENS_THRESHOLDS,
    since,
    counters_from: range.days[0]!,
    building: ingestBehind(db),
  };
}

// ---- An edge's sheet ---------------------------------------------------------------------------------------------------------

export interface EdgeSheet {
  range: Range;
  edge: MapEdge | null;
  /** Messages a day (calendar windows only). */
  per_day: { day: string; hops: number }[];
  /** The conversations behind it, newest first (at most 10), each with its hops on this edge. */
  threads: { thread_id: string; hops: number; last_ms: number; approx: number }[];
  loop: MapLoop | null;
  /** Decisions the owner made on messages along it. */
  owner: OwnerTime;
}

export interface OwnerTime {
  items: number;
  wait_median_ms: number | null;
  wait_total_ms: number;
  attention: { measured: number; total_ms: number; median_ms: number | null; unseen: number };
}

/** Decisions the owner made (not an item withdrawn by its agent, or lapsed unanswered, or ended by a restore). */
const OWNER_DECIDED = "('released', 'rejected', 'approved', 'declined')";

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
};

function ownerTime(all: { message_id: string; item?: string; wait_from_ms: number; seen_ms: number | null; decided_ms: number }[]): OwnerTime {
  // One per owner decision (QC-h1-10): a message held for several recipients is decided once.
  const rows = byDecision(all);
  const waits = rows.map((r) => Math.max(0, r.decided_ms - r.wait_from_ms));
  const att = rows.map(attentionMs).filter((x): x is number => x !== null);
  return {
    items: rows.length,
    wait_median_ms: median(waits),
    wait_total_ms: waits.reduce((s, x) => s + x, 0),
    attention: { measured: att.length, total_ms: att.reduce((s, x) => s + x, 0), median_ms: median(att), unseen: rows.length - att.length },
  };
}

const NODE_ID = /^(?:[A-Za-z0-9_:.-]{1,120})$/;
const ph = (xs: unknown[]) => xs.map(() => '?').join(', ');

export function edgeSheet(sq: Pick<Square, 'db' | 'now'>, from: string, to: string, window: HallWindow): EdgeSheet {
  if (!NODE_ID.test(from) || !NODE_ID.test(to)) throw new SquareError('INVALID_REQUEST', 'from and to: node ids.');
  const db = sq.db;
  const range = rangeOf(window, sq.now());
  const ro = rosterFor(db, range);
  const a = membersOf(ro, from);
  const b = membersOf(ro, to);
  if (!a.length || !b.length) throw new SquareError('NOT_FOUND', 'There is no such edge on the map.');
  const raw = rawEdges(db, range, { from: a, to: b });
  const agg = nodeEdges(raw, ro).get(`${from}>${to}`);
  const per_day =
    window === '24h'
      ? []
      : (() => {
          const got = new Map((db.prepare(`SELECT day, SUM(hops) AS n FROM hall_edge_days WHERE day >= ? AND kind != 'answer' AND from_id IN (${ph(a)}) AND to_id IN (${ph(b)}) GROUP BY day`).all(range.days[0], ...a, ...b) as { day: string; n: number }[]).map((r) => [r.day, r.n]));
          return range.days.map((day) => ({ day, hops: got.get(day) ?? 0 }));
        })();
  const threads = db
    .prepare(`SELECT thread_id, COUNT(*) AS hops, MAX(created_ms) AS last_ms, MAX(approx) AS approx FROM hall_hops WHERE created_ms >= ? AND kind != 'answer' AND from_id IN (${ph(a)}) AND recipient_id IN (${ph(b)}) GROUP BY thread_id ORDER BY last_ms DESC LIMIT 10`)
    .all(range.from_ms, ...a, ...b) as EdgeSheet['threads'];
  const loop = loopsIn(db, range, ro, { a, b })[0] ?? null;
  const owner = ownerTime(db.prepare(`SELECT message_id, item, wait_from_ms, seen_ms, decided_ms FROM hall_owner_time WHERE decided_ms >= ? AND decision IN ${OWNER_DECIDED} AND from_id IN (${ph(a)}) AND to_id IN (${ph(b)}) LIMIT 20000`).all(range.from_ms, ...a, ...b) as { message_id: string; item: string; wait_from_ms: number; seen_ms: number | null; decided_ms: number }[]);
  return { range, edge: agg ? toEdge(agg) : null, per_day, threads, loop, owner };
}

// ---- An agent's sheet ---------------------------------------------------------------------------------------------------------

export interface AgentSheet {
  range: Range;
  agent: { id: string; kind: string; name: string; role: string | null; vendor: string | null; status: string; reachability: string[]; last_seen_at: string | null; status_state: string | null; status_set_at: string | null };
  in: { from: string; hops: number }[];
  out: { to: string; hops: number }[];
  pickup: Stat | null;
  answer: Stat | null;
  failed: number;
  received: number;
  wake: { live: boolean; attempts: number; failures: number };
  schedules: { id: string; name: string; enabled: boolean }[];
  schedule_runs: number;
  helper: { runs: number; minutes: number };
  memory: { reads: number; saves: number };
  stops: number;
  loops: MapLoop[];
  names: Record<string, string>;
  /** As the map's: day-counted figures start at this UTC day. */
  counters_from: string;
}

export function agentSheet(sq: Pick<Square, 'db' | 'now'>, id: string, window: HallWindow): AgentSheet {
  {
    const db = sq.db;
    if (!NODE_ID.test(id)) throw new SquareError('INVALID_REQUEST', 'id: a principal id.');
    const p = db.prepare('SELECT id, kind, name, role, vendor, status, reachability, last_seen_at FROM principals WHERE id = ?').get(id) as
      | (Pick<Principal, 'id' | 'kind' | 'name' | 'status' | 'last_seen_at'> & { role: string | null; vendor: string | null; reachability: string })
      | undefined;
    if (!p || p.kind === 'guest' || p.kind === 'road_agent' || p.kind === 'road') throw new SquareError('NOT_FOUND', 'There is no such agent on the map.');
    const range = rangeOf(window, sq.now());
    const ro = rosterFor(db, range);
    const raw = rawEdges(db, range);
    const into = new Map<string, number>();
    const outOf = new Map<string, number>();
    const pickup = newHist();
    const answer = newHist();
    let failed = 0;
    let received = 0;
    for (const e of raw.values()) {
      if (e.to === id) {
        const k = ro.node(e.from);
        into.set(k, (into.get(k) ?? 0) + e.hops);
        merge(pickup, e.hist.pickup);
        merge(answer, e.hist.answer);
        received += e.hops;
        failed += ENDED_BADLY.reduce((s, o) => s + (e.out[o] ?? 0), 0);
      }
      if (e.from === id) {
        const k = ro.node(e.to);
        outOf.set(k, (outOf.get(k) ?? 0) + e.hops);
      }
    }
    const days = db.prepare('SELECT COALESCE(SUM(schedule_runs), 0) AS runs, COALESCE(SUM(wake_attempts), 0) AS wa, COALESCE(SUM(wake_failures), 0) AS wf, COALESCE(SUM(helper_runs), 0) AS hr, COALESCE(SUM(helper_minutes), 0) AS hm FROM hall_agent_days WHERE agent_id = ? AND day >= ?').get(id, range.days[0]) as { runs: number; wa: number; wf: number; hr: number; hm: number };
    const mem = db.prepare('SELECT COALESCE(SUM(reads), 0) AS reads, COALESCE(SUM(saves), 0) AS saves FROM hall_bank_days WHERE agent_id = ? AND day >= ?').get(id, range.days[0]) as { reads: number; saves: number };
    const status = db.prepare('SELECT state, set_at FROM agent_status WHERE principal_id = ?').get(id) as { state: string; set_at: string } | undefined;
    let reach: string[] = [];
    try {
      const r = JSON.parse(p.reachability) as unknown;
      reach = Array.isArray(r) ? r.filter((x): x is string => typeof x === 'string').slice(0, 8) : [];
    } catch {
      reach = [];
    }
    const names: Record<string, string> = {};
    for (const k of [...into.keys(), ...outOf.keys()]) names[k] = k === OUTSIDE ? 'Outside' : k.startsWith('vendor:') ? k.slice(7) : (ro.all.get(k)?.name ?? 'Unknown');
    const loops = loopsIn(db, range, ro, { a: [id], b: [...ro.all.keys()] });
    for (const l of loops) for (const k of [l.a, l.b]) names[k] ??= k === OUTSIDE ? 'Outside' : k.startsWith('vendor:') ? k.slice(7) : (ro.all.get(k)?.name ?? 'Unknown');
    return {
      range,
      agent: { id: p.id, kind: p.kind, name: p.name, role: p.kind === 'agent' ? p.role : null, vendor: p.vendor, status: p.status, reachability: reach, last_seen_at: p.last_seen_at, status_state: status?.state ?? null, status_set_at: status?.set_at ?? null },
      in: [...into].map(([from, hops]) => ({ from, hops })).sort((x, y) => y.hops - x.hops),
      out: [...outOf].map(([to, hops]) => ({ to, hops })).sort((x, y) => y.hops - x.hops),
      pickup: stat(pickup),
      answer: stat(answer),
      failed,
      received,
      wake: { live: !!db.prepare('SELECT 1 FROM wake_subscriptions WHERE principal_id = ? AND ended_at IS NULL LIMIT 1').get(id), attempts: days.wa, failures: days.wf },
      schedules: (db.prepare('SELECT id, name, enabled FROM schedules WHERE principal_id = ? ORDER BY name LIMIT 20').all(id) as { id: string; name: string; enabled: number }[]).map((s) => ({ id: s.id, name: s.name, enabled: !!s.enabled })),
      schedule_runs: days.runs,
      helper: { runs: days.hr, minutes: days.hm },
      memory: mem,
      stops: (db.prepare('SELECT COUNT(*) AS n FROM hall_stops WHERE sender_id = ? AND at_ms >= ?').get(id, range.from_ms) as { n: number }).n,
      loops,
      names,
      counters_from: range.days[0]!,
    };
  }
}

// ---- Replay ---------------------------------------------------------------------------------------------------------------

export interface Replay {
  range: Range;
  edges: { id: string; from: string; to: string }[];
  /** counts[day][edge]: messages on that edge that day. */
  counts: number[][];
}

export function replay(sq: Pick<Square, 'db' | 'now'>, window: HallWindow): Replay {
  if (window === '24h') throw new SquareError('INVALID_REQUEST', 'Replay steps through days: choose 7, 30 or 90 days.');
  const db = sq.db;
  const range = rangeOf(window, sq.now());
  const rows = db.prepare("SELECT day, from_id, to_id, SUM(hops) AS n FROM hall_edge_days WHERE day >= ? AND kind != 'answer' GROUP BY day, from_id, to_id").all(range.days[0]) as { day: string; from_id: string; to_id: string; n: number }[];
  const ro = rosterFor(db, range);
  const idx = new Map<string, number>();
  const edges: Replay['edges'] = [];
  const dayIdx = new Map(range.days.map((d, i) => [d, i]));
  const counts = range.days.map(() => [] as number[]);
  for (const r of rows) {
    const from = ro.node(r.from_id);
    const to = ro.node(r.to_id);
    if (from === to && !from.startsWith('vendor:')) continue;
    const id = `${from}>${to}`;
    let i = idx.get(id);
    if (i === undefined) {
      idx.set(id, (i = edges.length));
      edges.push({ id, from, to });
    }
    const d = dayIdx.get(r.day);
    if (d !== undefined) counts[d]![i] = (counts[d]![i] ?? 0) + r.n;
  }
  for (const c of counts) for (let i = 0; i < edges.length; i++) c[i] ??= 0;
  return { range, edges, counts };
}

// ---- The Overview's sentences --------------------------------------------------------------------------------------

export interface HallGlance {
  /** Median answer time over the week (questions and hand-offs), from the histograms. */
  answer: Stat | null;
  /** What waited for the owner and was decided this week: held messages, actions through a connection, change cards. */
  waited: OwnerTime & { by: Record<'held_message' | 'effect' | 'change_card', number> };
  /** Of held messages answered this week: the owner's wait's share of their whole round trip. */
  wait_share: number | null;
  loops: { count: number; top: MapLoop | null };
  slowest: { from: string; to: string; speed: Stat } | null;
  busiest: { from: string; to: string; hops: number } | null;
  names: Record<string, string>;
}

export function hallGlance(sq: Pick<Square, 'db' | 'now'>): HallGlance {
  const db = sq.db;
  const range = rangeOf('7d', sq.now());
  const m = hallMap(sq, '7d');
  const all = newHist();
  for (const e of rawEdges(db, range).values()) merge(all, e.hist.answer);
  const rows = db.prepare(`SELECT message_id, item, wait_from_ms, seen_ms, decided_ms FROM hall_owner_time WHERE decided_ms >= ? AND decision IN ${OWNER_DECIDED} LIMIT 20000`).all(range.from_ms) as { message_id: string; item: 'held_message' | 'effect' | 'change_card'; wait_from_ms: number; seen_ms: number | null; decided_ms: number }[];
  const by = { held_message: 0, effect: 0, change_card: 0 };
  for (const r of byDecision(rows)) by[r.item]++;
  const share = db
    .prepare('SELECT SUM(released_ms - held_ms) AS w, SUM(answered_ms - created_ms) AS t FROM hall_hops WHERE created_ms >= ? AND held_ms IS NOT NULL AND released_ms IS NOT NULL AND answered_ms IS NOT NULL AND answered_ms >= created_ms AND released_ms >= held_ms')
    .get(range.from_ms) as { w: number | null; t: number | null };
  const top = [...m.loops].sort((a, b) => b.times - a.times || b.rounds_max - a.rounds_max)[0] ?? null;
  const slow = m.edges.filter((e) => e.speed && e.speed.n >= 3).sort((a, b) => b.speed!.median_ms - a.speed!.median_ms)[0];
  const busy = m.edges.filter((e) => e.from !== m.owner && e.to !== m.owner)[0];
  const names: Record<string, string> = {};
  for (const n of m.nodes) names[n.id] = n.name;
  return {
    answer: stat(all),
    waited: { ...ownerTime(rows), by },
    wait_share: share.t && share.t > 0 && share.w !== null ? Math.min(1, share.w / share.t) : null,
    loops: { count: m.loops.reduce((s, l) => s + l.times, 0), top },
    slowest: slow ? { from: slow.from, to: slow.to, speed: slow.speed! } : null,
    busiest: busy ? { from: busy.from, to: busy.to, hops: busy.hops } : null,
    names,
  };
}

// ---- The owner's layout -----------------------------------------------------------------------------------------------------

export const LAYOUT_MAX = 200;
export const LAYOUT_PER_REQUEST = 60;

/** Every id a box on the map can have (QC-h1-13: a layout names only these; nothing else is stored). */
export function mapNodeIds(db: DB): Set<string> {
  const ids = new Set<string>([OUTSIDE, BANK]);
  for (const p of db.prepare('SELECT id, kind, vendor FROM principals').all() as { id: string; kind: string; vendor: string | null }[]) {
    ids.add(p.id);
    if (p.kind === 'agent') ids.add(`vendor:${p.vendor ?? 'other'}`);
  }
  for (const h of db.prepare('SELECT id FROM helpers UNION SELECT helper_id FROM hall_helper_days').all() as { id: string }[]) ids.add(`helper:${h.id}`);
  return ids;
}

export function saveLayout(sq: Square, owner: Principal, positions: { node: string; x: number; y: number }[]): { saved: number } {
  const now = sq.now();
  const valid = mapNodeIds(sq.db);
  for (const p of positions) {
    if (!valid.has(p.node) || findSecrets(p.node).length) throw new SquareError('INVALID_REQUEST', 'That isn’t a box on your map.');
  }
  sq.db
    .transaction(() => {
      sq.log({ type: 'hall.layout_changed', actor: owner.id, chain: [owner.id], subject: null, payload: { view: 'map', nodes: positions.length } });
      const up = sq.db.prepare("INSERT INTO hall_layout (view, node_id, x, y, updated_ms) VALUES ('map', ?, ?, ?, ?) ON CONFLICT(view, node_id) DO UPDATE SET x = excluded.x, y = excluded.y, updated_ms = excluded.updated_ms");
      for (const p of positions) up.run(p.node, p.x, p.y, now);
      // Bounded: the oldest positions go past LAYOUT_MAX (nodes long gone from the roster).
      sq.db.prepare("DELETE FROM hall_layout WHERE view = 'map' AND node_id IN (SELECT node_id FROM hall_layout WHERE view = 'map' ORDER BY updated_ms DESC LIMIT -1 OFFSET ?)").run(LAYOUT_MAX);
    })
    .immediate();
  return { saved: positions.length };
}

export function resetLayout(sq: Square, owner: Principal): { removed: number } {
  return sq.db
    .transaction(() => {
      const removed = sq.db.prepare("DELETE FROM hall_layout WHERE view = 'map'").run().changes;
      if (removed) sq.log({ type: 'hall.layout_reset', actor: owner.id, chain: [owner.id], subject: null, payload: { view: 'map', nodes: removed } });
      return { removed };
    })
    .immediate();
}

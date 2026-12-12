import { assignSlots, hash32 } from './palette';
import { ALL_RELS, BASIS, basisCode, F, REL_CODE, REL_NAMES, type ApiNode, type GraphData, type Neighbor, type ProjectGroup, type Rel } from './types';

const DAY = 86_400_000;
const HALF_LIFE = 14 * DAY;
const NO_PROJECT = '\u0000none';

export interface ModelCluster {
  id: string;
  title: string;
  stale: boolean;
  members: number[];
  /** Project slot that dominates the topic, or -1 for mixed topics. */
  slot: number;
}

/** Flat, index-addressed view of the graph that the renderer, layout and overlays share. */
export interface GraphModel {
  data: GraphData;
  n: number;
  nodes: ApiNode[];
  index: Map<string, number>;
  createdMs: Float64Array;
  createdT: Float32Array;
  tMin: number;
  tMax: number;
  radius: Float32Array;
  fresh: Float32Array;
  flags: Uint8Array;
  phase: Float32Array;
  degree: Int32Array;
  group: Int32Array;
  groups: ProjectGroup[];
  slots: Map<string, number>;
  /** Node slot (hue) or -1 for records without a project. */
  slot: Int16Array;
  importance: Float32Array;
  /** Node indices, most important first. */
  byImportance: Int32Array;
  m: number;
  es: Uint32Array;
  et: Uint32Array;
  erel: Uint8Array;
  ew: Float32Array;
  /** How far each edge can be relied on (BASIS). */
  eb: Uint8Array;
  /** Edge indices, most important first: threads appear in this order as you zoom in (engine.ts ranks the shown ones). */
  eorder: Int32Array;
  adjStart: Int32Array;
  adjNode: Int32Array;
  adjEdge: Int32Array;
  clusters: ModelCluster[];
  seeded: number;
}

export function isAi(n: ApiNode): boolean {
  return n.kind === 'derived' || n.origin === 'ai' || n.origin === 'agent';
}

export function freshness(n: ApiNode, now: number): number {
  if (n.pinned) return 1;
  const t = Date.parse(n.updated);
  if (!Number.isFinite(t)) return 0;
  return Math.pow(2, -Math.max(0, now - t) / HALF_LIFE);
}

/** Labels drop the fixture marker; the card and tooltip say "fixture" instead. */
export function displayTitle(n: ApiNode): string {
  const t = n.fixture ? n.title.replace(/^\[FIXTURE\]\s*/i, '') : n.title;
  return t || '(untitled)';
}

export function buildModel(data: GraphData, now = Date.now()): GraphModel {
  const nodes = data.nodes;
  const n = nodes.length;
  const index = new Map<string, number>();
  nodes.forEach((d, i) => index.set(d.id, i));

  const createdMs = new Float64Array(n);
  let tMin = Infinity;
  let tMax = -Infinity;
  for (let i = 0; i < n; i++) {
    const t = Date.parse(nodes[i]!.created);
    createdMs[i] = Number.isFinite(t) ? t : now;
    tMin = Math.min(tMin, createdMs[i]!);
    tMax = Math.max(tMax, createdMs[i]!);
  }
  if (!Number.isFinite(tMin)) tMin = tMax = now;
  if (tMax - tMin < DAY) tMin = tMax - DAY;
  const createdT = new Float32Array(n);
  for (let i = 0; i < n; i++) createdT[i] = (createdMs[i]! - tMin) / (tMax - tMin);

  // Edges, dropping any that point outside the loaded node set.
  const keep: { s: number; t: number; rel: Rel; w: number; b: number }[] = [];
  for (const e of data.edges) {
    const s = index.get(e.s);
    const t = index.get(e.t);
    if (s === undefined || t === undefined || s === t) continue;
    // A relation this view doesn't know is left out, never shown as something else (as similarity, code 0).
    if (!(e.rel in REL_CODE)) continue;
    keep.push({ s, t, rel: e.rel, w: e.w, b: e.rel === 'similar' ? BASIS.none : basisCode(e.o) });
  }
  const m = keep.length;
  const es = new Uint32Array(m);
  const et = new Uint32Array(m);
  const erel = new Uint8Array(m);
  const ew = new Float32Array(m);
  const eb = new Uint8Array(m);
  const degree = new Int32Array(n);
  keep.forEach((e, k) => {
    es[k] = e.s;
    et[k] = e.t;
    erel[k] = REL_CODE[e.rel];
    ew[k] = e.w;
    eb[k] = e.b;
    degree[e.s]!++;
    degree[e.t]!++;
  });
  const adjStart = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) adjStart[i + 1] = adjStart[i]! + degree[i]!;
  const fill = adjStart.slice(0, n);
  const adjNode = new Int32Array(2 * m);
  const adjEdge = new Int32Array(2 * m);
  for (let k = 0; k < m; k++) {
    const s = es[k]!;
    const t = et[k]!;
    adjNode[fill[s]!] = t;
    adjEdge[fill[s]!++] = k;
    adjNode[fill[t]!] = s;
    adjEdge[fill[t]!++] = k;
  }

  // Project groups (constellations).
  const groupIdx = new Map<string, number>();
  const groups: ProjectGroup[] = [];
  const group = new Int32Array(n);
  nodes.forEach((d, i) => {
    const key = d.project ?? NO_PROJECT;
    let g = groupIdx.get(key);
    if (g === undefined) {
      g = groups.length;
      groupIdx.set(key, g);
      groups.push({ key, name: d.project, count: 0, members: [] });
    }
    groups[g]!.count++;
    groups[g]!.members.push(i);
    group[i] = g;
  });
  const slots = assignSlots(groups.filter((g) => g.name !== null).map((g) => g.name!));
  const slot = new Int16Array(n);

  const radius = new Float32Array(n);
  const fresh = new Float32Array(n);
  const flags = new Uint8Array(n);
  const phase = new Float32Array(n);
  const importance = new Float32Array(n);
  let seeded = 0;
  for (let i = 0; i < n; i++) {
    const d = nodes[i]!;
    slot[i] = d.project === null ? -1 : (slots.get(d.project) ?? -1);
    const ai = isAi(d);
    let f = 0;
    if (ai) f |= F.ai;
    if (d.kind === 'derived') f |= F.derived;
    if (d.review === 'confirmed' && d.origin !== 'source') f |= F.confirmed;
    if (ai && (d.review === 'unreviewed' || d.review === 'suggested')) f |= F.hollow;
    if (d.stale) f |= F.stale;
    if (d.pinned) f |= F.pinned;
    if (d.fixed) f |= F.fixed;
    flags[i] = f;
    fresh[i] = freshness(d, now);
    phase[i] = (hash32(d.id) % 1000) / 1000;
    const deg = degree[i]!;
    radius[i] = Math.min(15, 3.4 + 1.55 * Math.log2(1 + deg) + 0.55 * Math.log10(1 + d.chars / 400) + (d.kind === 'derived' ? 0.8 : 0) + (d.pinned ? 1 : 0));
    importance[i] = 2 * Math.log2(1 + deg) + (d.pinned ? 4 : 0) + 3 * fresh[i]! + 0.4 * Math.log10(1 + d.chars) + (d.kind === 'derived' ? 0.6 : 0);
    if (d.x !== null && d.y !== null) seeded++;
  }
  const byImportance = Int32Array.from({ length: n }, (_, i) => i).sort((a, b) => importance[b]! - importance[a]!);

  // Edge order: explicit links before similarity (the owner's and TensorBank's own first, then what a text states, then
  // inferences; a contradiction or replacement ahead of other links), the strongest similarity next; a thread between
  // constellations, or between important records, a little ahead of its peers.
  const maxImp = n ? Math.max(1e-6, importance[byImportance[0]!]!) : 1;
  const score = new Float32Array(m);
  for (let k = 0; k < m; k++) {
    const rel = erel[k]!;
    const s = es[k]!;
    const t = et[k]!;
    let v = rel === 0 ? ew[k]! : 2 + [0, 1, 0.6, 0.25][eb[k]!]! + (rel === 5 ? 0.8 : rel === 4 ? 0.4 : 0);
    if (group[s] !== group[t]) v += 0.12;
    v += (0.08 * (importance[s]! + importance[t]!)) / maxImp;
    score[k] = v;
  }
  const eorder = Int32Array.from({ length: m }, (_, k) => k).sort((a, b) => score[b]! - score[a]!);

  const clusters: ModelCluster[] = data.clusters
    .map((c) => {
      const members = c.members.map((id) => index.get(id)).filter((i): i is number => i !== undefined);
      const counts = new Map<number, number>();
      for (const i of members) counts.set(slot[i]!, (counts.get(slot[i]!) ?? 0) + 1);
      let best = -1;
      let bestN = 0;
      for (const [s, k] of counts) if (k > bestN) [best, bestN] = [s, k];
      return { id: c.id, title: c.title, stale: !!c.stale, members, slot: bestN >= members.length * 0.6 ? best : -1 };
    })
    .filter((c) => c.members.length >= 2);

  return {
    data,
    n,
    nodes,
    index,
    createdMs,
    createdT,
    tMin,
    tMax,
    radius,
    fresh,
    flags,
    phase,
    degree,
    group,
    groups,
    slots,
    slot,
    importance,
    byImportance,
    m,
    es,
    et,
    erel,
    ew,
    eb,
    eorder,
    adjStart,
    adjNode,
    adjEdge,
    clusters,
    seeded,
  };
}

/** Whether an edge is shown under a relation mask (bit = REL_CODE) and the inferred-links switch. */
export function edgeShown(model: GraphModel, e: number, relMask: number, inferred: boolean): boolean {
  return (relMask & (1 << model.erel[e]!)) !== 0 && (inferred || model.eb[e] !== BASIS.inferred);
}

export function neighbors(model: GraphModel, i: number, relMask = ALL_RELS, inferred = true): Neighbor[] {
  const out: Neighbor[] = [];
  for (let k = model.adjStart[i]!; k < model.adjStart[i + 1]!; k++) {
    const e = model.adjEdge[k]!;
    if (!edgeShown(model, e, relMask, inferred)) continue;
    out.push({ index: model.adjNode[k]!, rel: REL_NAMES[model.erel[e]!]!, basis: model.eb[e]!, out: model.es[e] === i, w: model.ew[e]! });
  }
  return out;
}

/** The records within hops steps of i along shown edges (i included). */
export function neighbourhood(model: GraphModel, i: number, hops: number, relMask = ALL_RELS, inferred = true): Set<number> {
  const seen = new Set<number>([i]);
  let frontier = [i];
  for (let h = 0; h < hops && frontier.length; h++) {
    const next: number[] = [];
    for (const v of frontier) {
      for (let k = model.adjStart[v]!; k < model.adjStart[v + 1]!; k++) {
        const u = model.adjNode[k]!;
        if (seen.has(u) || !edgeShown(model, model.adjEdge[k]!, relMask, inferred)) continue;
        seen.add(u);
        next.push(u);
      }
    }
    frontier = next;
  }
  return seen;
}

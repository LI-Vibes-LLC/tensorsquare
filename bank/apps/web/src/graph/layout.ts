import type { GraphModel } from './model';
import { hash32 } from './palette';
import type { InMsg, InitMsg, TickMsg } from './layout.worker';

const GOLDEN = Math.PI * (3 - Math.sqrt(5));

export interface Seed {
  /** x, y, z per node. */
  pos: Float32Array;
  fixed: Uint8Array;
  /** 1 where z is real (from this session), 0 where it is a seed the worker relaxes. */
  zKnown: Uint8Array;
  /** x, y, z per project group. */
  anchors: Float32Array;
  alpha: number;
}

function groupRadius(count: number): number {
  return 21 * Math.sqrt(count) + 30;
}

/** A stable value in [-0.5, 0.5) for a string, independent of the other hashes in use. */
function unit(s: string): number {
  return hash32(s) / 4294967296 - 0.5;
}

/**
 * Starting positions: positions from this session first, then saved positions, then a spot next
 * to a placed neighbour, then a sunflower around the project's anchor. Anchors of projects with
 * placed members sit at their centroid; the rest are packed around them on a spiral. Saved nodes
 * keep their saved depth; those saved before depth was kept get a seeded one (a lens around their project's height)
 * that the worker relaxes before anything is shown as settled.
 */
export function seedLayout(model: GraphModel, current: Map<string, [number, number, number, boolean]> | null, ignoreSaved: boolean): Seed {
  const { n, nodes } = model;
  const pos = new Float32Array(n * 3);
  const known = new Uint8Array(n);
  const zKnown = new Uint8Array(n);
  const fixed = new Uint8Array(n);
  let knownCount = 0;
  for (let i = 0; i < n; i++) {
    const d = nodes[i]!;
    const cur = current?.get(d.id);
    if (cur) {
      pos[i * 3] = cur[0];
      pos[i * 3 + 1] = cur[1];
      pos[i * 3 + 2] = cur[2];
      zKnown[i] = 1;
      if (cur[3]) fixed[i] = 1;
    } else if (!ignoreSaved && d.x !== null && d.y !== null) {
      pos[i * 3] = d.x;
      pos[i * 3 + 1] = d.y;
      // Saved with its depth (dragged in 3D): kept, and a pinned node isn't relaxed off it (zKnown).
      if (typeof d.z === 'number' && Number.isFinite(d.z)) {
        pos[i * 3 + 2] = d.z;
        zKnown[i] = 1;
      }
      if (d.fixed) fixed[i] = 1;
    } else continue;
    known[i] = 1;
    knownCount++;
  }

  const G = model.groups.length;
  const anchors = new Float32Array(G * 3);
  const anchorZ = new Uint8Array(G);
  const placed: { x: number; y: number; r: number }[] = [];
  const order = model.groups.map((g, k) => ({ g, k })).sort((a, b) => b.g.count - a.g.count);
  const pending: typeof order = [];
  for (const { g, k } of order) {
    let sx = 0;
    let sy = 0;
    let sz = 0;
    let c = 0;
    let cz = 0;
    for (const i of g.members) {
      if (!known[i]) continue;
      sx += pos[i * 3]!;
      sy += pos[i * 3 + 1]!;
      c++;
      if (zKnown[i]) {
        sz += pos[i * 3 + 2]!;
        cz++;
      }
    }
    if (cz > 0) {
      anchors[k * 3 + 2] = sz / cz;
      anchorZ[k] = 1;
    }
    if (c > 0) {
      anchors[k * 3] = sx / c;
      anchors[k * 3 + 1] = sy / c;
      placed.push({ x: sx / c, y: sy / c, r: groupRadius(g.count) });
    } else pending.push({ g, k });
  }
  let cx = 0;
  let cy = 0;
  if (placed.length) {
    cx = placed.reduce((s, p) => s + p.x, 0) / placed.length;
    cy = placed.reduce((s, p) => s + p.y, 0) / placed.length;
  }
  // New projects take the first free spot on a spiral out from the centre. Placed projects are kept in a grid whose
  // cells are wider than any clearance, so a spot is checked against its own and the neighbouring cells only; the spiral
  // keeps growing until a spot is free (it always is, further out), so no project ever lands on another.
  let maxR = 0;
  for (const g of model.groups) maxR = Math.max(maxR, groupRadius(g.count));
  const cell = 2 * maxR + 40;
  const grid = new Map<number, { x: number; y: number; r: number }[]>();
  const keyOf = (gx: number, gy: number) => gx * 1_000_003 + gy;
  const cellOf = (v: number) => Math.floor(v / cell);
  const add = (p: { x: number; y: number; r: number }) => {
    const key = keyOf(cellOf(p.x), cellOf(p.y));
    const list = grid.get(key);
    if (list) list.push(p);
    else grid.set(key, [p]);
  };
  const free = (x: number, y: number, r: number) => {
    const gx = cellOf(x);
    const gy = cellOf(y);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const p of grid.get(keyOf(gx + dx, gy + dy)) ?? []) if (Math.hypot(p.x - x, p.y - y) < p.r + r + 40) return false;
      }
    }
    return true;
  };
  for (const p of placed) add(p);
  let step = 0;
  for (const { g, k } of pending) {
    const r = groupRadius(g.count);
    let x = cx;
    let y = cy;
    // Each search continues where the last left off (inner spots are taken), so the total work stays linear.
    for (; ; step++) {
      const rr = 18 * Math.sqrt(step);
      x = cx + rr * Math.cos(step * GOLDEN);
      y = cy + rr * Math.sin(step * GOLDEN) * 0.8;
      if (free(x, y, r)) break;
    }
    anchors[k * 3] = x;
    anchors[k * 3 + 1] = y;
    const p = { x, y, r };
    placed.push(p);
    add(p);
  }

  // Projects without a known height float a little above or below the disc's midplane, so the
  // galaxy has thickness; bigger graphs get a proportionally thicker disc.
  let reach = 0;
  for (const p of placed) reach = Math.max(reach, Math.hypot(p.x - cx, p.y - cy) + p.r);
  const spreadZ = 0.16 * reach + 20;
  model.groups.forEach((g, k) => {
    if (!anchorZ[k]) anchors[k * 3 + 2] = unit(`${g.key}\u0001z`) * 2 * spreadZ;
  });

  const depth = (i: number) => unit(`${nodes[i]!.id}\u0001z`);
  // Saved nodes: a lens around the project's height, scaled to the project's size.
  for (let i = 0; i < n; i++) {
    if (!known[i] || zKnown[i]) continue;
    const g = model.group[i]!;
    pos[i * 3 + 2] = anchors[g * 3 + 2]! + depth(i) * groupRadius(model.groups[g]!.count) * 0.7;
  }

  // Unplaced nodes next to a placed neighbour (two rounds lets chains grow outward).
  const hash = (i: number) => model.phase[i]!;
  for (let round = 0; round < 2; round++) {
    const fresh: number[] = [];
    for (let i = 0; i < n; i++) {
      if (known[i]) continue;
      for (let k = model.adjStart[i]!; k < model.adjStart[i + 1]!; k++) {
        const j = model.adjNode[k]!;
        if (!known[j]) continue;
        const a = hash(i) * Math.PI * 2;
        pos[i * 3] = pos[j * 3]! + Math.cos(a) * 24;
        pos[i * 3 + 1] = pos[j * 3 + 1]! + Math.sin(a) * 24;
        pos[i * 3 + 2] = pos[j * 3 + 2]! + depth(i) * 24;
        fresh.push(i);
        break;
      }
    }
    for (const i of fresh) known[i] = 2;
  }
  const slot = new Int32Array(G);
  for (let i = 0; i < n; i++) {
    if (known[i]) continue;
    const g = model.group[i]!;
    const k = slot[g]!++;
    const r = 9 * Math.sqrt(0.5 + k);
    pos[i * 3] = anchors[g * 3]! + r * Math.cos(k * GOLDEN);
    pos[i * 3 + 1] = anchors[g * 3 + 1]! + r * Math.sin(k * GOLDEN);
    pos[i * 3 + 2] = anchors[g * 3 + 2]! + depth(i) * r * 0.9;
  }

  const unknown = n - knownCount;
  const alpha = unknown === 0 ? 0 : Math.min(1, Math.max(0.3, (unknown / Math.max(1, n)) * 1.4));
  return { pos, fixed, zKnown, anchors, alpha };
}

// Rest length and pull of each explicit link (by REL_CODE: derived_from, cites, relates_to, supersedes, contradicts;
// 0, similarity, is computed from its weight). A contradiction is held apart a little, loosely.
const REL_DIST: Record<number, number> = { 1: 38, 2: 50, 3: 54, 4: 32, 5: 70 };
const REL_STRENGTH: Record<number, number> = { 1: 0.9, 2: 0.7, 3: 0.6, 4: 1, 5: 0.35 };

export function springs(model: GraphModel): { src: Uint32Array; dst: Uint32Array; dist: Float32Array; strength: Float32Array } {
  const m = model.m;
  const dist = new Float32Array(m);
  const strength = new Float32Array(m);
  for (let e = 0; e < m; e++) {
    const rel = model.erel[e]!;
    if (rel === 0) {
      const q = Math.min(1, Math.max(0, (model.ew[e]! - 0.62) / 0.38));
      dist[e] = 84 - 44 * q;
      strength[e] = 0.12 + 0.5 * q;
    } else {
      // Any relation without its own values gets a plain link's (never undefined: NaN would spread through the layout).
      dist[e] = REL_DIST[rel] ?? 50;
      strength[e] = REL_STRENGTH[rel] ?? 0.6;
    }
  }
  return { src: model.es.slice(), dst: model.et.slice(), dist, strength };
}

/** Owns the layout worker. Ticks arrive through `onTick`; buffers are handed back for reuse. */
export class Layout {
  private worker: Worker;
  private gen = 0;
  running = false;

  constructor(private onTick: (pos: Float32Array, alpha: number, settled: boolean, tickMs: number) => void) {
    this.worker = new Worker(new URL('./layout.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e: MessageEvent<TickMsg>) => {
      const m = e.data;
      if (m.type !== 'tick' || m.gen !== this.gen) return;
      this.running = !m.settled;
      this.onTick(m.pos, m.alpha, m.settled, m.tickMs);
    };
  }

  private send(msg: InMsg, transfer: Transferable[] = []): void {
    this.worker.postMessage(msg, transfer);
  }

  start(model: GraphModel, seed: Seed): void {
    const sp = springs(model);
    const msg: InitMsg = {
      type: 'init',
      gen: ++this.gen,
      n: model.n,
      pos: seed.pos.slice(),
      fixed: seed.fixed.slice(),
      zKnown: seed.zKnown.slice(),
      src: sp.src,
      dst: sp.dst,
      dist: sp.dist,
      strength: sp.strength,
      group: model.group.slice(),
      anchors: seed.anchors,
      alpha: seed.alpha,
      charge: model.n > 3000 ? -70 : -58,
    };
    this.running = seed.alpha > 0;
    this.send(msg, [msg.pos.buffer, msg.fixed.buffer, msg.zKnown.buffer, msg.src.buffer, msg.dst.buffer, msg.dist.buffer, msg.strength.buffer, msg.group.buffer]);
  }

  drag(i: number, x: number, y: number, z: number): void {
    this.running = true;
    this.send({ type: 'drag', i, x, y, z });
  }

  release(i: number, keepFixed: boolean): void {
    this.send({ type: 'release', i, keepFixed });
  }

  fix(i: number, fixed: boolean): void {
    this.running = true;
    this.send({ type: 'fix', i, fixed });
  }

  reheat(alpha: number): void {
    this.running = true;
    this.send({ type: 'reheat', alpha });
  }

  recycle(buf: Float32Array): void {
    this.send({ type: 'recycle', buf }, [buf.buffer]);
  }

  destroy(): void {
    this.worker.terminate();
  }
}

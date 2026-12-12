// Force-directed layout in 3D, off the main thread: Barnes–Hut repulsion over a flat octree,
// springs along edges, gravity toward each project's anchor (so projects form constellations;
// stiffer along z, so the whole graph settles into a thick galactic disc) and alpha cooling.
// Positions stream back as transferable Float32Arrays (x, y, z per node) until the layout cools.
// Only x and y are saved on the server, so depths missing on load are rebuilt by a quick,
// deterministic relaxation in z alone with x and y held where they were saved.
// Self-contained on purpose: the worker bundle has no imports.

export interface InitMsg {
  type: 'init';
  gen: number;
  n: number;
  /** x, y, z per node. */
  pos: Float32Array;
  fixed: Uint8Array;
  /** 1 where z came from this session; 0 where it is only a seed and should be relaxed. */
  zKnown: Uint8Array;
  src: Uint32Array;
  dst: Uint32Array;
  dist: Float32Array;
  strength: Float32Array;
  group: Int32Array;
  /** x, y, z per project group. */
  anchors: Float32Array;
  alpha: number;
  charge: number;
}
export type InMsg =
  | InitMsg
  | { type: 'drag'; i: number; x: number; y: number; z: number }
  | { type: 'release'; i: number; keepFixed: boolean }
  | { type: 'fix'; i: number; fixed: boolean }
  | { type: 'reheat'; alpha: number }
  | { type: 'recycle'; buf: Float32Array }
  | { type: 'stop' };
export interface TickMsg {
  type: 'tick';
  gen: number;
  pos: Float32Array;
  alpha: number;
  settled: boolean;
  /** Average milliseconds per simulation tick in this batch. */
  tickMs: number;
}

interface Port {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<InMsg>) => void) | null;
}
const port = self as unknown as Port;

const ALPHA_MIN = 0.0015;
const ALPHA_DECAY = 1 - Math.pow(0.001, 1 / 280);
const VELOCITY_KEEP = 0.58;
const THETA2 = 0.81;
const DIST_MIN2 = 4;
const DIST_MAX2 = 440 * 440;
const GRAVITY = 0.022;
/** Stiffer pull along z flattens constellations into lenses and the graph into a disc. */
const GRAVITY_Z = 0.05;
const FRAME_MS = 16;
const BUDGET_MS = 11;
/** Small graphs settle in a handful of frames; cap ticks per frame so the unfolding is visible. */
const MAX_TICKS_PER_FRAME = 4;

let gen = 0;
let n = 0;
let X = new Float64Array(0);
let Y = new Float64Array(0);
let Z = new Float64Array(0);
let VX = new Float64Array(0);
let VY = new Float64Array(0);
let VZ = new Float64Array(0);
let FX = new Float64Array(0);
let FY = new Float64Array(0);
let FZ = new Float64Array(0);
let fixedArr: Uint8Array = new Uint8Array(0);
let dragged = -1;
let src: Uint32Array = new Uint32Array(0);
let dst: Uint32Array = new Uint32Array(0);
let dist: Float32Array = new Float32Array(0);
let lstr = new Float32Array(0);
let bias = new Float32Array(0);
let group: Int32Array = new Int32Array(0);
let anchors: Float32Array = new Float32Array(0);
let charge = -40;
let alpha = 0;
let alphaTarget = 0;
let running = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let calmTicks = 0;
const pool: Float32Array[] = [];

// Flat octree.
let cap = 0;
let qx0 = new Float64Array(0);
let qy0 = new Float64Array(0);
let qz0 = new Float64Array(0);
let qs = new Float64Array(0);
let qm = new Float64Array(0);
let qsx = new Float64Array(0);
let qsy = new Float64Array(0);
let qsz = new Float64Array(0);
let qbody = new Int32Array(0);
let qchild = new Int32Array(0);
let qcount = 0;
const EMPTY = -1;
const INTERNAL = -2;
/** Depth is capped at 48 levels and each level adds at most 7 entries. */
const stack = new Int32Array(1024);

function ensureTree(size: number): void {
  if (size <= cap) return;
  cap = Math.max(size, Math.ceil(cap * 1.5));
  qx0 = new Float64Array(cap);
  qy0 = new Float64Array(cap);
  qz0 = new Float64Array(cap);
  qs = new Float64Array(cap);
  qm = new Float64Array(cap);
  qsx = new Float64Array(cap);
  qsy = new Float64Array(cap);
  qsz = new Float64Array(cap);
  qbody = new Int32Array(cap);
  qchild = new Int32Array(cap * 8);
}

function newCell(x0: number, y0: number, z0: number, s: number): number {
  if (qcount >= cap) {
    // Grow while keeping the cells built so far.
    const old = { qx0, qy0, qz0, qs, qm, qsx, qsy, qsz, qbody, qchild };
    const oldCap = cap;
    cap = 0;
    ensureTree(oldCap * 2);
    qx0.set(old.qx0);
    qy0.set(old.qy0);
    qz0.set(old.qz0);
    qs.set(old.qs);
    qm.set(old.qm);
    qsx.set(old.qsx);
    qsy.set(old.qsy);
    qsz.set(old.qsz);
    qbody.set(old.qbody);
    qchild.set(old.qchild);
  }
  const c = qcount++;
  qx0[c] = x0;
  qy0[c] = y0;
  qz0[c] = z0;
  qs[c] = s;
  qm[c] = 0;
  qsx[c] = 0;
  qsy[c] = 0;
  qsz[c] = 0;
  qbody[c] = EMPTY;
  qchild.fill(-1, c * 8, c * 8 + 8);
  return c;
}

function child(node: number, o: number): number {
  const h = qs[node]! / 2;
  return newCell(qx0[node]! + (o & 1 ? h : 0), qy0[node]! + (o & 2 ? h : 0), qz0[node]! + (o & 4 ? h : 0), h);
}

function octant(node: number, x: number, y: number, z: number): number {
  const h = qs[node]! / 2;
  return (x >= qx0[node]! + h ? 1 : 0) | (y >= qy0[node]! + h ? 2 : 0) | (z >= qz0[node]! + h ? 4 : 0);
}

function leaf(c: number, i: number): void {
  qbody[c] = i;
  qm[c] = 1;
  qsx[c] = X[i]!;
  qsy[c] = Y[i]!;
  qsz[c] = Z[i]!;
}

function insert(i: number): void {
  const x = X[i]!;
  const y = Y[i]!;
  const z = Z[i]!;
  let node = 0;
  for (let depth = 0; ; depth++) {
    const b = qbody[node]!;
    if (b === EMPTY) {
      leaf(node, i);
      return;
    }
    if (b >= 0) {
      if (qs[node]! < 1e-3 || depth > 48) {
        qm[node]! += 1;
        qsx[node]! += x;
        qsy[node]! += y;
        qsz[node]! += z;
        return;
      }
      qbody[node] = INTERNAL;
      const oj = octant(node, X[b]!, Y[b]!, Z[b]!);
      const c = child(node, oj);
      qchild[node * 8 + oj] = c;
      leaf(c, b);
    }
    qm[node]! += 1;
    qsx[node]! += x;
    qsy[node]! += y;
    qsz[node]! += z;
    const o = octant(node, x, y, z);
    let c = qchild[node * 8 + o]!;
    if (c < 0) {
      c = child(node, o);
      qchild[node * 8 + o] = c;
      leaf(c, i);
      return;
    }
    node = c;
  }
}

function buildTree(): void {
  let x0 = Infinity;
  let y0 = Infinity;
  let z0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  let z1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = X[i]!;
    const y = Y[i]!;
    const z = Z[i]!;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
    if (z < z0) z0 = z;
    if (z > z1) z1 = z;
  }
  const s = Math.max(x1 - x0, y1 - y0, z1 - z0, 1) * 1.0001 + 1;
  ensureTree(3 * n + 64);
  qcount = 0;
  newCell(x0 - 0.5, y0 - 0.5, z0 - 0.5, s);
  for (let i = 0; i < n; i++) insert(i);
}

function applyCharge(): void {
  buildTree();
  const k0 = charge * alpha;
  for (let i = 0; i < n; i++) {
    const xi = X[i]!;
    const yi = Y[i]!;
    const zi = Z[i]!;
    let vx = 0;
    let vy = 0;
    let vz = 0;
    let sp = 0;
    stack[sp++] = 0;
    while (sp > 0) {
      const node = stack[--sp]!;
      const m = qm[node]!;
      if (m === 0) continue;
      const b = qbody[node]!;
      if (b === i && m === 1) continue;
      let dx = qsx[node]! / m - xi;
      let dy = qsy[node]! / m - yi;
      let dz = qsz[node]! / m - zi;
      let d2 = dx * dx + dy * dy + dz * dz;
      if (b === INTERNAL) {
        const w = qs[node]!;
        if ((w * w) / THETA2 >= d2) {
          for (let o = 0; o < 8; o++) {
            const c = qchild[node * 8 + o]!;
            if (c >= 0) stack[sp++] = c;
          }
          continue;
        }
      }
      if (d2 >= DIST_MAX2) continue;
      if (d2 === 0) {
        // Deterministic nudge, so the same input always relaxes to the same layout: a direction on the golden angle,
        // never zero length (a hashed offset could be zero on every axis for some indices).
        const a = i * 2.399963229728653;
        dx = Math.cos(a) * 1e-3;
        dy = Math.sin(a) * 1e-3;
        dz = ((i % 7) - 3 + 0.5) * 1e-4;
        d2 = dx * dx + dy * dy + dz * dz;
      }
      if (!(d2 > 0)) continue; // never a division by zero
      if (d2 < DIST_MIN2) d2 = Math.sqrt(DIST_MIN2 * d2);
      const k = (k0 * m) / d2;
      vx += dx * k;
      vy += dy * k;
      vz += dz * k;
    }
    VX[i]! += vx;
    VY[i]! += vy;
    VZ[i]! += vz;
  }
}

function applyLinks(): void {
  for (let e = 0; e < src.length; e++) {
    const s = src[e]!;
    const t = dst[e]!;
    let dx = X[t]! + VX[t]! - X[s]! - VX[s]!;
    let dy = Y[t]! + VY[t]! - Y[s]! - VY[s]!;
    let dz = Z[t]! + VZ[t]! - Z[s]! - VZ[s]!;
    let l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-3;
    l = ((l - dist[e]!) / l) * alpha * lstr[e]!;
    dx *= l;
    dy *= l;
    dz *= l;
    const b = bias[e]!;
    VX[t]! -= dx * b;
    VY[t]! -= dy * b;
    VZ[t]! -= dz * b;
    VX[s]! += dx * (1 - b);
    VY[s]! += dy * (1 - b);
    VZ[s]! += dz * (1 - b);
  }
}

function applyGravity(): void {
  const k = GRAVITY * alpha;
  const kz = GRAVITY_Z * alpha;
  for (let i = 0; i < n; i++) {
    const g = group[i]!;
    VX[i]! += (anchors[g * 3]! - X[i]!) * k;
    VY[i]! += (anchors[g * 3 + 1]! - Y[i]!) * k;
    VZ[i]! += (anchors[g * 3 + 2]! - Z[i]!) * kz;
  }
}

function tick(): number {
  alpha += (alphaTarget - alpha) * ALPHA_DECAY;
  applyCharge();
  applyLinks();
  applyGravity();
  let moved = 0;
  for (let i = 0; i < n; i++) {
    if (fixedArr[i] || i === dragged) {
      X[i] = FX[i]!;
      Y[i] = FY[i]!;
      Z[i] = FZ[i]!;
      VX[i] = 0;
      VY[i] = 0;
      VZ[i] = 0;
      continue;
    }
    VX[i]! *= VELOCITY_KEEP;
    VY[i]! *= VELOCITY_KEEP;
    VZ[i]! *= VELOCITY_KEEP;
    X[i]! += VX[i]!;
    Y[i]! += VY[i]!;
    Z[i]! += VZ[i]!;
    moved += Math.abs(VX[i]!) + Math.abs(VY[i]!) + Math.abs(VZ[i]!);
  }
  return n ? moved / n : 0;
}

/**
 * Rebuilds depth for nodes flagged in `free`, holding every x and y still: the same forces, but
 * only their z part moves anything. A fixed number of steps keeps the result reproducible, so a
 * saved 2D arrangement always rises into the same 3D shape.
 */
function relaxDepth(free: Uint8Array): void {
  const steps = n <= 2500 ? 90 : Math.max(24, Math.round(225_000 / n));
  const a0 = 0.7;
  const decay = Math.pow(0.03 / a0, 1 / steps);
  alpha = a0;
  for (let s = 0; s < steps; s++) {
    VX.fill(0);
    VY.fill(0);
    applyCharge();
    applyLinks();
    applyGravity();
    for (let i = 0; i < n; i++) {
      if (!free[i]) {
        VZ[i] = 0;
        continue;
      }
      VZ[i]! *= VELOCITY_KEEP;
      Z[i]! += VZ[i]!;
    }
    alpha *= decay;
  }
  VX.fill(0);
  VY.fill(0);
  VZ.fill(0);
  for (let i = 0; i < n; i++) FZ[i] = Z[i]!;
  alpha = 0;
}

function post(settled: boolean, tickMs = 0): void {
  let buf = pool.pop();
  if (!buf || buf.length !== n * 3) buf = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    buf[i * 3] = X[i]!;
    buf[i * 3 + 1] = Y[i]!;
    buf[i * 3 + 2] = Z[i]!;
  }
  const msg: TickMsg = { type: 'tick', gen, pos: buf, alpha, settled, tickMs };
  port.postMessage(msg, [buf.buffer]);
}

function loop(): void {
  timer = null;
  if (!running) return;
  const t0 = performance.now();
  let ticks = 0;
  let settled = false;
  while (ticks < MAX_TICKS_PER_FRAME && performance.now() - t0 < BUDGET_MS) {
    const motion = tick();
    ticks++;
    calmTicks = motion < 0.015 && alphaTarget === 0 ? calmTicks + 1 : 0;
    if ((alpha < ALPHA_MIN && alphaTarget === 0) || calmTicks > 12) {
      settled = true;
      break;
    }
  }
  post(settled, (performance.now() - t0) / Math.max(1, ticks));
  if (settled) {
    running = false;
    return;
  }
  timer = setTimeout(loop, Math.max(0, FRAME_MS - (performance.now() - t0)));
}

function wake(minAlpha: number): void {
  alpha = Math.max(alpha, minAlpha);
  calmTicks = 0;
  if (!running && n > 0) {
    running = true;
    timer = setTimeout(loop, 0);
  }
}

function init(m: InitMsg): void {
  if (timer) clearTimeout(timer);
  running = false;
  gen = m.gen;
  n = m.n;
  X = new Float64Array(n);
  Y = new Float64Array(n);
  Z = new Float64Array(n);
  VX = new Float64Array(n);
  VY = new Float64Array(n);
  VZ = new Float64Array(n);
  FX = new Float64Array(n);
  FY = new Float64Array(n);
  FZ = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    X[i] = FX[i] = m.pos[i * 3]!;
    Y[i] = FY[i] = m.pos[i * 3 + 1]!;
    Z[i] = FZ[i] = m.pos[i * 3 + 2]!;
  }
  fixedArr = m.fixed;
  dragged = -1;
  src = m.src;
  dst = m.dst;
  dist = m.dist;
  group = m.group;
  anchors = m.anchors;
  charge = m.charge;
  const count = new Int32Array(n);
  for (let e = 0; e < src.length; e++) {
    count[src[e]!]!++;
    count[dst[e]!]!++;
  }
  lstr = new Float32Array(src.length);
  bias = new Float32Array(src.length);
  for (let e = 0; e < src.length; e++) {
    const cs = count[src[e]!]!;
    const ct = count[dst[e]!]!;
    lstr[e] = m.strength[e]! / Math.min(cs, ct);
    bias[e] = cs / (cs + ct);
  }
  pool.length = 0;
  alpha = 0;
  alphaTarget = 0;
  const free = new Uint8Array(n);
  let unknown = 0;
  for (let i = 0; i < n; i++) {
    if (m.zKnown[i]) continue;
    free[i] = 1;
    unknown++;
  }
  if (unknown > 0 && n > 1) relaxDepth(free);
  if (m.alpha > 0) wake(m.alpha);
  else post(true);
}

port.onmessage = (e: MessageEvent<InMsg>) => {
  const m = e.data;
  switch (m.type) {
    case 'init':
      init(m);
      break;
    case 'drag':
      if (m.i < 0 || m.i >= n) return;
      dragged = m.i;
      FX[m.i] = X[m.i] = m.x;
      FY[m.i] = Y[m.i] = m.y;
      FZ[m.i] = Z[m.i] = m.z;
      alphaTarget = 0.12;
      wake(0.12);
      break;
    case 'release':
      if (m.i >= 0 && m.i < n) fixedArr[m.i] = m.keepFixed ? 1 : 0;
      dragged = -1;
      alphaTarget = 0;
      wake(0.05);
      break;
    case 'fix':
      if (m.i < 0 || m.i >= n) return;
      fixedArr[m.i] = m.fixed ? 1 : 0;
      FX[m.i] = X[m.i]!;
      FY[m.i] = Y[m.i]!;
      FZ[m.i] = Z[m.i]!;
      wake(0.08);
      break;
    case 'reheat':
      wake(m.alpha);
      break;
    case 'recycle':
      if (m.buf.length === n * 3 && pool.length < 3) pool.push(m.buf);
      break;
    case 'stop':
      if (timer) clearTimeout(timer);
      running = false;
      break;
  }
};

import { convexHull, pointInPolygon, pushHalo, type Pt } from './geometry';
import { drawLabels, type ClusterLabel, type ProjectLabel } from './labels';
import { Layout, seedLayout } from './layout';
import { edgeShown, neighbourhood, type GraphModel } from './model';
import { css, hash32, mix, projectColor, THEMES, type RGB, type ThemeSpec } from './palette';
import { CLOUD_STRIDE, Renderer, type Camera } from './renderer';
import { ALL_RELS, EMPH, F, ROLE, type ThemeName } from './types';

export interface EngineEvents {
  hover(i: number, x: number, y: number): void;
  select(i: number): void;
  lasso(indices: number[]): void;
  layout(running: boolean): void;
  /** Layout cooled after real movement: positions are worth saving. */
  settled(): void;
  pinned(i: number, fixed: boolean): void;
  context(lost: boolean): void;
}

export interface SavedCamera {
  yaw: number;
  pitch: number;
  /** Relative to the zoom that fits the whole graph. */
  zoom: number;
  tx: number;
  ty: number;
  tz: number;
  /** Where the target sat on screen (offset from the centre, CSS px); absent in views saved before it was kept. */
  ox?: number;
  oy?: number;
}

export interface View {
  /** Relations shown, one bit per REL_CODE (bit 0: similarity). */
  relMask: number;
  /** Links inferred by AI or a bot shown. */
  inferred: boolean;
  /** Only the selected record's neighbourhood, this many steps out (0: everything). */
  hops: number;
  timeLo: number;
  timeHi: number;
  birth: boolean;
  lassoMode: boolean;
  matches: number[];
  lassoSel: number[];
  selected: number;
  shimmer: boolean;
  /** Turn slowly on its axis when nobody is interacting. */
  spin: boolean;
}

const TIME_FADE = 0.012;
const MIN_ZOOM = 0.02;
const MAX_ZOOM = 14;
/** Vertical field of view: wide enough for depth to read, narrow enough to keep shapes calm. */
const TAN_HALF = Math.tan((50 * Math.PI) / 180 / 2);
/** Resting tilt: the disc leans back far enough to read as 3D while titles stay legible. */
const DEFAULT_PITCH = 0.82;
const DEFAULT_YAW = -0.3;
const MAX_PITCH = 1.48;
const ROTATE_PER_PX = 0.0065;
/** Idle auto-rotation in radians per second, the pause before it resumes, and its frame interval. */
const SPIN = 0.055;
const IDLE_MS = 8000;
const SPIN_FRAME_MS = 33;
/** On first load the flat galaxy rises into 3D and tilts back. */
const INTRO_MS = 2400;
const INTRO_DELAY_MS = 250;
const BUCKETS = 512;
/** Threads shown at the fitted zoom; the count grows with the square of the zoom, the most important first. */
const EDGE_BUDGET = 1600;

/** Orbit camera: target point, zoom at the target, yaw about the disc's axis, tilt, and where the target sits on screen (offset from the centre). */
interface Cam {
  tx: number;
  ty: number;
  tz: number;
  zoom: number;
  yaw: number;
  pitch: number;
  ox: number;
  oy: number;
}

const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

let motionQuery: MediaQueryList | null = null;
/** Asked every frame, so the media query is created once and read live. */
export function reducedMotion(): boolean {
  motionQuery ??= window.matchMedia('(prefers-reduced-motion: reduce)');
  return motionQuery.matches;
}

function nodePx(r: number, zoom: number): number {
  const z = zoom <= 1 ? zoom : Math.pow(zoom, 0.22);
  return Math.min(Math.max(r * z * 0.55, 1.5 + 0.16 * r), 1.6 + 0.42 * r);
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

function wrapAngle(a: number): number {
  return a - 2 * Math.PI * Math.round(a / (2 * Math.PI));
}

/**
 * The imperative heart of the graph screen. React hands it a model and view options; it owns the
 * renderer, the layout worker, the orbit camera and pointer interaction, and renders only on
 * demand (or at a modest rate while idling in auto-rotation).
 */
export class GraphEngine {
  private renderer: Renderer;
  private layout: Layout;
  private overlay: CanvasRenderingContext2D;
  private model: GraphModel | null = null;
  private theme: ThemeSpec;
  private themeName: ThemeName;
  /** x, y, z per node. */
  private pos = new Float32Array(0);
  private sx = new Float32Array(0);
  private sy = new Float32Array(0);
  private sr = new Float32Array(0);
  /** View-space depth (relative to the target) and depth fog per node, from the last projection. */
  private sz = new Float32Array(0);
  private sf = new Float32Array(0);
  private cover = new Float32Array(0);
  private vis = new Float32Array(0);
  private emph = new Uint8Array(0);
  private state = new Uint8Array(0);
  private order = new Uint32Array(0);
  private bucket = new Uint16Array(0);
  private counts = new Uint32Array(BUCKETS * 2 + 1);
  private colorCss: string[] = [];
  private slotCss = new Map<number, string>();
  private cloudsDirty = true;
  /** Edges eligible to show under the relation mask and inferred switch (edgeRanks). */
  private shownEdges = 0;
  private clusterLabels: ClusterLabel[] = [];
  private projectLabels: ProjectLabel[] = [];

  private width = 1;
  private height = 1;
  private dpr = 1;
  private cam: Cam = { tx: 0, ty: 0, tz: 0, zoom: 1, yaw: DEFAULT_YAW, pitch: DEFAULT_PITCH, ox: 0, oy: 0 };
  /** World-to-view rotation, rows: right, down, forward. */
  private rot = new Float32Array(9);
  private rotGL = new Float32Array(9);
  private zscale = 1;
  /** Centre and rough radius of the visible graph: where the dust and core sit, and the depth-fog scale. */
  private center: [number, number, number] = [0, 0, 0];
  private range = 300;
  private fitZoom = 1;
  private autoFit = true;
  /** Width covered by the selection card or record panel on the right. */
  private insetRight = 0;
  private tween: { from: Cam; to: Cam; t0: number; ms: number } | null = null;
  private inertia: { yaw: number; pitch: number } | null = null;
  private intro: { t0: number } | null = null;
  private skipIntro = false;
  private lastInput = -Infinity;
  private spinLevel = 0;
  private lastFrame = 0;
  private raf = 0;
  private spinTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private ambientUntil = 0;
  private ambientTimer: ReturnType<typeof setTimeout> | null = null;
  private moved = false;
  /** Rolling costs, exposed as data attributes on the canvas for diagnostics. */
  private stats = { frameMs: 0, tickMs: 0, frames: 0 };

  private view: View = {
    relMask: ALL_RELS,
    inferred: true,
    hops: 0,
    timeLo: 0,
    timeHi: 1,
    birth: false,
    lassoMode: false,
    matches: [],
    lassoSel: [],
    selected: -1,
    shimmer: true,
    spin: true,
  };
  private hover = -1;
  private pointers = new Map<number, { x: number; y: number }>();
  private gesture:
    | { kind: 'orbit'; x: number; y: number; yaw: number; pitch: number; lx: number; ly: number; lt: number; vyaw: number; vpitch: number; moved: boolean }
    | { kind: 'pan'; x: number; y: number; tx: number; ty: number; tz: number; moved: boolean }
    | { kind: 'node'; i: number; x: number; y: number; vz: number; dx: number; dy: number; dz: number; moved: boolean }
    | { kind: 'lasso'; pts: Pt[] }
    | { kind: 'pinch'; d: number; zoom: number; p: [number, number, number] }
    | null = null;
  private ro: ResizeObserver;
  private disposers: (() => void)[] = [];

  constructor(
    private host: HTMLElement,
    private canvas: HTMLCanvasElement,
    overlay: HTMLCanvasElement,
    themeName: ThemeName,
    private events: EngineEvents,
  ) {
    this.renderer = new Renderer(canvas);
    this.overlay = overlay.getContext('2d')!;
    this.themeName = themeName;
    this.theme = THEMES[themeName];
    this.layout = new Layout((p, _alpha, settled, tickMs) => {
      if (tickMs > 0) this.stats.tickMs = this.stats.tickMs * 0.8 + tickMs * 0.2;
      this.onTick(p, settled);
    });
    this.ro = new ResizeObserver(() => this.resize(overlay));
    this.ro.observe(host);
    this.resize(overlay);
    this.bindEvents();
  }

  destroy(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    for (const t of [this.ambientTimer, this.spinTimer, this.idleTimer]) if (t) clearTimeout(t);
    this.ro.disconnect();
    this.layout.destroy();
    for (const d of this.disposers) d();
  }

  // ---- data -----------------------------------------------------------------------------------

  setModel(model: GraphModel, opts: { ignoreSaved?: boolean } = {}): void {
    const prev = this.model;
    let current: Map<string, [number, number, number, boolean]> | null = null;
    if (prev && !opts.ignoreSaved) {
      current = new Map();
      for (let i = 0; i < prev.n; i++) current.set(prev.nodes[i]!.id, [this.pos[i * 3]!, this.pos[i * 3 + 1]!, this.pos[i * 3 + 2]!, (prev.flags[i]! & F.fixed) !== 0]);
    }
    this.model = model;
    const n = model.n;
    const seed = seedLayout(model, current, !!opts.ignoreSaved);
    for (let i = 0; i < n; i++) {
      if (seed.fixed[i]) model.flags[i]! |= F.fixed;
      else model.flags[i]! &= ~F.fixed;
    }
    this.pos = seed.pos.slice();
    this.sx = new Float32Array(n);
    this.sy = new Float32Array(n);
    this.sr = new Float32Array(n);
    this.sz = new Float32Array(n);
    this.sf = new Float32Array(n).fill(1);
    this.vis = new Float32Array(n).fill(1);
    this.emph = new Uint8Array(n).fill(EMPH.normal);
    this.state = new Uint8Array(n * 4);
    this.order = new Uint32Array(n);
    this.bucket = new Uint16Array(n);
    this.hover = -1;
    this.gesture = null;

    this.renderer.setNodes(n, this.attrs(), this.nodeMeta());
    this.uploadEdges();
    // An empty graph keeps nothing of the last one: its clouds, topic halos and labels are rebuilt only for nodes.
    if (n === 0) {
      this.projectLabels = [];
      this.clusterLabels = [];
      this.renderer.setHulls(new Float32Array(0), 0);
      this.renderer.setClouds(new Float32Array(0), 0);
    }
    this.renderer.setPositions(this.pos);
    this.updateVis();
    this.updateState();
    this.cloudsDirty = true;
    this.measure();

    const known = seed.alpha === 0 || (current !== null && current.size > n * 0.5);
    this.autoFit = !known || !prev;
    // The first view rises out of the flat map it used to be.
    if (!prev && n > 1 && !this.skipIntro && !reducedMotion()) {
      this.intro = { t0: performance.now() + INTRO_DELAY_MS };
      this.zscale = 0;
      this.cam.pitch = 0;
      this.cam.yaw = DEFAULT_YAW + 0.7;
    }
    if (this.autoFit) this.fit(false);
    this.moved = false;
    this.layout.start(model, seed);
    this.events.layout(seed.alpha > 0);
    this.requestRender();
  }

  /**
   * Per edge: its reveal rank among the edges shown now (the relations on, and inferred links if they are), 0 first to 1
   * last, and its basis. Edges not shown rank last; the visible budget is counted against those that are (shownEdges).
   */
  private uploadEdges(): void {
    const m = this.model!;
    const ends = new Uint32Array(m.m * 2);
    const rw = new Float32Array(m.m * 2);
    for (let e = 0; e < m.m; e++) {
      ends[e * 2] = m.es[e]!;
      ends[e * 2 + 1] = m.et[e]!;
      rw[e * 2] = m.erel[e]!;
      rw[e * 2 + 1] = m.ew[e]!;
    }
    this.renderer.setEdges(ends, rw, this.edgeRanks());
  }

  private edgeRanks(): Float32Array {
    const m = this.model!;
    const rb = new Float32Array(m.m * 2);
    let shown = 0;
    for (let e = 0; e < m.m; e++) if (edgeShown(m, e, this.view.relMask, this.view.inferred)) shown++;
    let p = 0;
    for (let k = 0; k < m.m; k++) {
      const e = m.eorder[k]!;
      rb[e * 2 + 1] = m.eb[e]!;
      rb[e * 2] = edgeShown(m, e, this.view.relMask, this.view.inferred) ? (shown > 1 ? p++ / (shown - 1) : 0) : 1;
    }
    this.shownEdges = shown;
    return rb;
  }

  /** Per-node shader inputs: freshness, flags, normalised creation time, shimmer phase. */
  private nodeMeta(): Float32Array {
    const m = this.model!;
    const meta = new Float32Array(m.n * 4);
    for (let i = 0; i < m.n; i++) {
      meta[i * 4] = m.fresh[i]!;
      meta[i * 4 + 1] = m.flags[i]!;
      meta[i * 4 + 2] = m.createdT[i]!;
      meta[i * 4 + 3] = m.phase[i]!;
    }
    return meta;
  }

  /** Re-uploads node attributes after flags change (pins). */
  private refreshNodes(): void {
    if (!this.model) return;
    this.renderer.setNodes(this.model.n, this.attrs(), this.nodeMeta());
    this.renderer.setPositions(this.pos);
    this.updateState();
  }

  private attrs(): Float32Array {
    const m = this.model!;
    const attr = new Float32Array(m.n * 4);
    const cache = new Map<number, RGB>();
    this.slotCss.clear();
    this.colorCss = new Array<string>(m.n);
    for (let i = 0; i < m.n; i++) {
      const s = m.slot[i]!;
      let c = cache.get(s);
      if (!c) {
        c = projectColor(this.themeName, s < 0 ? undefined : s);
        cache.set(s, c);
        this.slotCss.set(s, css(c));
      }
      attr[i * 4] = c[0];
      attr[i * 4 + 1] = c[1];
      attr[i * 4 + 2] = c[2];
      attr[i * 4 + 3] = m.radius[i]!;
      this.colorCss[i] = this.slotCss.get(s)!;
    }
    return attr;
  }

  setTheme(name: ThemeName): void {
    if (name === this.themeName) return;
    this.themeName = name;
    this.theme = THEMES[name];
    if (this.model) this.renderer.setAttr(this.attrs());
    this.cloudsDirty = true;
    this.requestRender();
  }

  setView(v: Partial<View>): void {
    const prev = this.view;
    this.view = { ...prev, ...v };
    if (v.timeLo !== undefined || v.timeHi !== undefined) {
      this.updateVis();
      this.cloudsDirty = true;
    }
    if (v.selected !== undefined || v.matches !== undefined || v.lassoSel !== undefined || v.relMask !== undefined || v.inferred !== undefined || v.hops !== undefined) this.updateState();
    // Which threads are revealed first depends on which are shown at all.
    if (this.model && ((v.relMask !== undefined && v.relMask !== prev.relMask) || (v.inferred !== undefined && v.inferred !== prev.inferred))) this.uploadEdges();
    if (v.shimmer === false) this.ambientUntil = 0;
    if (v.lassoMode !== undefined) this.canvas.style.cursor = v.lassoMode ? 'crosshair' : '';
    this.requestRender();
  }

  /** Positions for persistence: every node, with its depth and pin state. */
  positions(): { id: string; x: number; y: number; z: number; pinned: boolean }[] {
    const m = this.model;
    if (!m) return [];
    const out = [];
    for (let i = 0; i < m.n; i++) {
      const x = this.pos[i * 3]!;
      const y = this.pos[i * 3 + 1]!;
      const z = this.pos[i * 3 + 2]!;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      out.push({ id: m.nodes[i]!.id, x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, z: Math.round(z * 10) / 10, pinned: (m.flags[i]! & F.fixed) !== 0 });
    }
    return out;
  }

  isFixed(i: number): boolean {
    return !!this.model && (this.model.flags[i]! & F.fixed) !== 0;
  }

  setFixed(i: number, fixed: boolean): void {
    const m = this.model;
    if (!m || i < 0 || i >= m.n) return;
    if (fixed) m.flags[i]! |= F.fixed;
    else m.flags[i]! &= ~F.fixed;
    this.refreshNodes();
    this.layout.fix(i, fixed);
    this.events.layout(true);
    this.events.pinned(i, fixed);
    this.requestRender();
  }

  /** Space taken by an overlay on the right, so framing and labels avoid it. */
  setInsets(right: number): void {
    if (right === this.insetRight) return;
    this.insetRight = right;
    this.requestRender();
  }

  relax(): void {
    if (!this.model) return;
    this.layout.reheat(0.5);
    this.events.layout(true);
  }

  resetLayout(): void {
    if (this.model) this.setModel(this.model, { ignoreSaved: true });
  }

  // ---- derived state --------------------------------------------------------------------------

  private updateVis(): void {
    const m = this.model;
    if (!m) return;
    const { timeLo, timeHi } = this.view;
    for (let i = 0; i < m.n; i++) {
      const t = m.createdT[i]!;
      this.vis[i] = smoothstep(timeLo - TIME_FADE, timeLo, t) * (1 - smoothstep(timeHi, timeHi + TIME_FADE, t));
    }
  }

  /** The records shown when looking at a neighbourhood (null: all). */
  hood(): number[] | null {
    const m = this.model;
    const { selected, hops, relMask, inferred } = this.view;
    if (!m || hops <= 0 || selected < 0 || selected >= m.n) return null;
    return [...neighbourhood(m, selected, hops, relMask, inferred)];
  }

  private updateState(): void {
    const m = this.model;
    if (!m) return;
    const n = m.n;
    const { selected, matches, lassoSel } = this.view;
    const focus = this.hover >= 0 ? this.hover : selected;
    const st = this.state;
    st.fill(0);
    const lit = (i: number) => (this.emph[i] = EMPH.lit);
    if (focus >= 0 && focus < n) {
      this.emph.fill(EMPH.dim);
      lit(focus);
      if (selected >= 0 && selected < n) lit(selected);
      for (let k = m.adjStart[focus]!; k < m.adjStart[focus + 1]!; k++) if (edgeShown(m, m.adjEdge[k]!, this.view.relMask, this.view.inferred)) lit(m.adjNode[k]!);
    } else if (matches.length) {
      this.emph.fill(EMPH.dim);
      for (const i of matches) lit(i);
    } else if (lassoSel.length) {
      this.emph.fill(EMPH.dim);
      for (const i of lassoSel) lit(i);
    } else this.emph.fill(EMPH.normal);
    // Looking at a neighbourhood: everything else steps out of the way.
    const hood = this.hood();
    if (hood) {
      const inside = new Uint8Array(n);
      for (const i of hood) inside[i] = 1;
      for (let i = 0; i < n; i++) if (!inside[i]) this.emph[i] = EMPH.out;
    }
    for (let i = 0; i < n; i++) st[i * 4] = this.emph[i]!;
    if (this.hover >= 0) st[this.hover * 4 + 1]! |= ROLE.hover;
    if (selected >= 0 && selected < n) st[selected * 4 + 1]! |= ROLE.selected;
    for (const i of matches) st[i * 4 + 1]! |= ROLE.match;
    for (const i of lassoSel) st[i * 4 + 1]! |= ROLE.lasso;
    this.renderer.setState(st);
  }

  /**
   * Draw order, back to front within each layer: quiet nodes, then lit ones, then the selection
   * and the focus on top. A counting sort over depth buckets keeps this linear for any graph size.
   */
  private buildOrder(): void {
    const m = this.model!;
    const n = m.n;
    const { selected } = this.view;
    const focus = this.hover >= 0 ? this.hover : selected;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < n; i++) {
      const z = this.sz[i]!;
      if (z < lo) lo = z;
      if (z > hi) hi = z;
    }
    const scale = (BUCKETS - 1) / Math.max(hi - lo, 1e-6);
    const cnt = this.counts;
    cnt.fill(0);
    for (let i = 0; i < n; i++) {
      if (i === focus || i === selected) continue;
      const b = (this.emph[i] === EMPH.lit ? BUCKETS : 0) + Math.floor((hi - this.sz[i]!) * scale);
      this.bucket[i] = b;
      cnt[b + 1]!++;
    }
    for (let b = 1; b <= BUCKETS * 2; b++) cnt[b]! += cnt[b - 1]!;
    const order = this.order;
    for (let i = 0; i < n; i++) {
      if (i === focus || i === selected) continue;
      order[cnt[this.bucket[i]!]!++] = i;
    }
    let k = cnt[BUCKETS * 2 - 1]!;
    if (selected >= 0 && selected < n && selected !== focus) order[k++] = selected;
    if (focus >= 0 && focus < n) order[k++] = focus;
    this.renderer.setOrder(order.subarray(0, k));
  }

  // ---- layout ---------------------------------------------------------------------------------

  private onTick(p: Float32Array, settled: boolean): void {
    if (!this.model || p.length !== this.model.n * 3) return;
    const drag = this.gesture?.kind === 'node' && this.gesture.moved ? this.gesture.i : -1;
    const keep = drag >= 0 ? this.pos.slice(drag * 3, drag * 3 + 3) : null;
    if (!settled) this.moved = true;
    this.pos.set(p);
    if (keep) this.pos.set(keep, drag * 3);
    this.layout.recycle(p);
    this.renderer.setPositions(this.pos);
    this.cloudsDirty = true;
    this.measure();
    if (this.autoFit) this.fit(false, true);
    this.requestRender();
    if (settled) {
      this.events.layout(false);
      this.computeFitZoom();
      if (this.moved) this.events.settled();
      this.moved = false;
      this.wakeAmbient();
    }
  }

  /**
   * Centre and radius of the whole graph, for the dust, the core glow and depth fog. Hidden nodes
   * count too, so the galaxy holds still while the time window changes.
   */
  private measure(): void {
    const m = this.model;
    if (!m || !m.n) return;
    const c = m.n;
    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (let i = 0; i < c; i++) {
      sx += this.pos[i * 3]!;
      sy += this.pos[i * 3 + 1]!;
      sz += this.pos[i * 3 + 2]!;
    }
    const cx = sx / c;
    const cy = sy / c;
    const cz = sz / c;
    let ss = 0;
    for (let i = 0; i < c; i++) {
      const dx = this.pos[i * 3]! - cx;
      const dy = this.pos[i * 3 + 1]! - cy;
      const dz = this.pos[i * 3 + 2]! - cz;
      ss += dx * dx + dy * dy + dz * dz;
    }
    this.center = [cx, cy, cz];
    this.range = Math.sqrt(ss / c) * 1.5 + 40;
  }

  // ---- camera ---------------------------------------------------------------------------------

  /** Rotation for the current yaw and pitch. At yaw 0, pitch 0 it is the identity: the old flat view. */
  private basis(): void {
    const c = Math.cos(this.cam.yaw);
    const s = Math.sin(this.cam.yaw);
    const cp = Math.cos(this.cam.pitch);
    const sp = Math.sin(this.cam.pitch);
    const R = this.rot;
    R[0] = c;
    R[1] = -s;
    R[2] = 0;
    R[3] = cp * s;
    R[4] = cp * c;
    R[5] = sp;
    R[6] = -sp * s;
    R[7] = -sp * c;
    R[8] = cp;
    for (let r = 0; r < 3; r++) for (let k = 0; k < 3; k++) this.rotGL[k * 3 + r] = R[r * 3 + k]!;
  }

  private focal(): number {
    return this.height / 2 / TAN_HALF;
  }

  private dist(): number {
    return this.focal() / this.cam.zoom;
  }

  private principal(): [number, number] {
    return [this.width / 2 + this.cam.ox, this.height / 2 + this.cam.oy];
  }

  /**
   * Camera that frames nodes inside the area left free by the floating controls, at the given
   * tilt and for any yaw, so idle rotation never pushes the graph off screen.
   */
  private frameFor(sel: 'visible' | 'all' | number[], pitch: number, pad = 0, yaw = this.intro ? DEFAULT_YAW : this.cam.yaw, inset = this.insetRight): Cam | null {
    const m = this.model;
    if (!m || m.n === 0) return null;
    let idx: ArrayLike<number>;
    if (Array.isArray(sel)) idx = sel;
    else {
      const list: number[] = [];
      for (let i = 0; i < m.n; i++) if (sel === 'all' || this.vis[i]! >= 0.5) list.push(i);
      if (!list.length) for (let i = 0; i < m.n; i++) list.push(i);
      idx = list;
    }
    if (!idx.length) return null;
    // Orbit around the centroid: the galaxy's centre of mass is what should stay put while it turns.
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (let k = 0; k < idx.length; k++) {
      const i = idx[k]!;
      cx += this.pos[i * 3]!;
      cy += this.pos[i * 3 + 1]!;
      cz += this.pos[i * 3 + 2]!;
    }
    cx /= idx.length;
    cy /= idx.length;
    cz /= idx.length;
    const top = Math.min(110, this.height * 0.16);
    const bottom = Math.min(96, this.height * 0.14);
    const side = Math.min(70, this.width * 0.06);
    const right = Math.min(inset, this.width * 0.5);
    const lx = Math.max(40, (this.width - side * 2 - right) / 2);
    const ly = Math.max(40, (this.height - top - bottom) / 2);
    // While it turns, the far ends may sweep under the floating controls but not off the stage.
    const sx = Math.max(40, (this.width - right) / 2 - 16);
    const sy = Math.max(40, this.height / 2 - 16);
    const f = this.focal();
    const cy0 = Math.cos(yaw);
    const sy0 = Math.sin(yaw);
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    const acp = Math.abs(cp);
    const asp = Math.abs(sp);
    // Largest zoom at which a half-extent h, nearer than the target by d, still fits in l:
    // h * zoom * f / (f - d * zoom) <= l.
    const fits = (h: number, d: number, l: number) => (h * f + l * d > 0 ? (l * f) / (h * f + l * d) : Infinity);
    const bound = new Float32Array(idx.length);
    for (let k = 0; k < idx.length; k++) {
      const i = idx[k]!;
      const r = m.radius[i]! + pad;
      const dx = this.pos[i * 3]! - cx;
      const dy = this.pos[i * 3 + 1]! - cy;
      const dz = this.pos[i * 3 + 2]! - cz;
      // This angle, in the free area.
      const u = sy0 * dx + cy0 * dy;
      const vx = cy0 * dx - sy0 * dy;
      const vy = cp * u + sp * dz;
      const vz = -sp * u + cp * dz;
      let b = Math.min(fits(Math.abs(vx) + r, -vz, lx), fits(Math.abs(vy) + r, -vz, ly));
      // Any yaw, on the whole stage.
      const rho = Math.hypot(dx, dy) + r;
      const az = Math.abs(dz) + r;
      b = Math.min(b, fits(rho, asp * rho + acp * az, sx), fits(acp * rho + asp * az, asp * rho + acp * az, sy));
      bound[k] = b;
    }
    // A few stragglers may drift into the margins; the bulk sets the zoom.
    bound.sort();
    const zoom = Math.min(2.2, bound[idx.length >= 40 ? Math.floor(idx.length * 0.03) : 0]!);
    return { tx: cx, ty: cy, tz: cz, zoom: Math.max(MIN_ZOOM, zoom), yaw, pitch, ox: -right / 2, oy: (top - bottom) / 2 };
  }

  private framePitch(): number {
    return this.intro ? DEFAULT_PITCH : this.cam.pitch;
  }

  /** The zoom fitting the whole graph shown now, seen from this angle (a saved view's zoom is relative to it). */
  // With no panel inset, so the same view keeps its zoom whether a card or the record panel is open or not.
  private fitZoomAt(pitch: number, yaw: number): number {
    return this.frameFor('all', pitch, 0, yaw, 0)?.zoom ?? this.fitZoom;
  }

  private computeFitZoom(): void {
    const t = this.frameFor('all', this.framePitch());
    if (t) this.fitZoom = t.zoom;
  }

  fit(animate = true, soft = false): void {
    const target = this.frameFor('visible', this.framePitch());
    if (!target) return;
    this.fitZoom = soft ? target.zoom : (this.frameFor('all', target.pitch)?.zoom ?? target.zoom);
    if (soft) {
      const k = 0.3;
      const c = this.cam;
      c.tx += (target.tx - c.tx) * k;
      c.ty += (target.ty - c.ty) * k;
      c.tz += (target.tz - c.tz) * k;
      c.ox += (target.ox - c.ox) * k;
      c.oy += (target.oy - c.oy) * k;
      c.zoom = Math.exp(Math.log(c.zoom) + (Math.log(target.zoom) - Math.log(c.zoom)) * k);
      return;
    }
    target.pitch = this.cam.pitch;
    this.flyTo(target, animate);
  }

  /** Back to the resting orientation, framing everything. */
  resetView(): void {
    if (!this.model) return;
    this.touch();
    this.endIntro();
    this.autoFit = false;
    const target = this.frameFor('visible', DEFAULT_PITCH, 0, this.cam.yaw + wrapAngle(DEFAULT_YAW - this.cam.yaw));
    if (target) this.flyTo(target, true, 900);
  }

  /** Test and deep-link hook: start from a given orientation, in degrees. */
  setOrientation(yawDeg: number, pitchDeg: number): void {
    this.skipIntro = true;
    this.endIntro();
    this.cam.yaw = (yawDeg * Math.PI) / 180;
    this.cam.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, (pitchDeg * Math.PI) / 180));
    if (this.autoFit) this.fit(false);
    this.requestRender();
  }

  focusNode(i: number, animate = true): void {
    if (!this.model || i < 0 || i >= this.model.n) return;
    this.autoFit = false;
    this.endIntro();
    const z = Math.max(this.cam.zoom, Math.min(MAX_ZOOM, this.fitZoom * 3.2));
    const dx = Math.min(this.insetRight, this.width * 0.5) / 2;
    this.flyTo({ ...this.cam, tx: this.pos[i * 3]!, ty: this.pos[i * 3 + 1]!, tz: this.pos[i * 3 + 2]! * this.zscale, zoom: z, ox: -dx, oy: 0 }, animate);
  }

  fitNodes(indices: number[]): void {
    if (!this.model || !indices.length) return;
    this.autoFit = false;
    const t = this.frameFor(indices, this.cam.pitch, 60);
    if (!t) return;
    t.zoom = Math.min(t.zoom, this.fitZoom * 6);
    this.flyTo(t, true);
  }

  /** The camera as a saved view keeps it: the angle, the point looked at, and the zoom relative to the fitted one. */
  savedCamera(): SavedCamera {
    const c = this.cam;
    return { yaw: c.yaw, pitch: c.pitch, zoom: c.zoom / this.fitZoomAt(c.pitch, c.yaw), tx: c.tx, ty: c.ty, tz: c.tz, ox: c.ox, oy: c.oy };
  }

  setSavedCamera(s: SavedCamera, animate = true): void {
    if (!this.model) return;
    this.autoFit = false;
    this.endIntro();
    this.touch();
    // Relative to the zoom fitting this graph (another subset may have been shown just before) at the saved angle, with
    // no panel inset (fitZoomAt); the target sits where it sat on screen. fitZoom (for labels and limits) follows the
    // insets in place now.
    const pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, s.pitch));
    const frame = this.frameFor('all', pitch, 0, s.yaw);
    if (frame) this.fitZoom = frame.zoom;
    const ox = s.ox ?? (frame ? frame.ox : this.cam.ox);
    const oy = s.oy ?? (frame ? frame.oy : this.cam.oy);
    this.flyTo({ ...this.cam, tx: s.tx, ty: s.ty, tz: s.tz, yaw: s.yaw, pitch, ox, oy, zoom: this.clampZoom(s.zoom * this.fitZoomAt(pitch, s.yaw)) }, animate, 700);
  }

  zoomBy(factor: number): void {
    this.autoFit = false;
    this.touch();
    this.flyTo({ ...this.cam, zoom: this.clampZoom(this.cam.zoom * factor) }, true);
  }

  private clampZoom(z: number): number {
    return Math.min(MAX_ZOOM, Math.max(Math.min(MIN_ZOOM, this.fitZoom * 0.3), z));
  }

  private flyTo(to: Cam, animate: boolean, ms = 520): void {
    this.inertia = null;
    if (!animate || reducedMotion()) {
      this.tween = null;
      this.cam = { ...to };
      this.requestRender();
      return;
    }
    const from = { ...this.cam };
    to = { ...to, yaw: from.yaw + wrapAngle(to.yaw - from.yaw) };
    this.tween = { from, to, t0: performance.now(), ms };
    this.requestRender();
  }

  private endIntro(): void {
    if (!this.intro) return;
    this.intro = null;
    this.zscale = 1;
  }

  /** Someone is interacting: idle rotation stops and only resumes after a quiet spell. */
  private touch(): void {
    this.lastInput = performance.now();
    this.spinLevel = 0;
  }

  /** World point on the plane through the target, facing the camera, under a screen point. */
  private planePoint(x: number, y: number): [number, number, number] {
    this.basis();
    const R = this.rot;
    const [px, py] = this.principal();
    const a = (x - px) / this.cam.zoom;
    const b = (y - py) / this.cam.zoom;
    return [this.cam.tx + R[0]! * a + R[3]! * b, this.cam.ty + R[1]! * a + R[4]! * b, this.cam.tz + R[2]! * a + R[5]! * b];
  }

  /** Moves the target so that `p` (on the target plane) sits under the screen point. */
  private anchorAt(p: [number, number, number], x: number, y: number): void {
    const R = this.rot;
    const [px, py] = this.principal();
    const a = (x - px) / this.cam.zoom;
    const b = (y - py) / this.cam.zoom;
    this.cam.tx = p[0] - R[0]! * a - R[3]! * b;
    this.cam.ty = p[1] - R[1]! * a - R[4]! * b;
    this.cam.tz = p[2] - R[2]! * a - R[5]! * b;
  }

  /** World position (unscaled z) of a screen point at a given view depth. */
  private unproject(x: number, y: number, vz: number): [number, number, number] {
    this.basis();
    const R = this.rot;
    const [px, py] = this.principal();
    const d = this.dist();
    const z = this.cam.zoom * (d / Math.max(d + vz, d * 0.02));
    const a = (x - px) / z;
    const b = (y - py) / z;
    const wz = this.cam.tz + R[2]! * a + R[5]! * b + R[8]! * vz;
    return [this.cam.tx + R[0]! * a + R[3]! * b + R[6]! * vz, this.cam.ty + R[1]! * a + R[4]! * b + R[7]! * vz, wz / Math.max(this.zscale, 0.05)];
  }

  // ---- rendering ------------------------------------------------------------------------------

  requestRender(): void {
    if (!this.raf) this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  private wakeAmbient(): void {
    if (!this.view.shimmer || reducedMotion()) return;
    this.ambientUntil = performance.now() + 9000;
    this.scheduleAmbient();
  }

  private scheduleAmbient(): void {
    if (this.ambientTimer || this.ambientUntil === 0) return;
    this.ambientTimer = setTimeout(() => {
      this.ambientTimer = null;
      this.requestRender();
    }, 40);
  }

  private spinWanted(now: number): boolean {
    return (
      this.view.spin &&
      !!this.model &&
      this.model.n > 1 &&
      !this.gesture &&
      !this.tween &&
      !this.inertia &&
      !this.intro &&
      !this.view.lassoMode &&
      now - this.lastInput > IDLE_MS &&
      !reducedMotion()
    );
  }

  /** Keeps the loop alive: every frame while something animates, a modest rate while idling in rotation, or one wake-up when the idle pause ends. */
  private schedule(now: number, busy: boolean, spinning: boolean): void {
    if (busy) {
      this.requestRender();
      return;
    }
    if (spinning) {
      if (!this.spinTimer)
        this.spinTimer = setTimeout(() => {
          this.spinTimer = null;
          this.requestRender();
        }, SPIN_FRAME_MS);
      return;
    }
    // Only the quiet spell can be waited out; anything else (lasso mode, no model) wakes us itself.
    const wait = this.lastInput + IDLE_MS - now;
    if (this.idleTimer || wait <= 0 || !this.view.spin || !this.model || reducedMotion()) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.requestRender();
    }, wait + 20);
  }

  private frame(now: number): void {
    this.raf = 0;
    const dt = this.lastFrame ? Math.min(0.05, Math.max(0, (now - this.lastFrame) / 1000)) : 0;
    this.lastFrame = now;
    const c = this.cam;
    if (this.tween) {
      const tw = this.tween;
      const t = Math.min(1, (now - tw.t0) / tw.ms);
      const e = ease(t);
      const lerp = (a: number, b: number) => a + (b - a) * e;
      c.tx = lerp(tw.from.tx, tw.to.tx);
      c.ty = lerp(tw.from.ty, tw.to.ty);
      c.tz = lerp(tw.from.tz, tw.to.tz);
      c.ox = lerp(tw.from.ox, tw.to.ox);
      c.oy = lerp(tw.from.oy, tw.to.oy);
      c.yaw = lerp(tw.from.yaw, tw.to.yaw);
      c.pitch = lerp(tw.from.pitch, tw.to.pitch);
      c.zoom = Math.exp(lerp(Math.log(tw.from.zoom), Math.log(tw.to.zoom)));
      if (t >= 1) this.tween = null;
    }
    if (this.intro) {
      const t = Math.min(1, Math.max(0, (now - this.intro.t0) / INTRO_MS));
      const e = ease(t);
      this.zscale = e;
      c.pitch = DEFAULT_PITCH * e;
      c.yaw = DEFAULT_YAW + 0.7 * (1 - e);
      if (t >= 1) this.intro = null;
    }
    if (this.inertia) {
      const v = this.inertia;
      c.yaw += v.yaw * dt;
      c.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, c.pitch + v.pitch * dt));
      const k = Math.exp(-dt * 3.2);
      v.yaw *= k;
      v.pitch *= k;
      if (Math.abs(v.yaw) < 0.02 && Math.abs(v.pitch) < 0.02) this.inertia = null;
    }
    const spinning = this.spinWanted(now);
    if (spinning) {
      if (this.spinLevel === 0 && this.hover >= 0) this.setHover(-1, 0, 0);
      this.spinLevel = Math.min(1, this.spinLevel + dt / 2.5);
      c.yaw += SPIN * ease(this.spinLevel) * dt;
    } else this.spinLevel = 0;
    if (Math.abs(c.yaw) > 1000) c.yaw = wrapAngle(c.yaw);

    let shimmer = 0;
    if (this.ambientUntil > 0) {
      const left = this.ambientUntil - performance.now();
      if (left <= 0 || !this.view.shimmer) this.ambientUntil = 0;
      else {
        shimmer = Math.min(1, (9000 - left) / 1200) * Math.min(1, left / 2500);
        this.scheduleAmbient();
      }
    }
    const t0 = performance.now();
    this.render(now / 1000, shimmer);
    this.report(performance.now() - t0);
    this.schedule(now, !!(this.tween || this.intro || this.inertia), spinning);
  }

  private render(nowSec: number, shimmer: number): void {
    const m = this.model;
    if (this.renderer.lost) return;
    this.basis();
    const [px, py] = this.principal();
    const dist = this.dist();
    let glow = 1;
    if (m && m.n) {
      glow = this.project();
      this.buildOrder();
      this.buildHulls();
      if (this.cloudsDirty) this.buildClouds();
    }
    const cam: Camera = {
      rot: this.rotGL,
      target: new Float32Array([this.cam.tx, this.cam.ty, this.cam.tz]),
      zoom: this.cam.zoom,
      dist,
      px,
      py,
      focal: this.focal(),
      range: this.range,
      zscale: this.zscale,
      yaw: this.cam.yaw,
      pitch: this.cam.pitch,
    };
    this.renderer.draw({
      cam,
      width: this.width,
      height: this.height,
      dpr: this.dpr,
      timeLo: this.view.timeLo,
      timeHi: this.view.timeHi,
      timeFade: TIME_FADE,
      birth: this.view.birth ? 1 : 0,
      now: nowSec,
      shimmer,
      twinkle: reducedMotion() ? 0 : 1,
      relMask: this.view.relMask,
      inferred: this.view.inferred ? 1 : 0,
      // Every thread of a neighbourhood shows; otherwise the most important first, more as you zoom in.
      edgeCut: m && this.shownEdges > 0 && !(this.view.hops > 0 && this.view.selected >= 0) ? Math.min(1, (EDGE_BUDGET * Math.max(this.cam.zoom / this.fitZoom, 0.05) ** 2) / this.shownEdges) : 1,
      edgeFade: 0.4 + 0.6 * glow,
      glow,
      detail: smoothstep(1.4, 2.4, this.cam.zoom / Math.max(this.fitZoom, 1e-6)),
      dustCenter: this.center,
      dustScale: m && m.n > 1 ? this.range * 1.35 : 0,
      theme: this.theme,
    });
    if (!m) {
      this.overlay.setTransform(1, 0, 0, 1, 0, 0);
      this.overlay.clearRect(0, 0, this.overlay.canvas.width, this.overlay.canvas.height);
      return;
    }
    drawLabels({
      ctx: this.overlay,
      width: this.width,
      height: this.height,
      dpr: this.dpr,
      model: m,
      sx: this.sx,
      sy: this.sy,
      sr: this.sr,
      depth: this.sf,
      vis: this.vis,
      emph: this.emph,
      focus: this.hover,
      selected: this.view.selected,
      matches: this.view.matches,
      insetRight: this.insetRight,
      zoomRel: this.cam.zoom / this.fitZoom,
      theme: this.theme,
      nodeColor: (i) => this.colorCss[i] ?? '#888',
      projects: this.projectLabels,
      clusters: this.clusterLabels,
    });
    if (this.gesture?.kind === 'lasso') this.drawLasso(this.gesture.pts);
  }

  private report(ms: number): void {
    const s = this.stats;
    s.frames++;
    s.frameMs = s.frames === 1 ? ms : s.frameMs * 0.9 + ms * 0.1;
    const d = this.canvas.dataset;
    d.frameMs = s.frameMs.toFixed(2);
    d.tickMs = s.tickMs.toFixed(2);
    d.frames = String(s.frames);
  }

  /**
   * Projects nodes to the screen for labels, picking, hulls and draw order, and returns a glow
   * multiplier: where halos pile up (dense constellations, zoomed out) additive glow would burn
   * to white.
   */
  private project(): number {
    const m = this.model!;
    const R = this.rot;
    const { tx, ty, tz, zoom } = this.cam;
    const [px, py] = this.principal();
    const dist = this.dist();
    const zs = this.zscale;
    const CELL = 48;
    const gw = Math.ceil(this.width / CELL);
    const gh = Math.ceil(this.height / CELL);
    if (this.cover.length < gw * gh) this.cover = new Float32Array(gw * gh);
    else this.cover.fill(0);
    for (let i = 0; i < m.n; i++) {
      const dx = this.pos[i * 3]! - tx;
      const dy = this.pos[i * 3 + 1]! - ty;
      const dz = this.pos[i * 3 + 2]! * zs - tz;
      const vx = R[0]! * dx + R[1]! * dy + R[2]! * dz;
      const vy = R[3]! * dx + R[4]! * dy + R[5]! * dz;
      const vz = R[6]! * dx + R[7]! * dy + R[8]! * dz;
      this.sz[i] = vz;
      // Mirrors fogAt in the shaders.
      this.sf[i] = 1 - 0.7 * smoothstep(-0.7, 0.95, vz / this.range);
      // Mirrors nearFade in the shaders: nodes about to pass the camera are not drawn or picked.
      if (smoothstep(-0.93, -0.72, vz / dist) < 0.25) {
        this.sx[i] = -1e5;
        this.sy[i] = -1e5;
        this.sr[i] = 0;
        continue;
      }
      const k = dist / Math.max(dist + vz, dist * 0.02);
      const x = px + vx * zoom * k;
      const y = py + vy * zoom * k;
      const r = nodePx(m.radius[i]!, zoom * k) * (0.45 + 0.55 * this.vis[i]!);
      this.sx[i] = x;
      this.sy[i] = y;
      this.sr[i] = r;
      if (this.vis[i]! < 0.5 || x < 0 || y < 0 || x >= this.width || y >= this.height) continue;
      const halo = r * (1.6 + 2.4 * m.fresh[i]!) + 2.5;
      this.cover[Math.floor(y / CELL) * gw + Math.floor(x / CELL)]! += Math.PI * halo * halo;
    }
    let sum = 0;
    let cells = 0;
    for (let k = 0; k < gw * gh; k++) {
      const c = this.cover[k]!;
      if (c <= 0) continue;
      sum += c;
      cells++;
    }
    const local = cells ? sum / (cells * CELL * CELL) : 0;
    const glow = Math.min(1, Math.max(0.2, 0.75 / Math.max(local, 0.01)));
    // Project labels at each constellation's centroid (largest first).
    const labels: ProjectLabel[] = [];
    const groups = [...m.groups].sort((a, b) => b.count - a.count).slice(0, 14);
    for (const g of groups) {
      if (g.count < 3 && m.groups.length > 1) continue;
      let x = 0;
      let y = 0;
      let yy = 0;
      let c = 0;
      for (const i of g.members) {
        if (this.vis[i]! < 0.5 || this.sr[i] === 0) continue;
        x += this.sx[i]!;
        y += this.sy[i]!;
        yy += this.sy[i]! * this.sy[i]!;
        c++;
      }
      if (!c) continue;
      // A caption just below the constellation's core, so it does not sit on the hub nodes.
      const my = y / c;
      const sd = Math.sqrt(Math.max(0, yy / c - my * my));
      const slot = g.name === null ? -1 : (m.slots.get(g.name) ?? -1);
      const rgb = projectColor(this.themeName, slot < 0 ? undefined : slot);
      labels.push({
        x: x / c,
        y: my + Math.min(sd * 0.9, 120) + 16,
        text: g.name ?? 'No project',
        count: c,
        color: this.slotCss.get(slot) ?? this.theme.label,
        // In dark space the caption is starlight tinted by its project; on paper, the project's own ink.
        ink: css(this.theme.additive ? mix(rgb, [1, 1, 1], 0.22) : rgb),
      });
    }
    this.projectLabels = labels;
    return glow;
  }

  /** Topic halos around the projected members, in screen space, fading with depth like the nodes. */
  private buildHulls(): void {
    const m = this.model!;
    const data: number[] = [];
    let verts = 0;
    const labels: ClusterLabel[] = [];
    const t = this.theme;
    const pad = 16 + 14 * Math.min(this.cam.zoom, 5);
    const feather = 16;
    for (const c of m.clusters) {
      const pts: Pt[] = [];
      let fog = 0;
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const i of c.members) {
        // Outside a neighbourhood being looked at: not part of what the halo shows.
        if (this.vis[i]! < 0.5 || this.sr[i] === 0 || this.emph[i] === EMPH.out) continue;
        const x = this.sx[i]!;
        const y = this.sy[i]!;
        pts.push([x, y]);
        fog += this.sf[i]!;
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
      }
      if (pts.length < 2) continue;
      if (x1 < -pad || y1 < -pad || x0 > this.width + pad || y0 > this.height + pad) continue;
      const hull = convexHull(pts);
      const depth = 0.4 + 0.6 * (fog / pts.length);
      const rgb = c.slot >= 0 ? projectColor(this.themeName, c.slot) : t.violet;
      verts += pushHalo(data, hull, pad, feather, rgb, t.hull * depth, t.additive, {
        rgb: c.stale ? t.amber : rgb,
        alpha: (c.stale ? 0.85 : t.additive ? 0.35 : 0.45) * depth,
        width: c.stale ? 1.4 : 1,
      });
      let top = hull[0]!;
      for (const p of hull) if (p[1] < top[1]) top = p;
      let mx = 0;
      for (const p of hull) mx += p[0];
      mx /= hull.length;
      labels.push({
        x: mx,
        y: top[1] - pad,
        text: c.title.replace(/^\[FIXTURE\]\s*/i, ''),
        stale: c.stale,
        color: css(c.stale ? t.amber : rgb, 0.7),
      });
    }
    this.renderer.setHulls(new Float32Array(data), verts);
    this.clusterLabels = labels;
  }

  /** A soft cloud behind each sizeable project, sized to its spread, plus the warm core. */
  private buildClouds(): void {
    const m = this.model!;
    const t = this.theme;
    this.cloudsDirty = false;
    const out: number[] = [];
    const groups = [...m.groups].filter((g) => g.count >= 3).sort((a, b) => b.count - a.count).slice(0, 24);
    for (const g of groups) {
      let sx = 0;
      let sy = 0;
      let sz = 0;
      let c = 0;
      for (const i of g.members) {
        if (this.vis[i]! < 0.5) continue;
        sx += this.pos[i * 3]!;
        sy += this.pos[i * 3 + 1]!;
        sz += this.pos[i * 3 + 2]!;
        c++;
      }
      if (c < 3) continue;
      const mx = sx / c;
      const my = sy / c;
      const mz = sz / c;
      let ss = 0;
      for (const i of g.members) {
        if (this.vis[i]! < 0.5) continue;
        const dx = this.pos[i * 3]! - mx;
        const dy = this.pos[i * 3 + 1]! - my;
        ss += dx * dx + dy * dy;
      }
      const slot = g.name === null ? -1 : (m.slots.get(g.name) ?? -1);
      const rgb = projectColor(this.themeName, slot < 0 ? undefined : slot);
      const alpha = t.cloud * (0.55 + 0.45 * Math.min(1, c / 40));
      out.push(mx, my, mz, Math.sqrt(ss / c) * 1.9 + 34, rgb[0], rgb[1], rgb[2], alpha, (hash32(g.key) % 1000) / 1000, 0);
    }
    if (t.coreA > 0 && m.n > 1) out.push(this.center[0], this.center[1], this.center[2], this.range * 0.8, t.core[0], t.core[1], t.core[2], t.coreA, 0, 1);
    this.renderer.setClouds(new Float32Array(out), out.length / CLOUD_STRIDE);
  }

  private drawLasso(pts: Pt[]): void {
    if (pts.length < 2) return;
    const ctx = this.overlay;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.beginPath();
    ctx.moveTo(pts[0]![0], pts[0]![1]);
    for (const p of pts) ctx.lineTo(p[0], p[1]);
    ctx.closePath();
    ctx.fillStyle = css(this.theme.lasso, 0.1);
    ctx.fill();
    ctx.setLineDash([6, 5]);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = css(this.theme.lasso, 0.95);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  private resize(overlay: HTMLCanvasElement): void {
    const r = this.host.getBoundingClientRect();
    this.width = Math.max(1, r.width);
    this.height = Math.max(1, r.height);
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(this.width * this.dpr);
    const h = Math.round(this.height * this.dpr);
    this.renderer.resize(w, h);
    if (overlay.width !== w || overlay.height !== h) {
      overlay.width = w;
      overlay.height = h;
    }
    this.requestRender();
  }

  // ---- interaction ----------------------------------------------------------------------------

  /** The node under a screen point: the frontmost whose disc contains it, else the nearest close by. */
  /** Whether a record can be pointed at or lassoed: in the time window, on screen, and not outside a neighbourhood. */
  private pickable(i: number, minVis: number): boolean {
    return this.vis[i]! >= minVis && this.sr[i] !== 0 && this.emph[i] !== EMPH.out;
  }

  private hit(x: number, y: number): number {
    const m = this.model;
    if (!m) return -1;
    let best = -1;
    let bestIn = false;
    let bestKey = Infinity;
    for (let i = 0; i < m.n; i++) {
      const sr = this.sr[i]!;
      if (!this.pickable(i, 0.4)) continue;
      const dx = this.sx[i]! - x;
      const dy = this.sy[i]! - y;
      const d = dx * dx + dy * dy;
      const r = Math.max(sr + 3, 7);
      if (d > r * r) continue;
      const inside = d <= sr * sr;
      const key = inside ? this.sz[i]! : d;
      if ((inside && !bestIn) || (inside === bestIn && key < bestKey)) {
        best = i;
        bestIn = inside;
        bestKey = key;
      }
    }
    return best;
  }

  private setHover(i: number, x: number, y: number): void {
    if (i === this.hover) {
      if (i >= 0) this.events.hover(i, x, y);
      return;
    }
    this.hover = i;
    this.canvas.style.cursor = this.view.lassoMode ? 'crosshair' : i >= 0 ? 'pointer' : '';
    this.updateState();
    this.events.hover(i, x, y);
    this.requestRender();
  }

  private local(e: PointerEvent | WheelEvent | MouseEvent): [number, number] {
    const r = this.canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  private bindEvents(): void {
    const c = this.canvas;
    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void, opts?: AddEventListenerOptions) => {
      c.addEventListener(type, fn as EventListener, opts);
      this.disposers.push(() => c.removeEventListener(type, fn as EventListener, opts));
    };

    const lost = (e: Event) => {
      e.preventDefault();
      this.renderer.lost = true;
      this.events.context(true);
    };
    const restored = () => {
      this.renderer.init();
      if (this.model) {
        this.refreshNodes();
        this.cloudsDirty = true;
      }
      this.events.context(false);
      this.requestRender();
    };
    c.addEventListener('webglcontextlost', lost);
    c.addEventListener('webglcontextrestored', restored);
    this.disposers.push(() => {
      c.removeEventListener('webglcontextlost', lost);
      c.removeEventListener('webglcontextrestored', restored);
    });

    on(
      'wheel',
      (e) => {
        e.preventDefault();
        if (!this.model) return;
        this.touch();
        this.autoFit = false;
        this.tween = null;
        this.inertia = null;
        const [x, y] = this.local(e);
        const unit = e.deltaMode === 1 ? 0.05 : e.deltaMode === 2 ? 1 : e.ctrlKey ? 0.01 : 0.0018;
        this.zoomAt(x, y, Math.exp(-e.deltaY * unit));
      },
      { passive: false },
    );

    // Right-drag pans, so the browser menu would only get in the way.
    on('contextmenu', (e) => e.preventDefault());

    on('pointerdown', (e) => {
      if (!this.model) return;
      const mouse = e.pointerType === 'mouse';
      if (mouse && e.button > 2) return;
      if (mouse && e.button !== 0) e.preventDefault();
      const [x, y] = this.local(e);
      this.touch();
      this.endIntro();
      this.pointers.set(e.pointerId, { x, y });
      c.setPointerCapture(e.pointerId);
      this.autoFit = false;
      this.tween = null;
      this.inertia = null;
      if (this.pointers.size === 2) {
        // A node being dragged is let go as a cancelled drag is (its pin as it was), so the layout can settle.
        const was = this.gesture;
        if (was?.kind === 'node' && was.moved) this.layout.release(was.i, this.isFixed(was.i));
        const [a, b] = [...this.pointers.values()];
        this.gesture = { kind: 'pinch', d: Math.hypot(a!.x - b!.x, a!.y - b!.y), zoom: this.cam.zoom, p: this.planePoint((a!.x + b!.x) / 2, (a!.y + b!.y) / 2) };
        return;
      }
      if (this.pointers.size > 2) return;
      if (mouse && (e.button !== 0 || e.shiftKey)) {
        this.gesture = { kind: 'pan', x, y, tx: this.cam.tx, ty: this.cam.ty, tz: this.cam.tz, moved: false };
        return;
      }
      if (this.view.lassoMode) {
        this.gesture = { kind: 'lasso', pts: [[x, y]] };
        return;
      }
      const i = this.hit(x, y);
      if (i >= 0) {
        const vz = this.sz[i]!;
        const [wx, wy, wz] = this.unproject(x, y, vz);
        this.gesture = { kind: 'node', i, x, y, vz, dx: this.pos[i * 3]! - wx, dy: this.pos[i * 3 + 1]! - wy, dz: this.pos[i * 3 + 2]! - wz, moved: false };
      } else this.gesture = { kind: 'orbit', x, y, yaw: this.cam.yaw, pitch: this.cam.pitch, lx: x, ly: y, lt: performance.now(), vyaw: 0, vpitch: 0, moved: false };
    });

    on('pointermove', (e) => {
      if (!this.model) return;
      const [x, y] = this.local(e);
      if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, { x, y });
      const g = this.gesture;
      if (!g) {
        if (e.pointerType !== 'touch') {
          this.touch();
          this.setHover(this.hit(x, y), x, y);
        }
        return;
      }
      this.touch();
      if (g.kind === 'pinch') {
        const pts = [...this.pointers.values()];
        if (pts.length < 2) return;
        const [a, b] = pts;
        const d = Math.hypot(a!.x - b!.x, a!.y - b!.y);
        this.cam.zoom = this.clampZoom(g.zoom * (d / Math.max(1, g.d)));
        this.anchorAt(g.p, (a!.x + b!.x) / 2, (a!.y + b!.y) / 2);
        this.requestRender();
      } else if (g.kind === 'orbit') {
        if (!g.moved && Math.hypot(x - g.x, y - g.y) < 3) return;
        g.moved = true;
        const now = performance.now();
        const yaw = g.yaw - (x - g.x) * ROTATE_PER_PX;
        const pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, g.pitch - (y - g.y) * ROTATE_PER_PX));
        // Smoothed angular velocity (radians per second), for the throw on release.
        const dt = Math.max(1, now - g.lt) / 1000;
        g.vyaw = g.vyaw * 0.4 + ((-(x - g.lx) * ROTATE_PER_PX) / dt) * 0.6;
        g.vpitch = g.vpitch * 0.4 + ((-(y - g.ly) * ROTATE_PER_PX) / dt) * 0.6;
        g.lx = x;
        g.ly = y;
        g.lt = now;
        this.cam.yaw = yaw;
        this.cam.pitch = pitch;
        this.canvas.style.cursor = 'grabbing';
        this.requestRender();
      } else if (g.kind === 'pan') {
        if (!g.moved && Math.hypot(x - g.x, y - g.y) < 3) return;
        g.moved = true;
        this.basis();
        const R = this.rot;
        const a = (x - g.x) / this.cam.zoom;
        const b = (y - g.y) / this.cam.zoom;
        this.cam.tx = g.tx - R[0]! * a - R[3]! * b;
        this.cam.ty = g.ty - R[1]! * a - R[4]! * b;
        this.cam.tz = g.tz - R[2]! * a - R[5]! * b;
        this.canvas.style.cursor = 'move';
        this.requestRender();
      } else if (g.kind === 'node') {
        if (!g.moved && Math.hypot(x - g.x, y - g.y) < 3) return;
        g.moved = true;
        const [wx, wy, wz] = this.unproject(x, y, g.vz);
        const nx = wx + g.dx;
        const ny = wy + g.dy;
        const nz = wz + g.dz;
        this.pos[g.i * 3] = nx;
        this.pos[g.i * 3 + 1] = ny;
        this.pos[g.i * 3 + 2] = nz;
        this.renderer.setPositions(this.pos);
        this.layout.drag(g.i, nx, ny, nz);
        this.events.layout(true);
        this.events.hover(g.i, x, y);
        this.canvas.style.cursor = 'grabbing';
        this.requestRender();
      } else if (g.kind === 'lasso') {
        const last = g.pts[g.pts.length - 1]!;
        if (Math.hypot(x - last[0], y - last[1]) >= 3) g.pts.push([x, y]);
        this.requestRender();
      }
    });

    const end = (e: PointerEvent, cancelled: boolean) => {
      this.pointers.delete(e.pointerId);
      const g = this.gesture;
      if (!g) return;
      this.touch();
      if (g.kind === 'pinch') {
        if (this.pointers.size < 2) this.gesture = null;
        return;
      }
      this.gesture = null;
      this.canvas.style.cursor = this.view.lassoMode ? 'crosshair' : '';
      if (cancelled) {
        if (g.kind === 'node' && g.moved) this.layout.release(g.i, this.isFixed(g.i));
        this.requestRender();
        return;
      }
      if ((g.kind === 'pan' || g.kind === 'orbit') && !g.moved) this.events.select(-1);
      else if (g.kind === 'orbit') {
        // A quick flick keeps turning and slows down; a drag that stopped before release does not.
        const fresh = performance.now() - g.lt < 80;
        if (fresh && !reducedMotion() && Math.hypot(g.vyaw, g.vpitch) > 0.08) this.inertia = { yaw: g.vyaw, pitch: g.vpitch };
      } else if (g.kind === 'node') {
        if (g.moved) {
          this.model!.flags[g.i]! |= F.fixed;
          this.refreshNodes();
          this.layout.release(g.i, true);
          this.events.pinned(g.i, true);
        } else this.events.select(g.i);
      } else if (g.kind === 'lasso') {
        this.finishLasso(g.pts);
      }
      this.wakeAmbient();
      this.requestRender();
    };
    on('pointerup', (e) => end(e, false));
    on('pointercancel', (e) => end(e, true));
    on('pointerleave', (e) => {
      if (!this.gesture && e.pointerType !== 'touch') this.setHover(-1, 0, 0);
    });

    on('dblclick', (e) => {
      if (!this.model || this.view.lassoMode) return;
      const [x, y] = this.local(e);
      const i = this.hit(x, y);
      if (i >= 0 && this.isFixed(i)) this.setFixed(i, false);
      else if (i >= 0) this.focusNode(i);
      else this.resetView();
    });

    on('keydown', (e) => {
      if (!this.model || e.altKey || e.ctrlKey || e.metaKey) return;
      const k = e.key;
      const arrows: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      const dir = arrows[k];
      if (dir) {
        e.preventDefault();
        this.touch();
        this.autoFit = false;
        this.endIntro();
        if (e.shiftKey) {
          // Shift + arrows pan across the screen.
          this.basis();
          const R = this.rot;
          const a = (dir[0] * 80) / this.cam.zoom;
          const b = (dir[1] * 80) / this.cam.zoom;
          this.flyTo({ ...this.cam, tx: this.cam.tx + R[0]! * a + R[3]! * b, ty: this.cam.ty + R[1]! * a + R[4]! * b, tz: this.cam.tz + R[2]! * a + R[5]! * b }, true);
        } else {
          // Arrows turn the graph: left and right spin it on its axis, up and down tilt it.
          const pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, this.cam.pitch - dir[1] * 0.16));
          this.flyTo({ ...this.cam, yaw: this.cam.yaw - dir[0] * 0.26, pitch }, true, 360);
        }
      } else if (k === '+' || k === '=') {
        e.preventDefault();
        this.zoomBy(1.4);
      } else if (k === '-' || k === '_') {
        e.preventDefault();
        this.zoomBy(1 / 1.4);
      } else if (k === '0' || k === 'Home') {
        e.preventDefault();
        this.resetView();
      }
    });
  }

  private zoomAt(x: number, y: number, factor: number): void {
    const p = this.planePoint(x, y);
    this.cam.zoom = this.clampZoom(this.cam.zoom * factor);
    this.anchorAt(p, x, y);
    this.requestRender();
  }

  private finishLasso(pts: Pt[]): void {
    const m = this.model;
    if (!m || pts.length < 3) {
      this.events.lasso([]);
      return;
    }
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const [x, y] of pts) {
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
    }
    const out: number[] = [];
    for (let i = 0; i < m.n; i++) {
      if (!this.pickable(i, 0.5)) continue;
      const x = this.sx[i]!;
      const y = this.sy[i]!;
      if (x < x0 || x > x1 || y < y0 || y > y1) continue;
      if (pointInPolygon(x, y, pts)) out.push(i);
    }
    this.events.lasso(out);
  }
}

import { displayTitle, type GraphModel } from './model';
import type { ThemeSpec } from './palette';

const FONT = "Inter, 'Segoe UI Variable Text', 'Segoe UI', ui-sans-serif, system-ui, sans-serif";

/** Screen bands covered by the floating toolbar and time bar, kept free of labels (CSS px). */
export const CHROME = { top: 100, bottom: 78 };

/** Occupancy bitmap over the screen in small cells: placed labels and node discs, for collisions. */
class Occupancy {
  private static buf = new Uint8Array(0);
  private bits: Uint8Array;
  private gw: number;
  private gh: number;
  constructor(
    w: number,
    h: number,
    private cell = 6,
  ) {
    this.gw = Math.ceil(w / cell) + 1;
    this.gh = Math.ceil(h / cell) + 1;
    const size = this.gw * this.gh;
    if (Occupancy.buf.length < size) Occupancy.buf = new Uint8Array(size);
    this.bits = Occupancy.buf;
    this.bits.fill(0, 0, size);
  }

  private span(x0: number, y0: number, x1: number, y1: number): [number, number, number, number] | null {
    const c = this.cell;
    const a = Math.max(0, Math.floor(x0 / c));
    const b = Math.max(0, Math.floor(y0 / c));
    const e = Math.min(this.gw - 1, Math.floor(x1 / c));
    const f = Math.min(this.gh - 1, Math.floor(y1 / c));
    return a > e || b > f ? null : [a, b, e, f];
  }

  hits(x0: number, y0: number, x1: number, y1: number): boolean {
    const s = this.span(x0, y0, x1, y1);
    if (!s) return false;
    for (let gy = s[1]; gy <= s[3]; gy++) {
      const row = gy * this.gw;
      for (let gx = s[0]; gx <= s[2]; gx++) if (this.bits[row + gx]) return true;
    }
    return false;
  }

  add(x0: number, y0: number, x1: number, y1: number): void {
    const s = this.span(x0, y0, x1, y1);
    if (!s) return;
    for (let gy = s[1]; gy <= s[3]; gy++) this.bits.fill(1, gy * this.gw + s[0], gy * this.gw + s[2] + 1);
  }
}

export interface ProjectLabel {
  x: number;
  y: number;
  text: string;
  count: number;
  color: string;
  /** The caption's text colour: the project colour lifted a little toward white in dark space. */
  ink: string;
}

export interface ClusterLabel {
  x: number;
  y: number;
  text: string;
  stale: boolean;
  color: string;
}

export interface LabelFrame {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  dpr: number;
  model: GraphModel;
  /** Screen positions (CSS px) and radii for every node. */
  sx: Float32Array;
  sy: Float32Array;
  sr: Float32Array;
  /** Depth fog per node: 1 in front, lower toward the back. Far titles fade, the farthest drop. */
  depth: Float32Array;
  vis: Float32Array;
  emph: Uint8Array;
  focus: number;
  selected: number;
  matches: number[];
  /** Width covered by a panel on the right (CSS px). */
  insetRight: number;
  zoomRel: number;
  theme: ThemeSpec;
  nodeColor: (i: number) => string;
  projects: ProjectLabel[];
  clusters: ClusterLabel[];
}

const widthCache = new Map<string, number>();
function measure(ctx: CanvasRenderingContext2D, font: string, text: string): number {
  const key = `${font}|${text}`;
  let w = widthCache.get(key);
  if (w === undefined) {
    ctx.font = font;
    w = ctx.measureText(text).width;
    if (widthCache.size > 20000) widthCache.clear();
    widthCache.set(key, w);
  }
  return w;
}

function clip(text: string, max = 46): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function smooth(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/** Draws project, topic and node labels with greedy, priority-ordered collision avoidance. */
export function drawLabels(f: LabelFrame): void {
  const { ctx, model, theme } = f;
  ctx.setTransform(f.dpr, 0, 0, f.dpr, 0, 0);
  ctx.clearRect(0, 0, f.width, f.height);
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  const occ = new Occupancy(f.width, f.height);
  const W = f.width;
  const H = f.height;
  const onScreen = (x0: number, y0: number, x1: number, y1: number) => x1 > 0 && x0 < W && y1 > 0 && y0 < H;
  const focusMode = f.focus >= 0 || f.selected >= 0;

  // Hovered and selected nodes win every collision.
  // The hovered node already has a tooltip, so only the selection gets a pill.
  const forced: number[] = [];
  if (f.selected >= 0) forced.push(f.selected);
  const pill = (i: number, primary: boolean) => {
    const x = f.sx[i]!;
    const y = f.sy[i]!;
    const r = f.sr[i]!;
    const font = `${primary ? 600 : 550} ${primary ? 13 : 12}px ${FONT}`;
    const text = clip(displayTitle(model.nodes[i]!), 64);
    const w = measure(ctx, font, text);
    const h = primary ? 24 : 21;
    let x0 = x + r + 10;
    if (x0 + w + 26 > W - 8 - f.insetRight) x0 = x - r - 10 - (w + 26);
    const y0 = y - h / 2;
    ctx.font = font;
    ctx.fillStyle = theme.pillBg;
    ctx.strokeStyle = f.nodeColor(i);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(x0, y0, w + 26, h, h / 2);
    ctx.fill();
    ctx.globalAlpha = 0.7;
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = f.nodeColor(i);
    ctx.beginPath();
    ctx.arc(x0 + 11, y, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = theme.label;
    ctx.fillText(text, x0 + 19, y + 0.5);
    occ.add(x0, y0, x0 + w + 26, y0 + h);
  };
  for (const i of forced) if (f.vis[i]! > 0.3) pill(i, i === forced[0]);
  occ.add(0, 0, W, CHROME.top);
  occ.add(0, H - CHROME.bottom, W, H);
  if (f.insetRight > 0) occ.add(W - f.insetRight, 0, W, H);

  // Project constellations when zoomed out.
  const projAlpha = 1 - smooth(1.6, 2.8, f.zoomRel);
  if (projAlpha > 0.02 && !focusMode) {
    const font = `650 11px ${FONT}`;
    const sub = `500 10.5px ${FONT}`;
    const track = 1.8;
    const lead = 12;
    const gap = 7;
    for (const p of f.projects) {
      const text = clip(p.text, 28).toUpperCase();
      const w = measure(ctx, font, text) + text.length * track;
      const cnt = p.count.toLocaleString();
      const w2 = measure(ctx, sub, cnt);
      const total = lead + w + gap + w2;
      const x0 = p.x - total / 2;
      const y0 = p.y - 9;
      if (!onScreen(x0, y0, x0 + total, y0 + 18) || occ.hits(x0 - 6, y0 - 4, x0 + total + 6, y0 + 22)) continue;
      occ.add(x0 - 6, y0 - 4, x0 + total + 6, y0 + 22);
      ctx.globalAlpha = projAlpha;
      // A small star in the project's colour leads the caption, matching the legend's swatch.
      ctx.fillStyle = p.color;
      if (theme.additive) {
        ctx.shadowColor = p.color;
        ctx.shadowBlur = 8;
      }
      ctx.beginPath();
      ctx.arc(x0 + 3.5, p.y, 3, 0, Math.PI * 2);
      ctx.fill();
      // A soft dark halo (drawn twice to deepen it) keeps the caption legible over bright threads; in dark space a
      // faint glow of its colour follows.
      ctx.font = font;
      ctx.letterSpacing = `${track}px`;
      ctx.shadowColor = theme.labelHalo;
      ctx.shadowBlur = 7;
      ctx.fillStyle = p.ink;
      ctx.fillText(text, x0 + lead, p.y);
      ctx.fillText(text, x0 + lead, p.y);
      if (theme.additive) {
        ctx.shadowColor = p.color;
        ctx.shadowBlur = 12;
        ctx.globalAlpha = projAlpha * 0.45;
        ctx.fillText(text, x0 + lead, p.y);
        ctx.globalAlpha = projAlpha;
      }
      ctx.shadowBlur = 0;
      ctx.letterSpacing = '0px';
      ctx.font = sub;
      ctx.fillStyle = theme.labelMuted;
      ctx.fillText(cnt, x0 + lead + w + gap, p.y + 0.5);
      ctx.globalAlpha = 1;
    }
  }

  // Topic halos: named from afar, giving way to record titles once you are in close.
  const topicAlpha = 1 - smooth(3.4, 5, f.zoomRel);
  if ((!focusMode || f.zoomRel > 1.2) && topicAlpha > 0.02) {
    const font = `600 11.5px ${FONT}`;
    ctx.globalAlpha = topicAlpha;
    for (const c of f.clusters) {
      const text = clip(c.text, 40);
      const label = c.stale ? `${text} · stale` : text;
      const w = measure(ctx, font, label) + 18;
      const x0 = c.x - w / 2;
      const y0 = c.y - 20;
      if (!onScreen(x0, y0, x0 + w, y0 + 20) || occ.hits(x0, y0, x0 + w, y0 + 20)) continue;
      occ.add(x0, y0, x0 + w, y0 + 20);
      ctx.font = font;
      ctx.fillStyle = theme.pillBg;
      ctx.beginPath();
      ctx.roundRect(x0, y0, w, 20, 10);
      ctx.globalAlpha = 0.85 * topicAlpha;
      ctx.fill();
      ctx.globalAlpha = topicAlpha;
      ctx.strokeStyle = c.color;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = c.stale ? (theme.additive ? '#ffc067' : '#9a5b00') : theme.label;
      ctx.fillText(label, x0 + 9, y0 + 10.5);
    }
    ctx.globalAlpha = 1;
  }

  // Node titles: neighbours of the focus first, then by importance as zoom allows. From afar the constellations and
  // topics speak; titles come in as you zoom in, faint at first.
  const n = model.n;
  let budget = n <= 40 ? n : f.zoomRel < 0.7 ? 0 : Math.min(320, Math.floor(5 * f.zoomRel * f.zoomRel));
  const titleAlpha = n <= 40 ? 1 : 0.55 + 0.45 * smooth(0.8, 1.6, f.zoomRel);
  const font = `500 11.5px ${FONT}`;
  const done = new Set<number>(forced);
  if (f.focus >= 0) done.add(f.focus);
  const place = (i: number, strong: boolean): boolean => {
    const r = f.sr[i]!;
    const fog = f.depth[i]!;
    if (done.has(i) || f.vis[i]! < 0.5 || r < 1.6 || f.emph[i] === 3 || (fog < 0.5 && f.emph[i] !== 2)) return false;
    const x = f.sx[i]!;
    const y = f.sy[i]!;
    if (x < -40 || x > W + 40 || y < -20 || y > H + 20) return false;
    const text = clip(displayTitle(model.nodes[i]!));
    const w = measure(ctx, font, text);
    const h = 15;
    const gap = r + 5;
    const spots: [number, number][] = [
      [x + gap, y - h / 2],
      [x - gap - w, y - h / 2],
      [x - w / 2, y + gap],
      [x - w / 2, y - gap - h],
    ];
    for (const [x0, y0] of spots) {
      if (x0 < 2 || x0 + w > W - 2 || y0 < 2 || y0 + h > H - 2) continue;
      if (occ.hits(x0 - 3, y0 - 1, x0 + w + 3, y0 + h + 1)) continue;
      occ.add(x0 - 3, y0 - 1, x0 + w + 3, y0 + h + 1);
      ctx.globalAlpha = f.emph[i] === 2 ? 1 : (0.45 + 0.55 * smooth(0.5, 0.85, fog)) * titleAlpha;
      ctx.font = font;
      ctx.lineWidth = 3.2;
      ctx.strokeStyle = theme.labelHalo;
      ctx.strokeText(text, x0, y0 + h / 2);
      ctx.fillStyle = strong ? theme.label : theme.labelMuted;
      ctx.fillText(text, x0, y0 + h / 2);
      ctx.globalAlpha = 1;
      done.add(i);
      return true;
    }
    return false;
  };
  // Every visible node marks its disc, so titles never cover other nodes and dense areas stay calm.
  for (let i = 0; i < n; i++) {
    const r = f.sr[i]!;
    if (f.vis[i]! < 0.5 || r < 1.8 || f.emph[i] === 3) continue;
    const x = f.sx[i]!;
    const y = f.sy[i]!;
    if (x < -r || x > W + r || y < -r || y > H + r) continue;
    const k = r * 0.85;
    occ.add(x - k, y - k, x + k, y + k);
  }
  if (focusMode) {
    let lit = 0;
    for (let k = 0; k < n && lit < 24; k++) {
      const i = model.byImportance[k]!;
      if (i === f.focus || i === f.selected || f.emph[i] !== 2) continue;
      if (place(i, true)) lit++;
    }
    budget = Math.min(budget, 12);
  }
  for (const i of f.matches.slice(0, 30)) place(i, true);
  for (let k = 0; k < n && budget > 0; k++) {
    const i = model.byImportance[k]!;
    if (i === f.focus || i === f.selected || f.emph[i] === 0 || (focusMode && f.emph[i] === 2)) continue;
    if (place(i, !focusMode)) budget--;
  }
}

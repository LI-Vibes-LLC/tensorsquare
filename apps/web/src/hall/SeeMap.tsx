import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { Link, navigate, useLocation, withQuery } from '@tensorsquare/shell';
import { Button, Empty, ErrorBox, Icon, Skeleton, Tabs, useMedia, useToast } from '@tensorsquare/ui';
import { api, qs } from '../api';
import { useApi } from '../hooks';
import { vendorName } from '../words';
import { AgentSheet, EdgeSheet, nodeName, NodeSheet } from './SeeSheets';
import {
  about,
  count,
  byDayWords,
  LENS_LABEL,
  legendWords,
  lensText,
  pct,
  toneOf,
  WINDOW_LABEL,
  WINDOW_WORDS,
  type HallMapData,
  type HallWindow,
  type Lens,
  type MapEdge,
  type MapLoop,
  type MapNode,
  type Replay,
  type Tone,
} from './seeTypes';

// TensorHall's map (H1): who sends what to whom, from the Square's own record, over a window. Sentences first;
// then the window, the lens (speed, waiting on you, failures, cost) and the view: the map (plain SVG, laid out the same way
// every time, the owner's own arrangement kept) or the list (the same edges in a table: the full keyboard, screen-reader
// and phone equivalent, not a fallback). Every edge carries its number as text, and each lens's legend says its
// thresholds in words. Loops are counters, drawn once. Replay steps through the window's days, only when asked.

const WINDOWS: HallWindow[] = ['24h', '7d', '30d', '90d'];
const LENSES: Lens[] = ['speed', 'wait', 'failures', 'cost'];
const W = 1000;
const NW = 156;
const NH = 48;
const COL_MIN = 190;
/** Between agents stacked in a vendor's column: room for the lines between them and their labels. */
const ROW = 130;

type Pos = { x: number; y: number };

/** The deterministic layout: people on top, agents in vendor columns, Outside to the right, TensorBank and the
 * helpers underneath. No physics: the same data lays out the same way. */
export function layoutOf(d: HallMapData): { pos: Map<string, Pos>; height: number } {
  const pos = new Map<string, Pos>();
  const people = d.nodes.filter((x) => x.kind === 'owner' || x.kind === 'person').sort((a, b) => (a.kind === 'owner' ? -1 : b.kind === 'owner' ? 1 : a.name.localeCompare(b.name)));
  const outside = d.nodes.find((x) => x.kind === 'outside');
  const top = [...people, ...(outside ? [outside] : [])];
  top.forEach((x, i) => pos.set(x.id, { x: (W / (top.length + 1)) * (i + 1), y: 50 }));
  const agents = d.nodes.filter((x) => x.kind === 'agent' || x.kind === 'group');
  const byVendor = new Map<string, MapNode[]>();
  for (const a of agents) {
    const v = a.kind === 'group' ? `~${a.id}` : (a.vendor ?? 'other');
    byVendor.set(v, [...(byVendor.get(v) ?? []), a]);
  }
  const columns = [...byVendor.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, xs]) => xs.sort((a, b) => a.name.localeCompare(b.name)));
  const perRow = Math.max(1, Math.floor(W / COL_MIN));
  let y = 190;
  for (let i = 0; i < columns.length; i += perRow) {
    const band = columns.slice(i, i + perRow);
    const colW = W / band.length;
    let deepest = 0;
    band.forEach((col, c) => {
      col.forEach((a, j) => pos.set(a.id, { x: colW * (c + 0.5), y: y + j * ROW }));
      deepest = Math.max(deepest, col.length);
    });
    y += Math.max(1, deepest) * ROW + 20;
  }
  const bottom = d.nodes.filter((x) => x.kind === 'bank' || x.kind === 'helper');
  bottom.forEach((x, i) => pos.set(x.id, { x: (W / (bottom.length + 1)) * (i + 1), y: y + 30 }));
  let height = bottom.length ? y + 30 + NH : y;
  for (const [id, p] of Object.entries(d.layout)) if (pos.has(id)) pos.set(id, p);
  for (const p of pos.values()) height = Math.max(height, p.y + NH);
  return { pos, height: Math.max(height + 10, 300) };
}

/** Where a line from a node's centre towards another leaves its box. */
function clip(c: Pos, to: Pos): Pos {
  const dx = to.x - c.x;
  const dy = to.y - c.y;
  if (!dx && !dy) return c;
  const t = Math.min(dx ? (NW / 2 + 4) / Math.abs(dx) : Infinity, dy ? (NH / 2 + 4) / Math.abs(dy) : Infinity);
  return { x: c.x + dx * t, y: c.y + dy * t };
}

interface Drawn {
  d: string;
  label: Pos;
  /** Which way the label's text runs from its point: away from the line, never across its pair's. */
  anchor: 'start' | 'middle' | 'end';
}

/**
 * A line from a to b, bent by `bend` (a two-way pair bends apart). Its label sits at `t` along it (a pair's two labels
 * near their own senders, so they never meet), its text running away from the line.
 */
function curve(a: Pos, b: Pos, bend: number, t = 0.5): Drawn {
  const mx = (a.x + b.x) / 2;
  const my = (a.y + b.y) / 2;
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const nx = -(b.y - a.y) / len;
  const ny = (b.x - a.x) / len;
  const ctrl = { x: mx + nx * bend, y: my + ny * bend };
  const p1 = clip(a, ctrl);
  const p2 = clip(b, ctrl);
  const u = 1 - t;
  const at = { x: u * u * p1.x + 2 * u * t * ctrl.x + t * t * p2.x, y: u * u * p1.y + 2 * u * t * ctrl.y + t * t * p2.y };
  // Steep lines: the text starts beside the line, on the side the line bends to; shallow ones: centred above or below it.
  const side = bend >= 0 ? 1 : -1;
  const steep = Math.abs(nx) > 0.6;
  const label = steep ? { x: at.x + nx * side * 8, y: at.y } : { x: at.x, y: at.y + (bend ? ny * side * 10 : -8) };
  const anchor = !steep ? 'middle' : nx * side > 0 ? 'start' : 'end';
  return { d: `M${p1.x.toFixed(1)},${p1.y.toFixed(1)} Q${ctrl.x.toFixed(1)},${ctrl.y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`, label, anchor };
}

/** A box's text, whole: squeezed to fit when it is long, never cut (its visible words are its name, WCAG 2.5.3). */
/** A line from a box back to itself (a vendor group's traffic among its own agents): a loop over the box. */
function selfLine(p: Pos): Drawn {
  const top = p.y - NH / 2;
  return { d: `M${(p.x - 22).toFixed(1)},${top.toFixed(1)} C${(p.x - 46).toFixed(1)},${(top - 52).toFixed(1)} ${(p.x + 46).toFixed(1)},${(top - 52).toFixed(1)} ${(p.x + 22).toFixed(1)},${top.toFixed(1)}`, label: { x: p.x, y: top - 44 }, anchor: 'middle' };
}

/** The box a label's text takes (about 6.6 px a character at the label's size), from its point and anchor. */
function labelBox(c: Drawn, text: string): { x0: number; y0: number; x1: number; y1: number } {
  const w = text.length * 6.6 + 6;
  const x0 = c.anchor === 'start' ? c.label.x - 2 : c.anchor === 'end' ? c.label.x - w + 2 : c.label.x - w / 2;
  return { x0, y0: c.label.y - 9, x1: x0 + w, y1: c.label.y + 9 };
}
const overlaps = (a: { x0: number; y0: number; x1: number; y1: number }, b: { x0: number; y0: number; x1: number; y1: number }) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

/**
 * Where each line's label goes (H8, the design pass): the busiest lines first, each at its own place along the line or
 * the next free one, never over another label or a box. A label with no free place is left off the map; the list and
 * the line's sheet keep its numbers, and the map says how many.
 */
function placeLabels(drawn: { l: { key: string; label: string; width: number; kind: string }; c: Drawn; alt: Drawn[] }[], boxes: Pos[]): Map<string, Drawn> {
  const taken = boxes.map((p) => ({ x0: p.x - NW / 2 - 2, y0: p.y - NH / 2 - 2, x1: p.x + NW / 2 + 2, y1: p.y + NH / 2 + 2 }));
  const out = new Map<string, Drawn>();
  const order = [...drawn].sort((x, y) => Number(y.l.kind === 'msg') - Number(x.l.kind === 'msg') || y.l.width - x.l.width);
  for (const { l, c, alt } of order) {
    if (!l.label) continue;
    for (const at of [c, ...alt]) {
      const box = labelBox(at, l.label);
      if (taken.some((t) => overlaps(t, box))) continue;
      taken.push(box);
      out.set(l.key, at);
      break;
    }
  }
  return out;
}

const fit = (s: string, perChar: number, room: number) => (s.length * perChar > room ? { textLength: room, lengthAdjust: 'spacingAndGlyphs' as const } : {});

function nodeSub(x: MapNode): string {
  if (x.kind === 'owner') return 'Owner of this Square';
  if (x.kind === 'person') return 'Person';
  if (x.kind === 'outside') return `${count(x.members, 'guest or visitor', 'guests and visitors')}`;
  if (x.kind === 'group') return `${count(x.members, 'agent')}`;
  if (x.kind === 'bank') return 'Memory';
  if (x.kind === 'helper') return x.status === 'revoked' ? 'Desktop helper, revoked' : 'Desktop helper';
  return `${x.role === 'assistant' ? 'Assistant' : 'Bot'}${x.vendor ? ` · ${vendorName(x.vendor)}` : ''}${x.status && x.status !== 'active' ? ` · ${x.status}` : ''}`;
}

export function SeeMap() {
  const loc = useLocation();
  const phone = useMedia('(max-width: 600px)');
  const window = (WINDOWS as string[]).includes(loc.query.get('window') ?? '') ? (loc.query.get('window') as HallWindow) : '7d';
  const lens = (LENSES as string[]).includes(loc.query.get('lens') ?? '') ? (loc.query.get('lens') as Lens) : 'speed';
  const view = loc.query.get('view') === 'map' ? 'map' : loc.query.get('view') === 'list' ? 'list' : phone ? 'list' : 'map';
  const edgeQ = loc.query.get('edge');
  const nodeQ = loc.query.get('node');
  const q = useApi<HallMapData>(`/hall/map${qs({ window })}`);
  const set = (changes: Record<string, string | null>) => navigate(withQuery(loc, changes), { replace: true });
  const [replayOn, setReplayOn] = useState(false);
  useEffect(() => {
    if (window === '24h') setReplayOn(false);
  }, [window]);
  const head = (
    <div className="page-head">
      <div>
        <h1>Map</h1>
        <p className="muted">Who sends what to whom through your Square, from its own record: numbers only, never what anyone says.</p>
      </div>
    </div>
  );
  const controls = (
    <div className="see-controls" role="group" aria-label="What the map shows">
      <label className="see-pick">
        <span>Window</span>
        <select value={window} onChange={(e) => set({ window: e.target.value })}>
          {WINDOWS.map((w) => (
            <option key={w} value={w}>
              {WINDOW_LABEL[w]}
            </option>
          ))}
        </select>
      </label>
      <label className="see-pick">
        <span>Lens</span>
        <select value={lens} onChange={(e) => set({ lens: e.target.value })} disabled={replayOn}>
          {LENSES.map((l) => (
            <option key={l} value={l}>
              {LENS_LABEL[l]}
            </option>
          ))}
        </select>
      </label>
      <Tabs label="Show as" tabs={[{ id: 'map', label: 'Map' }, { id: 'list', label: 'List' }]} value={view} onChange={(v) => set({ view: v })} />
    </div>
  );
  if (q.error && !q.data)
    return (
      <div className="page hall see">
        {head}
        {controls}
        <ErrorBox error={q.error} onRetry={q.reload} what="the map" />
      </div>
    );
  if (!q.data)
    return (
      <div className="page hall see">
        {head}
        {controls}
        <Skeleton lines={8} />
      </div>
    );
  const d = q.data;
  const empty = !d.edges.length && !d.memory.length && !d.helpers.length;
  const node = nodeQ ? d.nodes.find((x) => x.id === nodeQ) : undefined;
  const [ef, et] = edgeQ?.split('>') ?? [];
  const close = () => set({ edge: null, node: null });
  return (
    <div className="page hall see">
      {head}
      <MapSentences d={d} window={window} />
      {controls}
      {empty ? (
        <Empty icon="graph" title={`Nothing in ${WINDOW_WORDS[window]}`}>
          <p>No agent sent anyone a message through your Square in this window{d.since ? ', so the map has no lines to draw' : ' yet'}.</p>
          <p>
            {window !== '90d' ? (
              <button type="button" className="link-btn" onClick={() => set({ window: '90d' })}>
                Look at the last 90 days
              </button>
            ) : (
              <Link to="/hall">See what the Hall needs</Link>
            )}
          </p>
        </Empty>
      ) : (
        <>
          {window !== '24h' ? <ReplayBar window={window} on={replayOn} setOn={setReplayOn} map={d} lens={lens} view={view} open={(id) => set({ edge: id, node: null })} openNode={(id) => set({ node: id, edge: null })} reload={q.reload} /> : null}
          {!replayOn ? (
            view === 'map' ? (
              <>
                <Legend lens={lens} d={d} />
                <Canvas d={d} lens={lens} open={(id) => set({ edge: id, node: null })} openNode={(id) => set({ node: id, edge: null })} reload={q.reload} />
              </>
            ) : (
              <EdgeList d={d} lens={lens} open={(id) => set({ edge: id, node: null })} openNode={(id) => set({ node: id, edge: null })} />
            )
          ) : null}
        </>
      )}
      {ef && et ? <EdgeSheet map={d} from={ef} to={et} window={window} onClose={close} /> : null}
      {node && (node.kind === 'agent' || node.kind === 'owner' || node.kind === 'person') ? <AgentSheet map={d} id={node.id} window={window} onClose={close} /> : null}
      {node && !(node.kind === 'agent' || node.kind === 'owner' || node.kind === 'person') ? <NodeSheet map={d} node={node} onClose={close} /> : null}
    </div>
  );
}

function MapSentences({ d, window }: { d: HallMapData; window: HallWindow }) {
  const hops = d.edges.reduce((s, e) => s + e.hops, 0);
  const agents = d.nodes.filter((x) => x.kind === 'agent').length;
  const loops = [...d.loops].sort((a, b) => b.times - a.times);
  const approx = d.edges.reduce((s, e) => s + e.approx, 0);
  const memory = d.memory.reduce((s, m) => s + m.reads + m.saves, 0);
  return (
    <section className="card hall-sentences see-say" aria-label="What the map shows">
      <p>
        In {WINDOW_WORDS[window]}: <strong>{count(hops, 'message')}</strong> on {count(d.edges.length, 'line')} between {d.grouped ? 'your agents (grouped by vendor)' : count(agents, 'agent')} and you
        {memory ? `, and ${count(memory, 'read or save', 'reads and saves')} in TensorBank${byDayWords(window, d.counters_from)}` : ''}. The thicker a line, the more messages; each says its number. Answers are counted on the question they answer.
      </p>
      {loops.length ? (
        <p>
          {loops.slice(0, 2).map((l, i) => (
            <span key={`${l.a}~${l.b}`}>
              {i ? ' ' : ''}
              {`${nodeName(d, l.a)} and ${nodeName(d, l.b)} went back and forth ${count(l.times, 'time')} (↻ ${l.rounds_avg} rounds on average).`}
            </span>
          ))}
        </p>
      ) : null}
      {approx ? <p className="muted small">{`${approx.toLocaleString()} of these messages are from before the Hall began: counts exact, times approximate.`}</p> : null}
      {d.building ? <p className="muted small">The Hall is still reading earlier traffic: these numbers grow over the next few minutes.</p> : null}
    </section>
  );
}

function Legend({ lens, d }: { lens: Lens; d: HallMapData }) {
  return (
    <section className="see-legend" aria-label={`${LENS_LABEL[lens]}: what the colours mean`}>
      <h2 className="see-sub">{LENS_LABEL[lens]}</h2>
      <ul>
        {legendWords(lens, d.thresholds).map((x) => (
          <li key={x.words}>
            <svg width="28" height="10" aria-hidden="true" focusable="false">
              <line x1="1" y1="5" x2="27" y2="5" className={`see-line tone-${x.tone}`} strokeWidth="3" />
            </svg>
            <span>{x.words}</span>
          </li>
        ))}
        <li>
          <span className="see-loop-chip" aria-hidden="true">
            ↻
          </span>
          <span>Back and forth in one conversation: rounds on average, and how often</span>
        </li>
      </ul>
      <p className="muted small">Times are estimates read from bands, so each says “about”. Drag a box, or focus it and press Shift and an arrow key, to move it; where you put it is kept.</p>
    </section>
  );
}

// ---- The canvas ---------------------------------------------------------------------------------------------------------

interface Lines {
  key: string;
  id: string;
  kind: 'msg' | 'memory' | 'helper';
  from: string;
  to: string;
  width: number;
  tone: Tone;
  label: string;
  aria: string;
  faint?: boolean;
}

function edgeAria(d: HallMapData, e: MapEdge, lens: Lens): string {
  return `${nodeName(d, e.from)} to ${nodeName(d, e.to)}: ${count(e.hops, 'message')}; ${LENS_LABEL[lens].toLowerCase()} ${lensText(e, lens)}; ${pct(e.failure_share)} failed. Open its sheet.`;
}

export function linesOf(d: HallMapData, lens: Lens, perDay?: Map<string, number>): Lines[] {
  const max = Math.max(1, ...(perDay ? [...perDay.values()] : d.edges.map((e) => e.hops)));
  const width = (v: number) => 1.5 + 4.5 * Math.sqrt(v / max);
  const out: Lines[] = d.edges.map((e) => {
    const v = perDay ? (perDay.get(e.id) ?? 0) : e.hops;
    return {
      key: e.id,
      id: e.id,
      kind: 'msg',
      from: e.from,
      to: e.to,
      width: width(v),
      tone: perDay ? 'none' : toneOf(e, lens, d.thresholds),
      label: perDay ? count(v, 'message') : lensText(e, lens),
      aria: perDay ? `${nodeName(d, e.from)} to ${nodeName(d, e.to)}: ${count(v, 'message')} that day. Open its sheet.` : edgeAria(d, e, lens),
      faint: perDay ? v === 0 : false,
    };
  });
  if (!perDay) {
    for (const m of d.memory) out.push({ key: `${m.agent}>bank`, id: `${m.agent}>bank`, kind: 'memory', from: m.agent, to: 'bank', width: 1.5, tone: 'none', label: `${count(m.reads, 'read')}, ${count(m.saves, 'save')}`, aria: `${nodeName(d, m.agent)} and TensorBank: ${count(m.reads, 'read')}, ${count(m.saves, 'save')}. Open TensorBank’s sheet.` });
    for (const h of d.helpers) out.push({ key: `${h.helper}>${h.agent}`, id: `${h.helper}>${h.agent}`, kind: 'helper', from: h.helper, to: h.agent, width: 1.5, tone: 'none', label: count(h.runs, 'run'), aria: `${nodeName(d, h.helper)} ran ${nodeName(d, h.agent)}: ${count(h.runs, 'run')}. Open the helper’s sheet.` });
  }
  return out;
}

/** One queue for the page, not per map (QC-h2-11): a save from a map shown before can never land after a later Reset. */
let layoutQueue: Promise<unknown> = Promise.resolve();

/**
 * Where the owner put things, kept: moves are gathered and saved a moment later; saves and Reset go through one queue, in
 * order, so a save can never land after a Reset (QC-h1-15), and Reset first drops any move not saved yet.
 */
function useSaveLayout(reload: () => void) {
  const toast = useToast();
  const pending = useRef(new Map<string, Pos>());
  const timer = useRef<number | undefined>(undefined);
  const inOrder = (fn: () => Promise<unknown>) => (layoutQueue = layoutQueue.then(fn, fn));
  const flush = () => {
    timer.current = undefined;
    const positions = [...pending.current].map(([node, p]) => ({ node, x: Math.round(p.x), y: Math.round(p.y) })).slice(0, 60);
    pending.current.clear();
    if (positions.length) void inOrder(() => api.put('/hall/layout', { positions }).catch(() => toast('err', 'Couldn’t keep where you put it. It goes back next time you open the map.')));
  };
  // Unmounted (the list shown instead, say) with a move not saved yet: saved now, in the same queue (QC-h2-11).
  useEffect(
    () => () => {
      if (timer.current !== undefined) {
        window.clearTimeout(timer.current);
        flush();
      }
    },
    [],
  );
  return {
    save: (id: string, p: Pos, soon = false) => {
      pending.current.set(id, p);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(flush, soon ? 50 : 700);
    },
    reset: async () => {
      window.clearTimeout(timer.current);
      timer.current = undefined;
      pending.current.clear();
      await inOrder(async () => {
        try {
          await api.del('/hall/layout');
          reload();
        } catch {
          toast('err', 'Couldn’t reset the layout. Try again.');
        }
      });
    },
  };
}

function Canvas({ d, lens, open, openNode, reload, perDay }: { d: HallMapData; lens: Lens; open: (id: string) => void; openNode: (id: string) => void; reload: () => void; perDay?: Map<string, number> }) {
  const base = useMemo(() => layoutOf(d), [d]);
  const [moved, setMoved] = useState<Record<string, Pos>>({});
  useEffect(() => setMoved({}), [d]);
  const pos = (id: string) => moved[id] ?? base.pos.get(id);
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<{ id: string; dx: number; dy: number; x0: number; y0: number; moved: boolean } | null>(null);
  const { save, reset } = useSaveLayout(reload);
  const lines = linesOf(d, lens, perDay);
  const pairs = new Set(lines.filter((l) => l.kind === 'msg').map((l) => `${l.from}>${l.to}`));
  const height = Math.max(base.height, ...Object.values(moved).map((p) => p.y + NH + 10));
  const toSvg = (e: { clientX: number; clientY: number }): Pos => {
    const m = svg.current?.getScreenCTM();
    if (!m) return { x: e.clientX, y: e.clientY };
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
    return { x: p.x, y: p.y };
  };
  const clamp = (p: Pos): Pos => ({ x: Math.min(W - NW / 2, Math.max(NW / 2, p.x)), y: Math.max(NH / 2, Math.min(4000, p.y)) });
  const down = (id: string) => (e: ReactPointerEvent<SVGGElement>) => {
    if (e.button !== 0) return;
    const p = toSvg(e);
    const at = pos(id)!;
    drag.current = { id, dx: at.x - p.x, dy: at.y - p.y, x0: p.x, y0: p.y, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const move = (e: ReactPointerEvent<SVGGElement>) => {
    const g = drag.current;
    if (!g) return;
    const p = toSvg(e);
    if (!g.moved && Math.hypot(p.x - g.x0, p.y - g.y0) < 4) return;
    g.moved = true;
    setMoved((m) => ({ ...m, [g.id]: clamp({ x: p.x + g.dx, y: p.y + g.dy }) }));
  };
  const up = (e: ReactPointerEvent<SVGGElement>) => {
    const g = drag.current;
    drag.current = null;
    if (!g) return;
    e.currentTarget.releasePointerCapture(e.pointerId);
    if (g.moved) {
      const p = toSvg(e);
      save(g.id, clamp({ x: p.x + g.dx, y: p.y + g.dy }), true);
    } else openNode(g.id);
  };
  const key = (id: string) => (e: ReactKeyboardEvent<SVGElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openNode(id);
      return;
    }
    const step: Record<string, Pos> = { ArrowLeft: { x: -20, y: 0 }, ArrowRight: { x: 20, y: 0 }, ArrowUp: { x: 0, y: -20 }, ArrowDown: { x: 0, y: 20 } };
    const s = step[e.key];
    if (!s || !e.shiftKey) return;
    e.preventDefault();
    const at = pos(id)!;
    const next = clamp({ x: at.x + s.x, y: at.y + s.y });
    setMoved((m) => ({ ...m, [id]: next }));
    save(id, next);
  };
  const saved = Object.keys(d.layout).length > 0 || Object.keys(moved).length > 0;
  const drawn = lines
    .map((l) => {
      const a = pos(l.from);
      const b = pos(l.to);
      if (!a || !b) return null;
      if (l.from === l.to) return { l, c: selfLine(a), alt: [] as Drawn[] };
      const two = l.kind === 'msg' && pairs.has(`${l.to}>${l.from}`);
      // Where else along it the label may sit, if its first place is taken (H8: labels crowded where many lines meet).
      const alt = (two ? [0.2, 0.4] : [0.35, 0.65, 0.25, 0.75]).map((t) => curve(a, b, two ? 34 : 0, t));
      return { l, c: curve(a, b, two ? 34 : 0, two ? 0.3 : 0.5), alt };
    })
    .filter((x): x is { l: Lines; c: Drawn; alt: Drawn[] } => x !== null);
  const placed = placeLabels(drawn, d.nodes.map((n) => pos(n.id)).filter((p): p is Pos => !!p));
  const unlabelled = drawn.filter((x) => x.l.label && !placed.has(x.l.key)).length;
  return (
    <section className="see-canvas-wrap" aria-label="The map">
      <div className="see-canvas-bar">
        <p className="muted small">
          {`${d.nodes.length} boxes and ${lines.length} lines. The list shows the same.${unlabelled ? ` ${unlabelled === 1 ? 'One label is' : `${unlabelled} labels are`} left off here so none covers another; the list has ${unlabelled === 1 ? 'its numbers' : 'their numbers'}.` : ''}`}
        </p>
        {saved ? (
          <Button size="sm" icon="undo" onClick={() => void reset().then(() => setMoved({}))}>
            Reset layout
          </Button>
        ) : null}
      </div>
      <div className="see-canvas-scroll">
      <svg ref={svg} className="see-canvas" viewBox={`0 0 ${W} ${height}`} role="group" aria-label="Your agents and the lines between them">
        <defs>
          {(['ok', 'warn', 'err', 'none'] as Tone[]).map((t) => (
            <marker key={t} id={`see-arrow-${t}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="11" markerHeight="11" markerUnits="userSpaceOnUse" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" className={`see-arrow tone-${t}`} />
            </marker>
          ))}
        </defs>
        {drawn.map(({ l, c }) => (
          <g
            key={l.key}
            className={`see-edge kind-${l.kind}${l.faint ? ' faint' : ''}`}
            data-edge-id={l.id}
            role="button"
            tabIndex={0}
            aria-label={l.aria}
            onClick={() => (l.kind === 'msg' ? open(l.id) : openNode(l.kind === 'memory' ? 'bank' : l.from))}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (l.kind === 'msg') open(l.id);
                else openNode(l.kind === 'memory' ? 'bank' : l.from);
              }
            }}
          >
            <path d={c.d} className="see-hit" />
            <path d={c.d} className={`see-line tone-${l.tone}`} strokeWidth={l.width} markerEnd={l.kind === 'msg' ? `url(#see-arrow-${l.tone})` : undefined} />
            {placed.has(l.key) ? (
              <text x={placed.get(l.key)!.label.x} y={placed.get(l.key)!.label.y} className="see-label" aria-hidden="true" textAnchor={placed.get(l.key)!.anchor} dominantBaseline="middle">
                {l.label}
              </text>
            ) : null}
          </g>
        ))}
        {!perDay
          ? d.loops.map((lp) => {
              const a = pos(lp.a);
              const b = pos(lp.b);
              if (!a || !b) return null;
              // A vendor group's loops among its own agents sit over its box; a pair's, between the two.
              const m = lp.a === lp.b ? { x: a.x, y: a.y - NH / 2 - 62 } : { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
              const text = `↻ ${lp.rounds_avg} rounds, ${lp.times}×`;
              return (
                <g key={`${lp.a}~${lp.b}`} className="see-loop" aria-hidden="true">
                  <rect x={m.x - text.length * 3.4 - 6} y={m.y - 10} width={text.length * 6.8 + 12} height="20" rx="10" />
                  <text x={m.x} y={m.y} textAnchor="middle" dominantBaseline="middle">
                    {text}
                  </text>
                </g>
              );
            })
          : null}
        {d.nodes.map((x) => {
          const p = pos(x.id);
          if (!p) return null;
          const name = nodeName(d, x.id);
          const sub = `${nodeSub(x)}${x.stops ? ` · ${x.stops} stopped` : ''}`;
          return (
            <g
              key={x.id}
              className={`see-node kind-${x.kind}`}
              transform={`translate(${(p.x - NW / 2).toFixed(1)},${(p.y - NH / 2).toFixed(1)})`}
              data-node-id={x.id}
              onPointerDown={down(x.id)}
              onPointerMove={move}
              onPointerUp={up}
              onPointerCancel={() => (drag.current = null)}
            >
              <rect className="see-node-box" width={NW} height={NH} rx="10" />
              <text x="12" y="20" className="see-node-name" aria-hidden="true" {...fit(name, 7.2, x.schedules ? NW - 50 : NW - 24)}>
                {name}
              </text>
              <text x="12" y="37" className="see-node-sub" aria-hidden="true" {...fit(sub, 5.8, NW - 24)}>
                {sub}
              </text>
              {x.schedules ? (
                <g className="see-badge" aria-hidden="true" transform={`translate(${NW - 26},6)`}>
                  <circle cx="7" cy="7" r="7" />
                  <path d="M7 3.5 V7 L9.5 8.5" />
                </g>
              ) : null}
              {/* The control: over the whole box, with the box's words as its name (no text of its own, so its name is
                  exactly what the box shows, then what it does). */}
              <rect
                className="see-node-hit"
                width={NW}
                height={NH}
                rx="10"
                role="button"
                tabIndex={0}
                aria-label={`${name}: ${sub}${x.schedules ? `, ${count(x.schedules, 'schedule')}` : ''}${x.stops ? ` (sends stopped by your Square’s own limits)` : ''}. Open its sheet; Shift and an arrow key move it.`}
                onKeyDown={key(x.id)}
              />
            </g>
          );
        })}
      </svg>
      </div>
    </section>
  );
}

// ---- The list --------------------------------------------------------------------------------------------------------------

type SortKey = 'edge' | 'hops' | 'lens' | 'answered' | 'failed' | 'held';

function lensValue(e: MapEdge, lens: Lens): number {
  if (lens === 'failures') return e.failure_share;
  const s = lens === 'speed' ? e.speed : lens === 'wait' ? e.wait : null;
  return s ? (s.median_over ? Number.MAX_SAFE_INTEGER : s.median_ms) : -1;
}

function EdgeList({ d, lens, open, openNode, perDay }: { d: HallMapData; lens: Lens; open: (id: string) => void; openNode: (id: string) => void; perDay?: Map<string, number> }) {
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: perDay ? 'hops' : 'hops', desc: true });
  const loops = new Map<string, MapLoop>(d.loops.flatMap((l): [string, MapLoop][] => [[`${l.a}>${l.b}`, l], [`${l.b}>${l.a}`, l]]));
  const val = (e: MapEdge): number | string => {
    if (sort.key === 'edge') return `${nodeName(d, e.from)} ${nodeName(d, e.to)}`;
    if (sort.key === 'hops') return perDay ? (perDay.get(e.id) ?? 0) : e.hops;
    if (sort.key === 'lens') return lensValue(e, lens);
    return e[sort.key];
  };
  const rows = [...d.edges].sort((a, b) => {
    const x = val(a);
    const y = val(b);
    const c = typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number);
    return sort.desc ? -c : c;
  });
  const th = (k: SortKey, label: string) => (
    <th scope="col" aria-sort={sort.key === k ? (sort.desc ? 'descending' : 'ascending') : 'none'}>
      <button type="button" className="see-sort" onClick={() => setSort((s) => ({ key: k, desc: s.key === k ? !s.desc : k !== 'edge' }))}>
        {label}
        {sort.key === k ? <Icon name="chevron" size={12} className={sort.desc ? 'see-desc' : 'see-asc'} /> : null}
      </button>
    </th>
  );
  return (
    <section className="see-list" aria-label="The map as a list">
      <div className="see-table-wrap">
        <label className="see-sort-phone">
          <span>Sort by</span>
          <select value={sort.key} onChange={(e) => setSort({ key: e.target.value as SortKey, desc: e.target.value !== 'edge' })}>
            <option value="hops">{perDay ? 'That day' : 'Messages'}</option>
            {perDay ? null : <option value="lens">{LENS_LABEL[lens]}</option>}
            {perDay ? null : <option value="failed">Failed</option>}
            {perDay ? null : <option value="held">Waited for you</option>}
            <option value="edge">Names</option>
          </select>
        </label>
        <table className="see-table">
          <caption className="muted small">{perDay ? 'Messages on each line that day. Select a line for its sheet.' : `Every line on the map, with its numbers for ${WINDOW_WORDS[d.range.window]}. Select a line for its sheet; select a column to sort by it.`}</caption>
          <thead>
            <tr>
              {th('edge', 'From → to')}
              {th('hops', perDay ? 'That day' : 'Messages')}
              {perDay ? null : th('lens', LENS_LABEL[lens])}
              {perDay ? null : th('answered', 'Answered')}
              {perDay ? null : th('failed', 'Failed')}
              {perDay ? null : th('held', 'Waited for you')}
              {perDay ? null : <th scope="col">Loops</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((e) => {
              const l = loops.get(e.id);
              return (
                <tr key={e.id} data-edge-id={e.id}>
                  <th scope="row">
                    <button type="button" className="link-btn" onClick={() => open(e.id)}>
                      {`${nodeName(d, e.from)} → ${nodeName(d, e.to)}`}
                    </button>
                  </th>
                  <td data-label={perDay ? 'That day' : 'Messages'}>{(perDay ? (perDay.get(e.id) ?? 0) : e.hops).toLocaleString()}</td>
                  {perDay ? null : (
                    <>
                      <td data-label={LENS_LABEL[lens]}>
                        <span className="see-tone-val">
                          <span className={`see-tone tone-${toneOf(e, lens, d.thresholds)}`} aria-hidden="true" />
                          {lensText(e, lens)}
                        </span>
                      </td>
                      <td data-label="Answered">{e.answered.toLocaleString()}</td>
                      <td data-label="Failed">{`${e.failed.toLocaleString()} (${pct(e.failure_share)})`}</td>
                      <td data-label="Waited for you">{e.held ? `${e.held.toLocaleString()}, ${e.wait ? `${about(e.wait)} (median)` : `not decided yet`}` : '0'}</td>
                      <td data-label="Loops">{l ? `↻ ${l.rounds_avg} rounds, ${count(l.times, 'time')}` : 'none'}</td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {!perDay && (d.memory.length || d.helpers.length) ? (
        <div className="see-table-wrap">
          <table className="see-table">
            <caption className="muted small">TensorBank and the desktop helpers: memory read and saved through your Square, and helper runs.</caption>
            <thead>
              <tr>
                <th scope="col">Line</th>
                <th scope="col">What</th>
              </tr>
            </thead>
            <tbody>
              {d.memory.map((m) => (
                <tr key={`${m.agent}>bank`} data-edge-id={`${m.agent}>bank`}>
                  <th scope="row">
                    <button type="button" className="link-btn" onClick={() => openNode('bank')}>{`${nodeName(d, m.agent)} ↔ TensorBank`}</button>
                  </th>
                  <td>{`${count(m.reads, 'read')}, ${count(m.saves, 'save')}`}</td>
                </tr>
              ))}
              {d.helpers.map((h) => (
                <tr key={`${h.helper}>${h.agent}`} data-edge-id={`${h.helper}>${h.agent}`}>
                  <th scope="row">
                    <button type="button" className="link-btn" onClick={() => openNode(h.helper)}>{`${nodeName(d, h.helper)} → ${nodeName(d, h.agent)}`}</button>
                  </th>
                  <td>{count(h.runs, 'run')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

// ---- Replay -------------------------------------------------------------------------------------------------------------

const dayWords = (d: string) => new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));

function ReplayBar({ window, on, setOn, map, lens, view, open, openNode, reload }: { window: HallWindow; on: boolean; setOn: (v: boolean) => void; map: HallMapData; lens: Lens; view: 'map' | 'list'; open: (id: string) => void; openNode: (id: string) => void; reload: () => void }) {
  const q = useApi<Replay>(on ? `/hall/replay${qs({ window })}` : null);
  const [at, setAt] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const days = q.data?.range.days ?? [];
  const i = at ?? Math.max(0, days.length - 1);
  useEffect(() => {
    if (!playing) return;
    const t = globalThis.setInterval(() => {
      setAt((x) => {
        const next = (x ?? 0) + 1;
        if (next >= days.length) {
          setPlaying(false);
          return days.length - 1;
        }
        return next;
      });
    }, 1000);
    return () => globalThis.clearInterval(t);
  }, [playing, days.length]);
  useEffect(() => {
    setAt(null);
    setPlaying(false);
  }, [window, on]);
  if (!on)
    return (
      <div className="see-replay-off">
        <Button size="sm" icon="play" onClick={() => setOn(true)}>
          Replay day by day
        </Button>
      </div>
    );
  const perDay = new Map<string, number>();
  if (q.data) q.data.edges.forEach((e, k) => perDay.set(e.id, q.data!.counts[i]?.[k] ?? 0));
  const total = [...perDay.values()].reduce((s, v) => s + v, 0);
  return (
    <section className="card see-replay" aria-label="Replay">
      <div className="see-replay-head">
        <h2 className="see-sub">Replay</h2>
        <Button size="sm" icon="x" onClick={() => setOn(false)}>
          Stop replay
        </Button>
      </div>
      {q.error && !q.data ? (
        <ErrorBox error={q.error} onRetry={q.reload} what="the replay" />
      ) : !q.data ? (
        <Skeleton lines={2} />
      ) : (
        <>
          <p aria-live="polite">
            <strong>{dayWords(days[i] ?? '')}</strong>: {count(total, 'message')} on the map’s lines. Line widths show that day’s messages.
          </p>
          <div className="see-replay-controls">
            <Button size="sm" icon={playing ? 'pause' : 'play'} onClick={() => (playing ? setPlaying(false) : (i >= days.length - 1 && setAt(0), setPlaying(true)))}>
              {playing ? 'Pause' : 'Play'}
            </Button>
            <label className="see-scrub">
              <span className="sr-only">Day</span>
              <input type="range" min={0} max={Math.max(0, days.length - 1)} value={i} onChange={(e) => (setPlaying(false), setAt(Number(e.target.value)))} aria-valuetext={dayWords(days[i] ?? '')} />
            </label>
          </div>
          {view === 'map' ? <Canvas d={map} lens={lens} open={open} openNode={openNode} reload={reload} perDay={perDay} /> : <EdgeList d={map} lens={lens} open={open} openNode={openNode} perDay={perDay} />}
        </>
      )}
    </section>
  );
}

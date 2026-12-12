import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Button } from '@tensorsquare/ui';
import type { PlanDoc } from './planTypes';

// A plan as a graph: plain SVG, no graph library. Every action is also reachable from the keyboard:
// Tab to a person or a connection, Enter or Space selects it, arrow keys move a selected person (Shift for bigger steps),
// "Connect from …" then Enter on another person draws a connection, Escape cancels. The sentences beside it are the full
// equivalent (and the phone's view). It draws only when something changes (a static screen does no work).

export type Selection = { type: 'node' | 'edge' | 'loop'; id: string } | null;

const W = 170;
const H = 46;

interface Props {
  doc: PlanDoc;
  names: Record<string, string>;
  /** Each edge's stop words, short ("I approve it"). */
  edgeLabel: (id: string) => string;
  selected: Selection;
  onSelect: (s: Selection) => void;
  onMove?: (nodeId: string, x: number, y: number) => void;
  onConnect?: (from: string, to: string) => void;
  readOnly?: boolean;
}

export function PlanCanvas({ doc, names, edgeLabel, selected, onSelect, onMove, onConnect, readOnly = false }: Props) {
  const svg = useRef<SVGSVGElement>(null);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ id: string; dx: number; dy: number } | null>(null);
  const pos = new Map(doc.nodes.map((n, i) => [n.id, { x: n.x ?? 80 + (i % 4) * 170, y: n.y ?? 60 + Math.floor(i / 4) * 120 }]));
  const xs = [...pos.values()].map((p) => p.x);
  const ys = [...pos.values()].map((p) => p.y);
  const minX = Math.min(...xs.map((x) => x - W / 2 - 100));
  const minY = Math.min(...ys.map((y) => y - H / 2 - 30));
  const maxX = Math.max(minX + 360, ...xs.map((x) => x + W / 2 + 110));
  const maxY = Math.max(minY + 200, ...ys.map((y) => y + H / 2 + 40));

  const point = (e: PointerEvent): { x: number; y: number } => {
    const s = svg.current;
    const m = s?.getScreenCTM();
    if (!s || !m) return { x: 0, y: 0 };
    const p = s.createSVGPoint();
    p.x = e.clientX;
    p.y = e.clientY;
    const q = p.matrixTransform(m.inverse());
    return { x: q.x, y: q.y };
  };
  const clamp = (v: number) => Math.max(0, Math.min(4000, Math.round(v)));

  const choose = (id: string) => {
    if (connecting && connecting !== id && onConnect) {
      onConnect(connecting, id);
      setConnecting(null);
      return;
    }
    onSelect({ type: 'node', id });
  };
  const nodeKey = (e: KeyboardEvent, id: string) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      choose(id);
      return;
    }
    if (e.key === 'Escape') {
      setConnecting(null);
      return;
    }
    if (readOnly || !onMove || selected?.type !== 'node' || selected.id !== id) return;
    const step = e.shiftKey ? 40 : 10;
    const p = pos.get(id)!;
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (d) {
      e.preventDefault();
      onMove(id, clamp(p.x + d[0]!), clamp(p.y + d[1]!));
    }
  };

  // Where a line between two boxes meets the edge of the box it points to.
  const ends = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const t = (p: { x: number; y: number }, sign: number) => {
      const k = Math.min(Math.abs(dx) > 0 ? W / 2 / Math.abs(dx) : Infinity, Math.abs(dy) > 0 ? H / 2 / Math.abs(dy) : Infinity, 1);
      return { x: p.x + sign * dx * k, y: p.y + sign * dy * k };
    };
    return { s: t(a, 1), e: t(b, -1) };
  };

  const twoWay = new Set(doc.edges.map((e) => `${e.from}>${e.to}`));
  const loopAt = new Map<string, string[]>();
  for (const l of doc.loops) {
    const k = [l.writer, l.reviewer].sort().join('|');
    loopAt.set(k, [...(loopAt.get(k) ?? []), l.label]);
  }
  const sel = (type: string, id: string) => selected?.type === type && selected.id === id;
  const selectedName = selected?.type === 'node' ? names[selected.id] : null;

  return (
    <div className="plan-canvas">
      {!readOnly ? (
        <div className="plan-canvas-tools" role="toolbar" aria-label="Canvas">
          {connecting ? (
            <>
              <span className="small" role="status">
                Choose who {names[connecting]} connects to (click them, or Tab to them and press Enter). Escape cancels.
              </span>
              <Button size="sm" variant="ghost" onClick={() => setConnecting(null)}>
                Cancel
              </Button>
            </>
          ) : (
            <Button size="sm" icon="link" disabled={selected?.type !== 'node' || !onConnect} onClick={() => selected?.type === 'node' && setConnecting(selected.id)}>
              {selectedName ? `Connect from ${selectedName}…` : 'Select someone to connect from'}
            </Button>
          )}
          <span className="small muted plan-canvas-hint">Drag people to move them, or select one and use the arrow keys.</span>
        </div>
      ) : null}
      <svg
        ref={svg}
        className="plan-svg"
        viewBox={`${minX} ${minY} ${maxX - minX} ${maxY - minY}`}
        role="group"
        aria-label={`The plan as a graph: ${doc.nodes.length} taking part, ${doc.edges.length} connection${doc.edges.length === 1 ? '' : 's'}. The list beside it says the same in sentences.`}
        onPointerMove={(e) => {
          if (!drag || !onMove) return;
          const p = point(e);
          onMove(drag.id, clamp(p.x - drag.dx), clamp(p.y - drag.dy));
        }}
        onPointerUp={() => setDrag(null)}
        onPointerLeave={() => setDrag(null)}
      >
        <defs>
          <marker id="plan-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0 L10 5 L0 10 z" className="plan-arrowhead" />
          </marker>
        </defs>
        {doc.edges.map((e) => {
          const a = pos.get(e.from);
          const b = pos.get(e.to);
          if (!a || !b) return null;
          // Two connections between the same pair, each way: drawn side by side.
          const off = twoWay.has(`${e.to}>${e.from}`) ? 8 : 0;
          const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
          const nx = (-(b.y - a.y) / len) * off;
          const ny = ((b.x - a.x) / len) * off;
          const { s, e: t } = ends({ x: a.x + nx, y: a.y + ny }, { x: b.x + nx, y: b.y + ny });
          const mx = (s.x + t.x) / 2;
          const my = (s.y + t.y) / 2;
          const label = `${e.kind === 'consult' ? 'asks' : 'hands to'} · ${edgeLabel(e.id)}`;
          // A steep line gets its words beside it, not across it.
          const upright = Math.abs(t.x - s.x) < Math.abs(t.y - s.y);
          return (
            <g
              key={e.id}
              className={sel('edge', e.id) ? 'plan-edge selected' : 'plan-edge'}
              role="button"
              tabIndex={0}
              aria-pressed={sel('edge', e.id)}
              aria-label={`${label}: ${names[e.from]} to ${names[e.to]}`}
              onClick={() => onSelect({ type: 'edge', id: e.id })}
              onKeyDown={(k) => {
                if (k.key === 'Enter' || k.key === ' ') {
                  k.preventDefault();
                  onSelect({ type: 'edge', id: e.id });
                }
              }}
            >
              <line x1={s.x} y1={s.y} x2={t.x} y2={t.y} className="plan-edge-hit" />
              <line x1={s.x} y1={s.y} x2={t.x} y2={t.y} className={e.kind === 'transfer' ? 'plan-edge-line transfer' : 'plan-edge-line'} markerEnd="url(#plan-arrow)" />
              <text x={upright ? mx + 8 : mx} y={upright ? my + 4 : my - 6} textAnchor={upright ? "start" : "middle"} className="plan-edge-label">
                {label}
              </text>
            </g>
          );
        })}
        {[...loopAt].map(([k, labels]) => {
          const [x, y] = k.split('|') as [string, string];
          const a = pos.get(x);
          const b = pos.get(y);
          if (!a || !b) return null;
          const mx = (a.x + b.x) / 2;
          const my = (a.y + b.y) / 2 + 18;
          return (
            <text key={k} x={Math.abs(a.x - b.x) < Math.abs(a.y - b.y) ? mx - 10 : mx} y={my} textAnchor={Math.abs(a.x - b.x) < Math.abs(a.y - b.y) ? "end" : "middle"} className="plan-loop-badge">
              {`↻ ${labels.join(', ')}`}
            </text>
          );
        })}
        {doc.nodes.map((n) => {
          const p = pos.get(n.id)!;
          const role = n.who.kind === 'role';
          const owner = n.who.kind === 'owner';
          const ladder = doc.ladders.some((l) => l.node === n.id);
          // One line of text, and the same words begin its accessible name (WCAG 2.5.3).
          const short = names[n.id]!.length > 18 ? `${names[n.id]!.slice(0, 17)}…` : names[n.id]!;
          const shown = ladder ? `${short} · on a ladder` : short;
          return (
            <g
              key={n.id}
              className={['plan-node', sel('node', n.id) ? 'selected' : '', role ? 'role' : '', owner ? 'owner' : '', connecting === n.id ? 'connecting' : ''].filter(Boolean).join(' ')}
              transform={`translate(${p.x - W / 2} ${p.y - H / 2})`}
              role="button"
              tabIndex={0}
              aria-pressed={sel('node', n.id)}
              aria-label={`${shown}${role ? " (a role to fill)" : ""}${connecting && connecting !== n.id ? `: connect ${names[connecting]} to them` : ""}`}
              onKeyDown={(e) => nodeKey(e, n.id)}
              onClick={() => choose(n.id)}
              onPointerDown={(e) => {
                if (readOnly || !onMove || connecting) return;
                const q = point(e);
                (e.target as Element).setPointerCapture?.(e.pointerId);
                setDrag({ id: n.id, dx: q.x - p.x, dy: q.y - p.y });
              }}
            >
              <rect width={W} height={H} rx={10} className="plan-node-box" />
              <text x={W / 2} y={28} textAnchor="middle" className="plan-node-name">
                {shown}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

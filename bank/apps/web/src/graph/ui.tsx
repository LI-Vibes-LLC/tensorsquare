import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Icon } from '../components/Icon';
import { Badge, Button, Dialog } from '../components/ui';
import { relTime, shortDate } from '../format';
import { Link } from '../router';
import { displayTitle, isAi, neighbors, type GraphModel } from './model';
import { BASIS, REL_CODE, type ApiNode, type Neighbor, type Rel } from './types';

export function swatch(color: string): CSSProperties {
  return { ['--c' as string]: color } as CSSProperties;
}

const REL_LABEL: Record<Rel, [string, string]> = {
  derived_from: ['Derived from', 'Source for'],
  cites: ['Cites', 'Cited by'],
  relates_to: ['Related', 'Related'],
  supersedes: ['Supersedes', 'Superseded by'],
  contradicts: ['Contradicts', 'Contradicts'],
  similar: ['Similar', 'Similar'],
};

/** The explicit relations, in the order the Links menu lists them. */
export const LINK_RELS: { rel: Rel; label: string; hint: string }[] = [
  { rel: 'derived_from', label: 'Derived from', hint: 'AI results and the records they were written from' },
  { rel: 'cites', label: 'Cites', hint: 'A record naming another by its id' },
  { rel: 'relates_to', label: 'Related', hint: 'Records about the same thing' },
  { rel: 'supersedes', label: 'Supersedes', hint: 'A record that replaces another (dashed)' },
  { rel: 'contradicts', label: 'Contradicts', hint: 'Records that disagree (warm)' },
];
const LINK_BITS = LINK_RELS.reduce((m, r) => m | (1 << REL_CODE[r.rel]), 0);

const BASIS_NOTE: Record<number, string> = { [BASIS.confirmed]: 'confirmed', [BASIS.stated]: 'in its text', [BASIS.inferred]: 'inferred' };

export function relLabel(nb: Neighbor): string {
  const [out, inc] = REL_LABEL[nb.rel];
  return nb.rel === 'similar' ? `Similar · ${Math.round(nb.w * 100)}%` : nb.out ? out : inc;
}

/** Who stands behind a link, for its tooltip: confirmed, stated in a record's text, or inferred by AI or a bot. */
export function basisNote(nb: Neighbor): string | undefined {
  return BASIS_NOTE[nb.basis];
}

function NodeBadges({ n }: { n: ApiNode }) {
  return (
    <>
      {isAi(n) ? (
        <Badge tone="violet" icon="sparkles">
          {n.kind === 'derived' ? 'AI summary' : n.origin === 'agent' ? 'agent' : 'AI'}
        </Badge>
      ) : n.origin === 'owner' ? (
        <Badge tone="accent" icon="user">
          you
        </Badge>
      ) : null}
      {isAi(n) && n.review !== 'confirmed' ? <Badge tone={n.review === 'disputed' ? 'err' : 'warn'}>{n.review}</Badge> : null}
      {n.review === 'confirmed' && n.origin !== 'source' ? <Badge tone="ok">confirmed</Badge> : null}
      {n.stale ? (
        <Badge tone="warn" icon="clock">
          stale
        </Badge>
      ) : null}
      {n.pinned ? (
        <Badge tone="accent" icon="pin">
          pinned
        </Badge>
      ) : null}
      {n.fixture ? (
        <Badge tone="info" icon="flask">
          fixture
        </Badge>
      ) : null}
    </>
  );
}

export function Tooltip({ model, i, x, y, color, stageW, stageH }: { model: GraphModel; i: number; x: number; y: number; color: string; stageW: number; stageH: number }) {
  const n = model.nodes[i]!;
  const left = x + 300 > stageW ? x - 16 - 280 : x + 16;
  const top = Math.min(y + 14, stageH - 110);
  return (
    <div className="gv-tip" style={{ left, top }} role="presentation">
      <div className="gv-tip-title">
        <span className="gv-dot" style={swatch(color)} />
        <span>{displayTitle(n)}</span>
      </div>
      <div className="gv-tip-meta">
        {n.project ?? 'No project'} · {n.type} · {shortDate(n.created)}
      </div>
      <div className="gv-tip-badges">
        <NodeBadges n={n} />
        <span className="gv-tip-links">{model.degree[i]} links</span>
      </div>
    </div>
  );
}

export function NodeCard({
  model,
  i,
  color,
  colorOf,
  relMask,
  inferred,
  hops,
  onHops,
  fixed,
  onSelect,
  onClose,
  onDetails,
  onFocus,
  onTogglePin,
}: {
  model: GraphModel;
  i: number;
  color: string;
  colorOf: (i: number) => string;
  relMask: number;
  inferred: boolean;
  hops: number;
  onHops: (hops: number) => void;
  fixed: boolean;
  onSelect: (i: number) => void;
  onClose: () => void;
  onDetails: () => void;
  onFocus: () => void;
  onTogglePin: () => void;
}) {
  const n = model.nodes[i]!;
  const [all, setAll] = useState(false);
  useEffect(() => setAll(false), [i]);
  const nbs = neighbors(model, i, relMask, inferred).sort((a, b) => (a.rel === 'similar' ? 1 : 0) - (b.rel === 'similar' ? 1 : 0) || b.w - a.w);
  const shown = all ? nbs : nbs.slice(0, 8);
  return (
    <aside className="gv-card glass" aria-label={`Selected record: ${n.title}`}>
      <div className="gv-card-head">
        <span className="gv-dot big" style={swatch(color)} />
        <span className="gv-card-project">{n.project ?? 'No project'}</span>
        <span className="grow" />
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Clear selection (Esc)" title="Clear selection (Esc)">
          <Icon name="x" size={15} />
        </button>
      </div>
      <h2 className="gv-card-title">{displayTitle(n)}</h2>
      <div className="gv-card-badges">
        <span className="meta-pill">{n.type}</span>
        <NodeBadges n={n} />
      </div>
      <dl className="gv-card-meta">
        <div>
          <dt>Created</dt>
          <dd>{shortDate(n.created)}</dd>
        </div>
        <div>
          <dt>Updated</dt>
          <dd>{relTime(n.updated)}</dd>
        </div>
        <div>
          <dt>Source</dt>
          <dd>{n.source}</dd>
        </div>
        <div>
          <dt>Size</dt>
          <dd>{n.chars.toLocaleString()} chars</dd>
        </div>
      </dl>
      <div className="gv-card-actions">
        <Link to={`/library?r=${encodeURIComponent(n.id)}`} className="btn btn-primary btn-sm">
          <Icon name="library" size={14} />
          Open in Library
        </Link>
        <Button size="sm" icon="eye" onClick={onDetails}>
          Details
        </Button>
        <span className="grow" />
        <button type="button" className="icon-btn" onClick={onFocus} aria-label="Zoom to this record" title="Zoom to this record">
          <Icon name="search" size={15} />
        </button>
        <button
          type="button"
          className={fixed ? 'icon-btn gv-pin on' : 'icon-btn gv-pin'}
          onClick={onTogglePin}
          aria-pressed={fixed}
          aria-label={fixed ? 'Unpin position' : 'Pin position'}
          title={fixed ? 'Pinned here. Click to let the layout move it again' : 'Pin this record where it is'}
        >
          <Icon name="pin" size={15} />
        </button>
      </div>
      <div className="gv-card-sub">
        <span>Connections</span>
        <span className="muted">{nbs.length}</span>
        <span className="grow" />
        <span className="gv-hood" role="group" aria-label="Show only its neighbourhood" title="Show only this record and what it connects to (N)">
          {[0, 1, 2].map((h) => (
            <button key={h} type="button" className={hops === h ? 'on' : ''} aria-pressed={hops === h} onClick={() => onHops(h)}>
              {h === 0 ? 'All' : h === 1 ? '1 step' : '2 steps'}
            </button>
          ))}
        </span>
      </div>
      {nbs.length === 0 ? (
        <p className="muted small gv-card-none">No visible connections. Turn on more kinds of connection to see more.</p>
      ) : (
        <ul className="gv-nb">
          {shown.map((nb, k) => (
            <li key={`${nb.index}-${nb.rel}-${k}`}>
              <button type="button" className="gv-nb-item" onClick={() => onSelect(nb.index)}>
                <span className="gv-dot" style={swatch(colorOf(nb.index))} />
                <span className="grow ellipsis">{displayTitle(model.nodes[nb.index]!)}</span>
                <span className={nb.rel === 'similar' ? 'gv-rel' : nb.basis === BASIS.inferred ? 'gv-rel link inferred' : 'gv-rel link'} title={basisNote(nb)}>
                  {relLabel(nb)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {nbs.length > shown.length ? (
        <button type="button" className="link-btn small" onClick={() => setAll(true)}>
          {nbs.length - shown.length} more
        </button>
      ) : null}
    </aside>
  );
}

export function LegendPanel({
  projects,
  onProject,
  open,
  onToggle,
  shimmer,
  onShimmer,
  spin,
  onSpin,
}: {
  projects: { name: string | null; count: number; color: string }[];
  onProject: (name: string | null) => void;
  open: boolean;
  onToggle: () => void;
  shimmer: boolean;
  onShimmer: (on: boolean) => void;
  spin: boolean;
  onSpin: (on: boolean) => void;
}) {
  return (
    <section className={open ? 'gv-legend glass open' : 'gv-legend glass'} aria-label="Legend">
      <button type="button" className="gv-legend-toggle" onClick={onToggle} aria-expanded={open}>
        <Icon name="layers" size={14} />
        Legend
        <Icon name="chevron" size={13} className={open ? 'gv-chev open' : 'gv-chev'} />
      </button>
      {open ? (
        <div className="gv-legend-body">
          <div className="gv-legend-col">
            <h3>Colour = project</h3>
            <ul className="gv-legend-projects">
              {projects.slice(0, 7).map((p) => (
                <li key={p.name ?? '(none)'}>
                  <button type="button" onClick={() => onProject(p.name)} title={`Show only ${p.name ?? 'records without a project'}`}>
                    <span className="gv-dot" style={swatch(p.color)} />
                    <span className="grow ellipsis">{p.name ?? 'No project'}</span>
                    <span className="muted">{p.count}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
          <div className="gv-legend-col">
            <h3>Records</h3>
            <ul className="gv-legend-keys">
              <li>
                <span className="lg lg-confirmed" />
                Confirmed by you
              </li>
              <li>
                <span className="lg lg-ai" />
                AI-written or derived
              </li>
              <li>
                <span className="lg lg-hollow" />
                AI, not yet reviewed
              </li>
              <li>
                <span className="lg lg-glow" />
                Glow = updated recently
              </li>
              <li>
                <span className="lg lg-ember" />
                Stale: sources changed
              </li>
              <li>
                <span className="lg lg-fixed" />
                Position pinned
              </li>
            </ul>
          </div>
          <div className="gv-legend-col">
            <h3>Connections</h3>
            <ul className="gv-legend-keys">
              <li>
                <span className="lg-line similar" />
                Similar meaning
              </li>
              <li>
                <span className="lg-line link" />
                Link, source → target
              </li>
              <li>
                <span className="lg-line dotted" />
                Inferred by AI or a bot
              </li>
              <li>
                <span className="lg-line dashed" />
                Supersedes
              </li>
              <li>
                <span className="lg-line contra" />
                Contradicts
              </li>
              <li>
                <span className="lg lg-topic" />
                Topic
              </li>
            </ul>
            <label className="gv-check">
              <input type="checkbox" checked={shimmer} onChange={(e) => onShimmer(e.target.checked)} />
              Shimmer after changes
            </label>
            <label className="gv-check tight">
              <input type="checkbox" checked={spin} onChange={(e) => onSpin(e.target.checked)} />
              Turn slowly when idle
            </label>
          </div>
        </div>
      ) : null}
    </section>
  );
}

const dayFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

export function TimeBar({
  tMin,
  tMax,
  lo,
  hi,
  count,
  total,
  playing,
  onChange,
  onPlay,
}: {
  tMin: number;
  tMax: number;
  lo: number;
  hi: number;
  count: number;
  total: number;
  playing: boolean;
  onChange: (lo: number, hi: number) => void;
  onPlay: () => void;
}) {
  const at = (f: number) => dayFmt.format(new Date(tMin + f * (tMax - tMin)));
  const STEPS = 1000;
  const full = lo <= 0 && hi >= 1;
  return (
    <section className="gv-time glass" aria-label="Time window">
      <button type="button" className="gv-play" onClick={onPlay} aria-label={playing ? 'Pause' : 'Play: grow the graph over time'} title={playing ? 'Pause' : 'Play the graph growing over time'}>
        {playing ? <span className="gv-pause" aria-hidden="true" /> : <span className="gv-tri" aria-hidden="true" />}
      </button>
      <div className="gv-time-main">
        <div className="gv-range">
          <div className="gv-range-track" />
          <div className="gv-range-fill" style={{ left: `${lo * 100}%`, right: `${(1 - hi) * 100}%` }} />
          <input
            type="range"
            min={0}
            max={STEPS}
            value={Math.round(lo * STEPS)}
            aria-label="Window start"
            aria-valuetext={at(lo)}
            onChange={(e) => onChange(Math.min(Number(e.target.value) / STEPS, hi - 0.005), hi)}
          />
          <input
            type="range"
            min={0}
            max={STEPS}
            value={Math.round(hi * STEPS)}
            aria-label="Window end"
            aria-valuetext={at(hi)}
            onChange={(e) => onChange(lo, Math.max(Number(e.target.value) / STEPS, lo + 0.005))}
          />
        </div>
        <div className="gv-time-labels">
          <span>{at(lo)}</span>
          <span className="gv-time-count">
            {full ? `All ${total.toLocaleString()} records` : `${count.toLocaleString()} of ${total.toLocaleString()} records`}
            {!full ? (
              <button type="button" className="link-btn small" onClick={() => onChange(0, 1)}>
                Show all
              </button>
            ) : null}
          </span>
          <span>{at(hi)}</span>
        </div>
      </div>
    </section>
  );
}

export function TopicDialog({ open, count, suggestion, busy, error, onClose, onCreate }: { open: boolean; count: number; suggestion: string; busy: boolean; error: string | undefined; onClose: () => void; onCreate: (title: string, synthesize: boolean) => void }) {
  const [title, setTitle] = useState(suggestion);
  const [synth, setSynth] = useState(true);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) {
      setTitle(suggestion);
      setTimeout(() => input.current?.select(), 30);
    }
  }, [open, suggestion]);
  const ok = title.trim().length > 0 && count >= 2 && count <= 500;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Create a topic"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon="sparkles" busy={busy} disabled={!ok} onClick={() => onCreate(title.trim(), synth)}>
            Create topic
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) onCreate(title.trim(), synth);
        }}
      >
        {error ? <div className="form-error">{error}</div> : null}
        <p className="muted">
          {count.toLocaleString()} records become a topic. Topics show as a soft halo around their members and turn amber when a member changes.
        </p>
        <label className="field">
          <span>Title</span>
          <input ref={input} value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} required />
        </label>
        <label className="gv-check">
          <input type="checkbox" checked={synth} onChange={(e) => setSynth(e.target.checked)} />
          <span>
            Ask ChatGPT to summarize it
            <span className="muted small gv-check-sub">Queues a summary of up to 12 of these records. It appears for review when ChatGPT returns it.</span>
          </span>
        </label>
      </form>
    </Dialog>
  );
}

export function Chip({ on, onClick, children, title }: { on: boolean; onClick: () => void; children: ReactNode; title?: string }) {
  return (
    <button type="button" className={on ? 'gv-chip on' : 'gv-chip'} aria-pressed={on} onClick={onClick} title={title}>
      <span className="gv-chip-check">{on ? <Icon name="check" size={11} /> : null}</span>
      {children}
    </button>
  );
}

/** Which explicit relations show, and whether links inferred by AI or a bot do. */
export function LinksMenu({ relMask, inferred, onChange }: { relMask: number; inferred: boolean; onChange: (relMask: number, inferred: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent) {
        if (e.key !== 'Escape') return;
        // Escape is the menu's: the graph's own Escape (leave a neighbourhood, clear the selection) doesn't also run.
        e.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      } else if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  const trigger = useRef<HTMLButtonElement>(null);
  const on = relMask & LINK_BITS;
  const all = on === LINK_BITS;
  return (
    <div className="gv-menu" ref={box}>
      <button ref={trigger} type="button" className={on ? 'gv-chip on' : 'gv-chip'} aria-haspopup="true" aria-expanded={open} onClick={() => setOpen(!open)} title="Which kinds of link show">
        <span className="gv-chip-check">{on ? <Icon name="check" size={11} /> : null}</span>
        Links{on && !all ? ` · ${LINK_RELS.filter((r) => relMask & (1 << REL_CODE[r.rel])).length}` : ''}
        <Icon name="chevron" size={12} className="gv-chev open" />
      </button>
      {open ? (
        <div className="gv-menu-pop glass" role="group" aria-label="Kinds of link">
          {LINK_RELS.map((r) => {
            const bit = 1 << REL_CODE[r.rel];
            return (
              <label key={r.rel} className="gv-check tight" title={r.hint}>
                <input type="checkbox" checked={(relMask & bit) !== 0} onChange={(e) => onChange(e.target.checked ? relMask | bit : relMask & ~bit, inferred)} />
                {r.label}
              </label>
            );
          })}
          <div className="gv-menu-sep" />
          <label className="gv-check tight" title="Links AI work or a bot inferred, not confirmed (dotted)">
            <input type="checkbox" checked={inferred} onChange={(e) => onChange(relMask, e.target.checked)} />
            Inferred by AI or a bot
          </label>
          <div className="gv-menu-row">
            <button type="button" className="link-btn small" onClick={() => onChange(relMask | LINK_BITS, true)}>
              All
            </button>
            <button type="button" className="link-btn small" onClick={() => onChange(relMask & ~LINK_BITS, inferred)}>
              None
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export interface SavedView {
  id: string;
  name: string;
  project: string | null;
  fixtures: 'include' | 'exclude';
  rels: number;
  inferred: boolean;
  hops: number;
  selected: string | null;
  /** The node limit the graph was loaded with (null: the default). */
  limit?: number | null;
  camera: { yaw: number; pitch: number; zoom: number; tx: number; ty: number; tz: number; ox?: number; oy?: number } | null;
}

/** Saved views: what was shown and from where, one click to return to it. */
export function ViewsMenu({
  views,
  busy,
  canSave,
  onApply,
  onSave,
  onDelete,
}: {
  views: SavedView[];
  busy: boolean;
  /** False while the graph asked for is still loading (a view saved then would mix two graphs). */
  canSave: boolean;
  onApply: (v: SavedView) => void;
  /** Resolves to null when saved, or why it wasn't (said in the menu: a toast alone was missed, QC001 B6). */
  onSave: (name: string) => Promise<string | null>;
  onDelete: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent) {
        if (e.key !== 'Escape') return;
        e.stopPropagation(); // the menu's, not the graph's
        // A name being typed is cleared first; then the menu closes.
        if (e.target instanceof HTMLInputElement && e.target.value) return setName('');
        setOpen(false);
        trigger.current?.focus();
      } else if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  return (
    <div className="gv-menu" ref={box}>
      <button ref={trigger} type="button" className={open ? 'gv-tool on' : 'gv-tool'} aria-haspopup="true" aria-expanded={open} onClick={() => setOpen(!open)} title="Saved views">
        <Icon name="eye" size={15} />
        Views
      </button>
      {open ? (
        <div className="gv-menu-pop wide glass" role="group" aria-label="Saved views">
          {views.length ? (
            <ul className="gv-views">
              {views.map((v) => (
                <li key={v.id}>
                  <button
                    type="button"
                    className="gv-view"
                    onClick={() => {
                      onApply(v);
                      setOpen(false);
                      trigger.current?.focus();
                    }}
                  >
                    <span className="grow ellipsis">{v.name}</span>
                    <span className="muted small">{v.project === null ? 'all' : v.project === '(none)' ? 'no project' : v.project}</span>
                  </button>
                  <button type="button" className="icon-btn" onClick={() => onDelete(v.id)} aria-label={`Delete view ${v.name}`} title="Delete this view">
                    <Icon name="x" size={13} />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">No saved views yet. A view keeps the project, the kinds of connection, a neighbourhood and the camera.</p>
          )}
          <form
            className="gv-view-save"
            onSubmit={(e) => {
              e.preventDefault();
              // Enter submits even while Save is disabled: the name stays until the view is really saved.
              if (!name.trim() || busy || !canSave || views.length >= 24) return;
              const typed = name.trim();
              setError(null);
              void onSave(typed).then((why) => {
                if (why) setError(why);
                else setName((n) => (n.trim() === typed ? '' : n));
              });
            }}
          >
            <input
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setError(null);
              }}
              maxLength={60}
              placeholder="Name this view"
              aria-label="View name"
            />
            <Button size="sm" type="submit" busy={busy} disabled={!name.trim() || views.length >= 24 || !canSave} title={canSave ? undefined : 'The graph is still loading'}>
              Save
            </Button>
          </form>
          {!canSave ? <p className="muted small">The graph is still loading; save once it has.</p> : null}
          {error ? (
            <p className="small" role="alert">
              Not saved: {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
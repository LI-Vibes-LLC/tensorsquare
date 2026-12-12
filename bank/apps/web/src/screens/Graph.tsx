import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, qs } from '../api';
import { Icon } from '../components/Icon';
import { Badge, Button, Dialog, Empty, ErrorBox, Kbd, Skeleton, useToast } from '../components/ui';
import { shortDate } from '../format';
import { GraphEngine, type EngineEvents } from '../graph/engine';
import { buildModel, displayTitle, type GraphModel } from '../graph/model';
import { css, projectColor } from '../graph/palette';
import { GraphUnsupportedError } from '../graph/renderer';
import { ALL_RELS, type ApiCluster, type GraphData } from '../graph/types';
import { Chip, LegendPanel, LinksMenu, NodeCard, TimeBar, Tooltip, TopicDialog, ViewsMenu, type SavedView } from '../graph/ui';
import { isTyping, useApi, useDebounced, useHotkey } from '../hooks';
import { Link, navigate, useLocation, withQuery } from '../router';
import type { SearchResult } from '../types';
import { RecordPanel } from './RecordPanel';
import '../graph/graph.css';

const STOP = new Set('a an and are as at be by for from in into is it of on or the this to with without fixture vs via'.split(' '));

/** A starting title for a lasso topic: the dominant project plus the most repeated title word. */
function suggestTitle(model: GraphModel, idx: number[]): string {
  const proj = new Map<string, number>();
  const words = new Map<string, number>();
  for (const i of idx) {
    const n = model.nodes[i]!;
    if (n.project) proj.set(n.project, (proj.get(n.project) ?? 0) + 1);
    for (const w of new Set(displayTitle(n).toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}-]{2,}/gu) ?? [])) if (!STOP.has(w)) words.set(w, (words.get(w) ?? 0) + 1);
  }
  const top = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1])[0];
  const p = top(proj);
  // Words that only repeat the project name say nothing new.
  if (p) for (const k of [...words.keys()]) if (p[0].toLowerCase().includes(k)) words.delete(k);
  const w = top(words);
  const word = w && w[1] >= 2 ? w[0].replace(/^\w/, (c) => c.toUpperCase()) : null;
  if (p && p[1] >= idx.length / 2) return word ? `${p[0]}: ${word}` : p[0];
  return word ?? 'New topic';
}

function FitIcon() {
  return (
    <svg className="icon" width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4M9 12h6M12 9v6" />
    </svg>
  );
}

function OrbitIcon() {
  return (
    <svg className="icon" width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M12 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM20.5 9.5C21.5 10.3 22 11.1 22 12c0 2.8-4.5 5-10 5S2 14.8 2 12s4.5-5 10-5c1.6 0 3.2.2 4.5.6M14.5 5l2.4 2.6-2.8 1.9" />
    </svg>
  );
}

/**
 * Writes of the graph's positions, for the whole page (not one visit to the Graph screen: a save queued as you leave
 * still runs after you come back): one after another in a single chain. A reset waits for every write already sent,
 * drops those still queued, saves nothing while it runs, and only then deletes, so no older write can bring the forgotten
 * positions and pins back.
 */
const layoutWrites = {
  chain: Promise.resolve() as Promise<unknown>,
  generation: 0,
  resetting: false,
  /** The Graph screen shown when a reset completes (it may be a later visit, loaded with the forgotten positions). */
  listeners: new Set<() => void>(),
  save(positions: unknown[], onError: (e: unknown) => void): void {
    if (this.resetting) return;
    const gen = this.generation;
    this.chain = this.chain.then(() => (gen === this.generation ? api.put('/graph/positions', { positions }) : undefined)).catch(onError);
  },
  async reset(del: () => Promise<unknown>): Promise<void> {
    this.resetting = true;
    this.generation++;
    try {
      await this.chain;
      await del();
    } finally {
      this.resetting = false;
      // A graph asked for before now (or while it ran) may hold the forgotten positions: setModel ignores them.
      this.generation++;
    }
    // Whatever graph is on screen now (this visit or a later one) drops the old positions and pins it may have loaded
    // and arranges from scratch, before it saves anything.
    for (const l of this.listeners) l();
  },
};

/** Full-text hits Find reads per page, and at most this many pages (a graph cut by its node limit). */
const FIND_PAGE = 200;
const FIND_PAGES = 5;

/** The graph API path for a project ('' all, '(none)'), the fixture filter and a node limit (undefined: the default). */
function graphPath(project: string, hideFixtures: boolean, limit: number | undefined): string {
  return `/graph${qs({ project: project || undefined, fixtures: hideFixtures ? 'exclude' : undefined, limit })}`;
}

export function Graph({ theme }: { theme: 'dark' | 'light' }) {
  const loc = useLocation();
  const toast = useToast();
  const project = loc.query.get('project') ?? '';
  const hideFixtures = loc.query.get('fixtures') === 'exclude';
  const [limit, setLimit] = useState<number | undefined>();
  // Stamped with the reset generation its request began in (layoutWrites): one begun before a reset ended is never
  // arranged from its saved positions, whenever it arrives.
  const res = useApi<GraphData>(graphPath(project, hideFixtures, limit), { stamp: () => layoutWrites.generation });
  const model = useMemo(() => (res.data ? buildModel(res.data) : null), [res.data]);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const findRef = useRef<HTMLInputElement>(null);
  const engineRef = useRef<GraphEngine | null>(null);
  const [unsupported, setUnsupported] = useState<string>();
  const [ctxLost, setCtxLost] = useState(false);
  const [layoutRunning, setLayoutRunning] = useState(false);
  const [hover, setHover] = useState<{ i: number; x: number; y: number } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(() => loc.query.get('r'));
  const [lassoMode, setLassoMode] = useState(false);
  const [lassoIds, setLassoIds] = useState<string[]>([]);
  const [relMask, setRelMask] = useState(() => {
    const v = Number(localStorage.getItem('tb.graph.rels'));
    return Number.isInteger(v) && v >= 0 && v <= ALL_RELS && localStorage.getItem('tb.graph.rels') !== null ? v : ALL_RELS;
  });
  const [inferred, setInferred] = useState(() => localStorage.getItem('tb.graph.inferred') !== '0');
  // ?r=<record>&hops=1 (or 2) opens on that record's neighbourhood, for links and screenshots.
  const [hops, setHops] = useState(() => {
    const h = Number(loc.query.get('hops'));
    return loc.query.get('r') && (h === 1 || h === 2) ? h : 0;
  });
  const views = useApi<{ views: SavedView[] }>('/ui/graph-views');
  const [viewBusy, setViewBusy] = useState(false);
  /** The saved view picked last, until its camera is applied (each pick replaces the one before). */
  const pendingView = useRef<SavedView | null>(null);
  /** Whether a view is being applied, as state: saving waits for it, and re-renders when it ends. */
  const [viewPending, setViewPending] = useState(false);
  const [viewTick, setViewTick] = useState(0);
  const [time, setTime] = useState<[number, number]>([0, 1]);
  const [playing, setPlaying] = useState(false);
  const [legendOpen, setLegendOpen] = useState(() => localStorage.getItem('tb.graph.legend') === '1');
  const [shimmer, setShimmer] = useState(() => localStorage.getItem('tb.graph.shimmer') !== '0');
  const [spin, setSpin] = useState(() => localStorage.getItem('tb.graph.spin') !== '0');
  const [find, setFind] = useState(() => loc.query.get('find') ?? '');
  const [cursor, setCursor] = useState(-1);
  const [details, setDetails] = useState<string | null>(null);
  const [topicOpen, setTopicOpen] = useState(false);
  const [topicBusy, setTopicBusy] = useState(false);
  const [topicError, setTopicError] = useState<string>();
  const [resetOpen, setResetOpen] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [, setPinTick] = useState(0);
  const pendingFocus = useRef<'find' | string | null>(loc.query.get('r') ?? (loc.query.get('find') ? 'find' : null));

  const selected = model && selectedId ? (model.index.get(selectedId) ?? -1) : -1;
  const lassoSel = useMemo(() => (model ? lassoIds.map((id) => model.index.get(id)).filter((i): i is number => i !== undefined) : []), [model, lassoIds]);

  // The selection card (or record panel) covers the right edge; framing and labels avoid it.
  const insetFor = (panel: boolean, card: boolean) => {
    const w = stageRef.current?.clientWidth ?? 0;
    return panel ? Math.min(580, w) : card && w > 900 ? 376 : 0;
  };
  const flyTo = (i: number) => {
    const eng = engineRef.current;
    if (!eng) return;
    eng.setInsets(insetFor(!!details, true));
    eng.focusNode(i);
  };
  useEffect(() => engineRef.current?.setInsets(insetFor(!!details, selected >= 0)), [selected, details]);

  // Colours for DOM chrome (card, tooltip, legend), matching the canvas.
  const slotCss = useMemo(() => {
    const m = new Map<number, string>();
    if (model) for (const s of new Set(model.slot)) m.set(s, css(projectColor(theme, s < 0 ? undefined : s)));
    return m;
  }, [model, theme]);
  const colorOf = useCallback((i: number) => (model ? (slotCss.get(model.slot[i]!) ?? '#888') : '#888'), [model, slotCss]);

  // Find: titles, projects and types locally, plus full-text hits from the search API, searched with the graph's own
  // filters (project, fixtures) so another project's hits can't crowd out this one's.
  const findQ = useDebounced(find.trim(), 160);
  const serverPath = findQ.length >= 3 ? `/records${qs({ q: findQ, limit: FIND_PAGE, project: project || undefined, fixtures: hideFixtures ? 'exclude' : undefined })}` : null;
  /** The full-text hits for one search (path), complete once done; a failed search has none. */
  const [serverHits, setServerHits] = useState<{ path: string; ids: string[]; done: boolean } | null>(null);
  const truncated = !!res.data?.truncated;
  useEffect(() => {
    if (!serverPath || !model) {
      setServerHits(null);
      return;
    }
    let stop = false;
    setServerHits({ path: serverPath, ids: [], done: false });
    void (async () => {
      const ids: string[] = [];
      try {
        // A graph cut by its node limit may hold none of the first hits: later pages are read until some are in it.
        for (let page = 0; page < FIND_PAGES && !stop; page++) {
          const out = await api.get<SearchResult>(`${serverPath}&offset=${page * FIND_PAGE}`);
          ids.push(...out.items.map((h) => h.id));
          if (out.items.length < FIND_PAGE || !truncated || ids.some((id) => model.index.has(id))) break;
        }
      } catch {
        // Failed: what came back before (if anything) stands; find shows local matches.
      }
      if (!stop) setServerHits({ path: serverPath, ids, done: true });
    })();
    return () => {
      stop = true;
    };
  }, [serverPath, model, truncated]);
  // Only this search's hits, never the last one's.
  const hits = serverHits && serverHits.path === serverPath ? serverHits : null;
  // Find has every answer it will get: the typed text settled, and its full-text search (if any) back.
  const findDone = findQ === find.trim() && (serverPath === null || !!hits?.done);
  const matches = useMemo(() => {
    // While the typed text settles the last query's matches are not shown as this one's.
    if (!model || !findQ || find.trim() !== findQ) return [];
    const toks = findQ.toLowerCase().split(/\s+/).filter(Boolean);
    const out: number[] = [];
    const seen = new Set<number>();
    for (const i of model.byImportance) {
      const n = model.nodes[i]!;
      const hay = `${n.title} ${n.project ?? ''} ${n.type}`.toLowerCase();
      if (toks.every((t) => hay.includes(t))) {
        out.push(i);
        seen.add(i);
      }
    }
    for (const id of hits?.ids ?? []) {
      const i = model.index.get(id);
      if (i !== undefined && !seen.has(i)) {
        out.push(i);
        seen.add(i);
      }
    }
    return out;
  }, [model, find, findQ, hits]);  useEffect(() => setCursor(-1), [findQ]);

  // Persistence: save after the layout settles and after drags, debounced.
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveNow = useCallback(() => {
    saveTimer.current = null;
    const positions = engineRef.current?.positions() ?? [];
    if (positions.length) layoutWrites.save(positions, (e) => toast('err', `Couldn't save the layout: ${e instanceof Error ? e.message : String(e)}`));
  }, [toast]);
  // A reset finishing (begun in this visit or an earlier one) resets the engine on screen and fetches the graph again: a
  // response already on its way (it may hold the forgotten positions) is dropped for the new one (useApi keeps the last).
  const reloadGraph = useRef(res.reload);
  reloadGraph.current = res.reload;
  useEffect(() => {
    const l = () => {
      engineRef.current?.resetLayout();
      reloadGraph.current();
    };
    layoutWrites.listeners.add(l);
    return () => void layoutWrites.listeners.delete(l);
  }, []);
  const scheduleSave = useCallback(
    (ms: number) => {
      if (layoutWrites.resetting) return;
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(saveNow, ms);
    },
    [saveNow],
  );

  /** The layout has settled at least once (a link's target is framed where it rests). */
  const settledOnce = useRef(false);
  /** The owner choosing a record (or none), however: a link's target still waiting no longer applies. */
  const chooseRecord = (id: string | null) => {
    pendingFocus.current = null;
    setSelectedId(id);
  };
  const focusPending = () => {
    const p = pendingFocus.current;
    const eng = engineRef.current;
    if (!p || !model || !eng) return;
    pendingFocus.current = null;
    // A ?find= link waits for its search (a match may be in a record's text only); none once it is back: given up.
    if (p === 'find' && !matches.length && !findDone) {
      pendingFocus.current = p;
      return;
    }
    const i = p === 'find' ? matches[0] : model.index.get(p);
    if (i === undefined || i < 0) return;
    setSelectedId(model.nodes[i]!.id);
    flyTo(i);
  };

  const handlers = useRef<EngineEvents>(null!);
  handlers.current = {
    hover: (i, x, y) => setHover(i >= 0 ? { i, x, y } : null),
    select: (i) => {
      if (!model) return;
      chooseRecord(i >= 0 ? model.nodes[i]!.id : null);
      if (i < 0 && !lassoMode) setLassoIds([]);
    },
    lasso: (idx) => {
      if (model) setLassoIds(idx.map((i) => model.nodes[i]!.id));
    },
    layout: (running) => {
      setLayoutRunning(running);
      if (!running) {
        settledOnce.current = true;
        focusPending();
      }
    },

    settled: () => scheduleSave(1200),
    pinned: () => {
      setPinTick((t) => t + 1);
      scheduleSave(900);
    },
    context: setCtxLost,
  };

  // A ?find= link whose search came back after the layout settled: focused now.
  useEffect(() => {
    if (pendingFocus.current === 'find' && settledOnce.current && !layoutRunning) focusPending();
  }, [matches, findDone, layoutRunning]);

  useEffect(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    const overlay = overlayRef.current;
    if (!stage || !canvas || !overlay) return;
    let eng: GraphEngine;
    try {
      eng = new GraphEngine(stage, canvas, overlay, theme, {
        hover: (i, x, y) => handlers.current.hover(i, x, y),
        select: (i) => handlers.current.select(i),
        lasso: (idx) => handlers.current.lasso(idx),
        layout: (r) => handlers.current.layout(r),
        settled: () => handlers.current.settled(),
        pinned: (i, f) => handlers.current.pinned(i, f),
        context: (lost) => handlers.current.context(lost),
      });
    } catch (e) {
      setUnsupported(e instanceof GraphUnsupportedError ? e.message : `The graph could not start: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    engineRef.current = eng;
    // ?cam=yaw,pitch (degrees) opens at a chosen angle, for links and screenshots.
    const cam = loc.query.get('cam')?.split(',').map(Number);
    if (cam && cam.length === 2 && cam.every(Number.isFinite)) eng.setOrientation(cam[0]!, cam[1]!);
    return () => {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveNow();
      }
      eng.destroy();
      engineRef.current = null;
    };
  }, []);

  // A new filter shows a different subset: frame it once it arrives.
  const refit = useRef(false);
  useEffect(() => {
    if (!model) return;
    // Save pending moves and pins from the outgoing view before it is replaced.
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveNow();
    }
    // Arriving while a reset is under way, or asked for before one ended: its saved positions are the ones forgotten.
    engineRef.current?.setModel(model, { ignoreSaved: layoutWrites.resetting || res.dataStamp !== layoutWrites.generation });
    if (refit.current) {
      refit.current = false;
      engineRef.current?.fit();
    }
  }, [model]);
  useEffect(() => engineRef.current?.setTheme(theme), [theme]);
  useEffect(() => {
    engineRef.current?.setView({ relMask, inferred, hops, timeLo: time[0], timeHi: time[1], birth: playing, lassoMode, matches, lassoSel, selected, shimmer, spin });
  }, [model, relMask, inferred, hops, time, playing, lassoMode, matches, lassoSel, selected, shimmer, spin]);
  // A neighbourhood is of a selected record: with none, it ends.
  useEffect(() => {
    if (!selectedId) setHops(0);
  }, [selectedId]);
  useEffect(() => localStorage.setItem('tb.graph.rels', String(relMask)), [relMask]);
  useEffect(() => localStorage.setItem('tb.graph.inferred', inferred ? '1' : '0'), [inferred]);
  // Looking at a neighbourhood frames it; leaving it frames everything again.
  const hoodOf = (id: string | null, h: number, rels: number, inf: boolean) => (id && h > 0 ? `${id}:${h}:${rels}:${inf}` : '');
  const hoodKey = selected >= 0 ? hoodOf(selectedId, hops, relMask, inferred) : '';
  const prevHood = useRef('');
  useEffect(() => {
    const eng = engineRef.current;
    if (!eng || hoodKey === prevHood.current) return;
    const was = prevHood.current;
    prevHood.current = hoodKey;
    const hood = eng.hood();
    if (hood) eng.fitNodes(hood);
    else if (was) eng.fit();
  }, [hoodKey]);
  // A saved view's camera, applied once its data is loaded and its selection, insets and neighbourhood are in place:
  // declared after the effects that frame (model, neighbourhood), so in the same commit it is the last word.
  useEffect(() => {
    const v = pendingView.current;
    const eng = engineRef.current;
    if (!v || !eng || !model) return;
    // Its own data (the request the loaded graph came from, not the URL, which moves first): until then, wait.
    if (res.dataPath !== graphPath(v.project ?? '', v.fixtures === 'exclude', v.limit ?? undefined)) return;
    pendingView.current = null;
    setViewPending(false);
    // A view saved without a camera opens fitted to what it shows (QC406-4).
    if (v.camera) eng.setSavedCamera(v.camera);
    else {
      const hood = eng.hood();
      if (hood) eng.fitNodes(hood);
      else eng.fit();
    }
  }, [model, res.dataPath, viewTick, selected]);
  useEffect(() => localStorage.setItem('tb.graph.legend', legendOpen ? '1' : '0'), [legendOpen]);
  useEffect(() => localStorage.setItem('tb.graph.shimmer', shimmer ? '1' : '0'), [shimmer]);
  useEffect(() => localStorage.setItem('tb.graph.spin', spin ? '1' : '0'), [spin]);

  // Time playback: the window's end sweeps forward so the graph grows.
  const timeRef = useRef(time);
  timeRef.current = time;
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    const step = (t: number) => {
      const [lo, hi] = timeRef.current;
      const nh = Math.min(1, hi + (t - last) / 9000);
      last = t;
      setTime([lo, nh]);
      if (nh >= 1) setPlaying(false);
      else raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing]);
  const togglePlay = () => {
    if (playing) return setPlaying(false);
    if (time[1] >= 0.999) setTime([time[0], Math.min(1, time[0] + 0.02)]);
    setPlaying(true);
  };
  const inWindow = useMemo(() => {
    if (!model) return 0;
    let c = 0;
    for (let i = 0; i < model.n; i++) if (model.createdT[i]! >= time[0] && model.createdT[i]! <= time[1]) c++;
    return c;
  }, [model, time]);

  /** Clearing Find ends it, including a link's target still waiting for its search. */
  const clearFind = () => {
    pendingFocus.current = null;
    setFind('');
    setCursor(-1);
  };
  const goMatch = (dir: number) => {
    // Not until the matches are the typed text's (during the debounce they are the last query's).
    if (!model || !matches.length || find.trim() !== findQ) return;
    const k = (((cursor < 0 && dir < 0 ? 0 : cursor) + dir) % matches.length + matches.length) % matches.length;
    setCursor(k);
    const i = matches[k]!;
    chooseRecord(model.nodes[i]!.id);
    flyTo(i);
  };

  const dialogOpen = () => !!document.querySelector('dialog[open]');
  const plain = (e: KeyboardEvent) => !isTyping(e) && !e.ctrlKey && !e.metaKey && !e.altKey && !dialogOpen();
  useHotkey(
    (e) => e.key === '/' && plain(e),
    (e) => {
      e.preventDefault();
      findRef.current?.focus();
    },
  );
  useHotkey(
    (e) => (e.key === 'f' || e.key === 'F') && plain(e),
    () => engineRef.current?.fit(),
  );
  useHotkey(
    (e) => (e.key === 'l' || e.key === 'L') && plain(e),
    () => setLassoMode((m) => !m),
  );
  useHotkey(
    (e) => (e.key === 'n' || e.key === 'N') && plain(e) && selected >= 0,
    () => setHops((h) => (h + 1) % 3),
  );
  useHotkey(
    (e) => (e.key === 'r' || e.key === 'R') && plain(e),
    () => engineRef.current?.resetView(),
  );
  useHotkey(
    (e) => e.key === 'Escape' && !dialogOpen() && (!isTyping(e) || e.target === findRef.current),
    () => {
      if (document.activeElement === findRef.current) {
        if (find) clearFind();
        else findRef.current?.blur();
      } else if (details) setDetails(null);
      else if (lassoIds.length) setLassoIds([]);
      else if (lassoMode) setLassoMode(false);
      else if (hops > 0 && selectedId) setHops(0);
      else if (selectedId) chooseRecord(null);
      else if (find) clearFind();
    },
  );

  /** Navigating elsewhere abandons a view still on its way: one picked and loading, and one a ?view= link names. */
  const abandonView = () => {
    pendingView.current = null;
    setViewPending(false);
    viewParam.current = null;
  };
  const setProject = (p: string | null) => {
    abandonView();
    refit.current = true;
    chooseRecord(null);
    setLassoIds([]);
    setTime([0, 1]);
    navigate(withQuery(loc, { project: p === null ? '(none)' : p || null, view: null }), { replace: true });
  };

  // The picker lists every project with active records (GET /projects), not only those among the nodes loaded: one
  // whose records fall outside the node limit can still be picked. Fixtures left out when they are hidden here.
  const projectsQ = useApi<{ projects: { project: string | null; records: number; fixtures: number }[] }>('/projects');
  const allProjects = useMemo(
    () =>
      (projectsQ.data?.projects ?? [])
        .map((p) => ({ name: p.project, count: p.records - (hideFixtures ? p.fixtures : 0) }))
        .filter((p) => p.count > 0)
        .sort((a, b) => b.count - a.count),
    [projectsQ.data, hideFixtures],
  );
  const pickerProjects = allProjects.length ? allProjects : (model?.groups.map((g) => ({ name: g.name, count: g.count })) ?? []);
  const legendProjects = useMemo(
    () => (model ? [...model.groups].sort((a, b) => b.count - a.count).map((g) => ({ name: g.name, count: g.count, color: slotCss.get(g.name === null ? -1 : (model.slots.get(g.name) ?? -1)) ?? '#888' })) : []),
    [model, slotCss],
  );

  // Saved views: the project, kinds of connection, a neighbourhood and the camera, kept on the server.
  // One view at a time (added or deleted on the server), so two browsers saving at once both keep theirs.
  const changeViews = async (call: () => Promise<{ views: SavedView[] }>, done: string): Promise<string | null> => {
    setViewBusy(true);
    try {
      const out = await call();
      views.setData(out);
      toast('ok', done);
      return null;
    } catch (e) {
      const why = e instanceof ApiError ? e.message : String(e);
      toast('err', why);
      return why;
    } finally {
      setViewBusy(false);
    }
  };
  // A view is saved from the graph shown, once it is the one asked for (not while another loads, or a view is applied).
  const graphReady = !!model && res.dataPath === graphPath(project, hideFixtures, limit) && !viewPending;
  const saveView = async (name: string): Promise<string | null> => {
    if (!graphReady) return 'the graph is still loading; save the view once it has.';
    const eng = engineRef.current;
    // A camera the server would refuse (a zoom past its bounds, a value that isn't a number: JSON sends NaN as null)
    // is left out, so the view is still kept and opens fitted (QC001 B6).
    const cam = eng ? eng.savedCamera() : null;
    const camOk = !!cam && Object.values(cam).every((x) => x === undefined || Number.isFinite(x)) && cam.zoom > 0 && cam.zoom <= 1000;
    const v: SavedView = {
      id: `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      project: project || null,
      fixtures: hideFixtures ? 'exclude' : 'include',
      rels: relMask,
      inferred,
      hops: selectedId ? hops : 0,
      selected: selectedId,
      limit: limit ?? null,
      camera: camOk ? cam : null,
    };
    return changeViews(() => api.post<{ views: SavedView[] }>('/ui/graph-views', { view: v }), 'View saved');
  };
  const applyView = (v: SavedView) => {
    pendingView.current = v;
    setViewPending(true);
    setViewTick((n) => n + 1);
    setRelMask(v.rels);
    setInferred(v.inferred);
    setHops(v.selected ? v.hops : 0);
    chooseRecord(v.selected);
    setLassoIds([]);
    setTime([0, 1]);
    setDetails(null);
    setLimit(v.limit ?? undefined);
    if ((v.project ?? '') === project && (v.fixtures === 'exclude') === hideFixtures) return;
    refit.current = !v.camera;
    navigate(withQuery(loc, { project: v.project, fixtures: v.fixtures === 'exclude' ? 'exclude' : null }), { replace: true });
  };

  // ?view=<id> opens a saved view (for links and screenshots), once the views and a graph have loaded.
  const viewParam = useRef(loc.query.get('view'));
  useEffect(() => {
    const id = viewParam.current;
    const v = id ? views.data?.views.find((x) => x.id === id) : undefined;
    if (!id || !model || !views.data) return;
    viewParam.current = null;
    if (v) applyView(v);
  }, [views.data, model]);

  const createTopic = async (title: string, synthesize: boolean) => {
    setTopicBusy(true);
    setTopicError(undefined);
    try {
      const out = await api.post<{ id: string; title: string; members: string[]; work_id: string | null }>('/graph/clusters', { title, record_ids: lassoIds, synthesize });
      const cl: ApiCluster = { id: out.id, title: out.title, kind: 'topic', stale: 0, synthesis_record_id: null, created_at: new Date().toISOString(), members: out.members };
      // Into the graph it was made in only: one loaded since (another project) is left as it is.
      const made = res.data;
      res.setData((d) => (d && d === made ? { ...d, clusters: [cl, ...d.clusters] } : d));
      setTopicOpen(false);
      setLassoIds([]);
      setLassoMode(false);
      toast('ok', out.work_id ? 'Topic created. ChatGPT will summarize it.' : 'Topic created');
    } catch (e) {
      setTopicError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setTopicBusy(false);
    }
  };

  const resetLayout = async () => {
    setResetBusy(true);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    try {
      await layoutWrites.reset(() => api.del('/graph/positions'));
      setResetOpen(false);
      toast('ok', 'Layout reset. Arranging from scratch.');
    } catch (e) {
      toast('err', e instanceof Error ? e.message : String(e));
    } finally {
      setResetBusy(false);
    }
  };

  const summary = useMemo(() => {
    if (!model) return 'Knowledge graph, loading';
    const top = [...model.groups]
      .sort((a, b) => b.count - a.count)
      .slice(0, 3)
      .map((g) => `${g.name ?? 'no project'} (${g.count})`)
      .join(', ');
    return `Knowledge graph of ${model.n} records in ${model.groups.length} projects, with ${model.m} connections and ${model.clusters.length} topics. Largest: ${top}. Use Find to search. Drag to rotate, shift-drag or right-drag to pan, scroll to zoom. With the graph focused, arrow keys rotate and tilt it, shift with arrows pans, plus or minus zooms, and R or 0 resets the view.`;
  }, [model]);
  const live = useMemo(() => {
    const i = hover?.i ?? selected;
    if (!model || i < 0 || i >= model.n) return '';
    const n = model.nodes[i]!;
    return `${hover ? '' : 'Selected: '}${displayTitle(n)}. ${n.project ?? 'No project'}, ${n.type}, created ${shortDate(n.created)}, ${model.degree[i]} connections.`;
  }, [model, hover, selected]);

  const stage = stageRef.current;
  const data = res.data;

  if (unsupported) {
    return (
      <div className="gv gv-unsupported">
        <Empty
          icon="graph"
          title="This browser can't draw the graph"
          action={
            <Link to="/library" className="btn btn-secondary btn-md">
              Open the Library
            </Link>
          }
        >
          {unsupported} Turn on hardware acceleration in the browser settings, or use a current Edge, Chrome, Firefox or Safari. The Library lists the same records.
        </Empty>
      </div>
    );
  }

  return (
    <div className={`gv${lassoMode ? ' lasso' : ''}`}>
      <div className="gv-stage" ref={stageRef}>
        <canvas className="gv-canvas" ref={canvasRef} role="img" aria-label={summary} tabIndex={0} />
        <canvas className="gv-overlay" ref={overlayRef} aria-hidden="true" />
      </div>

      <div className="gv-top">
        <div className="gv-find glass">
          <Icon name="search" />
          <input
            ref={findRef}
            type="search"
            value={find}
            placeholder="Find in graph"
            aria-label="Find records in the graph"
            onChange={(e) => {
              pendingFocus.current = null;
              setFind(e.target.value);
              setSelectedId(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                goMatch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          {find ? (
            <>
              <span className="gv-find-count" aria-live="polite">
                {matches.length ? (cursor >= 0 ? `${cursor + 1} / ${matches.length}` : `${matches.length} found`) : 'No matches'}
              </span>
              <button type="button" className="icon-btn" onClick={() => goMatch(1)} disabled={!matches.length} aria-label="Next match (Enter)" title="Next match (Enter)">
                <Icon name="chevron" size={14} />
              </button>
              <button type="button" className="icon-btn" onClick={clearFind} aria-label="Clear find">
                <Icon name="x" size={14} />
              </button>
            </>
          ) : (
            <Kbd>/</Kbd>
          )}
        </div>

        <div className="gv-tools glass" role="toolbar" aria-label="Graph controls">
          <label className="gv-select">
            <span className="gv-sr">Project</span>
            <Icon name="projects" size={14} />
            <select value={project} onChange={(e) => setProject(e.target.value === '' ? '' : e.target.value === '(none)' ? null : e.target.value)}>
              <option value="">All projects</option>
              {pickerProjects.map((p) => (
                <option key={p.name ?? '(none)'} value={p.name ?? '(none)'}>
                  {p.name ?? 'No project'} ({p.count})
                </option>
              ))}
              {project && !pickerProjects.some((p) => (p.name ?? '(none)') === project) ? <option value={project}>{project === '(none)' ? 'No project' : project}</option> : null}
            </select>
          </label>
          <span className="gv-sep" />
          <Chip on={(relMask & 1) !== 0} onClick={() => setRelMask(relMask ^ 1)} title="Threads between records with similar meaning">
            Similar
          </Chip>
          <LinksMenu
            relMask={relMask}
            inferred={inferred}
            onChange={(m, inf) => {
              setRelMask(m);
              setInferred(inf);
            }}
          />
          <Chip
            on={hideFixtures}
            onClick={() => {
              refit.current = true;
              abandonView();
              navigate(withQuery(loc, { fixtures: hideFixtures ? null : 'exclude', view: null }), { replace: true });
            }} title="Hide fictional test records">
            Hide fixtures
          </Chip>
          <ViewsMenu
            views={views.data?.views ?? []}
            busy={viewBusy}
            canSave={graphReady}
            onApply={applyView}
            onSave={saveView}
            onDelete={(id) => void changeViews(() => api.del<{ views: SavedView[] }>(`/ui/graph-views/${encodeURIComponent(id)}`), 'View deleted')}
          />
          <span className="gv-sep" />
          <button type="button" className={lassoMode ? 'gv-tool on' : 'gv-tool'} aria-pressed={lassoMode} onClick={() => setLassoMode(!lassoMode)} title="Lasso: draw around records to group them (L)">
            <Icon name="lasso" size={15} />
            Lasso
          </button>
          <button type="button" className="gv-tool icon" onClick={() => engineRef.current?.zoomBy(1 / 1.5)} aria-label="Zoom out" title="Zoom out (−)">
            <span aria-hidden="true">−</span>
          </button>
          <button type="button" className="gv-tool icon" onClick={() => engineRef.current?.zoomBy(1.5)} aria-label="Zoom in" title="Zoom in (+)">
            <span aria-hidden="true">+</span>
          </button>
          <button type="button" className="gv-tool icon" onClick={() => engineRef.current?.fit()} aria-label="Fit to view (F)" title="Fit to view (F)">
            <FitIcon />
          </button>
          <button type="button" className="gv-tool icon" onClick={() => engineRef.current?.resetView()} aria-label="Reset view (R)" title="Reset the angle and framing (R, or double-click empty space)">
            <OrbitIcon />
          </button>
          <span className="gv-sep" />
          <button type="button" className="gv-tool icon" onClick={() => engineRef.current?.relax()} disabled={!model} aria-label="Relax layout" title="Let the layout settle again">
            <Icon name="refresh" size={15} />
          </button>
          <button type="button" className="gv-tool" onClick={() => setResetOpen(true)} disabled={!model}>
            Reset layout
          </button>
        </div>
      </div>

      {model ? (
        <div className="gv-stats">
          <span>
            {model.n.toLocaleString()} records · {model.m.toLocaleString()} connections · {(data?.clusters_total ?? model.clusters.length).toLocaleString()} topics
            {data && data.clusters_total !== undefined && data.clusters_total > data.clusters.length ? `, the newest ${data.clusters.length} shown` : ''}
          </span>
          {model.n > 1 ? <span className="gv-hint">Drag to rotate · Shift-drag to pan · Scroll to zoom</span> : null}
          {layoutRunning ? (
            <span className="gv-status">
              <span className="spinner" aria-hidden="true" />
              Arranging
            </span>
          ) : null}
          {res.loading ? (
            <span className="gv-status">
              <span className="spinner" aria-hidden="true" />
              Loading
            </span>
          ) : null}
          {data?.truncated ? (
            <span className="gv-trunc">
              <Badge tone="warn" icon="alert">
                Showing {data.nodes.length.toLocaleString()} of {data.total.toLocaleString()}
              </Badge>
              {data.nodes.length < 10000 ? (
                <button type="button" className="link-btn small" onClick={() => {
                    refit.current = true;
                    abandonView();
                    if (loc.query.get('view')) navigate(withQuery(loc, { view: null }), { replace: true });
                    setLimit(10000);
                  }}>
                  Load up to 10,000
                </button>
              ) : (
                <span className="muted small">Pick a project to see the rest</span>
              )}
            </span>
          ) : null}
        </div>
      ) : null}

      {lassoMode || lassoSel.length ? (
        <div className="gv-lassobar glass" role="status">
          {lassoSel.length ? (
            <>
              <Icon name="lasso" size={15} />
              <strong>{lassoSel.length.toLocaleString()}</strong> {lassoSel.length === 1 ? 'record' : 'records'} selected
              {lassoSel.length > 500 ? <span className="warn small">Topics hold at most 500</span> : null}
              <Button size="sm" variant="ghost" onClick={() => engineRef.current?.fitNodes(lassoSel)}>
                Zoom to
              </Button>
              <Button
                size="sm"
                variant="primary"
                icon="sparkles"
                disabled={lassoSel.length < 2 || lassoSel.length > 500}
                onClick={() => {
                  setTopicError(undefined);
                  setTopicOpen(true);
                }}
              >
                Create topic
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setLassoIds([])}>
                Clear
              </Button>
            </>
          ) : (
            <>
              <Icon name="lasso" size={15} />
              Draw around records to select them
              <span className="muted small">
                <Kbd>L</Kbd> or <Kbd>Esc</Kbd> to stop
              </span>
            </>
          )}
        </div>
      ) : null}

      {hover && model && hover.i < model.n && stage && !lassoMode ? (
        <Tooltip model={model} i={hover.i} x={hover.x} y={hover.y} color={colorOf(hover.i)} stageW={stage.clientWidth - insetFor(!!details, selected >= 0)} stageH={stage.clientHeight} />
      ) : null}

      {model && selected >= 0 && !details ? (
        <NodeCard
          model={model}
          i={selected}
          color={colorOf(selected)}
          colorOf={colorOf}
          relMask={relMask}
          inferred={inferred}
          hops={hops}
          onHops={setHops}
          fixed={engineRef.current?.isFixed(selected) ?? false}
          onSelect={(i) => {
            chooseRecord(model.nodes[i]!.id);
            flyTo(i);
          }}
          onClose={() => chooseRecord(null)}
          onDetails={() => setDetails(model.nodes[selected]!.id)}
          onFocus={() => flyTo(selected)}
          onTogglePin={() => engineRef.current?.setFixed(selected, !engineRef.current.isFixed(selected))}
        />
      ) : null}

      {details ? (
        <div className="gv-panel">
          <RecordPanel key={details} id={details} onClose={() => setDetails(null)} onChanged={res.reload} />
        </div>
      ) : null}

      <div className="gv-bottom">
        {model && model.n > 0 ? (
          <LegendPanel projects={legendProjects} onProject={setProject} open={legendOpen} onToggle={() => setLegendOpen(!legendOpen)} shimmer={shimmer} onShimmer={setShimmer} spin={spin} onSpin={setSpin} />
        ) : null}
        {model && model.n > 1 ? (
          <TimeBar
            tMin={model.tMin}
            tMax={model.tMax}
            lo={time[0]}
            hi={time[1]}
            count={inWindow}
            total={model.n}
            playing={playing}
            onChange={(lo, hi) => {
              setPlaying(false);
              setTime([Math.max(0, lo), Math.min(1, hi)]);
            }}
            onPlay={togglePlay}
          />
        ) : null}
      </div>

      {!model && res.loading ? (
        <div className="gv-center">
          <div className="gv-loading glass" aria-busy="true">
            <div className="gv-loading-title">Mapping your memory…</div>
            <Skeleton lines={3} />
          </div>
        </div>
      ) : null}
      {res.error ? (
        <div className={model ? 'gv-error floating' : 'gv-center'}>
          <div className="gv-error-box">
            <ErrorBox error={res.error} onRetry={res.reload} />
          </div>
        </div>
      ) : null}
      {model && model.n === 0 && !res.loading ? (
        <div className="gv-center">
          <div className="gv-empty glass">
            {project || hideFixtures ? (
              <Empty
                icon="graph"
                title="Nothing to map here"
                action={
                  <Button
                    variant="primary"
                    onClick={() => navigate(withQuery(loc, { project: null, fixtures: null }), { replace: true })}
                  >
                    Show everything
                  </Button>
                }
              >
                No active records match this project and fixture filter.
              </Empty>
            ) : (
              <Empty
                icon="graph"
                title="No records to map yet"
                action={
                  <Link to="/library" className="btn btn-secondary btn-md">
                    Open the Library
                  </Link>
                }
              >
                Records appear here as stars once collectors, ChatGPT results and your notes arrive. For test data, run <code>tensorbank fixtures:seed</code> on the server.
              </Empty>
            )}
          </div>
        </div>
      ) : null}
      {ctxLost ? (
        <div className="gv-center">
          <div className="gv-loading glass">Graphics were reset by the browser. Restoring…</div>
        </div>
      ) : null}

      <div className="gv-sr" aria-live="polite">
        {live}
      </div>
      {model && lassoSel.length ? (
        <ul className="gv-sr" aria-label="Lasso selection">
          {lassoSel.slice(0, 50).map((i) => (
            <li key={i}>{displayTitle(model.nodes[i]!)}</li>
          ))}
        </ul>
      ) : null}

      <TopicDialog
        open={topicOpen}
        count={lassoSel.length}
        suggestion={model && lassoSel.length ? suggestTitle(model, lassoSel) : 'New topic'}
        busy={topicBusy}
        error={topicError}
        onClose={() => setTopicOpen(false)}
        onCreate={(t, s) => void createTopic(t, s)}
      />
      <Dialog
        open={resetOpen}
        onClose={() => setResetOpen(false)}
        title="Reset the layout?"
        footer={
          <>
            <Button variant="ghost" onClick={() => setResetOpen(false)}>
              Cancel
            </Button>
            <Button variant="danger" icon="refresh" busy={resetBusy} onClick={() => void resetLayout()}>
              Reset layout
            </Button>
          </>
        }
      >
        <p>This forgets every saved position and pin, then arranges the graph from scratch. Topics and records are not touched.</p>
      </Dialog>
    </div>
  );
}

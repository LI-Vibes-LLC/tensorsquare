// The sidebar, short by default: Daily, the owner's short list, leads it, each screen with its few words as a quiet
// second line. As shipped Daily holds Today, Ask, Library, Review and Operations; in Customize navigation the owner adds
// any screen to it ("In Daily") or takes any but Today out (a screen of Daily's own then goes under the section it fits).
// Then the other sections (Keep track, Bring in, AI and access, Admin). As shipped Keep track and Bring in are open; the
// other two start folded, each to its heading over a quiet line naming its screens ("Connections, Agents, Voice,
// Access"), so the word the owner looks for shows even while folded. Each heading is a button that opens its screens and folds them away again (Escape on it folds it too); what the
// owner opened or folded is remembered in this browser, so the sidebar keeps one shape from screen to screen. The screen
// open now stays in view as a row under its heading even when its section is folded. In an open section each screen is
// a compact row, quieter than Daily's: its icon and name, with its few words under it, smaller and in a lighter tone
// ("Doc Press" over "Docs tracking a repo"), so the owner who has forgotten what Doc Press is reads it without opening it.
// The arrangement is kept on the server (/ui/sidebar), so every browser shows the same: the order within each section,
// and what is in Daily. Screens added to Daily are kept as "pins" (the word older arrangements were saved with), so an
// arrangement saved with pins shows them in Daily. One saved before pins existed keeps its order; if the owner had sent
// screens under More then, the ones they kept in view are added to Daily. Screens added later, which it doesn't name,
// start in their own sections.
// Every screen is described the same way everywhere: its few words under its name, and its tooltip (heard as its
// description) gives what you find and do there (destinations.ts); the palette and the phone menu's tiles show the same.
// The rows that hold queues the owner acts on (Review, Operations) carry a quiet count that says what it counts ("12 to
// confirm"), turned amber when it has grown since the owner last opened that screen in this browser.
// On a phone the same list is the Menu sheet, as two columns of labelled tiles, Search first, beside the tab bar
// (App.tsx): every section open, as the sidebar ships, and it leaves out the screens the tab bar already shows (four of the owner's choosing). Its foot, like the sidebar's, holds
// Customize, with who is signed in and Sign out.
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { api } from '../api';
import { DAILY_FOLDS, SECTIONS, type Screen, type SectionId } from '../destinations';
import { PHONE_QUERY, useMedia } from '../hooks';
import type { Overview } from '../types';
import { Icon } from './Icon';
import { Button, Dialog, Tooltip, useToast } from './ui';
import { Link } from '../router';

export type NavItem = Screen;

/** The Customize dialog's name, the same for its button and its title at every screen size. */
const CUSTOMIZE = 'Customize navigation';

/** As kept on the server: every screen in the owner's order, and the screens not in Daily. */
export interface SidebarPrefs {
  order: string[];
  hidden: string[];
}

/** In a saved order, says the arrangement was saved with Daily chosen ("pins", as older arrangements call the screens
 * added to it): `hidden` lists every screen that isn't in Daily. Without it, `hidden` is the More list of an arrangement
 * saved before pins existed. */
const PINS_MARK = '/-pins';

/** Daily's own screens lead the sidebar unless the owner takes one out; Today, home, is always among them (first as
 * shipped, though the owner can move it down: QC421-3). */
const inDaily = (n: NavItem) => n.section === 'daily';
const home = (n: NavItem) => n.to === '/';

/** What the owner chose: the screens added to Daily (none as shipped), and Daily's own screens taken out of it (none as
 * shipped). */
function choicesOf(nav: NavItem[], prefs: SidebarPrefs | null): { pins: Set<string>; out: Set<string> } {
  const none = { pins: new Set<string>(), out: new Set<string>() };
  if (!prefs) return none;
  const marked = prefs.order.includes(PINS_MARK);
  // Saved before pins: an owner who unpinned nothing only reordered, and made no choice of what to keep in view.
  if (!marked && !prefs.hidden.length) return none;
  const named = new Set(prefs.order);
  const hidden = new Set(prefs.hidden);
  return {
    pins: new Set(nav.filter((n) => !inDaily(n) && named.has(n.to) && !hidden.has(n.to)).map((n) => n.to)),
    // Only an arrangement saved with pins moves a Daily screen out (an older More list never took one out of Daily).
    out: new Set(marked ? nav.filter((n) => inDaily(n) && !home(n) && hidden.has(n.to)).map((n) => n.to) : []),
  };
}

/** An arrangement to keep: the order (every screen), and as `hidden` every screen not in Daily, marked as saved with
 * Daily chosen. `kept` holds the screens in Daily (Today always is). */
function toPrefs(nav: NavItem[], order: string[], kept: string[]): SidebarPrefs {
  return { order: [...order, PINS_MARK], hidden: nav.filter((n) => !home(n) && !kept.includes(n.to)).map((n) => n.to) };
}

/** The screens in the owner's order (new ones after): Daily (its own screens kept there, then the ones the owner added),
 * and the rest (under their sections). A screen of Daily's own taken out is among the rest, under the section it
 * folds into (DAILY_FOLDS), after that section's own. */
export function arrange(nav: NavItem[], prefs: SidebarPrefs | null): { all: NavItem[]; daily: NavItem[]; rest: NavItem[]; placed: NavItem[] } {
  let all = nav;
  if (prefs) {
    const rank = new Map(prefs.order.filter((to) => to !== PINS_MARK).map((to, i) => [to, i]));
    const at = (n: NavItem) => rank.get(n.to) ?? prefs.order.length + nav.indexOf(n);
    all = [...nav].sort((a, b) => at(a) - at(b));
  }
  const { pins, out } = choicesOf(nav, prefs);
  const moved = all.filter((n) => out.has(n.to)).map((n): NavItem => ({ ...n, section: DAILY_FOLDS[n.to] ?? 'track' }));
  const daily = [...all.filter((n) => inDaily(n) && !out.has(n.to)), ...all.filter((n) => pins.has(n.to))];
  const rest = [...all.filter((n) => !inDaily(n) && !pins.has(n.to)), ...moved];
  // Every screen in the section it is listed under, in the sidebar's order: what the palette groups and labels by (QC418-8).
  const placed = [...daily.map((n): NavItem => (n.section === 'daily' ? n : { ...n, section: 'daily' })), ...rest];
  return { all, daily, rest, placed };
}

/** Items split by section, in section order, keeping their order within each. Empty sections are left out. */
export function bySection<T extends { section: SectionId }>(items: T[]): { id: SectionId; label: string; about: string; items: T[] }[] {
  return SECTIONS.map((s) => ({ ...s, items: items.filter((i) => i.section === s.id) })).filter((s) => s.items.length);
}

/**
 * The arrangement as loaded: loading (shown as shipped, not editable yet), failed (as shipped, with a note that offers
 * to try again), or what the server holds (null: as shipped).
 */
export type SidebarState = { status: 'loading' } | { status: 'failed' } | { status: 'ready'; prefs: SidebarPrefs | null };

// ---- Folded sections (this browser) ---------------------------------------------------------------------------------

/** The sections that start folded, as shipped: Keep track and Bring in (Import and Sources, where GitHub is connected)
 * are open, and the two set up once and visited now and then (AI and access, Admin) show as a heading over the names
 * of their screens until opened. */
const FOLDED_AT_FIRST: SectionId[] = ['ai', 'admin'];

/** What the owner chose, section by section (true: open); a section they never touched is as shipped. (An earlier
 * sidebar kept only the folded ones, under tb.nav.folded, when every section started open: those stay folded.) */
const FOLD_KEY = 'tb.nav.sections';
const OLD_FOLDED_KEY = 'tb.nav.folded';

function readChoices(): Partial<Record<SectionId, boolean>> {
  const known = (x: unknown): x is SectionId => SECTIONS.some((s) => s.id === x);
  try {
    const raw = localStorage.getItem(FOLD_KEY);
    if (raw) {
      const v = JSON.parse(raw) as unknown;
      return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k, b]) => known(k) && typeof b === 'boolean')) : {};
    }
    const old = JSON.parse(localStorage.getItem(OLD_FOLDED_KEY) ?? '[]') as unknown;
    return Array.isArray(old) ? Object.fromEntries(old.filter(known).map((id) => [id, false])) : {};
  } catch {
    return {};
  }
}

/** Which sections are folded: as the owner left them, remembered in this browser, else as shipped. */
function useFoldedSections(): [SectionId[], (id: SectionId, folded: boolean) => void] {
  const [choices, setChoices] = useState(readChoices);
  const set = useCallback((id: SectionId, fold: boolean) => {
    setChoices((prev) => {
      const next = { ...prev, [id]: !fold };
      try {
        localStorage.setItem(FOLD_KEY, JSON.stringify(next));
      } catch {
        /* storage unavailable: remembered until the page is reloaded */
      }
      return next;
    });
  }, []);
  const folded = SECTIONS.map((s) => s.id).filter((id) => (choices[id] === undefined ? FOLDED_AT_FIRST.includes(id) : !choices[id]));
  return [folded, set];
}

// ---- Counts on the rows that hold queues ----------------------------------------------------------------------------

/** A row's count: how many, how many of them are new since the owner last opened the screen, and what they are. */
export interface NavCount {
  n: number;
  fresh: number;
  words: string;
}

/** The counted screens, from the overview the app already fetches: records to confirm, AI work waiting. */
const COUNTED: { to: string; pick: (o: Overview) => number; words: string }[] = [
  { to: '/review', pick: (o) => o.records.needs_review, words: 'to confirm' },
  { to: '/operations', pick: (o) => o.work.pending, words: 'waiting' },
];
const SEEN_KEY = 'tb.nav.seen';

/**
 * The counts on Review and Operations, fetched when the screen changes (at most every 15 seconds) and when the window is
 * focused again. "New" is the count's rise since the owner last had that screen open, remembered in this browser: the
 * first count is taken as seen, opening the screen sees it, and a count that falls lowers the mark, so only a rise shows.
 */
export function useNavCounts(path: string): Record<string, NavCount> {
  const [raw, setRaw] = useState<Record<string, number> | null>(null);
  const last = useRef(0);
  const fetchCounts = useCallback((force: boolean) => {
    if (!force && Date.now() - last.current < 15_000) return;
    last.current = Date.now();
    api
      .get<Overview>('/overview')
      .then((o) => setRaw(Object.fromEntries(COUNTED.map((c) => [c.to, c.pick(o)]))))
      .catch(() => {
        /* no counts: the rows show none */
      });
  }, []);
  useEffect(() => fetchCounts(false), [path, fetchCounts]);
  useEffect(() => {
    const again = () => fetchCounts(false);
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [fetchCounts]);
  const [counts, setCounts] = useState<Record<string, NavCount>>({});
  useEffect(() => {
    if (!raw) return;
    let seen: Record<string, number> = {};
    try {
      const s = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}') as unknown;
      if (s && typeof s === 'object') seen = s as Record<string, number>;
    } catch {
      /* storage unavailable: nothing shows as new */
    }
    const out: Record<string, NavCount> = {};
    for (const c of COUNTED) {
      const n = raw[c.to] ?? 0;
      const here = path === c.to || path.startsWith(`${c.to}/`);
      const mark = typeof seen[c.to] === 'number' && !here ? Math.min(seen[c.to]!, n) : n;
      seen[c.to] = mark;
      out[c.to] = { n, fresh: Math.max(0, n - mark), words: c.words };
    }
    try {
      localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
    } catch {
      /* storage unavailable */
    }
    setCounts(out);
  }, [raw, path]);
  return counts;
}

/** The comma between a row's name and its count: heard, not seen. */
export const Glue = () => <span className="glue">, </span>;

/** A row's count, drawn quietly after its name with what it counts ("12 to confirm"), and heard as part of it ("Review,
 * 12 to confirm, 3 new"): the row puts the comma after its name (Glue), so the name reads without a gap. The phone's tab
 * bar has room for the number only (`short`): its words are heard there, not shown. */
export function NavCountBadge({ count, className = 'nav-count', short }: { count: NavCount | undefined; className?: string; short?: boolean }) {
  if (!count || !count.n) return null;
  return (
    <span className={count.fresh ? `${className} fresh` : className}>
      {count.n}
      <span className={short ? 'sr-only' : 'nav-count-words'}> {count.words}</span>
      {count.fresh ? <span className="sr-only">, {count.fresh} new</span> : null}
    </span>
  );
}

// ---- The sidebar, and the phone's menu ------------------------------------------------------------------------------

export function SidebarNav({
  nav,
  state,
  path,
  inBar,
  counts,
  onTabBar,
  onSaved,
  onRetry,
  onNavigate,
  onSearch,
  account,
  onSignOut,
  foot,
}: {
  nav: NavItem[];
  state: SidebarState;
  path: string;
  /** Screens the phone's tab bar shows: left out of the phone menu, and chosen in its Customize. */
  inBar: string[];
  /** The counts on the rows that hold queues (useNavCounts). */
  counts: Record<string, NavCount>;
  /** Keeps the phone's tab bar chosen in Customize (null: as shipped). */
  onTabBar: (bar: string[] | null) => void;
  onSaved: (p: SidebarPrefs | null) => void;
  onRetry: () => void;
  onNavigate?: () => void;
  /** Opens the command palette (the phone menu's first tile). */
  onSearch: () => void;
  /** Who is signed in, and signing out: the foot of the phone menu. */
  account: ReactNode;
  onSignOut: () => void;
  /** The sidebar's footer (the version), beside Customize. */
  foot: ReactNode;
}) {
  const prefs = state.status === 'ready' ? state.prefs : null;
  const phone = useMedia(PHONE_QUERY);
  // The phone menu lists what the tab bar doesn't show.
  const arranged = arrange(nav, prefs);
  const offBar = (n: NavItem) => !phone || !inBar.includes(n.to);
  const daily = arranged.daily.filter(offBar);
  const sections = bySection(arranged.rest.filter(offBar));
  // Folded only as the owner left them: the sidebar keeps its shape whichever screen is open.
  const [foldedIds, setFolded] = useFoldedSections();
  const [editing, setEditing] = useState(false);
  // Focus comes back to the control that opened the Customize dialog (the sidebar's, or the phone menu's) when it closes.
  const opener = useRef<HTMLElement | null>(null);
  // Customize while the saved arrangement is unavailable: visibly so, with what it waits for on its second line; after a
  // failure, the way on is Retry, the same as the note above the list.
  const ready = state.status === 'ready';
  const failed = state.status === 'failed';
  // What is being loaded, called what it is at this size: the sidebar, or on a phone the Menu.
  const place = phone ? 'Menu' : 'sidebar';
  const whyText = `Opens once your ${place} loads`;
  const customize = (e: MouseEvent<HTMLButtonElement>) => {
    if (!ready) return;
    opener.current = e.currentTarget;
    setEditing(true);
  };
  // The screen open now stays in view in the sidebar's scrolling list.
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>('.nav.active')?.scrollIntoView({ block: 'nearest' });
  }, [path]);
  // Only a list that runs on fades at its foot (and leaves room to scroll its last row clear of the fade); while more of
  // it is below, a quiet "More below" at its foot says so, and scrolls to it when clicked (the keyboard scrolls it anyway).
  const [overflows, setOverflows] = useState(false);
  const [below, setBelow] = useState(false);
  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const check = () => {
      setOverflows(el.scrollHeight > el.clientHeight + 1);
      setBelow(el.scrollHeight - el.scrollTop - el.clientHeight > 8);
    };
    check();
    const watch = new ResizeObserver(check);
    watch.observe(el);
    for (const child of Array.from(el.children)) watch.observe(child);
    el.addEventListener('scroll', check, { passive: true });
    return () => {
      watch.disconnect();
      el.removeEventListener('scroll', check);
    };
  }, [daily.length, sections.length, foldedIds.length, state.status]);

  // A row: its name, and its few words under it as a quiet second line, wherever it is shown (Daily, an opened section,
  // the phone menu's tiles): what a screen is for is what the owner decides by. Its tooltip gives what you find and do
  // there.
  const item = (n: NavItem) => {
    const current = n.match(path);
    return (
      <li key={n.to}>
        <Tooltip tip={n.description}>
          <Link to={n.to} className={current ? 'nav active nav-described' : 'nav nav-described'} aria-current={current ? 'page' : undefined} onClick={onNavigate}>
            <Icon name={n.icon} />
            <span className="nav-text">
              <span className="nav-label">
                {n.label}
                <span className="glue">:</span>
              </span>
              <span className="nav-sub">
                {n.hint}
                {counts[n.to]?.n ? <Glue /> : null}
              </span>
              {/* On a phone's tile the number sits beside the name, its words heard (the tile keeps its neighbour's
                  height); its few words under both say what it counts. */}
              {phone ? <NavCountBadge count={counts[n.to]} short /> : null}
            </span>
            {phone ? null : <NavCountBadge count={counts[n.to]} />}
          </Link>
        </Tooltip>
      </li>
    );
  };

  // A load that takes a moment says so (a quick one shows nothing).
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (state.status !== 'loading') return;
    setSlow(false);
    const t = setTimeout(() => setSlow(true), 400);
    return () => clearTimeout(t);
  }, [state.status]);
  // The phone menu's first tile, beside the rest of Daily (wide screens have search above the sidebar).
  const searchTile = (
    <button type="button" className="nav nav-search-row" onClick={onSearch}>
      <Icon name="search" />
      <span className="nav-text">
        <span className="nav-label">Search</span>
        <span className="nav-sub" aria-hidden="true">
          Any place or record
        </span>
      </span>
    </button>
  );
  // On a phone, Search shares Daily's row (Daily there is what the tab bar leaves out, often one screen); on its own
  // when the tab bar holds all of Daily.
  const searchInDaily = phone && daily.length > 0;
  // A tab-bar screen's section, in the phone menu, says where the rest of it is.
  const barNote = (id: SectionId) =>
    phone && (id === 'daily' ? arranged.daily : arranged.rest.filter((n) => n.section === id)).some((n) => inBar.includes(n.to)) ? (
      <span className="nav-section-note">The rest are in the tab bar</span>
    ) : null;

  // A screen under one of the other sections, on wide screens: a compact row, quieter than Daily's. Its icon and name,
  // and under the name its few words, smaller and in a lighter tone (cut short with an ellipsis only if they must be),
  // heard as one name ("Doc Press: Docs tracking a repo"); its tooltip gives what you find and do there. The screen open
  // now is marked as every row is (filled, with the accent edge).
  const line = (n: NavItem) => {
    const current = n.match(path);
    return (
      <li key={n.to}>
        <Tooltip tip={n.description}>
          <Link to={n.to} className={current ? 'nav nav-line active' : 'nav nav-line'} aria-current={current ? 'page' : undefined} onClick={onNavigate}>
            <Icon name={n.icon} />
            <span className="nav-line-text">
              <span className="nav-line-name">
                {n.label}
                <span className="glue">: </span>
              </span>
              <span className="nav-line-hint">
                {n.hint}
                {counts[n.to]?.n ? <Glue /> : null}
              </span>
            </span>
            <NavCountBadge count={counts[n.to]} />
          </Link>
        </Tooltip>
      </li>
    );
  };

  // One of the other sections on wide screens: its heading, a button that opens its screens and folds them away again.
  // Folded, the heading names the screens it holds on a quiet line under it ("Connections, Agents, Voice, Access"), so
  // the word the owner looks for is in view before it is opened; the screen open now stays as a row under it, and the
  // line then names the rest. The button is called by the section's name alone ("AI and access"), and the line is its
  // description. Escape on an open section's heading folds it.
  const fold = (s: { id: SectionId; label: string; items: NavItem[] }) => {
    const open = !foldedIds.includes(s.id);
    const head = `nav-sec-${s.id}`;
    const rows = open ? s.items : s.items.filter((n) => n.match(path));
    const away = s.items.filter((n) => !rows.includes(n));
    return (
      <div className={`nav-section nav-fold nav-section-${s.id}${open ? ' open' : ' folded'}`} key={s.id}>
        {/* The heading button covers its block, the names' line included (drawn, so a click there opens it too). */}
        <div className="nav-fold-top">
          <button
            type="button"
            id={head}
            className="nav-fold-head"
            aria-expanded={open ? 'true' : 'false'}
            aria-controls={`${head}-list`}
            aria-describedby={away.length ? `${head}-holds` : undefined}
            onClick={() => setFolded(s.id, open)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && open) {
                e.preventDefault();
                setFolded(s.id, true);
              }
            }}
          >
            {/* The name where Daily's is, and the caret at the row's end. */}
            <span className="nav-fold-name">{s.label}</span>
            <Icon name="chevron" size={13} className={open ? 'nav-caret open' : 'nav-caret'} />
          </button>
          {/* Folded, the screens it holds, on the line under the name: heard as the heading's description. */}
          {away.length ? (
            <span className="nav-fold-holds" id={`${head}-holds`} aria-hidden="true">
              {rows.length ? 'Also ' : ''}
              {away.map((n) => n.label).join(', ')}
            </span>
          ) : null}
        </div>
        {/* Folded with no row to show, the list is hidden (no empty named list for a screen reader to announce). */}
        <ul id={`${head}-list`} className="nav-lines" aria-labelledby={head} hidden={!rows.length}>
          {rows.map(line)}
        </ul>
      </div>
    );
  };

  return (
    <>
      {/* Above the screens it is about: one line under the sidebar's search, at the top of the phone menu. */}
      {state.status === 'loading' && slow ? (
        <div className="nav-status loading" role="status">
          <span className="spinner" aria-hidden="true" />
          <span>Loading your saved {place}</span>
        </div>
      ) : state.status === 'failed' ? (
        // The words first, whole, then Retry: in the sidebar a compact note (what failed, then "Showing the defaults"
        // with Retry beside it), so every screen's name still fits below it; on a phone Retry is in a column of its own.
        // The same sentences at every size, naming the surface they are about (the sidebar, or on a phone the Menu).
        <div className="nav-status failed nav-failed" role="alert">
          <Icon name="alert" size={14} />
          <span className="nav-status-text">
            <strong>Your saved {place} didn’t load.</strong> <span className="nav-status-sub">Showing the defaults.</span>
          </span>
          <button type="button" className="nav-retry" onClick={onRetry}>
            Retry
          </button>
        </div>
      ) : null}
      {searchInDaily ? null : searchTile}
      <div className={overflows ? 'nav-list overflows' : 'nav-list'} ref={list}>
        {daily.length ? (
          <div className="nav-section nav-section-daily">
            {/* Named here as the palette and Customize name it. */}
            <div className="nav-section-label">
              <span id="nav-sec-daily">Daily</span>
              {barNote('daily')}
            </div>
            <ul aria-labelledby="nav-sec-daily">
              {searchInDaily ? <li>{searchTile}</li> : null}
              {daily.map((n) => item(n))}
            </ul>
          </div>
        ) : null}
        {phone
          ? sections.map((s) => (
              <div className={`nav-section nav-section-${s.id}`} key={s.id}>
                <div className="nav-section-label">
                  <span id={`nav-sec-${s.id}`}>{s.label}</span>
                  {barNote(s.id)}
                </div>
                <ul aria-labelledby={`nav-sec-${s.id}`}>{s.items.map((n) => item(n))}</ul>
              </div>
            ))
          : sections.length ? (
              <div className="nav-folds">{sections.map(fold)}</div>
            ) : null}
      </div>
      {/* Drawn only (the keyboard scrolls the list as it moves): says there is more below, and scrolls to it. */}
      {!phone && overflows && below ? (
        <div className="nav-more-below" aria-hidden="true" onClick={() => list.current?.scrollBy({ top: list.current.clientHeight - 40, behavior: 'smooth' })}>
          <Icon name="arrow-down" size={12} />
          More below
        </div>
      ) : null}
      <div className="rail-foot">
        {/* Opens the Customize dialog, named in full at the foot of the list it changes; while the saved arrangement
            hasn't loaded, it is unavailable and says why on a second line (never scrolled out of sight, and never
            pushing the list). After a failure that line is the way on: Retry, as a control of its own under the row. */}
        <Tooltip tip={ready ? 'Choose the screens in Daily, and the order of the screens in each section.' : undefined}>
          <button
            type="button"
            className={ready ? 'nav rail-customize' : 'nav rail-customize nav-unavailable'}
            aria-haspopup={ready ? 'dialog' : undefined}
            aria-expanded={ready ? editing : undefined}
            aria-disabled={ready ? undefined : true}
            aria-describedby={ready ? undefined : 'nav-customize-why'}
            onClick={customize}
          >
            <Icon name="edit" size={15} />
            <span className="nav-text">
              <span className="nav-label">{CUSTOMIZE}</span>
            </span>
          </button>
        </Tooltip>
        {!ready && !failed ? (
          <p className="nav-why rail-why" id="nav-customize-why">
            {whyText}
          </p>
        ) : null}
        {failed ? (
          <p className="nav-why rail-why" id="nav-customize-why">
            <button type="button" className="nav-why-retry" onClick={onRetry}>
              Retry
            </button>{' '}
            to customize
          </p>
        ) : null}
        {foot}
      </div>
      {/* The phone menu's foot, where the sidebar keeps Customize: who is signed in, Customize and Sign out, always in
          view at the end of the sheet. Customize is always here: while the saved arrangement hasn't loaded, it is
          unavailable, and why is said right under it. */}
      <div className="nav-sheet-foot">
        <div className="nav-sheet-foot-row">
          {account}
          <span className="grow" />
          <button
            type="button"
            className={ready ? 'nav-sheet-btn' : 'nav-sheet-btn nav-unavailable'}
            aria-haspopup={ready ? 'dialog' : undefined}
            aria-expanded={ready ? editing : undefined}
            aria-disabled={ready ? undefined : true}
            aria-describedby={ready ? undefined : 'nav-sheet-why'}
            onClick={(e) => ready && customize(e)}
          >
            <Icon name="edit" size={14} /> {CUSTOMIZE}
          </button>
          <button type="button" className="nav-sheet-btn" onClick={onSignOut}>
            <Icon name="logout" size={14} /> Sign out
          </button>
        </div>
        {/* After a failure the note at the top of the Menu, with its Retry, says it already: here it is heard only, so
            every tile still shows above this foot. */}
        {!ready ? (
          <p className={failed ? 'nav-why nav-sheet-why sr-only' : 'nav-why nav-sheet-why'} id="nav-sheet-why">
            {failed ? 'Retry at the top of the Menu to customize.' : `${whyText}.`}
          </p>
        ) : null}
      </div>
      {ready ? (
        <Customize
          open={editing}
          nav={nav}
          prefs={prefs}
          phone={phone}
          inBar={inBar}
          onTabBar={onTabBar}
          onClose={() => {
            setEditing(false);
            opener.current?.focus();
          }}
          onSaved={onSaved}
        />
      ) : null}
    </>
  );
}


/**
 * Customize navigation: one dialog at every screen size, with one choice per screen. Every screen is listed under its
 * own section, in order (the arrows), with one switch, "In Daily": on, it is in Daily; off, it is under its section (a
 * screen of Daily's own, under the section it goes to, said under its switch). Today is always in Daily. On a phone
 * it starts with the tab bar's four places, each a choice of screen (kept on that phone), and lists the screens they
 * hold as in the tab bar.
 */
function Customize({
  open,
  nav,
  prefs,
  phone,
  inBar,
  onTabBar,
  onClose,
  onSaved,
}: {
  open: boolean;
  nav: NavItem[];
  prefs: SidebarPrefs | null;
  phone: boolean;
  inBar: string[];
  onTabBar: (bar: string[] | null) => void;
  onClose: () => void;
  onSaved: (p: SidebarPrefs | null) => void;
}) {
  const toast = useToast();
  // `pins`: the screens in Daily (Today always is, so it isn't listed).
  const start = () => {
    const { all, daily } = arrange(nav, prefs);
    return { order: all.map((n) => n.to), pins: daily.filter((n) => !home(n)).map((n) => n.to) };
  };
  const [draft, setDraft] = useState<{ order: string[]; pins: string[] }>(start);
  const [bar, setBar] = useState(inBar);
  const [busy, setBusy] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    // Opened again: from the arrangement as it is now.
    if (open) {
      setDraft(start());
      setBar(inBar);
    }
  }
  // Focus starts on the first control (the dialog puts it on the title first), with its ring however it was opened.
  const intro = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!open) return;
    const first = intro.current?.closest('.dialog-body')?.querySelector<HTMLElement>('select, button:not(:disabled)');
    if (!first) return;
    first.focus({ focusVisible: true } as FocusOptions);
    if (!first.matches(':focus-visible')) {
      first.classList.add('focus-shown');
      first.addEventListener('blur', () => first.classList.remove('focus-shown'), { once: true });
    }
  }, [open]);
  const byTo = new Map(nav.map((n) => [n.to, n]));
  const ordered = draft.order.map((to) => byTo.get(to)).filter((n): n is NavItem => !!n);
  // On a phone the tab bar's screens are chosen above the sections: listed in them, without controls.
  const fixed = (n: NavItem) => phone && bar.includes(n.to);
  // A screen chosen for a place in the tab bar that another place holds swaps the two, so the bar always has four.
  const place = (i: number, to: string) => {
    const next = [...bar];
    const j = next.indexOf(to);
    if (j >= 0) next[j] = next[i]!;
    next[i] = to;
    setBar(next);
  };
  // Moves a screen past its neighbour in the same section (sections themselves stay in place).
  const move = (to: string, by: -1 | 1) => {
    const n = byTo.get(to);
    if (!n) return;
    const peers = ordered.filter((x) => x.section === n.section && !fixed(x));
    const j = peers.findIndex((x) => x.to === to) + by;
    const other = peers[j];
    if (!other) return;
    const order = [...draft.order];
    const a = order.indexOf(to);
    const b = order.indexOf(other.to);
    [order[a], order[b]] = [order[b]!, order[a]!];
    setDraft({ ...draft, order });
  };
  const togglePin = (to: string) => setDraft({ ...draft, pins: draft.pins.includes(to) ? draft.pins.filter((p) => p !== to) : [...draft.pins, to] });
  // Reset puts the phone's tab bar back as shipped too.
  const save = async (p: SidebarPrefs | null) => {
    setBusy(true);
    try {
      const out = await api.put<{ sidebar: SidebarPrefs | null }>('/ui/sidebar', { sidebar: p });
      onSaved(out.sidebar);
      if (phone) onTabBar(p ? bar : null);
      onClose();
    } catch (e) {
      toast('err', e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const sections = bySection(ordered);
  const dailyCount = 1 + ordered.filter((n) => draft.pins.includes(n.to)).length;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={CUSTOMIZE}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={() => void save(null)}>
            Reset
          </Button>
          <span className="grow" />
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} onClick={() => void save(toPrefs(nav, draft.order, draft.pins))}>
            Save
          </Button>
        </>
      }
    >
      <p className="muted small sidebar-edit-intro" ref={intro}>
        {phone ? 'Daily comes first in the Menu.' : 'Daily is the short list at the top of the sidebar.'} Switch In Daily on to add a screen to it, or
        off to keep it under its own section. The arrows set the order.
      </p>
      {phone ? (
        // The tab bar's four places, each a choice of screen, in a compact two-by-two grid read left to right: chosen
        // straight away, and short enough that the sections start near the top.
        <section className="sidebar-edit-section tabbar-edit" aria-labelledby="edit-tabbar" aria-describedby="edit-tabbar-note">
          <h3 className="section-label tabbar-edit-head" id="edit-tabbar">
            Tab bar
          </h3>
          <p className="muted small tabbar-edit-note" id="edit-tabbar-note">
            Left to right, before Menu. Kept on this phone.
          </p>
          <ol className="tabbar-edit-places tabbar-edit-grid">
            {bar.map((to, i) => (
              <li key={i}>
                <label>
                  <span className="tabbar-edit-n" aria-hidden="true">
                    {i + 1}
                  </span>
                  <select value={to} aria-label={`Tab bar, place ${i + 1}`} onChange={(e) => place(i, e.target.value)}>
                    {nav.map((n) => (
                      <option key={n.to} value={n.to}>
                        {n.label}
                      </option>
                    ))}
                  </select>
                </label>
              </li>
            ))}
          </ol>
        </section>
      ) : null}
      <p className="sidebar-edit-index">
        <span className="muted">
          {ordered.length} screens, {dailyCount} in Daily. Go to:
        </span>
        {sections.map((s) => (
          <button key={s.id} type="button" className="jump" onClick={() => document.getElementById(`edit-sec-${s.id}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' })}>
            {s.label}
          </button>
        ))}
      </p>
      {sections.map((s) => (
        <section key={s.id} id={`edit-sec-${s.id}`} className="sidebar-edit-section">
          <h3 className="section-label">{s.label}</h3>
          <ol className="sidebar-edit">
            {s.items.map((n) => {
              if (fixed(n)) {
                return (
                  <li key={n.to} className="fixed">
                    <Icon name={n.icon} />
                    <span className="grow">{n.label}</span>
                    <span className="sidebar-edit-fixed">In the tab bar</span>
                  </li>
                );
              }
              const peers = s.items.filter((x) => !fixed(x));
              const i = peers.indexOf(n);
              const on = draft.pins.includes(n.to);
              const id = `edit-${n.to.slice(1) || 'today'}`;
              return (
                <li key={n.to}>
                  <Icon name={n.icon} />
                  <span className="grow" id={`${id}-name`}>
                    {n.label}
                  </span>
                  <Button size="sm" variant="ghost" icon="arrow-up" aria-label={`Move ${n.label} up`} disabled={i === 0} onClick={() => move(n.to, -1)} />
                  <Button size="sm" variant="ghost" icon="arrow-down" aria-label={`Move ${n.label} down`} disabled={i === peers.length - 1} onClick={() => move(n.to, 1)} />
                  {home(n) ? (
                    <span className="sidebar-edit-fixed sidebar-edit-always">Always in Daily</span>
                  ) : (
                    // One switch for every screen, named for what it turns on and the same whether on or off ("In
                    // Daily"); the track shows which, and a screen of Daily's own switched off says where it goes.
                    <span className="pin-switch-wrap">
                      <button type="button" role="switch" className="pin-switch" aria-checked={on} aria-labelledby={`${id}-name ${id}-pin`} aria-describedby={inDaily(n) && !on ? `${id}-goes` : undefined} onClick={() => togglePin(n.to)}>
                        <span className="pin-switch-track" aria-hidden="true" />
                        <span id={`${id}-pin`}>In Daily</span>
                      </button>
                      {inDaily(n) && !on ? (
                        <span className="pin-switch-goes" id={`${id}-goes`}>
                          Goes under {SECTIONS.find((x) => x.id === (DAILY_FOLDS[n.to] ?? 'track'))?.label}
                        </span>
                      ) : null}
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      ))}
    </Dialog>
  );
}

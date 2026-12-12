// The sidebar (B24, TensorBank's components/Sidebar.tsx as the Square takes it), short by default: Daily, the owner's
// short list, leads it, each screen with its few words as a quiet second line. As shipped Daily holds Today,
// Conversations and Work; in Customize navigation the owner adds any screen to it ("In Daily") or takes any but Today out
// (one of Daily's own then goes under the section it fits, DAILY_FOLDS). Then the other sections, each under its heading
// with its mark (destinations.ts, SECTIONS): as shipped Agents and access and Admin open (Pause and Verify one click
// away), Other Squares, the least used, folded. Each heading folds its section away and opens it again (Escape on an
// open one folds it); folded, a quiet line under it names its screens ("Invites, Roads, Presence"), so the word the owner
// looks for still shows, what waits there is said on the heading's line in words ("1 to answer", a link straight to it),
// and the screen open now always stays in view under its heading.
// The arrangement is kept on the Square (/ui/nav, ops/nav.ts), explicitly: the screens in Daily, every screen in the
// owner's order, and the sections folded. Every browser shows the same.
// Every screen is described the same way everywhere: its few words under its name, and its tooltip (heard as its
// description) says what you find and do there (destinations.ts); the palette and the phone menu's tiles show the same.
// The rows that hold what the owner acts on (Today, Conversations, Invites) carry a quiet count that says what it counts
// ("3 need you"), turned amber when it has grown since the owner last opened that screen in this browser.
// On a phone the same list is the Menu sheet beside the tab bar (App.tsx): labelled tiles under each section's heading
// and mark, every section open (search is the top bar's, right above it); its foot holds who is signed in, Customize and
// Sign out.
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Link } from '@tensorsquare/shell';
import { Button, Dialog, Icon, isNumberRecord, PHONE_QUERY, readStored, Tooltip, useMedia, useToast, writeStored } from '@tensorsquare/ui';
import { DAILY_FOLDS, describe, DESTINATIONS, sectionIcon, SECTIONS, type Screen, type SectionId } from '../destinations';
import { ApiError } from '../api';
import { useBankPresence } from '../hooks';

export type NavItem = Screen;

/** The Customize dialog's name, the same for its button and its title at every screen size. */
const CUSTOMIZE = 'Customize navigation';

/** As kept on the Square (ops/nav.ts): the screens in Daily, in order; every screen in the owner's order; the sections
 * folded away. */
export interface NavPrefs {
  daily: string[];
  order: string[];
  folded: string[];
}

const home = (n: NavItem) => n.to === '/';
const ownDaily = (n: NavItem) => n.section === 'daily';

/** The sections that start folded, as shipped: Other Squares, the one used least. Its heading still says what waits
 * there ("1 to answer", a link straight to it) and names its screens. Admin stays open, so Pause everything (Settings)
 * and Verify (Activity) are one click away. A section the owner folds or opens stays so (kept on the Square). */
export const FOLDED_AT_FIRST: SectionId[] = ['reach'];

/**
 * The screens in the owner's order (any the arrangement doesn't name after, as shipped): Daily (Today always among them),
 * and the rest under their sections. One of Daily's own taken out is among the rest, under the section it folds into
 * (DAILY_FOLDS), where the owner's order puts it. `placed` is every screen in the section it is listed under, in the sidebar's
 * order: what the palette and the paths go by (TensorBank's QC418-8).
 */
export function arrange(nav: NavItem[], prefs: NavPrefs | null): { all: NavItem[]; daily: NavItem[]; rest: NavItem[]; placed: NavItem[] } {
  let all = nav;
  if (prefs) {
    const rank = new Map(prefs.order.map((to, i) => [to, i]));
    const at = (n: NavItem) => rank.get(n.to) ?? prefs.order.length + nav.indexOf(n);
    all = [...nav].sort((a, b) => at(a) - at(b));
  }
  const inDaily = (n: NavItem) => home(n) || (prefs ? prefs.daily.includes(n.to) : ownDaily(n));
  const daily = all.filter(inDaily);
  // In the owner's order within each section, one of Daily's own taken out too (QC80-6: Customize puts it after that
  // section's own when it is taken out, and its arrows move it from there).
  const rest = all.filter((n) => !inDaily(n)).map((n): NavItem => (ownDaily(n) ? { ...n, section: DAILY_FOLDS[n.to] ?? 'agents' } : n));
  const placed = [...daily.map((n): NavItem => (n.section === 'daily' ? n : { ...n, section: 'daily' })), ...rest];
  return { all, daily, rest, placed };
}

/** An arrangement to keep: every screen in this order, these in Daily (Today always is), these sections folded. */
export function toPrefs(order: string[], daily: string[], folded: SectionId[]): NavPrefs {
  return { order, daily: ['/', ...daily.filter((to) => to !== '/')], folded };
}

/** Items split by section, in section order, keeping their order within each. Empty sections are left out. */
export function bySection<T extends { section: SectionId }>(items: T[]): { id: SectionId; label: string; about: string; items: T[] }[] {
  return SECTIONS.map((s) => ({ ...s, items: items.filter((i) => i.section === s.id) })).filter((s) => s.items.length);
}

/**
 * The arrangement as loaded: loading (shown as shipped, not editable yet), failed (as shipped, with a note that offers
 * to try again), or what the Square holds (null: as shipped).
 */
export type NavState = { status: 'loading' } | { status: 'failed' } | { status: 'ready'; prefs: NavPrefs | null };

/** The sections folded now: as the owner left them (the Square keeps it), else as shipped. */
export function foldedOf(prefs: NavPrefs | null): SectionId[] {
  return prefs ? SECTIONS.map((s) => s.id).filter((id) => prefs.folded.includes(id)) : FOLDED_AT_FIRST;
}

// ---- Counts on the rows that hold what the owner acts on ------------------------------------------------------------

/** A row's count: how many, how many of them are new since the owner last opened the screen, and what they are. */
export interface NavCount {
  n: number;
  fresh: number;
  words: string;
  /** What is counted, in full ("request to connect"), for the words beside a count that is a link of its own. */
  said: string;
}

/** What the rail's counts are read from (GET /counts, which the shell polls). */
export interface Counts {
  held: number;
  owner_requests: number;
  held_effects?: number;
  secret_requests?: number;
  connect_requests?: number;
  /** Agents that say they need the owner (S5), fresh. */
  agent_needs_you?: number;
}

/** The counted screens: what waits for the owner on Today, held messages in Conversations, requests to connect. */
const COUNTED: { to: string; pick: (c: Counts) => number; words: (n: number) => string; said?: (n: number) => string }[] = [
  { to: '/', pick: (c) => c.held + c.owner_requests + (c.held_effects ?? 0) + (c.secret_requests ?? 0) + (c.connect_requests ?? 0) + (c.agent_needs_you ?? 0), words: (n) => (n === 1 ? 'needs you' : 'need you') },
  { to: '/conversations', pick: (c) => c.held, words: () => 'held', said: (n) => (n === 1 ? 'held message' : 'held messages') },
  { to: '/invites', pick: (c) => c.connect_requests ?? 0, words: () => 'to answer', said: (n) => (n === 1 ? 'request to connect' : 'requests to connect') },
];
const SEEN_KEY = 'ts.nav.seen';

/**
 * The counts on Today, Conversations and Invites. "New" is the count's rise since the owner last had that screen open,
 * remembered in this browser: the first count is taken as seen, opening the screen sees it, and a count that falls lowers
 * the mark, so only a rise shows.
 */
export function useNavCounts(path: string, counts: Counts | undefined): Record<string, NavCount> {
  const [out, setOut] = useState<Record<string, NavCount>>({});
  useEffect(() => {
    if (!counts) return;
    const seen: Record<string, number> = { ...(readStored(SEEN_KEY, isNumberRecord) ?? {}) };
    const next: Record<string, NavCount> = {};
    for (const c of COUNTED) {
      const n = c.pick(counts);
      const here = c.to === '/' ? path === '/' : path === c.to || path.startsWith(`${c.to}/`);
      const mark = typeof seen[c.to] === 'number' && !here ? Math.min(seen[c.to]!, n) : n;
      seen[c.to] = mark;
      next[c.to] = { n, fresh: Math.max(0, n - mark), words: c.words(n), said: (c.said ?? c.words)(n) };
    }
    writeStored(SEEN_KEY, seen);
    setOut(next);
  }, [counts, path]);
  return out;
}

/** Where a counted screen's waiting items are: the tab that holds them, at the first (Invites › Requests to connect), as
 * the palette's result for it lands; else the screen. */
function waitingHref(n: NavItem): string {
  const tab = n.waits ? DESTINATIONS.find((d) => d.id === n.waits!.tab) : undefined;
  if (!tab || !n.waits) return n.to;
  return `${tab.to}${tab.to.includes('?') ? '&' : '?'}show=${encodeURIComponent(n.waits.anchor)}`;
}

/** The comma between a row's name and its count: heard, not seen. */
export const Glue = () => <span className="glue">, </span>;

/** A row's count, drawn quietly after its name with what it counts ("3 need you"), and heard as part of it ("Today, 3
 * need you, 1 new"). The phone's tab bar has room for the number only (`short`): its words are heard there, not shown. */
export function NavCountBadge({ count, className = 'nav-count', short }: { count: NavCount | undefined; className?: string; short?: boolean }) {
  if (!count || !count.n) return null;
  return (
    <span className={count.fresh ? `${className} fresh` : className}>
      {count.n > 99 ? '99+' : count.n}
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
  onSave,
  generation,
  onFolded,
  onRetry,
  onNavigate,
  account,
  onSignOut,
  foot,
}: {
  nav: NavItem[];
  state: NavState;
  path: string;
  /** Screens the phone's tab bar shows: left out of the phone menu, and chosen in its Customize. */
  inBar: string[];
  counts: Record<string, NavCount>;
  /** Keeps the phone's tab bar chosen in Customize (null: as shipped). */
  onTabBar: (bar: string[] | null) => void;
  /** Keeps an arrangement chosen in Customize (null: as shipped) on the Square, in the one sequence of navigation writes
   * (App.tsx, QC77-6); settles once it is kept. `base`: `generation` as Customize opened (QC81-2). */
  onSave: (p: NavPrefs | null, base: number) => Promise<unknown>;
  /** Counts the arrangements this tab learnt were changed elsewhere (App.tsx): a Customize opened before the latest is
   * refused, as made from an arrangement that is gone. */
  generation: number;
  /** The sections the owner folded or opened (kept on the Square when the arrangement has loaded). */
  onFolded: (folded: SectionId[]) => void;
  onRetry: () => void;
  /** A screen was chosen (its link, clicked or pressed). */
  onNavigate?: (e: MouseEvent<HTMLAnchorElement>) => void;
  /** Who is signed in, and signing out: the foot of the phone menu. */
  account: ReactNode;
  onSignOut: () => void;
  /** The sidebar's footer (Presence), beside Customize. */
  foot: ReactNode;
}) {
  const prefs = state.status === 'ready' ? state.prefs : null;
  const phone = useMedia(PHONE_QUERY);
  // What TensorBank adds to a screen is said only where it is installed (destinations.ts, describe).
  const bankHere = useBankPresence() === 'installed';
  const arranged = arrange(nav, prefs);
  // The phone menu lists what the tab bar doesn't show.
  const offBar = (n: NavItem) => !phone || !inBar.includes(n.to);
  const daily = arranged.daily.filter(offBar);
  const sections = bySection(arranged.rest.filter(offBar));
  // While the arrangement loads or failed, folding works in this page only (as shipped to begin with).
  const [localFolds, setLocalFolds] = useState<SectionId[] | null>(null);
  const foldedIds = state.status === 'ready' ? foldedOf(prefs) : (localFolds ?? FOLDED_AT_FIRST);
  const setFolded = (id: SectionId, fold: boolean) => {
    const next = fold ? [...new Set([...foldedIds, id])] : foldedIds.filter((x) => x !== id);
    if (state.status === 'ready') onFolded(next);
    else setLocalFolds(next);
  };
  const [editing, setEditing] = useState(false);
  // Focus comes back to the control that opened the Customize dialog (the sidebar's, or the phone menu's) when it closes.
  const opener = useRef<HTMLElement | null>(null);
  // Customize while the saved arrangement is unavailable: visibly so, with why on its second line; after a failure, the
  // way on is Retry, the same as the note above the list.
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
  // Only a list that runs on fades at its foot; while more of it is below, a quiet "More below" says so, and scrolls to
  // it when clicked (the keyboard scrolls it anyway).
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

  // A row: its name, and its few words under it as a quiet second line, wherever it is shown (Daily, the phone menu's
  // tiles); its tooltip says what you find and do there.
  // A row's description is its tooltip; in the phone Menu, where each tile shows its few words, it is only heard (a
  // tooltip there would cover the tiles round the one that has focus as the Menu opens).
  const item = (n: NavItem) => {
    const current = n.match(path);
    const about = describe(n, bankHere);
    const aboutId = `nav-about-${n.to.replace(/[^a-z0-9]+/gi, '-')}`;
    return (
      <li key={n.to}>
        {phone && about ? (
          <span hidden id={aboutId}>
            {about}
          </span>
        ) : null}
        <Tooltip tip={phone ? undefined : about}>
          <Link
            to={n.to}
            className={current ? 'nav active nav-described' : 'nav nav-described'}
            aria-current={current ? 'page' : undefined}
            aria-describedby={phone && about ? aboutId : undefined}
            onClick={onNavigate}
          >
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
  // A section's heading: its mark (destinations.ts, SECTIONS) and its name. In the phone menu it is a heading of the
  // sheet; on wide screens Daily's is a label and the others' are the buttons that fold them.
  const sectionName = (id: SectionId, label: string) => (
    <>
      <Icon name={sectionIcon(id)} size={13} className="nav-section-icon" />
      {label}
    </>
  );
  // A tab-bar screen's section, in the phone menu, says where the rest of it is.
  const barNote = (id: SectionId) =>
    phone && (id === 'daily' ? arranged.daily : arranged.rest.filter((n) => n.section === id)).some((n) => inBar.includes(n.to)) ? (
      <span className="nav-section-note">The rest are in the tab bar</span>
    ) : null;

  // A screen under one of the other sections, on wide screens: a compact row, quieter than Daily's, its few words under
  // its name, heard as one name ("Presence: Who can find you").
  const line = (n: NavItem) => {
    const current = n.match(path);
    return (
      <li key={n.to}>
        <Tooltip tip={describe(n, bankHere)}>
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
  // Folded, the heading names the screens it holds on a quiet line under it; the screen open now stays as a row under
  // it, and the line names the rest. The button is called by the section's name alone ("Admin"); its tooltip says what
  // the section is for and the screens it holds, open or folded. Escape on an open section's heading folds it.
  const fold = (s: { id: SectionId; label: string; about: string; items: NavItem[] }) => {
    const open = !foldedIds.includes(s.id);
    const head = `nav-sec-${s.id}`;
    const rows = open ? s.items : s.items.filter((n) => n.match(path));
    const away = s.items.filter((n) => !rows.includes(n));
    // Folded, what waits under it is said on the heading's line in words ("1 to answer"), each a link to where it waits.
    const waiting = away.filter((n) => counts[n.to]?.n);
    return (
      <div className={`nav-section nav-fold nav-section-${s.id}${open ? ' open' : ' folded'}`} key={s.id}>
        <div className="nav-fold-top">
          {/* Its tooltip (heard as its description) says what the section is for and, folded, the screens it holds: the
              quiet line under it, shown. */}
          <Tooltip tip={`${s.about}. ${away.length && rows.length ? 'Also holds' : 'Holds'} ${(away.length ? away : rows).map((n) => (counts[n.to]?.n ? `${n.label} (${counts[n.to]!.n} ${counts[n.to]!.words})` : n.label)).join(', ')}.`}>
            <button
              type="button"
              id={head}
              className="nav-fold-head"
              aria-expanded={open ? 'true' : 'false'}
              aria-controls={`${head}-list`}
              onClick={() => setFolded(s.id, open)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && open) {
                  e.preventDefault();
                  setFolded(s.id, true);
                }
              }}
            >
              <span className="nav-fold-name">{sectionName(s.id, s.label)}</span>
              <Icon name="chevron" size={13} className={open ? 'nav-caret open' : 'nav-caret'} />
            </button>
          </Tooltip>
          {waiting.length ? (
            <span className="nav-fold-waits">
              {waiting.map((n) => {
                const c = counts[n.to]!;
                // Heard by the screen first, then the count as shown ("Invites: 1 to answer"); the tooltip says what
                // waits in full ("1 request to connect").
                return (
                  <Tooltip key={n.to} tip={`Opens ${n.label}, where ${c.n} ${c.said} ${c.n === 1 ? 'waits' : 'wait'}.`}>
                    <Link
                      to={waitingHref(n)}
                      className={c.fresh ? 'nav-fold-wait fresh' : 'nav-fold-wait'}
                      onClick={onNavigate}
                      aria-label={`${n.label}: ${c.n > 99 ? '99+' : c.n} ${c.words}${c.fresh ? `, ${c.fresh} new` : ''}`}
                    >
                      {c.n > 99 ? '99+' : c.n} {c.words}
                    </Link>
                  </Tooltip>
                );
              })}
            </span>
          ) : null}
          {away.length ? (
            <span className="nav-fold-holds" aria-hidden="true">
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
      {state.status === 'loading' && slow ? (
        <div className="nav-status loading" role="status">
          <span className="spinner" aria-hidden="true" />
          <span>Loading your saved {place}</span>
        </div>
      ) : state.status === 'failed' ? (
        <div className="nav-status failed nav-failed" role="alert">
          <Icon name="alert" size={14} />
          <span className="nav-status-text" id="nav-failed-text">
            <strong>Your saved {place} didn’t load.</strong> <span className="nav-status-sub">Showing the defaults.</span>
          </span>
          {/* Heard with what failed: on a phone the Menu opens with focus here (App.tsx), so the notice is read first. */}
          <button type="button" className="nav-retry" onClick={onRetry} aria-describedby="nav-failed-text">
            Retry
          </button>
        </div>
      ) : null}
      <div className={overflows ? 'nav-list overflows' : 'nav-list'} ref={list}>
        {daily.length ? (
          <div className="nav-section nav-section-daily">
            <div className="nav-section-label">
              {phone ? (
                <h2 id="nav-sec-daily" className="nav-section-h">
                  {sectionName('daily', 'Daily')}
                </h2>
              ) : (
                <span id="nav-sec-daily" className="nav-section-h">
                  {sectionName('daily', 'Daily')}
                </span>
              )}
              {barNote('daily')}
            </div>
            <ul aria-labelledby="nav-sec-daily">{daily.map((n) => item(n))}</ul>
          </div>
        ) : null}
        {phone
          ? sections.map((s) => (
              <div className={`nav-section nav-section-${s.id}`} key={s.id}>
                <div className="nav-section-label">
                  <h2 id={`nav-sec-${s.id}`} className="nav-section-h">
                    {sectionName(s.id, s.label)}
                  </h2>
                  {barNote(s.id)}
                </div>
                <ul aria-labelledby={`nav-sec-${s.id}`}>{s.items.map((n) => item(n))}</ul>
              </div>
            ))
          : sections.length ? (
              <div className="nav-folds">{sections.map(fold)}</div>
            ) : null}
      </div>
      {!phone && overflows && below ? (
        <div className="nav-more-below" aria-hidden="true" onClick={() => list.current?.scrollBy({ top: list.current.clientHeight - 40, behavior: 'smooth' })}>
          <Icon name="arrow-down" size={12} />
          More below
        </div>
      ) : null}
      <div className="rail-foot">
        {/* Customize, named in full at the foot of the list it changes; while the saved arrangement hasn't loaded, it
            is unavailable and says why on a second line. After a failure that line is the way on: Retry. */}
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
          view at the end of the sheet. */}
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
          folded={foldedIds}
          phone={phone}
          inBar={inBar}
          onTabBar={onTabBar}
          onClose={() => {
            setEditing(false);
            opener.current?.focus();
          }}
          onSave={onSave}
          generation={generation}
        />
      ) : null}
    </>
  );
}

/**
 * Customize navigation: one dialog at every screen size, with one choice per screen. Every screen is listed under its
 * own section, in order (the arrows), with one switch, "In Daily": on, it is in Daily; off, it is under its section (one
 * of Daily's own, under the section it goes to, said under its switch). Today is always in Daily. On a phone it starts
 * with the tab bar's four places, each a choice of screen (kept on that phone), and lists the screens they hold as in the
 * tab bar.
 */
function Customize({
  open,
  nav,
  prefs,
  folded,
  phone,
  inBar,
  onTabBar,
  onClose,
  onSave,
  generation,
}: {
  open: boolean;
  nav: NavItem[];
  prefs: NavPrefs | null;
  folded: SectionId[];
  phone: boolean;
  inBar: string[];
  onTabBar: (bar: string[] | null) => void;
  onClose: () => void;
  onSave: (p: NavPrefs | null, base: number) => Promise<unknown>;
  generation: number;
}) {
  const toast = useToast();
  // `pins`: the screens in Daily (Today always is, so it isn't listed).
  const start = useCallback(() => {
    const { all, daily } = arrange(nav, prefs);
    return { order: all.map((n) => n.to), pins: daily.filter((n) => !home(n)).map((n) => n.to) };
  }, [nav, prefs]);
  const [draft, setDraft] = useState<{ order: string[]; pins: string[] }>(start);
  const [bar, setBar] = useState(inBar);
  const [busy, setBusy] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  // The arrangement the draft was made from (QC81-2): a save is refused once this tab has learnt it changed elsewhere.
  const [base, setBase] = useState(generation);
  if (open !== wasOpen) {
    setWasOpen(open);
    // Opened again: from the arrangement as it is now.
    if (open) {
      setDraft(start());
      setBar(inBar);
      setBase(generation);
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
  // Each screen listed where the draft puts it, as the sidebar will (QC80-6): one switched into Daily among Daily's, one
  // of Daily's own switched off under the section it goes to; the arrows move it among those neighbours.
  const effective = arrange(nav, toPrefs(draft.order, draft.pins, folded)).placed;
  const sectionOf = (to: string) => effective.find((x) => x.to === to)?.section;
  // Moves a screen past its neighbour in the same section (sections themselves stay in place).
  const move = (to: string, by: -1 | 1) => {
    const sec = sectionOf(to);
    if (!sec) return;
    const peers = effective.filter((x) => x.section === sec && !fixed(x));
    const j = peers.findIndex((x) => x.to === to) + by;
    const other = peers[j];
    if (!other) return;
    const order = [...draft.order];
    const a = order.indexOf(to);
    const b = order.indexOf(other.to);
    [order[a], order[b]] = [order[b]!, order[a]!];
    setDraft({ ...draft, order });
  };
  // Switched into Daily, a screen goes to the end of Daily; switched out, to the end of the section it goes under. Its
  // switch keeps focus in its new place.
  const togglePin = (to: string, switchId: string) => {
    const n = byTo.get(to);
    if (!n) return;
    const pinned = draft.pins.includes(to);
    const pins = pinned ? draft.pins.filter((p) => p !== to) : [...draft.pins, to];
    const target: SectionId = pinned ? (ownDaily(n) ? (DAILY_FOLDS[to] ?? 'agents') : n.section) : 'daily';
    const last = [...effective].reverse().find((x) => x.to !== to && x.section === target);
    const order = draft.order.filter((x) => x !== to);
    order.splice(last ? order.indexOf(last.to) + 1 : order.length, 0, to);
    setDraft({ order, pins });
    requestAnimationFrame(() => {
      const sw = document.getElementById(switchId)?.closest('button');
      sw?.focus();
      sw?.scrollIntoView({ block: 'nearest' });
    });
  };
  // Reset puts the phone's tab bar back as shipped too.
  const save = async (p: NavPrefs | null) => {
    setBusy(true);
    try {
      await onSave(p, base);
      if (phone) onTabBar(p ? bar : null);
      onClose();
    } catch (e) {
      toast('err', e instanceof Error ? e.message : String(e));
      // Changed elsewhere meanwhile: this draft is of an arrangement that is gone, so it closes (never saved again with
      // the newer revision); opened again, it starts from the arrangement as it is now (QC81-2).
      if (e instanceof ApiError && e.status === 409) onClose();
    } finally {
      setBusy(false);
    }
  };
  const sections = bySection(effective);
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
          <Button variant="primary" busy={busy} onClick={() => void save(toPrefs(draft.order, draft.pins, folded))}>
            Save
          </Button>
        </>
      }
    >
      <p className="muted small sidebar-edit-intro" ref={intro}>
        {phone ? 'Daily comes first in the Menu.' : 'Daily is the short list at the top of the sidebar.'} Switch In Daily on to add a screen to it, or off to keep it under its own
        section. The arrows set the order.
      </p>
      {phone ? (
        <section className="sidebar-edit-section tabbar-edit" aria-labelledby="edit-tabbar" aria-describedby="edit-tabbar-note">
          <h3 className="section-label tabbar-edit-head" id="edit-tabbar">
            Tab bar
          </h3>
          <p className="muted small tabbar-edit-note" id="edit-tabbar-note">
            Left to right, before Menu. Kept on this phone.
          </p>
          {/* Two by two, in reading order, as compact as the tab bar they choose for. */}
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
          <h3 className="section-label sidebar-edit-head">
            <Icon name={sectionIcon(s.id)} size={13} className="nav-section-icon" />
            {s.label}
          </h3>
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
                    // Daily"); the track shows which, and one of Daily's own switched off says where it goes.
                    <span className="pin-switch-wrap">
                      <button type="button" role="switch" className="pin-switch" aria-checked={on} aria-labelledby={`${id}-name ${id}-pin`} aria-describedby={ownDaily(n) && !on ? `${id}-goes` : undefined} onClick={() => togglePin(n.to, `${id}-pin`)}>
                        <span className="pin-switch-track" aria-hidden="true" />
                        <span id={`${id}-pin`}>In Daily</span>
                      </button>
                      {ownDaily(n) && !on ? (
                        <span className="pin-switch-goes" id={`${id}-goes`}>
                          Goes under {SECTIONS.find((x) => x.id === (DAILY_FOLDS[n.to] ?? 'agents'))?.label}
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

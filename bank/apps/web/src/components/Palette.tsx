// The command palette (Ctrl+K): every screen, tab and key card by its name, the words people type for it and its
// description (destinations.ts), ranked first; then the records that match, once the search has answered. Each result
// says where it lives and what it is for. When nothing matches it says so, offers places a typo away, and every section
// to browse. Closing it returns focus to where it was; choosing a place moves focus there (destinations.ts, land).
// The combobox/listbox pattern: the input owns the list through aria-activedescendant.
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { splitFilters } from '../../../server/src/search/filters';
import { qs } from '../api';
import { closeDestinations, DESTINATIONS, goTo, norm, OPS_GROUPS, OPS_TABS, recentDestinations, searchDestinations, SECTIONS, trail, where, type Destination, type Screen, type SectionId } from '../destinations';
import { answerTo, useApi, useDebounced, useModal } from '../hooks';
import { navigate } from '../router';
import type { SearchResult } from '../types';
import { Icon, type IconName } from './Icon';
import { Hl, Kbd } from './ui';

interface Item {
  key: string;
  icon: IconName;
  label: string;
  /** The place it opens, by the places on the way ("Operations › Automation › Workers"). */
  where?: string;
  /** A screen's quiet tag instead: the sidebar section it is listed in ("Bring in section"). */
  tag?: string;
  /** The tag in the phone's words ("Tab bar"), when that differs. */
  tagPhone?: string;
  /** What choosing it does, before its name: "Open" for a screen, tab or record, a card's job ("Set up", "Check"). */
  verb?: string;
  description?: string;
  hl?: string;
  run: () => void;
}

interface Group {
  id: string;
  label: string;
  items: Item[];
}

const NO_HITS: SearchResult['items'] = [];

/**
 * A search as the Library runs it (QC417-8, QC418-6): filters written into it (`tag:todo`, `project:"Big Project"`) taken
 * out of the words as its search box takes them (search/filters.ts), every lifecycle, the last word as a word beginning.
 * The previews here and the full search they open ask for exactly the same, so what one finds the other does.
 */
function librarySearch(term: string): Record<string, string | number | undefined> {
  const { rest, found } = splitFilters(term, true);
  return { q: rest.trim() || undefined, ...found, lifecycle: 'all', prefix: 1 };
}

const byId = new Map(DESTINATIONS.map((d) => [d.id, d]));
/** The screens (the sidebar's), among every place it finds. */
const SCREEN_COUNT = DESTINATIONS.filter((d) => d.kind === 'screen').length;
/**
 * Every place reads the same way: what choosing it does, its name, and where that takes you, one rule for every row and
 * the same path as the top bar, the Operations heading and Today (destinations.ts, where): a tab opens itself
 * ("Operations › Automation › Workers"), a card the screen or tab it is on ("Operations › Automation › Workers",
 * "Import"). A screen is a place of its own, so it has no path, only a quiet tag: the sidebar section it is listed in
 * (the Menu lists the same sections on a phone), or the tab bar. Section names are headings, never steps in a path.
 */
const fromDestination = (d: Destination, tabBar: string[], placed: Map<string, SectionId>): Item => {
  const screen = d.kind === 'screen';
  // A screen's section as the owner arranged the sidebar (QC418-8): People added to Daily is in Daily.
  const section = SECTIONS.find((s) => s.id === ((screen && placed.get(d.to)) || d.section))?.label;
  return {
    key: d.id,
    icon: d.icon,
    label: d.label,
    verb: d.verb ?? 'Open',
    where: screen ? undefined : d.kind === 'tab' ? where(d) : trail(d).join(' › '),
    tag: screen && section ? `${section} section` : undefined,
    tagPhone: screen && tabBar.includes(d.to) ? 'Tab bar' : undefined,
    description: d.description,
    run: () => goTo(d),
  };
};

/** "Operations › Automation › Workers", the separators drawn apart (and read, spaced, in a heading's or option's name). */
function Crumbs({ text }: { text: string }) {
  return (
    <>
      {text.split(' › ').map((p, k) => (
        <Fragment key={k}>
          {k ? (
            <>
              <span className="glue"> </span>
              <span className="palette-sep">›</span>
              <span className="glue"> </span>
            </>
          ) : null}
          <span>{p}</span>
        </Fragment>
      ))}
    </>
  );
}

/** The label with the typed text marked where it occurs. */
function Marked({ text, q }: { text: string; q: string }): ReactNode {
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i < 0) return text;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + q.length)}</mark>
      {text.slice(i + q.length)}
    </>
  );
}

export function Palette({
  open,
  onClose,
  onNewNote,
  screens,
  tabBar,
}: {
  open: boolean;
  onClose: () => void;
  onNewNote: () => void;
  /** The sidebar's screens in its order, each in the section the owner placed it (Sidebar.tsx arrange, placed). */
  screens: Screen[];
  /** The phone's tab bar, which a screen's place names on a phone. */
  tabBar: string[];
}) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  // Where you have been lately, read each time the palette opens (offered when nothing matches).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const recent = useMemo(() => recentDestinations(5, window.location.pathname + window.location.search), [open]);
  const term = q.trim();
  const dq = useDebounced(term, 120);
  const recordsPath = dq ? `/records${qs({ ...librarySearch(dq), limit: 6 })}` : null;
  // Each opening is a generation: only a search asked for since this one opened counts (what an earlier one found, or
  // failed to, is never this one's answer). Counted as it renders open, before any request of this opening starts.
  const opened = useRef(0);
  const wasOpen = useRef(false);
  if (open !== wasOpen.current) {
    wasOpen.current = open;
    if (open) opened.current++;
  }
  const results = useApi<SearchResult>(open ? recordsPath : null, { stamp: () => opened.current });
  const settled = !!term && dq === term && !results.loading;
  // A failure of the search for exactly what is typed: said, with a retry, never left as still looking (QC417-9), and
  // never hidden by results this search found before (QC418-7: the query keeps them after a failure). Places are still
  // offered.
  const answer = answerTo(results, recordsPath, opened.current);
  const recordsFailed = settled && !!answer.error;
  // Records are only claimed (found or not) once that search has answered.
  const recordsChecked = settled && !recordsFailed && answer.data !== undefined;
  const hits = (recordsChecked && answer.data?.items) || NO_HITS;
  // Modal: the screen's own shortcuts wait while it is open (hooks.ts useModal, QC417-6).
  useModal(open);

  // Closed without choosing (Escape, Close, Ctrl+K, the backdrop): focus goes back to whatever had it, including a page's
  // heading focused after a jump, so the owner keeps their place. Only when that has gone (the phone menu's Search tile
  // closes with the menu) or nothing had focus (the page itself) does it go to the search button.
  const opener = useRef<HTMLElement | null>(null);
  const shown = useRef(false);
  const chose = useRef(false);
  // A section chosen to browse: its first row is selected once the list shows every place again.
  const [jump, setJump] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      const had = document.activeElement;
      opener.current = had instanceof HTMLElement && had !== document.body && had !== document.documentElement ? had : null;
      shown.current = true;
      chose.current = false;
      setQ('');
      setSel(0);
      setTimeout(() => input.current?.focus(), 0);
    } else if (shown.current) {
      shown.current = false;
      if (chose.current) return;
      const shows = (e: HTMLElement | null | undefined): e is HTMLElement => !!e?.isConnected && e.getClientRects().length > 0;
      const back = shows(opener.current) ? opener.current : Array.from(document.querySelectorAll<HTMLElement>('.palette-trigger')).find(shows);
      back?.focus({ preventScroll: true });
    }
  }, [open]);
  // Focus stays inside while it is open (QC417-6): anything that would take it elsewhere (a click on the page behind is
  // caught by the backdrop, but not, say, a screen focusing its own heading) brings it back to the search box. A place
  // chosen takes it, as the palette closes.
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const keep = (e: FocusEvent) => {
      const d = dialog.current;
      if (!chose.current && d && e.target instanceof Node && !d.contains(e.target)) input.current?.focus();
    };
    document.addEventListener('focusin', keep);
    return () => document.removeEventListener('focusin', keep);
  }, [open]);

  const { groups, noDestination } = useMemo(() => {
    const note: Item = { key: 'a-note', icon: 'plus', verb: 'New', label: 'Note', description: 'Write a note and save it as a record.', run: onNewNote };
    const placed = new Map(screens.map((x) => [x.to, x.section]));
    const item = (d: Destination) => fromDestination(d, tabBar, placed);
    if (!term) {
      // Nothing typed: every screen in the sidebar's sections and order, Operations' tabs after Daily, by group: lists
      // of places under the headings that say where they are, so each row is its name and few words.
      const screenDest = new Map(DESTINATIONS.filter((d) => d.kind === 'screen').map((d) => [d.to, d]));
      const listed = (d: Destination, words: string): Item => ({ ...item(d), verb: undefined, where: undefined, tag: undefined, tagPhone: undefined, description: words });
      const out: Group[] = SECTIONS.flatMap((s): Group[] => [
        { id: s.id, label: s.label, items: screens.filter((x) => x.section === s.id).map((x) => listed(screenDest.get(x.to)!, x.hint)) },
        ...(s.id === 'daily'
          ? OPS_GROUPS.map((g) => ({
              id: `ops-${g.id}`,
              // Headed by its path, as each of its tabs is placed ("Operations › Automation").
              label: `Operations › ${g.label}`,
              items: g.tabs.filter((t) => byId.has(`ops:${t.id}`)).map((t) => listed(byId.get(`ops:${t.id}`)!, t.short)), // TensorSquare fork (docs/fork-ledger.md)
            }))
          : []),
      ]).filter((g) => g.items.length);
      return { groups: [{ id: 'actions', label: 'Actions', items: [note] }, ...out], noDestination: false };
    }
    const n = norm(term);
    const dests = searchDestinations(term, 7).map(item);
    const acts = ['note', 'new note', 'write', 'add note', 'create'].some((w) => w.startsWith(n) || n.startsWith(w)) ? [note] : [];
    // Searching the records is offered last, after the places, while the search runs and when it finds some; once it has
    // found none, it is not offered (no choice that leads nowhere), and said only where it is news: when no place
    // matches either (the note above the list).
    // The Library searches as the previews here do (librarySearch), so what was found here is found there too.
    const full = librarySearch(term);
    const searchRow: Item = {
      key: 'search-all',
      icon: 'search',
      verb: 'Search',
      label: hits.length ? `All records matching “${term}”` : `Records for “${term}”`,
      where: 'Library',
      description: hits.length ? 'Open the full search, with filters.' : 'Open the full search in the Library.',
      run: () => navigate(`/library${qs(full)}`),
    };
    const recs: Item[] = recordsChecked && !hits.length ? [] : [
      ...hits.map((h) => ({
        key: h.id,
        icon: (h.kind === 'derived' ? 'sparkles' : 'file') as IconName,
        verb: 'Open',
        label: h.title,
        hl: h.title_hl ?? undefined,
        where: [h.project, h.type].filter(Boolean).join(' · ') || undefined,
        run: () => navigate(`/library${qs({ ...full, r: h.id })}`),
      })),
      searchRow,
    ];
    const out: Group[] = [];
    if (dests.length) {
      out.push({ id: 'goto', label: 'Go to', items: dests });
      if (acts.length) out.push({ id: 'actions', label: 'Actions', items: acts });
      if (recs.length) out.push({ id: 'records', label: 'Records', items: recs });
    } else {
      // Nothing matches: places a typo away first (chosen by Enter), then every section to browse, then where you were.
      if (acts.length) out.push({ id: 'actions', label: 'Actions', items: acts });
      const close = closeDestinations(term).map(item);
      if (close.length) out.push({ id: 'close', label: 'Did you mean', items: close });
      out.push({
        id: 'sections',
        label: 'Browse by section',
        items: SECTIONS.flatMap((s): Item[] => {
          // Each section with its screens, Operations among them as in the sidebar; Operations' own tabs are a row of
          // their own after the section Operations is in (they follow Daily when browsing).
          const inSection = screens.filter((x) => x.section === s.id);
          if (!inSection.length) return [];
          const section: Item = {
            key: `browse:${s.id}`,
            icon: inSection[0]!.icon,
            label: s.label,
            description: inSection.map((x) => x.label).join(', '),
            run: () => setJump(s.id),
          };
          const ops = inSection.find((x) => x.to === '/operations');
          const opsRow: Item[] = ops
            ? [{ key: 'browse:ops', icon: ops.icon, label: `${ops.label} tabs (${OPS_TABS.length})`, description: OPS_GROUPS.map((g) => g.label).join(', '), run: () => setJump(`ops-${OPS_GROUPS[0]!.id}`) }]
            : [];
          return [section, ...opsRow];
        }),
      });
      if (recent.fromHistory) out.push({ id: 'recent', label: 'Recently visited', items: recent.items.map(item) });
      if (recs.length) out.push({ id: 'records', label: 'Records', items: recs });
    }
    return { groups: out, noDestination: !dests.length };
  }, [term, hits, recordsChecked, onNewNote, screens, tabBar, recent]);

  const items = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  useEffect(() => setSel((s) => Math.min(s, Math.max(0, items.length - 1))), [items.length]);
  const active = items[sel];
  useEffect(() => {
    // The whole row, its description too, comes into view.
    if (open && active) document.getElementById(`pal-${active.key}`)?.closest('.palette-item')?.scrollIntoView({ block: 'nearest' });
  }, [open, active]);
  useEffect(() => {
    if (!jump || term) return;
    const g = groups.findIndex((x) => x.id === jump);
    setJump(null);
    if (g < 0) return;
    setSel(groups.slice(0, g).reduce((n, x) => n + x.items.length, 0));
    window.setTimeout(() => document.getElementById(`pg-${jump}`)?.scrollIntoView({ block: 'start' }), 0);
  }, [jump, term, groups]);

  if (!open) return null;
  const run = (i: Item) => {
    // A section to browse: every place again, at that section (the palette stays open).
    if (i.key.startsWith('browse:')) {
      i.run();
      setQ('');
      input.current?.focus();
      return;
    }
    chose.current = true;
    onClose();
    i.run();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSel((s) => (s + 1) % Math.max(1, items.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSel((s) => (s - 1 + items.length) % Math.max(1, items.length));
    } else if (e.key === 'Enter' && active) {
      e.preventDefault();
      run(active);
    }
  };
  // The whole dialog (QC417-6): Escape closes it from anywhere in it, Tab goes round its own controls only, and no key
  // pressed in it reaches the screen behind (Review's x would reject the record under it), except Ctrl+K, which closes it.
  const onDialogKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey)) return;
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'Tab') {
      const stops = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('input, button, [tabindex="0"]')).filter((x) => !x.hasAttribute('disabled') && x.getClientRects().length > 0);
      if (!stops.length) return;
      const at = stops.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : at < 0 || at === stops.length - 1 ? 0 : at + 1;
      e.preventDefault();
      stops[next]!.focus();
    }
  };
  const retry = () => {
    results.reload();
    input.current?.focus();
  };
  const activeId = active ? `pal-${active.key}` : undefined;
  const searching = !!term && !recordsChecked && !recordsFailed;
  const failure = recordsFailed ? `Your records couldn't be searched${results.error?.message ? `: ${results.error.message}` : ''}.` : '';
  let index = 0;
  return (
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div ref={dialog} className={term ? 'palette' : 'palette browsing'} role="dialog" aria-modal="true" aria-label="Search or jump to" onMouseDown={(e) => e.stopPropagation()} onKeyDown={onDialogKey}>
        <div className="palette-input">
          <Icon name="search" />
          <input
            ref={input}
            value={q}
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            placeholder="Search screens, settings and records"
            aria-label="Search screens, settings and records"
            aria-controls="palette-list"
            aria-activedescendant={activeId}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => {
              setQ(e.target.value);
              setSel(0);
            }}
            onKeyDown={onKey}
          />
          <button type="button" className="palette-close" onClick={onClose}>
            <span className="sr-only">Close</span>
            <span className="palette-close-kbd" aria-hidden="true">
              Esc
            </span>
            <Icon name="x" size={14} className="palette-close-x" />
          </button>
        </div>
        {noDestination ? (
          <div className="palette-nomatch" role="status">
            <Icon name="info" size={15} />
            <div>
              <div className="palette-nomatch-title">
                {searching || recordsFailed
                  ? `No screen or setting matches “${term}”.`
                  : hits.length
                    ? `No screen or setting matches “${term}”, but some records do.`
                    : `Nothing matches “${term}”: no screen, setting or record.`}
              </div>
              <div className="palette-nomatch-body">
                {recordsFailed ? (
                  <>
                    {failure}{' '}
                    <button type="button" className="link-btn" onClick={retry}>
                      Try again
                    </button>
                  </>
                ) : searching ? (
                  'Looking in your records.'
                ) : hits.length ? (
                  'They are listed below.'
                ) : (
                  'Check the spelling, or browse a section below.'
                )}
              </div>
            </div>
          </div>
        ) : null}
        <div className="palette-list" id="palette-list" role="listbox" aria-label="Results" tabIndex={0} aria-activedescendant={activeId} onKeyDown={onKey}>
          {groups.map((g) => (
            <div role="group" aria-labelledby={`pg-${g.id}`} key={g.id} className="palette-group">
              <div className="palette-group-label" id={`pg-${g.id}`}>
                <Crumbs text={g.label} />
                {!term && g.id !== 'actions' ? <span className="palette-count"><span className="sr-only">, </span>{g.items.length}</span> : null}
              </div>
              {g.items.map((it) => {
                const i = index++;
                // A full stop between the line and what the place is for, heard, not seen (a pause before the description),
                // at the end of the line's last part.
                const stop = it.description ? <span className="glue">.</span> : null;
                // The row (its icon, then two lines) is the option: what is pointed at, lit and chosen. It is named by
                // its text: first its job, name and place ("Set up: Wake a worker, Operations › Automation › Workers"; the
                // place under the name on a phone), then the line under it, what the place is for, so all it shows is
                // heard with it however a screen reader moves through the results.
                return (
                  <div
                    key={it.key}
                    id={`pal-${it.key}`}
                    role="option"
                    aria-selected={i === sel}
                    className={i === sel ? 'palette-item active' : 'palette-item'}
                    onMouseMove={() => i !== sel && setSel(i)}
                    onClick={() => run(it)}
                  >
                    <span className="palette-icon">
                      <Icon name={it.icon} />
                    </span>
                    <span className="palette-text">
                      <span className="palette-line">
                        {it.verb ? (
                          // Opening a screen or tab reads quieter than a card's job (Set up, Check, Start), so the
                          // two are told apart when both are offered. The glue is heard, not seen.
                          <span className={it.verb === 'Open' ? 'palette-verb plain' : 'palette-verb'}>
                            {it.verb}
                            <span className="glue">: </span>
                          </span>
                        ) : null}
                        <span className="palette-label">
                          {it.hl ? <Hl text={it.hl} /> : <Marked text={it.label} q={g.id === 'goto' ? term : ''} />}
                          {it.where || it.tag ? <span className="glue">, </span> : stop}
                        </span>
                        {it.where ? (
                          <span className="palette-where">
                            <Crumbs text={it.where} />
                            {stop}
                          </span>
                        ) : it.tag ? (
                          <span className="palette-where palette-tag">
                            {it.tagPhone ? (
                              <>
                                <span className="say-wide">{it.tag}</span>
                                <span className="say-phone">{it.tagPhone}</span>
                              </>
                            ) : (
                              it.tag
                            )}
                            {stop}
                          </span>
                        ) : null}
                      </span>
                      {it.description ? (
                        <span className="palette-desc">
                          {it.description}
                        </span>
                      ) : null}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        {searching && !noDestination ? (
          <div className="palette-searching" role="status">
            <span className="spinner" aria-hidden="true" /> Looking in your records
          </div>
        ) : recordsFailed && !noDestination ? (
          <div className="palette-searching palette-failed" role="status">
            <Icon name="info" size={14} /> {failure}
            <button type="button" className="link-btn" onClick={retry}>
              Try again
            </button>
          </div>
        ) : null}
        <div className="palette-foot">
          <span className="palette-keys">
            <Kbd>↑</Kbd> <Kbd>↓</Kbd> to move
          </span>
          <span className="palette-keys">
            <Kbd>Enter</Kbd> to open
          </span>
          <span className="palette-keys">
            <Kbd>Esc</Kbd> to close
          </span>
          <span className="grow" />
          {/* What it searches, counting screens as Customize navigation does, then what is inside them. */}
          <span>{term ? 'Screens, tabs, settings and records' : `${SCREEN_COUNT} screens, ${DESTINATIONS.length - SCREEN_COUNT} tabs and settings`}</span>
        </div>
      </div>
    </div>
  );
}

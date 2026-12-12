import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, getToken, onUnauthorized, setToken } from './api';
import { Icon } from './components/Icon';
import { Logo, Wordmark } from './components/Logo';
import { draftTags, NoteEditor, type NoteDraft } from './components/NoteEditor';
import { Palette } from './components/Palette';
import { Dialog, ToastProvider, Tooltip, useToast } from './components/ui';
import { PHONE_QUERY, useHotkey, useMedia, useModal } from './hooks';
import { Link, navigate, onMove, useLocation, withQuery } from './router';
import { Access } from './screens/Access';
import { Agents } from './screens/Agents';
import { Ask } from './screens/Ask';
import { Capture } from './screens/Capture';
import { Commitments } from './screens/Commitments';
import { Connections } from './screens/Connections';
import { Graph } from './screens/Graph';
import { Import } from './screens/Import';
import { Library } from './screens/Library';
import { Login } from './screens/Login';
import { Operations } from './screens/Operations';
import { Overview } from './screens/Overview';
import { People } from './screens/People';
import { Projects } from './screens/Projects';
import { Review } from './screens/Review';
import { PAUSE_EVENT, Settings, type Pause } from './screens/Settings';
import { Today } from './screens/Today';
import { Start } from './screens/Start';
import { Setup } from './screens/Setup';
import { Watches } from './screens/Watches';
import { Sources } from './screens/Sources';
import { Voice } from './screens/Voice';
import { Evals } from './screens/Evals';
import { DocPress } from './screens/DocPress';
import { arrange, Glue, NavCountBadge, SidebarNav, useNavCounts, type SidebarPrefs, type SidebarState } from './components/Sidebar';
import { land, locate, noteVisit, PHONE_TAB_BAR, reveal, savedTabBar, saveTabBar, SCREENS, SECTIONS, where } from './destinations';
import type { RecordDetail, SessionState } from './types';
import { withoutGoogle } from './destinations'; // TensorSquare fork (docs/fork-ledger.md)
import { BRAND_HOME, inSquareNav, setSquareGoogle, squareAway, SquareAway, SquareModules, SQUARE_NO_BANK, squareNoBank, SquareNoBank, squareSignedOut, SquareTopTrail, useSquareArrival } from './square/square'; // TensorSquare fork (docs/fork-ledger.md)

type Theme = 'dark' | 'light';

function initialTheme(): Theme {
  const forced = new URLSearchParams(window.location.search).get('theme');
  if (forced === 'dark' || forced === 'light') return forced;
  // Remembered in this browser when it can be: storage that is blocked or full never keeps the app from opening (QC417-5).
  try {
    const saved = localStorage.getItem('tb.theme');
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    /* storage unavailable: the system's choice */
  }
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

export function App() {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem('tb.theme', theme);
    } catch {
      /* storage unavailable: kept until the page is reloaded */
    }
  }, [theme]);
  return (
    <ToastProvider>
      <Root theme={theme} onTheme={() => setTheme(theme === 'dark' ? 'light' : 'dark')} />
    </ToastProvider>
  );
}

function Root({ theme, onTheme }: { theme: Theme; onTheme: () => void }) {
  const [session, setSession] = useState<SessionState | null>(null);
  const [error, setError] = useState<string>();
  const toast = useToast();

  const probe = useCallback(() => {
    // The answer is about the session it was asked with: one that changed meanwhile (signed in again, here or in another
    // tab) is neither cleared nor replaced by it (QC343-3); the current one is asked about instead, so the screen never
    // waits on an answer it threw away (QC344-2).
    const ask = (attempt: number): void => {
      const sentWith = getToken();
      api
        .get<SessionState>('/session')
        .then((s) => {
          if (getToken() !== sentWith) return attempt < 5 ? ask(attempt + 1) : setError('Your session kept changing in another tab. Reload this page.');
          if (!s.authenticated && sentWith) setToken(null);
          if ((s as { google?: boolean }).google === false) (setSquareGoogle(false), withoutGoogle()); // TensorSquare fork (docs/fork-ledger.md)
          setSession(s);
          setError(undefined);
        })
        .catch((e: unknown) => {
          if (getToken() !== sentWith && attempt < 5) return ask(attempt + 1);
          setError(squareNoBank(e) ? SQUARE_NO_BANK : e instanceof ApiError ? e.message : String(e)); // TensorSquare fork (docs/fork-ledger.md)
        });
    };
    ask(0);
  }, []);
  useEffect(probe, [probe]);
  useEffect(
    () =>
      onUnauthorized(() => {
        setSession((s) => (s ? { ...s, authenticated: false } : s));
        toast('info', 'Your session ended. Sign in again.');
      }),
    [toast],
  );

  if (error === SQUARE_NO_BANK) return <SquareNoBank />; // TensorSquare fork (docs/fork-ledger.md)
  if (error) {
    return (
      <div className="login">
        <main className="login-card">
          <Wordmark />
          <h1>Can’t reach TensorBank</h1>
          <p className="muted">{error}</p>
          <button type="button" className="btn btn-primary btn-md full" onClick={probe}>
            Try again
          </button>
        </main>
      </div>
    );
  }
  if (!session) return <div className="boot" aria-busy="true" />;
  if (!session.authenticated) return squareSignedOut() ? null : <Login ownerExists={session.owner_exists} onSignedIn={probe} />; // TensorSquare fork (docs/fork-ledger.md)
  return <Shell session={session} theme={theme} onTheme={onTheme} onSignedOut={probe} />;
}

/**
 * A slim strip while automatic collection or AI work is paused (after a restore, or from Settings). Checked on each
 * screen change, and updated at once when Settings flips a switch. Hidden on Settings itself, where the switches are.
 */
function PauseBanner({ path, inert }: { path: string; inert: boolean }) {
  const [pause, setPause] = useState<Pause | null>(null);
  useEffect(() => {
    let live = true;
    api
      .get<{ pause: Pause }>('/settings')
      .then((s) => live && setPause(s.pause))
      .catch(() => {});
    const changed = (e: Event) => setPause((e as CustomEvent<Pause>).detail);
    window.addEventListener(PAUSE_EVENT, changed);
    return () => {
      live = false;
      window.removeEventListener(PAUSE_EVENT, changed);
    };
  }, [path]);
  if (!pause || (!pause.collection && !pause.ai) || path.startsWith('/settings')) return null;
  const what = pause.collection && pause.ai ? 'Automatic collection and AI work are paused.' : pause.collection ? 'Automatic collection is paused.' : 'AI work is paused.';
  return (
    <div className="pause-banner" role="status" inert={inert}>
      <Icon name="clock" size={14} />
      <span>
        <strong>{what}</strong> <span className="muted">{pause.collection ? 'Uploads, notes and app saves still work.' : 'Work waits in the queue until you resume.'}</span>
      </span>
      <Link to="/settings">Resume in Settings</Link>
    </div>
  );
}

/** Whether the screen's own heading has scrolled out of view in the content area (after a jump to a card, say). */
function useHeadingGone(href: string): boolean {
  const [gone, setGone] = useState(false);
  useEffect(() => {
    const main = document.getElementById('main');
    if (!main) return;
    const check = () => {
      const h = main.querySelector('h1');
      const top = main.getBoundingClientRect().top;
      // TensorSquare fork (docs/fork-ledger.md): a heading heard and not drawn (SquareHeading) can't scroll away.
      const drawn = !!h && h.getBoundingClientRect().height > 2;
      setGone(h && drawn ? h.getBoundingClientRect().bottom <= top + 4 : main.scrollTop > 120);
    };
    check();
    main.addEventListener('scroll', check, { passive: true });
    return () => main.removeEventListener('scroll', check);
  }, [href]);
  return gone;
}

/** Back to the top of the screen, with focus on its heading. */
function BackToTop() {
  const toTop = () => {
    const main = document.getElementById('main');
    main?.scrollTo({ top: 0 });
    const h = main?.querySelector<HTMLElement>('h1');
    if (!h) return;
    if (!h.hasAttribute('tabindex')) h.setAttribute('tabindex', '-1');
    h.focus({ preventScroll: true });
  };
  return (
    <button type="button" className="place-bar-top" onClick={toTop}>
      <Icon name="arrow-up" size={13} />
      Back to top
    </button>
  );
}

/** A place's steps, outermost first ("Operations › Schedules"): the separators drawn, and heard as commas. */
function Steps({ steps }: { steps: string[] }) {
  return (
    <>
      {steps.map((p, i) => (
        <span className="crumb" key={i}>
          {i ? <span className="sr-only">, </span> : null}
          {p}
        </span>
      ))}
    </>
  );
}

/**
 * Where you are, on a phone: once the screen's own heading has scrolled away (after a jump to a card, say), a slim bar
 * at the top of the content names the place ("Operations › Schedules") and offers the way back to the top.
 */
function PlaceBar({ href }: { href: string }) {
  const gone = useHeadingGone(href);
  const d = locate(href);
  if (!d) return null;
  const screen = SCREENS.find((s) => s.match(new URL(href, window.location.origin).pathname));
  return (
    <div className="place-bar-wrap">
      <div className="place-bar" hidden={!gone}>
        <Icon name={screen?.icon ?? d.icon} size={14} />
        <span className="place-bar-where">
          <Steps steps={where(d).split(' › ')} />
        </span>
        <BackToTop />
      </div>
    </div>
  );
}

/**
 * Where you are, on wide screens: always named at the start of the top bar, by the places on the way to it, the screen
 * and then the tab ("Operations › Workers"; the sidebar's section names are headings, not places); once the screen's own
 * heading has scrolled away, the way back to the top beside it.
 */
function TopPlace({ href }: { href: string }) {
  const gone = useHeadingGone(href);
  const d = locate(href);
  if (!d) return null;
  return (
    <div className="top-place">
      <p className="top-place-where">
        <Steps steps={where(d).split(' › ')} />
      </p>
      {gone ? <BackToTop /> : null}
    </div>
  );
}

/**
 * Opens the command palette: at the top of the sidebar on wide screens, in the top bar on a phone (one shows at a time).
 * Its name is what it does; where there is a keyboard, its shortcut is shown beside the name (drawn, so it is not part of
 * the name) and announced as its shortcut.
 */
function SearchButton({ className, onOpen, shortcut }: { className: string; onOpen: () => void; shortcut: boolean }) {
  return (
    <button type="button" className={`palette-trigger ${className}`} onClick={onOpen} aria-keyshortcuts={shortcut ? 'Control+K Meta+K' : undefined}>
      <Icon name="search" />
      <span className="grow palette-trigger-text">Search or jump to</span>
      {shortcut ? (
        <span className="palette-trigger-kbd" aria-hidden="true">
          <kbd className="kbd" data-keys="Ctrl K" />
        </span>
      ) : null}
    </button>
  );
}

function Shell({ session, theme, onTheme, onSignedOut }: { session: SessionState; theme: Theme; onTheme: () => void; onSignedOut: () => void }) {
  const loc = useLocation();
  const [palette, setPalette] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteError, setNoteError] = useState<string>();
  const [refreshKey, setRefreshKey] = useState(0);
  const toast = useToast();
  const phone = useMedia(PHONE_QUERY);
  useSquareArrival(); // TensorSquare fork (docs/fork-ledger.md)
  // The phone's tab bar: four screens the owner chose (Customize navigation), kept in this browser. The choice shows at
  // once whether or not the browser could keep it (QC420-4); if it couldn't (storage full or blocked), it lasts until the
  // page is reloaded, and the owner is told.
  const [tabBar, setTabBar] = useState(savedTabBar);
  const onTabBar = useCallback(
    (bar: string[] | null) => {
      setTabBar(bar ?? PHONE_TAB_BAR);
      if (!saveTabBar(bar)) toast('err', 'Tab bar changed, but this browser couldn’t keep it: it lasts until the page is reloaded.');
    },
    [toast],
  );
  // The sidebar as the owner arranged it. Customizing waits until it has loaded (an arrangement edited from the defaults
  // would overwrite the saved one), and a load that answers after a save is ignored.
  const [sidebar, setSidebar] = useState<SidebarState>({ status: 'loading' });
  const sidebarSaved = useRef(false);
  const loadSidebar = useCallback(() => {
    setSidebar({ status: 'loading' });
    api
      .get<{ sidebar: SidebarPrefs | null }>('/ui/sidebar')
      .then((r) => {
        if (!sidebarSaved.current) setSidebar({ status: 'ready', prefs: r.sidebar });
      })
      .catch(() => {
        if (!sidebarSaved.current) setSidebar({ status: 'failed' });
      });
  }, []);
  useEffect(loadSidebar, [loadSidebar]);
  // The counts on Review and Operations (the sidebar's rows, the phone's tab bar and Menu).
  const counts = useNavCounts(loc.path);
  const arranged = useMemo(() => arrange(SCREENS.filter((n) => inSquareNav(n.to)), sidebar.status === 'ready' ? sidebar.prefs : null), [sidebar]); // TensorSquare fork (docs/fork-ledger.md)
  const onSidebarSaved = useCallback((prefs: SidebarPrefs | null) => {
    sidebarSaved.current = true;
    setSidebar({ status: 'ready', prefs });
  }, []);
  // The one shortcut that works over the palette (the rest wait while it is open: hooks.ts useModal): it closes it.
  useHotkey(
    (e) => (e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey),
    (e) => {
      e.preventDefault();
      // Not over a dialog (New note, Customize…): everything outside it is inert, the palette too.
      if (!palette && document.querySelector('dialog[open]')) return;
      setMenu(false);
      setPalette((p) => !p);
    },
    true,
    { overModal: true },
  );
  // The phone's navigation drawer (below 900px the sidebar folds into a Menu button). Closes on Escape, on the scrim,
  // and when a screen is chosen; focus goes back to the Menu button.
  const [menu, setMenu] = useState(false);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const drawer = useRef<HTMLDivElement>(null);
  // Modal, as the palette and every dialog are (QC419-1): it covers the screen, so the screen's shortcuts wait while it is
  // open (Review's x would reject the record under it) and the content under it is inert (focus never goes there). Only a
  // phone draws it: a window widened past 900px closes it.
  const menuShown = menu && phone;
  useModal(menuShown);
  useEffect(() => {
    if (!phone) setMenu(false);
  }, [phone]);
  const closeMenu = useCallback((refocus: boolean) => {
    setMenu(false);
    if (refocus) menuBtn.current?.focus();
  }, []);
  // The palette opens with the Menu closed, from every place it opens (QC420-1): the top bar's Search too, which shows
  // over an open Menu. A place chosen in it may be on the screen already (another tab, a record in the Library), where
  // only the query changes and the Menu (closed when the screen changes) would stay over it.
  const openPalette = useCallback(() => {
    setMenu(false);
    setPalette(true);
  }, []);
  useEffect(() => {
    if (!menu) return;
    // Focus starts on the menu's first tile, Search, then its screens: what it is opened for (the account controls are
    // at its foot).
    const d = drawer.current;
    const shown = (sel: string) => Array.from(d?.querySelectorAll<HTMLElement>(sel) ?? []).find((e) => e.offsetParent !== null);
    const first = shown('.nav-search-row') ?? shown('.nav-list a.nav') ?? shown('a, button');
    first?.focus({ focusVisible: true } as FocusOptions);
    // Opened by a tap, the browser may draw no ring on it; it gets one anyway, so it is clear where focus is.
    if (first && !first.matches(':focus-visible')) {
      first.classList.add('focus-shown');
      first.addEventListener('blur', () => first.classList.remove('focus-shown'), { once: true });
    }
    const onKey = (e: KeyboardEvent) => {
      // Escape in a dialog opened from the menu (Customize) closes only the dialog.
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) closeMenu(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menu, closeMenu]);
  // Closed when the screen changes, and on every move the owner makes, to the screen already shown too (another of its
  // tabs, a record in the Library: QC420-1), whatever made it (the palette, a link, a button, Back).
  useEffect(() => setMenu(false), [loc.path]);
  useEffect(() => onMove(() => setMenu(false)), []);
  // Another screen opens at its top (the content area scrolls, and would otherwise keep the last screen's place).
  useLayoutEffect(() => {
    document.getElementById('main')?.scrollTo({ top: 0 });
  }, [loc.path]);
  // Remembered for the palette's "Recently visited" (this browser only). A place chosen in the palette takes focus.
  useEffect(() => {
    land();
    if (!loc.query.get('show')) noteVisit(loc.href);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loc.href]);
  // ?show=<heading>: a link to a card (the palette, Today's signposts). Scroll to it once drawn, then tidy the address.
  // On a phone, a screen reached from the menu marks Menu as where you are.
  const onMenuScreen = !tabBar.some((to) => SCREENS.find((x) => x.to === to)!.match(loc.path));
  // Menu's description names it, for screen readers (Menu is marked current).
  const menuScreen = onMenuScreen ? (SCREENS.find((x) => x.match(loc.path))?.label ?? (loc.path.startsWith('/start') ? 'Get started' : undefined)) : undefined;
  // On a phone, a screen reached from the menu says where in the menu it is listed ("In the Menu, under Bring in"),
  // above its own heading; a tab-bar screen needs no line (its tab is lit, and the heading names it).
  const place = (() => {
    const sc = SCREENS.find((x) => x.match(loc.path));
    if (!sc || !onMenuScreen) return undefined;
    // A screen the owner added to Daily is listed there; one of Daily's own moved out, under the section it folds into.
    const listedIn = arranged.daily.some((x) => x.to === sc.to) ? 'daily' : (arranged.rest.find((x) => x.to === sc.to)?.section ?? sc.section);
    const section = SECTIONS.find((s) => s.id === listedIn);
    return section ? `In the Menu, under ${section.label}` : 'In the Menu';
  })();
  // Menu's dot also says something new waits on a counted screen that only the Menu lists.
  const menuNews = SCREENS.filter((x) => counts[x.to]?.fresh && !tabBar.includes(x.to)).map((x) => x.label);
  const show = loc.query.get('show');
  useEffect(() => {
    if (!show) return;
    reveal(show);
    navigate(withQuery(loc, { show: null }), { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show, loc.href]);

  const openNote = useCallback(() => {
    setNoteError(undefined);
    setNoteOpen(true);
  }, []);

  // One note at a time: a second call while one is being saved does nothing (no duplicate records).
  const creating = useRef(false);
  const createNote = async (d: NoteDraft) => {
    if (creating.current) return;
    creating.current = true;
    setNoteBusy(true);
    setNoteError(undefined);
    try {
      const out = await api.post<RecordDetail>('/records', {
        title: d.title,
        body_md: d.body_md,
        project: d.project.trim() || null,
        type: d.type.trim() || 'note',
        tags: draftTags(d.tags),
      });
      setNoteOpen(false);
      setRefreshKey((k) => k + 1);
      toast('ok', 'Note saved');
      navigate(`/library?r=${encodeURIComponent(out.record.id)}`);
    } catch (e) {
      setNoteError(e instanceof ApiError ? e.message : String(e));
    } finally {
      creating.current = false;
      setNoteBusy(false);
    }
  };

  const signOut = async () => {
    const sentWith = getToken();
    try {
      await api.del('/session');
    } catch {
      /* already gone */
    }
    // Only the session this signed out: one started meanwhile (another tab signed in) stays, and the probe finds it
    // (QC347-4).
    if (getToken() === sentWith) setToken(null);
    onSignedOut();
  };

  let screen;
  if (loc.path === '/') screen = <Today refreshKey={refreshKey} />;
  else if (loc.path.startsWith('/capture')) screen = <Capture />;
  else if (loc.path.startsWith('/start')) screen = <Start />;
  else if (loc.path.startsWith('/setup')) screen = <Setup />;
  else if (loc.path.startsWith('/overview')) screen = <Overview refreshKey={refreshKey} />;
  else if (loc.path.startsWith('/ask')) screen = <Ask />;
  else if (loc.path.startsWith('/library')) screen = <Library onNewNote={openNote} refreshKey={refreshKey} />;
  else if (loc.path.startsWith('/review')) screen = <Review />; // its lane and filter follow the address (QC417-7)
  else if (loc.path.startsWith('/commitments')) screen = <Commitments />;
  else if (loc.path.startsWith('/people')) screen = <People />;
  else if (loc.path.startsWith('/voice')) screen = <Voice />;
  else if (loc.path.startsWith('/watching')) screen = <Watches />;
  else if (loc.path.startsWith('/sources')) screen = <Sources />;
  else if (loc.path.startsWith('/docpress')) screen = <DocPress />;
  else if (loc.path.startsWith('/import')) screen = <Import />;
  else if (loc.path.startsWith('/graph')) screen = <Graph theme={theme} />;
  else if (loc.path.startsWith('/projects')) screen = <Projects />;
  else if (loc.path.startsWith('/connections')) screen = <Connections />;
  else if (loc.path.startsWith('/agents')) screen = <Agents />;
  else if (loc.path.startsWith('/access')) screen = <Access />;
  else if (loc.path.startsWith('/operations')) screen = <Operations />;
  else if (loc.path.startsWith('/evals/')) {
    const task = decodeURIComponent(loc.path.split('/')[2] ?? '');
    screen = <Evals key={task} task={task} />;
  }
  else if (loc.path.startsWith('/settings')) screen = <Settings />;
  else
    screen = (
      <div className="page">
        <h1>Not found</h1>
        <p className="muted">
          <Link to="/">Back to Today</Link>
        </p>
      </div>
    );
  if (squareAway(loc.path)) screen = <SquareAway to={squareAway(loc.path)!} />; // TensorSquare fork (docs/fork-ledger.md)

  const brand = (
    <div className="rail-top">
      <Link to={BRAND_HOME} className="brand" /* TensorSquare fork (docs/fork-ledger.md) */>
        <Logo size={22} />
        <span className="brand-name">TensorBank</span>
      </Link>
      <span className="private-pill" title="Private: the admin GUI listens on 127.0.0.1 (loopback) only">
        <Icon name="shield" size={13} />
        <span>Private</span>
      </span>
    </div>
  );
  // Keyboard focus reaches the ways to move about before the content they lead to. On wide screens the sidebar comes
  // first, with the name at its top. On a phone the name sits in the top bar, before search and the bar's buttons; the
  // navigation (the tab bar, drawn at the foot of the screen, and the menu it opens) follows the top bar, so its tabs and
  // Menu are a few Tab presses from the top, and the content comes after them.
  const nav = (
    <nav className={menu ? 'rail menu-open' : 'rail'} aria-label="Main">
      {phone ? null : brand}
      <SearchButton className="rail-search" onOpen={openPalette} shortcut={!phone} />
      <div className="nav-drawer" id="nav-drawer" ref={drawer}>
        <SidebarNav
          nav={SCREENS.filter((n) => inSquareNav(n.to))} // TensorSquare fork (docs/fork-ledger.md)
          state={sidebar}
          path={loc.path}
          inBar={tabBar}
          counts={counts}
          onTabBar={onTabBar}
          onSaved={onSidebarSaved}
          onRetry={loadSidebar}
          onNavigate={() => setMenu(false)}
          onSearch={openPalette}
          account={
            <span className="drawer-account-who" title={`Signed in as ${session.username}`}>
              <Icon name="user" size={14} />
              <strong>{session.username}</strong>
            </span>
          }
          onSignOut={() => void signOut()}
          foot={<span className="rail-meta">v{session.version}</span>}
        />
      </div>
      {/* The phone's tab bar: four screens one tap away (the most used, unless the owner chose others), and Menu for everything else. */}
      <div className="tabbar">
        {tabBar.map((to) => {
          const s = SCREENS.find((x) => x.to === to)!;
          const current = s.match(loc.path) && !menu;
          return (
            <Link key={to} to={to} className={current ? 'tabbar-item active' : 'tabbar-item'} aria-current={current ? 'page' : undefined} onClick={() => setMenu(false)}>
              <Icon name={s.icon} size={20} />
              <span>
                {s.label}
                {counts[to]?.n ? <Glue /> : null}
              </span>
              <NavCountBadge count={counts[to]} className="tabbar-count" short />
            </Link>
          );
        })}
        <button
          ref={menuBtn}
          type="button"
          className={menu || onMenuScreen ? 'tabbar-item active' : 'tabbar-item'}
          aria-expanded={menu}
          aria-controls="nav-drawer"
          aria-current={onMenuScreen && !menu ? 'true' : undefined}
          aria-describedby={menuScreen ? 'menu-here' : undefined}
          onClick={() => (menu ? closeMenu(false) : setMenu(true))}
        >
          <Icon name={menu ? 'x' : 'menu'} size={20} />
          <span>Menu</span>
          {sidebar.status === 'failed' || menuNews.length ? <span className="tabbar-dot" aria-hidden="true" /> : null}
          {menuNews.length ? <span className="sr-only">, new in {menuNews.join(' and ')}</span> : null}
        </button>
        {menuScreen ? (
          <span className="sr-only" id="menu-here">
            Current screen: {menuScreen}
          </span>
        ) : null}
      </div>
    </nav>
  );

  return (
    <div className="shell">
      <a className="skip" href="#main">
        Skip to content
      </a>
      {phone ? null : nav}
      <div className="main-col">
        <header className="topbar">
          <SquareModules /> {/* TensorSquare fork (docs/fork-ledger.md) */}
          {phone ? brand : null}
          <SearchButton className="topbar-search" onOpen={openPalette} shortcut={!phone} />
          {phone ? null : <TopPlace href={loc.href} />}
          {phone ? null : <SquareTopTrail />} {/* TensorSquare fork (docs/fork-ledger.md) */}
          <span className="grow" />
          <Tooltip side="bottom" label="New note" tip="Saved as a record; it opens in the Library.">
            <button type="button" className="icon-btn" onClick={openNote} aria-label="New note">
              <Icon name="plus" />
            </button>
          </Tooltip>
          <Tooltip side="bottom" label={theme === 'dark' ? 'Light theme' : 'Dark theme'} tip="Remembered in this browser.">
            <button type="button" className="icon-btn" onClick={onTheme} aria-label={theme === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme'}>
              <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
            </button>
          </Tooltip>
          <span className="user-chip" title="Signed in as the owner">
            <Icon name="user" size={14} />
            {session.username}
          </span>
          <Tooltip side="bottom" label="Sign out">
            <button type="button" className="icon-btn signout-btn" onClick={() => void signOut()} aria-label="Sign out">
              <Icon name="logout" />
            </button>
          </Tooltip>
        </header>
        {phone ? nav : null}
        <PauseBanner path={loc.path} inert={menuShown} />
        <main id="main" className="content" tabIndex={-1} inert={menuShown}>
          {phone ? <PlaceBar href={loc.href} /> : null}
          {place ? (
            <p className="phone-where">
              <Icon name="menu" size={13} /> {place}
            </p>
          ) : null}
          {screen}
        </main>
      </div>
      <Palette
        open={palette}
        onClose={() => setPalette(false)}
        onNewNote={openNote}
        screens={arranged.placed}
        tabBar={tabBar}
      />
      <Dialog open={noteOpen} onClose={() => setNoteOpen(false)} title="New note" wide>
        <NoteEditor
          initial={{ title: '', body_md: '', project: '', type: 'note', tags: '', note: '' }}
          submitLabel="Save note"
          busy={noteBusy}
          error={noteError}
          onCancel={() => setNoteOpen(false)}
          onSubmit={(d) => void createNote(d)}
        />
      </Dialog>
    </div>
  );
}

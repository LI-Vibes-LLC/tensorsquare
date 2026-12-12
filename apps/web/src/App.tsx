import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BankMark, HallMark, Link, navigate, onMove, rememberedRoute, Shell, SquareMark, useLocation, withQuery, type ModuleDef } from '@tensorsquare/shell';
import { Icon, PHONE_QUERY, readText, Skeleton, ToastProvider, Tooltip, useHotkey, useMedia, useModal, useToast, writeStored } from '@tensorsquare/ui';
import { api, ApiError, onUnauthorized, sessionTag, setCsrf } from './api';
import { hallAllowedHere, hallOn, setFeatures, SESSION_EVENT } from './features';
import { Palette } from './components/Palette';
import { arrange, Glue, NavCountBadge, SidebarNav, toPrefs, useNavCounts, type Counts, type NavPrefs, type NavState } from './components/Sidebar';
import { arriving, HALL_PHONE_TABS, HALL_SCREENS, land, landFromMenu, locate, noteVisit, PHONE_TAB_BAR, reveal, savedTabBar, saveTabBar, SCREENS, sectionLabel, setPlacement, showFocus, where, type Destination, type SectionId } from './destinations';
import { navQueue, type NavOp, type NavRead } from './navQueue';
import { forgetDrafts, useApi } from './hooks';
import { Trail, usePageTrail } from './components/Wayfinding';
import { RosterProvider } from './roster';
import { Activity } from './screens/Activity';
import { Schedules } from './screens/Schedules';
import { Agents } from './screens/Agents';
import { BankPlaceholder } from './screens/BankPlaceholder';
import { Invites } from './screens/Invites';
import { Roads } from './screens/Roads';
import { Presence } from './screens/Presence';
import { Publish } from './screens/Publish';
import { ChangeCard } from './screens/HelpSettings';
import { Handoffs } from './screens/Handoffs';
import { AgentChanges } from './screens/AgentChanges';
import { Connections } from './screens/Connections';
import { Conversations } from './screens/Conversations';
import { EnterSecret } from './screens/EnterSecret';
import { OAuthGoogle } from './screens/OAuthGoogle';
import { OAuthConsent } from './screens/OAuthApps';
import { Login } from './screens/Login';
import { Setup } from './screens/Setup';
import { SetupPlaces } from './screens/SetupPlaces';
import { Placeholder } from './screens/Placeholder';
import { Settings } from './screens/Settings';
import { ConfirmGate, ConfirmPage } from './screens/Passkeys';
import { Today } from './screens/Today';
import { Work } from './screens/Work';
import type { SessionState } from './types';

type Theme = 'dark' | 'light';
export const PAUSE_EVENT = 'ts:pause';

function initialTheme(): Theme {
  const q = new URLSearchParams(window.location.search).get('theme');
  if (q === 'dark' || q === 'light') return q;
  // Remembered in this browser when it can be: storage that is blocked or full never keeps the app from opening
  // (TensorBank's QC417-5).
  const saved = readText('ts.theme');
  return saved === 'light' || saved === 'dark' ? saved : 'dark';
}

export function App() {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  // The choice shows at once; if this browser can't keep it, it lasts until the page is reloaded, and the owner is told
  // once (Root).
  const [themeKept, setThemeKept] = useState(true);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    setThemeKept(writeStored('ts.theme', theme));
  }, [theme]);
  return (
    <ToastProvider>
      <Root theme={theme} themeKept={themeKept} onTheme={() => setTheme(theme === 'dark' ? 'light' : 'dark')} />
    </ToastProvider>
  );
}

function Root({ theme, themeKept, onTheme }: { theme: Theme; themeKept: boolean; onTheme: () => void }) {
  const [session, setSession] = useState<SessionState | null>(null);
  const [error, setError] = useState<string>();
  // A setup or reset link opened (/setup#tssu_… or #tssr_…), kept once Setup takes the token out of the address (QC1-5
  // of S1): a reset link opens the reset even in a browser still signed in.
  const [linkVisit, setLinkVisit] = useState(() => window.location.pathname === '/setup' && /^#tss[ur]_/.test(window.location.hash));
  const toast = useToast();
  const told = useRef(false);
  useEffect(() => {
    if (themeKept || told.current) return;
    told.current = true;
    toast('info', 'Theme changed, but this browser couldn’t keep it: it lasts until the page is reloaded.');
  }, [themeKept, toast]);

  const probe = useCallback(() => {
    api
      .get<SessionState>('/session')
      .then((s) => {
        setCsrf(s.csrf);
        // Drafts kept in this tab (hooks.ts useDraft): signed out, none stays; signed in, only this sign-in's (QC2-3).
        forgetDrafts(s.authenticated ? sessionTag() : null);
        setFeatures(s.features);
        setSession(s);
        setError(undefined);
      })
      .catch((e: unknown) => setError(e instanceof ApiError ? e.message : String(e)));
  }, []);
  useEffect(probe, [probe]);
  // Read again when a feature changes (TensorHall switched on or off: its tab comes or goes).
  useEffect(() => {
    window.addEventListener(SESSION_EVENT, probe);
    return () => window.removeEventListener(SESSION_EVENT, probe);
  }, [probe]);
  useEffect(
    () =>
      onUnauthorized(() => {
        setCsrf(null);
        forgetDrafts();
        setSession((s) => (s ? { ...s, authenticated: false, csrf: null } : s));
        toast('info', 'Your session ended. Sign in again.');
      }),
    [toast],
  );

  if (error) {
    return (
      <div className="login">
        <main className="login-card">
          <h1>Can’t reach your Square</h1>
          <p className="muted">{error}</p>
          <button type="button" className="btn btn-primary btn-md full" onClick={probe}>
            Try again
          </button>
        </main>
      </div>
    );
  }
  if (!session) return <div className="boot" aria-busy="true" />;
  // A setup link (/setup#token; ops/setup.ts): the page says so if it can't be used (the Square has an owner, say).
  // Signed in, /setup is the Setup page (screens/SetupPlaces.tsx).
  if (linkVisit || (!session.authenticated && window.location.pathname === '/setup'))
    return (
      <Setup
        onDone={() => {
          setLinkVisit(false);
          probe();
        }}
      />
    );
  if (!session.authenticated) return <Login onSignedIn={probe} />;
  return (
    <RosterProvider>
      <Signed session={session} theme={theme} onTheme={onTheme} onSignedOut={probe} />
    </RosterProvider>
  );
}

function PauseBanner({ paused, inert }: { paused: boolean; inert: boolean }) {
  if (!paused) return null;
  return (
    <div className="pause-banner" role="status" inert={inert}>
      <Icon name="pause" size={14} />
      <span>
        <strong>Everything is paused.</strong> <span className="muted">No agent can send or receive until you resume.</span>
      </span>
      <Link to="/settings?show=pause">Resume in Settings</Link>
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
      setGone(h ? h.getBoundingClientRect().bottom <= top + 4 : main.scrollTop > 120);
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
    showFocus(h);
  };
  return (
    <button type="button" className="place-bar-top" onClick={toTop}>
      <Icon name="arrow-up" size={13} />
      Back to top
    </button>
  );
}

/** A place's steps, outermost first ("Agents and access › Schedules"): the separators drawn, and heard as commas. */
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

/** The steps of where you are. The Square shows /bank only while no TensorBank is installed (once it is, /bank is the
 * Bank's own app); its page then keeps the place the switch or a link was for ("TensorBank › Library"), so the place is
 * not lost, and the app alone where the address names none. */
function placeSteps(href: string, d: Destination | null): string[] {
  const p = new URL(href, window.location.origin).pathname;
  const bank = p === '/bank' || p.startsWith('/bank/');
  const hall = (p === '/hall' || p.startsWith('/hall/')) && hallOn();
  if (!d) return bank ? ['TensorBank'] : hall ? ['TensorHall'] : [];
  return where(d).split(' › ');
}

/**
 * Where you are, on a phone: once the screen's own heading has scrolled away (after a jump to a card, say), a slim bar at
 * the top of the content names the place and offers the way back to the top.
 */
function PlaceBar({ href }: { href: string }) {
  const gone = useHeadingGone(href);
  const d = locate(href);
  const page = usePageTrail();
  // A page inside a place is named by the same steps as its line above the heading (Wayfinding.tsx).
  const steps = page ? page.map((c) => c.label) : placeSteps(href, d);
  if (!steps.length) return null;
  const screen = SCREENS.find((s) => s.match(new URL(href, window.location.origin).pathname));
  return (
    <div className="place-bar-wrap">
      <div className="place-bar" hidden={!gone}>
        <Icon name={screen?.icon ?? d?.icon ?? 'database'} size={14} />
        <span className="place-bar-where">
          <Steps steps={steps} />
        </span>
        <BackToTop />
      </div>
    </div>
  );
}

/**
 * Where you are, on wide screens: named after the apps in the top bar, by the same path as the palette and Today
 * ("Agents and access › Connections"); once the screen's own heading has scrolled away, the way back to the top beside it.
 * On a page inside a place (one agent, one card, one feed's records) the same path goes on down to the page, each place
 * on the way a link: the one way back (Wayfinding.tsx), so no second path is drawn over the page's heading.
 */
function TopPlace({ href }: { href: string }) {
  const gone = useHeadingGone(href);
  const d = locate(href);
  const steps = placeSteps(href, d);
  const page = usePageTrail();
  if (!steps.length) return null;
  return (
    <div className="top-place">
      {page ? (
        <Trail lead={d?.app === 'square' && d.section ? steps[0] : null} steps={page} className="top-place-where top-place-trail" />
      ) : (
        <p className="top-place-where">
          <Steps steps={steps} />
        </p>
      )}
      {gone ? <BackToTop /> : null}
    </div>
  );
}

/**
 * Opens the command palette: at the top of the sidebar on wide screens, in the top bar on a phone (one shows at a time).
 * Its name is what it does; where there is a keyboard, its shortcut is shown beside the name (drawn, so it is not part of
 * the name) and announced as its shortcut.
 */
function SearchButton({ className, onOpen, shortcut, short }: { className: string; onOpen: () => void; shortcut: boolean; short?: boolean }) {
  // On a phone the apps' whole names come first in the top bar, so search shows its first word, never a cut name;
  // it is still called by its whole name.
  return (
    <button type="button" className={`palette-trigger ${className}`} onClick={onOpen} aria-keyshortcuts={shortcut ? 'Control+K Meta+K' : undefined} aria-label={short ? 'Search or jump to' : undefined}>
      <Icon name="search" />
      <span className="grow palette-trigger-text">{short ? 'Search' : 'Search or jump to'}</span>
      {shortcut ? (
        <span className="palette-trigger-kbd" aria-hidden="true">
          <kbd className="kbd" data-keys="Ctrl K" />
        </span>
      ) : null}
    </button>
  );
}

const MODULES: ModuleDef[] = [
  { id: 'square', name: 'TensorSquare', mark: <SquareMark size={14} />, base: '/' },
  // The Bank's own app: its Library when it was never opened in this session.
  { id: 'bank', name: 'TensorBank', mark: <BankMark size={14} />, base: '/bank', home: '/bank/library' },
];
/** TensorHall (H0): the third app, last ("Square | Bank | Hall"), only while the Hall is on. Part of this app. */
const HALL_MODULE: ModuleDef = { id: 'hall', name: 'TensorHall', mark: <HallMark size={14} />, base: '/hall' };
const modulesNow = (): ModuleDef[] => (hallOn() ? [...MODULES, HALL_MODULE] : MODULES);

// TensorHall's screens: their own chunk, loaded the first time the Hall is opened.
const HallScreens = lazy(() => import('./hall/HallScreens'));

const isHallPath = (p: string) => p === '/hall' || p.startsWith('/hall/');

/** A Hall address while the Hall is off (switched off in another tab, say): what that means, and where it is turned on. */
function HallOff() {
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>TensorHall is off</h1>
        </div>
      </div>
      <div className="empty">
        <div className="empty-icon">
          <Icon name="pause" size={22} />
        </div>
        <div className="empty-title">Its screens are hidden while it is off</div>
        <div className="empty-body">It still records numbers only (never what anyone says), so it has history when you turn it on again.</div>
        <div className="empty-action">
          <Link to="/settings?show=hall" className="btn btn-primary btn-md">
            Turn it on in Settings
          </Link>
        </div>
      </div>
    </div>
  );
}

/** While the Hall's chunk loads (the first time it is opened in this page). */
function HallLoading() {
  return (
    <div className="page">
      <Skeleton lines={6} />
    </div>
  );
}

/** The browser tab says which app it is: TensorHall's name and mark on its screens, the Square's elsewhere. */
function useAppTab(hall: boolean): void {
  useEffect(() => {
    document.title = hall ? 'TensorHall' : 'TensorSquare';
    const svg = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]');
    const png = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/png"]');
    if (svg) svg.href = hall ? '/brand/tensorhall-favicon.svg' : '/favicon.svg';
    if (png) {
      png.href = hall ? '/brand/tensorhall-favicon-48.png' : '/brand/tensorsquare-icon-simple-dark.png';
      png.setAttribute('sizes', hall ? '48x48' : '1024x1024');
    }
  }, [hall]);
}

function Signed({ session, theme, onTheme, onSignedOut }: { session: SessionState; theme: Theme; onTheme: () => void; onSignedOut: () => void }) {
  const loc = useLocation();
  // TensorHall (H0): its screens, rail and browser tab while it is on; its tab in the app switch.
  const hallHere = isHallPath(loc.path) && hallOn();
  const modules = modulesNow();
  useAppTab(hallHere);
  const [palette, setPalette] = useState(false);
  const toast = useToast();
  const phone = useMedia(PHONE_QUERY);
  // Counts only (no message content): the rail polls this on every screen, refreshed as agents talk.
  const counts = useApi<Counts & { presence?: string; paused: boolean }>('/counts', { pollMs: 10_000 });
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (counts.data) setPaused(counts.data.paused);
  }, [counts.data]);
  useEffect(() => {
    const on = (e: Event) => setPaused((e as CustomEvent<boolean>).detail);
    window.addEventListener(PAUSE_EVENT, on);
    return () => window.removeEventListener(PAUSE_EVENT, on);
  }, []);

  // The phone's tab bar: four screens the owner chose (Customize navigation), kept in this browser. The choice shows at
  // once whether or not the browser could keep it (TensorBank's QC420-4); if it couldn't, it lasts until the page is
  // reloaded, and the owner is told.
  const [tabBar, setTabBar] = useState(savedTabBar);
  const onTabBar = useCallback(
    (bar: string[] | null) => {
      setTabBar(bar ?? PHONE_TAB_BAR);
      if (!saveTabBar(bar)) toast('err', 'Tab bar changed, but this browser couldn’t keep it: it lasts until the page is reloaded.');
    },
    [toast],
  );

  // The navigation as the owner arranged it (/ui/nav). Customizing waits until it has loaded (an arrangement edited from
  // the defaults would overwrite the saved one), and a load that answers after a save is ignored.
  const [nav, setNav] = useState<NavState>({ status: 'loading' });
  const navSaved = useRef(false);
  // Every write of the arrangement goes through one queue (navQueue.ts: QC77-6, QC80-4, QC81-2, QC81-3), made from the
  // arrangement as the Square last confirmed it. The count of changes made elsewhere that this tab has learnt of is
  // state too, for Customize to read as it opens.
  const [navOutside, setNavOutside] = useState(0);
  const navQ = useRef<ReturnType<typeof navQueue> | null>(null);
  navQ.current ??= navQueue({
    get: () => api.get<NavRead>('/ui/nav'),
    put: (body, rev) => api.put<NavRead>('/ui/nav', { nav: body, ...(rev === undefined ? {} : { expected_rev: rev }) }),
    fold: (p, folded) => {
      const here = arrange(SCREENS, p);
      return toPrefs(here.all.map((n) => n.to), here.daily.map((n) => n.to), folded);
    },
    conflict: () => new ApiError(409, 'CONFLICT', 'Your navigation was changed in another tab or browser. It has been reloaded here: open Customize again to change it.'),
    isConflict: (e) => e instanceof ApiError && e.status === 409,
    changedElsewhere: setNavOutside,
  });
  const loadNav = useCallback(() => {
    setNav({ status: 'loading' });
    api
      .get<NavRead>('/ui/nav')
      .then((r) => {
        if (navSaved.current) return;
        navQ.current!.loaded(r);
        setNav({ status: 'ready', prefs: r.nav });
      })
      .catch(() => {
        if (!navSaved.current) setNav({ status: 'failed' });
      });
  }, []);
  useEffect(loadNav, [loadNav]);
  const prefs = nav.status === 'ready' ? nav.prefs : null;
  const arranged = useMemo(() => arrange(SCREENS, prefs), [prefs]);
  // Paths everywhere name a screen's section as the owner placed it (destinations.ts trail).
  setPlacement(arranged.placed);
  // Only the latest write's answer is shown, so an older write's answer never replaces a newer arrangement; a write
  // refused as changed elsewhere shows what the Square holds now.
  const writeNav = useCallback((op: NavOp) => {
    navSaved.current = true;
    const q = navQ.current!;
    const write = q.write(op);
    return {
      latest: write.latest,
      done: write.kept.then(
        (out) => {
          if (write.latest()) setNav({ status: 'ready', prefs: out.nav });
          return out.nav;
        },
        (e: unknown) => {
          if (write.latest() && e instanceof ApiError && e.status === 409) setNav({ status: 'ready', prefs: q.current().prefs });
          throw e;
        },
      ),
    };
  }, []);
  // Customize's Save and Reset: shown once kept (its dialog waits for the answer, and says if it failed).
  const onNavSave = useCallback((p: NavPrefs | null, base: number) => writeNav({ set: p, base }).done, [writeNav]);
  // A section folded or opened: shown at once, then kept on the Square.
  const onFolded = useCallback(
    (folded: SectionId[]) => {
      const next = toPrefs(arranged.all.map((n) => n.to), arranged.daily.map((n) => n.to), folded);
      setNav({ status: 'ready', prefs: next });
      const write = writeNav({ fold: folded });
      write.done.catch((e: unknown) => {
        if (write.latest()) toast('err', `Changed here, but your Square couldn’t keep it: ${e instanceof Error ? e.message : String(e)}`);
      });
    },
    [arranged, toast, writeNav],
  );
  const navCounts = useNavCounts(loc.path, counts.data);

  // The phone's Menu (below 900px the sidebar folds into it). Closes on Escape, on any move, and when a screen is chosen;
  // focus goes back to the Menu button.
  const [menu, setMenu] = useState(false);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const drawer = useRef<HTMLDivElement>(null);
  // Modal, as the palette and every dialog are (TensorBank's QC419-1): it covers the screen, so the screen's shortcuts
  // wait while it is open (Today's x would stop the held message under it) and the content under it is inert. Only a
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
  // The palette opens with the Menu closed, from every place it opens (TensorBank's QC420-1).
  const openPalette = useCallback(() => {
    setMenu(false);
    setPalette(true);
  }, []);
  // The one shortcut that works over the palette (the rest wait while it is open): it closes it. Never over a dialog
  // (Add an agent, Customize…): everything outside it is inert, the palette too.
  useHotkey(
    (e) => (e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey),
    (e) => {
      e.preventDefault();
      if (!palette && document.querySelector('dialog[open]')) return;
      setMenu(false);
      setPalette((p) => !p);
    },
    true,
    { overModal: true },
  );
  // Read when the Menu opens (not a reason to move focus again while it is open).
  const navFailed = useRef(false);
  navFailed.current = nav.status === 'failed';
  useEffect(() => {
    if (!menu) return;
    // Focus starts on the menu's first screen: what it is opened for (search is the top bar's, right above it). When the
    // saved Menu didn't load, on its Retry first, heard with the notice (Sidebar.tsx), so that is not missed.
    const d = drawer.current;
    const shown = (sel: string) => Array.from(d?.querySelectorAll<HTMLElement>(sel) ?? []).find((e) => e.offsetParent !== null);
    const first = (navFailed.current ? shown('.nav-retry') : undefined) ?? shown('.nav-list a.nav') ?? shown('a, button');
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
  // tabs), whatever made it (the palette, a link, a button, Back and Forward).
  useEffect(() => setMenu(false), [loc.path]);
  useEffect(() => onMove(() => setMenu(false)), []);
  // Another screen opens at its top (the content area scrolls, and would otherwise keep the last screen's place).
  const firstPath = useRef(true);
  useLayoutEffect(() => {
    // Not on the first screen of this page: the shell may be putting the Square back where it was left (Shell.tsx).
    if (firstPath.current) {
      firstPath.current = false;
      return;
    }
    document.getElementById('main')?.scrollTo({ top: 0 });
  }, [loc.path]);
  // Remembered for the palette's "Recently visited" (this browser only). A place chosen in the palette takes focus; so
  // does another screen however it was opened (a link, the sidebar, a signpost, Back), at its heading, so the keyboard
  // and a screen reader start where the new screen does. Not the first screen of this page, and not a card asked for
  // (?show=), which takes focus itself.
  const lastPath = useRef(loc.path);
  useEffect(() => {
    if (lastPath.current !== loc.path) {
      lastPath.current = loc.path;
      if (!loc.query.get('show')) arriving();
    }
    land();
    if (!loc.query.get('show')) noteVisit(loc.href);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loc.href]);
  // ?show=<stable id>: a link to a card (the palette, Today, a server's link). Scroll to it and focus its heading once
  // drawn, then tidy the address.
  const show = loc.query.get('show');
  useEffect(() => {
    if (!show) return;
    reveal(show);
    navigate(withQuery(loc, { show: null }), { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show, loc.href]);

  // On a phone, a screen reached from the menu marks Menu as where you are, and says where in the menu it is listed.
  // A page inside such a screen (one feed’s records) keeps that line, above its own way back.
  // TensorBank's page (/bank) is another app's place, not one of the Menu's screens.
  const onMenuScreen = !(loc.path === '/bank' || loc.path.startsWith('/bank/')) && !isHallPath(loc.path) && !tabBar.some((to) => SCREENS.find((x) => x.to === to)?.match(loc.path));
  const menuScreen = onMenuScreen ? SCREENS.find((x) => x.match(loc.path))?.label : undefined;
  const place = (() => {
    const sc = SCREENS.find((x) => x.match(loc.path));
    if (!sc || !onMenuScreen) return undefined;
    const listedIn = arranged.placed.find((x) => x.to === sc.to)?.section ?? sc.section;
    return `In the Menu, under ${sectionLabel(listedIn)}`;
  })();
  // Menu's dot also says something new waits on a counted screen that only the Menu lists.
  const menuNews = SCREENS.filter((x) => navCounts[x.to]?.fresh && !tabBar.includes(x.to)).map((x) => x.label);

  // Signed out only once the server has ended the session; a failure says so (the session is still live).
  const signOut = async () => {
    try {
      await api.del('/session');
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) {
        toast('err', `Couldn't sign out: ${e instanceof ApiError ? e.message : String(e)}. Try again.`);
        return;
      }
    }
    setCsrf(null);
    forgetDrafts();
    toast('info', 'Signed out.');
    onSignedOut();
  };

  const path = loc.path;
  let screen;
  if (isHallPath(path))
    screen = hallHere ? (
      <Suspense fallback={<HallLoading />}>
        <HallScreens path={path} />
      </Suspense>
    ) : hallAllowedHere() ? (
      <HallOff />
    ) : (
      <Placeholder title="Not found" icon="info" text="There is nothing at this address." />
    );
  else if (path.startsWith('/bank')) screen = <BankPlaceholder back={rememberedRoute(MODULES[0]!, modules)} place={locate(loc.href)?.label} />;
  else if (path === '/') screen = <Today onChanged={counts.reload} />;
  else if (path === '/conversations') screen = <Conversations onChanged={counts.reload} />;
  else if (path === '/agents' || path.startsWith('/agents/')) screen = <Agents />;
  else if (path === '/activity') screen = <Activity />;
  else if (path === '/schedules') screen = <Schedules />;
  else if (path === '/settings') screen = <Settings username={session.username ?? ''} onPaused={(p) => window.dispatchEvent(new CustomEvent(PAUSE_EVENT, { detail: p }))} />;
  else if (path === '/setup') screen = <SetupPlaces />;
  else if (path === '/confirm') screen = <ConfirmPage />;
  else if (path === '/work' || path.startsWith('/work/')) screen = <Work />;
  else if (path === '/connections') screen = <Connections />;
  else if (path === '/enter-secret') screen = <EnterSecret />;
  else if (path === '/oauth/google') screen = <OAuthGoogle />;
  else if (path === '/oauth/consent') screen = <OAuthConsent />;
  else if (path === '/invites') screen = <Invites waiting={counts.data?.connect_requests} />;
  else if (path === '/roads') screen = <Roads />;
  else if (path === '/presence') screen = <Presence />;
  else if (path === '/publish' || path.startsWith('/publish/')) screen = <Publish />;
  else if (path.startsWith('/cards/')) screen = <ChangeCard />;
  else if (path === '/handoffs' || path.startsWith('/handoffs/')) screen = <Handoffs />;
  else if (path === '/changes') screen = <AgentChanges />;
  else screen = <Placeholder title="Not found" icon="info" text="There is nothing at this address." />;

  const presence = counts.data?.presence;
  const presenceWords = presence === 'discoverable' ? 'Discoverable' : presence === 'unlisted' ? 'Unlisted' : 'Stealth';
  // The name over the sidebar opens Today, by pointer; the keyboard reaches Today in the list, and the apps' own
  // TensorSquare a Tab before, so it is not a third stop with the same name.
  const brand = (
    <div className="rail-top">
      <Link to="/" className="brand" tabIndex={-1}>
        <SquareMark />
        <span className="brand-name">TensorSquare</span>
      </Link>
    </div>
  );
  // Keyboard focus reaches the ways to move about before the content they lead to: the top bar (the apps, on a phone
  // search, then the theme and account controls), then on wide screens the sidebar (search first), on a phone the tab
  // bar and its Menu (drawn at the foot of the screen); then the content (Shell.tsx).
  // TensorHall's own navigation (H0: Overview and Settings; later rounds add theirs): its name and mark over its list on
  // wide screens, the same screens as the tab bar on a phone (there are few enough for no Menu).
  // A Hall screen that isn't one of the phone's tabs: the Menu tab is where it is.
  const hallOnMenu = isHallPath(loc.path) && !HALL_SCREENS.some((s) => HALL_PHONE_TABS.includes(s.to) && (s.to === '/hall' ? loc.path === '/hall' || loc.path === '/hall/' : loc.path === s.to || loc.path.startsWith(`${s.to}/`)));
  const hallRail = (
    <nav className={menu ? 'rail hall-rail menu-open' : 'rail hall-rail'} aria-label="TensorHall">
      {phone ? null : (
        <div className="rail-top">
          <Link to="/hall" className="brand" tabIndex={-1}>
            <HallMark />
            <span className="brand-name">TensorHall</span>
          </Link>
        </div>
      )}
      {phone ? null : <SearchButton className="rail-search" onOpen={openPalette} shortcut />}
      <div className="nav-drawer" id="nav-drawer" ref={drawer}>
        <div className="nav-list">
          <div className="nav-section nav-section-daily">
            <ul aria-label="TensorHall’s screens">
              {HALL_SCREENS.map((s) => {
                const current = s.to === '/hall' ? loc.path === '/hall' || loc.path === '/hall/' : loc.path === s.to || loc.path.startsWith(`${s.to}/`);
                return (
                  <li key={s.to}>
                    <Link to={s.to} className={current ? 'nav active nav-described' : 'nav nav-described'} aria-current={current ? 'page' : undefined} onClick={() => setMenu(false)}>
                      <Icon name={s.icon} />
                      <span className="nav-text">
                        <span className="nav-label">
                          {s.label}
                          <span className="glue">:</span>
                        </span>
                        <span className="nav-sub">{s.hint}</span>
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      </div>
      {/* The phone's tab bar: Overview, Map, Bench, Suggestions, and Menu for the rest (Plans, Experiments,
          Settings), the Square's own Menu sheet. */}
      <div className="tabbar">
        {HALL_SCREENS.filter((s) => HALL_PHONE_TABS.includes(s.to)).map((s) => {
          const current = !menu && (s.to === '/hall' ? loc.path === '/hall' || loc.path === '/hall/' : loc.path === s.to || loc.path.startsWith(`${s.to}/`));
          return (
            <Link key={s.to} to={s.to} className={current ? 'tabbar-item active' : 'tabbar-item'} aria-current={current ? 'page' : undefined} onClick={() => setMenu(false)}>
              <Icon name={s.icon} size={20} />
              <span>{s.label}</span>
            </Link>
          );
        })}
        <button
          ref={menuBtn}
          type="button"
          className={menu || hallOnMenu ? 'tabbar-item active' : 'tabbar-item'}
          aria-expanded={menu}
          aria-controls="nav-drawer"
          aria-current={hallOnMenu && !menu ? 'true' : undefined}
          onClick={() => (menu ? closeMenu(false) : setMenu(true))}
        >
          <Icon name={menu ? 'x' : 'menu'} size={20} />
          <span>Menu</span>
        </button>
      </div>
    </nav>
  );
  const rail = hallHere ? hallRail : (
    <nav className={menu ? 'rail menu-open' : 'rail'} aria-label="Main">
      {phone ? null : brand}
      {phone ? null : <SearchButton className="rail-search" onOpen={openPalette} shortcut />}
      <div className="nav-drawer" id="nav-drawer" ref={drawer}>
        <SidebarNav
          nav={SCREENS}
          state={nav}
          path={loc.path}
          inBar={tabBar}
          counts={navCounts}
          onTabBar={onTabBar}
          onSave={onNavSave}
          generation={navOutside}
          onFolded={onFolded}
          onRetry={loadNav}
          onNavigate={(e) => {
            // From the phone's Menu, the chosen screen's heading takes focus (the Menu, and the link, close).
            if (menu) landFromMenu(e.currentTarget.getAttribute('href') === loc.href);
            setMenu(false);
          }}
          account={
            <span className="drawer-account-who" title={`Signed in as ${session.username ?? 'owner'}`}>
              <Icon name="user" size={14} />
              <strong>{session.username ?? 'owner'}</strong>
            </span>
          }
          onSignOut={() => void signOut()}
          foot={
            <Tooltip tip={presence && presence !== 'stealth' ? 'What you made public can be seen. Change who can find you on Presence.' : 'Nobody can find this Square. Change it on Presence.'}>
              <Link to="/presence?show=presence-mode" className="presence-pill">
                <span className="dot" aria-hidden="true" />
                <span className="presence-pill-text">
                  <span>
                    Presence: <strong>{presenceWords}</strong>
                    <span className="glue">, </span>
                  </span>
                  <span className="presence-pill-what">who can find you</span>
                </span>
              </Link>
            </Tooltip>
          }
        />
      </div>
      {/* The phone's tab bar: four screens one tap away (the most used, unless the owner chose others), and Menu for
          everything else. */}
      <div className="tabbar">
        {tabBar.map((to) => {
          const s = SCREENS.find((x) => x.to === to)!;
          const current = s.match(loc.path) && !menu;
          return (
            <Link key={to} to={to} className={current ? 'tabbar-item active' : 'tabbar-item'} aria-current={current ? 'page' : undefined} onClick={() => setMenu(false)}>
              <Icon name={s.icon} size={20} />
              <span>
                {s.label}
                {navCounts[to]?.n ? <Glue /> : null}
              </span>
              <NavCountBadge count={navCounts[to]} className="tabbar-count" short />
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
          {nav.status === 'failed' || menuNews.length ? <span className="tabbar-dot" aria-hidden="true" /> : null}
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
  const top = phone ? <SearchButton className="topbar-search" onOpen={openPalette} shortcut={false} short /> : <TopPlace href={loc.href} />;
  const end = (
    <>
      <Tooltip side="bottom" label={theme === 'dark' ? 'Light theme' : 'Dark theme'} tip="Remembered in this browser.">
        <button type="button" className="icon-btn" onClick={onTheme} aria-label={theme === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme'}>
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
        </button>
      </Tooltip>
      <span className="user-chip" title="Signed in as the owner">
        <Icon name="user" size={13} />
        {session.username ?? 'owner'}
      </span>
      <Tooltip side="bottom" label="Sign out">
        <button type="button" className="icon-btn signout-btn" onClick={() => void signOut()} aria-label="Sign out">
          <Icon name="logout" />
        </button>
      </Tooltip>
    </>
  );

  return (
    <>
      <Shell
        modules={modules}
        path={path}
        href={loc.href}
        rail={rail}
        top={top}
        end={end}
        banner={<PauseBanner paused={paused} inert={menuShown} />}
        inert={menuShown}
        skips={
          // On Today, while something waits: straight to Needs you (its line of what waits, then the first of it), the
          // daily path, without Today taking focus on its own.
          path === '/' && navCounts['/']?.n ? (
            <a
              className="skip"
              href="#needs-you"
              onClick={(e) => {
                e.preventDefault();
                reveal('needs-you');
              }}
            >
              Skip to what needs you
            </a>
          ) : null
        }
      >
        {phone ? <PlaceBar href={loc.href} /> : null}
        {place ? (
          <p className="phone-where">
            <Icon name="menu" size={13} /> {place}
          </p>
        ) : null}
        {screen}
      </Shell>
      <Palette open={palette} onClose={() => setPalette(false)} screens={arranged.placed} tabBar={tabBar} counts={navCounts} />
      <ConfirmGate />
    </>
  );
}

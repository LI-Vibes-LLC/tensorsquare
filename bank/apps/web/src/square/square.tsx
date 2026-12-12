import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { Logo } from '../components/Logo';
import { Badge } from '../components/ui';
import { navigate, useLocation } from '../router';
import { BASE, SQUARE } from './places';
import './square.css';

// TensorSquare mode in the browser (TensorSquare's fork, docs/fork-ledger.md). The Square builds this app with
// `vite build --base /bank/` and serves it there, behind its own sign-in; built plainly, the base is / and nothing here
// changes how TensorBank works.

// Square mode, and where a Bank in a Square doesn't take you: places.ts (no React, so the Square's generated registry
// reads the same rule: dev/bank-destinations.mjs).
export { BASE, SQUARE, inSquareNav, inSquarePlace, squareTabBar } from './places';
export { googleOffered, setSquareGoogle } from './places';

/** An app path ('/library?r=…') as the browser's address. */
export function withBase(path: string): string {
  return SQUARE && path.startsWith('/') && !path.startsWith('//') ? `${BASE}${path}` : path;
}

/** The browser's path as an app path: /bank/library is /library. */
export function stripBase(pathname: string): string {
  if (!SQUARE) return pathname;
  if (pathname === BASE) return '/';
  return pathname.startsWith(`${BASE}/`) ? pathname.slice(BASE.length) : pathname;
}

/**
 * The Bank's screens a Square answers with its own (QC77-3): its Today is the Square's Today (the unified one), and its
 * Setup and guided start are the Square's Setup. The Square's address to open instead (a full page load), or null.
 */
export function squareAway(path: string): string | null {
  if (!SQUARE) return null;
  if (path === '/') return '/';
  return path.startsWith('/setup') || path.startsWith('/start') ? '/setup' : null;
}

/** Opens the Square's own screen in place of the Bank's (squareAway), replacing this address in the history. */
export function SquareAway({ to }: { to: string }) {
  useEffect(() => {
    window.location.replace(to);
  }, [to]);
  return (
    <div className="page">
      <p className="muted">
        Opening <a href={to}>your Square’s {to === '/' ? 'Today' : 'Setup'}</a>…
      </p>
    </div>
  );
}

/** Where the Bank's name at the top of its sidebar leads: its Today, or inside a Square (whose Today is the Square's) its
 * Library (QC77-3). */
export const BRAND_HOME = SQUARE ? '/library' : '/';

let csrf: Promise<string | null> | null = null;

/** Headers a change needs inside a Square: its session's CSRF token (the session cookie goes by itself). */
export async function squareHeaders(method: string): Promise<Record<string, string>> {
  if (!SQUARE || method === 'GET' || method === 'HEAD') return {};
  csrf ??= fetch('/api/v1/session')
    .then((r) => r.json() as Promise<{ csrf?: string | null }>)
    .then((s) => s.csrf ?? null)
    .catch(() => null);
  const token = await csrf;
  if (!token) csrf = null;
  return token ? { 'x-csrf-token': token } : {};
}

/**
 * A Square sign-in ended (signed out here, or the session ended): the Square's drafts kept in this tab are forgotten
 * first (its hooks.ts useDraft keeps them under ts.draft.*; second hill climb QC2-3), then back to the Square's own
 * sign-in, which forgets them too.
 */
export function squareSignedOut(): boolean {
  if (!SQUARE) return false;
  try {
    const s = window.sessionStorage;
    for (let i = s.length - 1; i >= 0; i--) {
      const k = s.key(i);
      if (k?.startsWith('ts.draft.')) s.removeItem(k);
    }
  } catch {
    /* storage blocked: nothing is kept there either */
  }
  window.location.assign('/');
  return true;
}

/**
 * A sensitive change the Square asks to confirm first (N1 item 8: deleting records, exporting): the Square's own
 * confirmation page, which comes back here afterwards.
 */
export function squareConfirm(): void {
  if (!SQUARE) return;
  window.location.assign(`/confirm?back=${encodeURIComponent(window.location.pathname + window.location.search)}`);
}

/** Where the Square's shell remembers each module (packages/shell Shell.tsx): the Bank's route, and the Square's own. */
const LAST = 'ts.module.last.';

/** The Square's TensorHall (its H0): part of the Square's own app, under /hall. */
const HALL = '/hall'; // TensorSquare fork (docs/fork-ledger.md)
const under = (base: string, v: string) => v === base || v.startsWith(`${base}/`) || v.startsWith(`${base}?`);

function lastSquareRoute(): string {
  try {
    const v = sessionStorage.getItem(`${LAST}square`);
    // Only a route of the Square's own app, never the Bank's, the Hall's or anything else stored there.
    if (v && v.startsWith('/') && !v.startsWith('//') && !under(BASE, v) && !under(HALL, v)) return v;
  } catch {
    // storage unavailable: the Square's start page
  }
  return '/';
}

/** Where TensorHall was last left in this tab (the Square's shell keeps it), else its Overview. */
function lastHallRoute(): string {
  try {
    const v = sessionStorage.getItem(`${LAST}hall`);
    if (v && under(HALL, v) && !v.startsWith('//')) return v;
  } catch {
    // storage unavailable: its Overview
  }
  return HALL;
}

/** Whether the Square has TensorHall on (its session's features, as the Square's own app reads them): once per page load. */
let squareHall: Promise<boolean> | null = null;
function readSquareHall(): Promise<boolean> {
  squareHall ??= fetch('/api/v1/session')
    .then((r) => r.json() as Promise<{ features?: { hall?: unknown } }>)
    .then((s) => s.features?.hall === true)
    .catch(() => false);
  return squareHall;
}

/** TensorHall's mark (packages/shell marks.tsx HallMark, from its brand kit), flat: never a badge, dot or check on it. */
function HallMark() {
  return (
    <svg className="module-mark hall-mark" width={14} height={14} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <path d="M26 8H14C11.791 8 10 9.791 10 12V52C10 54.209 11.791 56 14 56H26V46H20V18H26Z" />
      <path d="M38 8H50C52.209 8 54 9.791 54 12V52C54 54.209 52.209 56 50 56H38V46H44V18H38Z" />
      <path d="M20 27H44V37H20Z" />
    </svg>
  );
}

/** TensorSquare's simplified mark (packages/shell marks.tsx), drawn here so the Bank app needs nothing of the Square's. */
function SquareMark() {
  return (
    <svg className="module-mark" width={16} height={14} viewBox="0 0 288 260" aria-hidden="true" focusable="false">
      <path
        fillRule="evenodd"
        d="M36 0H252A36 36 0 0 1 288 36V224A36 36 0 0 1 252 260H245V160H220V260H36A36 36 0 0 1 0 224V36A36 36 0 0 1 36 0Z M61 55H224A6 6 0 0 1 230 61V160H220V174Q220 160 206 160H184Q170 160 170 174V195H61A6 6 0 0 1 55 189V61A6 6 0 0 1 61 55Z"
      />
    </svg>
  );
}

/**
 * The Square's apps, first in the top bar (B23, as the Square's own top bar has them; this toggle stays).
 * Each is a link to where it was last left: the Bank's route is kept where the Square's shell looks for it, and
 * TensorSquare goes back to where the Square was; TensorHall (while the Square has it on) to where it was left. Plain
 * TensorBank: nothing.
 */
export function SquareModules() {
  const loc = useLocation();
  // TensorHall, third, while the Square has it on ("Square | Bank | Hall"); a full page load from here, as the Square is.
  const [hall, setHall] = useState(false);
  useEffect(() => {
    if (!SQUARE) return;
    let live = true;
    void readSquareHall().then((on) => live && setHall(on));
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    // Not a screen the Square answers (squareAway): coming back to the Bank there would only leave it again.
    if (!SQUARE || squareAway(loc.path)) return;
    try {
      sessionStorage.setItem(`${LAST}bank`, withBase(loc.href));
    } catch {
      // not remembered
    }
  }, [loc.href]);
  if (!SQUARE) return null;
  return (
    <nav className="module-switch" aria-label="Apps" data-apps={hall ? 3 : 2}>
      <a href={lastSquareRoute()} className="module-switch-item">
        <SquareMark />
        <span className="module-switch-name">TensorSquare</span>
      </a>
      <a href={withBase(loc.href)} className="module-switch-item" aria-current="page">
        <Logo size={14} />
        <span className="module-switch-name">TensorBank</span>
      </a>
      {/* TensorSquare fork (docs/fork-ledger.md): TensorHall, H0 */}
      {hall ? (
        <a href={lastHallRoute()} className="module-switch-item">
          <HallMark />
          <span className="module-switch-name">TensorHall</span>
        </a>
      ) : null}
    </nav>
  );
}

/**
 * Google inside a Square (B16, the vault token source): the account is connected in the Square, and the Bank reads
 * through it. Its own client and sign-in are the Square's.
 */
export function SquareGoogleNote() {
  return (
    <p className="small">
      Google is connected in your Square: open <a href="/connections">Connections</a>, choose your Google connection and
      turn on <strong>Remember in TensorBank</strong>. Then choose here which labels, folders and calendars to collect.
    </p>
  );
}

/**
 * Operations › Workers' "Wake a worker" inside a Square (QC77-2): the Square refuses the Bank's triggers (its proxy), so
 * the card says where agents are woken instead, under the same heading (the tab's "Jump to" and links still find it).
 */
export function SquareTriggersNote() {
  return (
    <section className="card span-2">
      <div className="card-head">
        <h2>Wake a worker</h2>
      </div>
      <p className="small">
        In your Square, Schedules wake agents: open <a href="/schedules">Schedules</a> to wake one at set times. TensorBank’s
        own triggers aren’t used here.
      </p>
    </section>
  );
}

/** Settings' Account inside a Square (QC77-2): the owner's password and sessions are the Square's. */
export function SquareAccountNote() {
  return (
    <section className="card span-2">
      <div className="card-head">
        <h2>Account</h2>
      </div>
      <p className="small">
        You sign in to your Square, and TensorBank opens inside it: your password and signed-in sessions are in{' '}
        <a href="/settings?show=account">your Square’s Settings</a>. TensorBank has no account of its own here.
      </p>
    </section>
  );
}

/** Operations' "Restore from a backup" inside a Square (QC77-4): the Square refuses a restore over the Bank. */
export function SquareRestoreNote() {
  return (
    <section className="card span-2">
      <div className="card-head">
        <h2>Restore from a backup</h2>
      </div>
      <p className="small">
        In your Square, TensorBank isn’t restored from here: a backup is put back in place on the server. Your Square’s own
        backups are in <a href="/settings?show=backups">Settings › Backups</a>.
      </p>
    </section>
  );
}

/** Settings' Backups card's way to restore, inside a Square (QC77-4): where the Square's backups are. */
export function SquareRestoreLink() {
  return (
    <a href="/settings?show=backups" className="small">
      Your Square’s backups ›
    </a>
  );
}

/**
 * Settings' Time and quiet hours inside a Square (QC78-2): the time zone is the owner's, set in the Square's Schedules and
 * sent to the Bank (the proxy refuses changing it here), so the card shows it read-only and saves only its quiet hours.
 */
export function SquareZone() {
  return (
    <p className="small span-all">
      Set in <a href="/schedules">your Square’s Schedules</a>: TensorBank follows it.
    </p>
  );
}

/** What the card saves of its time zone: nothing inside a Square (SquareZone), as typed in plain TensorBank. */
export function squareZoneChange(tz: string): { time_zone?: string } {
  return SQUARE ? {} : { time_zone: tz };
}

/**
 * Agents' "Add a bot" inside a Square (QC78-3): agents are added in the Square (its proxy refuses the Bank's wizard), and
 * TensorBank sees the same list.
 */
export function SquareAddAgent() {
  return (
    <a className="btn btn-primary btn-md square-add-agent" href="/agents?add=1">
      Add an agent in your Square
    </a>
  );
}

/**
 * An agent's connecting, testing, sub-bots, disabling and removing inside a Square (QC78-3): the Square's, under its
 * Agents (the proxy refuses the Bank's). What it may read and save stays here.
 */
export function SquareAgentLinks({ id, name }: { id: string; name: string }) {
  return (
    <div className="agent-connect row-gap">
      <p className="small muted">
        Its key, test and status are in <a href={`/agents/${encodeURIComponent(id)}`}>your Square’s Agents › {name}</a>.
      </p>
    </div>
  );
}

/** Stopping the Bank's Google collection inside a Square (QC52-3): the Square's control, in Connections. */
export function SquareGoogleOff() {
  return (
    <a className="small" href="/connections">
      Stop collecting: turn off Remember in TensorBank in Connections
    </a>
  );
}

/**
 * A Square with TensorBank's app but no TensorBank behind it (QC79-4): its session answer is the signed-in owner's
 * "no TensorBank" (404). Says so as the Square's own placeholder does (apps/web BankPlaceholder): what it is, how it gets
 * installed, and the way back, under the apps' switch, never "Can't reach TensorBank" with Try again.
 */
export function squareNoBank(e: unknown): boolean {
  return SQUARE && e instanceof ApiError && e.status === 404;
}

export function SquareNoBank() {
  const back = lastSquareRoute();
  return (
    <div className="square-nobank">
      <header className="topbar">
        <SquareModules />
      </header>
      <main id="main" className="square-nobank-main">
        <h1>TensorBank</h1>
        <p className="muted">
          Your memory bank, the second app beside your Square: <strong>not installed here</strong>.
        </p>
        <p>
          It would hold what you and your agents should remember: notes, documents, conversations, AI summaries and the memories your agents save, searchable and cited, on this server
          only.
        </p>
        <p>
          To install it, run the Square’s installer again on its server (<code>deploy/install.sh</code>): it sets TensorBank up beside the Square, with the same sign-in.
        </p>
        <a href={back} className="btn btn-primary btn-md">
          Back to TensorSquare
        </a>
      </main>
    </div>
  );
}

/** The session probe's "error" for SquareNoBank: never a message the Bank itself gives. */
export const SQUARE_NO_BANK = '\u0000square-no-bank';

/**
 * Agents' opening words inside a Square (second hill climb, c2): there the roster is the Square's, and this page is
 * where each agent's reading and saving in TensorBank is set. Said in the Square's word for them ("agents").
 */
export function SquareAgentsIntro() {
  return (
    <>
      What each of your agents may read and save in TensorBank. Each reads only what its policy allows, starts from its own index, saves into its own inbox (unreviewed) and is audited.
      Adding an agent, its key and switching it off are in <a href="/agents">your Square’s Agents</a>.
    </>
  );
}

/**
 * /bank/agents?id=<agent> (the Square's Memory access links here): once the agents have loaded, the agent asked for is
 * brought into view and its name takes focus, so the policy the link was for is what the owner sees and what the
 * keyboard and a screen reader start at. Once per page load; nothing in plain TensorBank.
 */
export function useSquareOpened(id: string | null, ready: boolean): void {
  useEffect(() => {
    if (!SQUARE || !id || !ready) return;
    const card = Array.from(document.querySelectorAll<HTMLElement>('[data-agent]')).find((e) => e.dataset.agent === id);
    const name = card?.querySelector<HTMLElement>('h2');
    if (!card || !name) return;
    card.scrollIntoView({ block: 'start' });
    name.setAttribute('tabindex', '-1');
    name.focus({ preventScroll: true });
    showFocus(name);
    // Only as the page opens: `id` is read once, and `ready` turns true once.
  }, [id, ready]);
}

/**
 * A policy being saved, kept for the trip to the Square's confirmation and back (reported in the second hill climb:
 * a save that widens access left for /confirm and came back to a page without the edits). Kept in this tab only, from the
 * moment Save is pressed until the save succeeds; put back when the same agent's policy opens again within a quarter of
 * an hour, at the version it was drafted from. Nothing in plain TensorBank.
 */
const DRAFT = 'tb.square.policy-draft';
export interface PolicyDraft<P> {
  id: string;
  rev: string;
  team: string;
  policy: P;
  saveTo: string;
  at: number;
}
export const squarePolicyDraft = {
  keep<P>(d: Omit<PolicyDraft<P>, 'at'>): void {
    if (!SQUARE) return;
    try {
      sessionStorage.setItem(DRAFT, JSON.stringify({ ...d, at: Date.now() }));
    } catch {
      // not kept: the save goes on as before
    }
  },
  /** The draft kept for this agent at this version (any agent's, without an id), or null. */
  take<P>(id?: string, rev?: string): PolicyDraft<P> | null {
    if (!SQUARE) return null;
    try {
      const d = JSON.parse(sessionStorage.getItem(DRAFT) ?? 'null') as PolicyDraft<P> | null;
      if (!d || typeof d.id !== 'string' || Date.now() - d.at > 15 * 60_000) return null;
      return (!id || d.id === id) && (rev === undefined || d.rev === rev) ? d : null;
    } catch {
      return null;
    }
  },
  clear(): void {
    try {
      sessionStorage.removeItem(DRAFT);
    } catch {
      // nothing kept
    }
  },
};

// ---- One vocabulary and one way of landing with the Square (second hill climb, c3) --------------------------------------

/** A label of the Bank's own, written as the Square writes its badges: starting with a capital ("No index yet"). Plain
 * TensorBank keeps its own case. */
export function squareCase(label: string): string {
  return SQUARE ? label.charAt(0).toUpperCase() + label.slice(1) : label;
}

// How the owner is driving, as the Square keeps it (its packages/ui hooks.ts): the keyboard, or a pointer. On
// <html data-input>, so square.css can ask too. Before any key or press: the keyboard, except on a touch screen.
let keyboardInput = true;
if (SQUARE && typeof window !== 'undefined') {
  const set = (keyboard: boolean) => {
    keyboardInput = keyboard;
    document.documentElement.dataset.input = keyboard ? 'keyboard' : 'pointer';
  };
  // How the owner was driving on the page before this one, the Square's or the Bank's (each notes it as it is left, as
  // the Square's packages/shell Shell.tsx does): a page reached by a press starts as one, so focus moved to its heading
  // draws no ring until a key is pressed (the ten fixes after the second hill climb, fix 10).
  const LEFT_INPUT = `${LAST}left.input`;
  let before: string | null = null;
  try {
    before = sessionStorage.getItem(LEFT_INPUT);
    sessionStorage.removeItem(LEFT_INPUT);
  } catch {
    before = null;
  }
  set(before === 'keyboard' || before === 'pointer' ? before === 'keyboard' : !window.matchMedia?.('(pointer: coarse)').matches);
  window.addEventListener('pagehide', () => {
    try {
      sessionStorage.setItem(LEFT_INPUT, keyboardInput ? 'keyboard' : 'pointer');
    } catch {
      // not noted: the next page starts as any page does
    }
  });
  window.addEventListener('keydown', (e) => !['Shift', 'Control', 'Alt', 'Meta'].includes(e.key) && set(true), true);
  window.addEventListener('pointerdown', () => set(false), true);
}

/** Focus this file moves shows where it went when the move began from the keyboard, as the Square's does (its
 * destinations.ts showFocus): the target is marked until focus leaves it, and square.css draws the ring. After a press
 * or a tap focus still moves, without a ring. */
function showFocus(el: HTMLElement): void {
  if (document.activeElement !== el || !keyboardInput) return;
  el.setAttribute('data-focus-moved', '');
  el.addEventListener('blur', () => el.removeAttribute('data-focus-moved'), { once: true });
}

interface SquareAgent {
  id: string;
  status: string;
  last_seen_at: string | null;
}
let squareRoster: Promise<Map<string, SquareAgent>> | null = null;
/** The Square's roster, read once per page load (its own API, with the Square's session): who has reached the Square. */
function readSquareRoster(): Promise<Map<string, SquareAgent>> {
  squareRoster ??= fetch('/api/v1/agents', { headers: { accept: 'application/json' } })
    .then((r) => (r.ok ? (r.json() as Promise<{ principals?: SquareAgent[] }>) : { principals: [] }))
    .then((d) => new Map((d.principals ?? []).map((p) => [p.id, p])))
    .catch(() => new Map<string, SquareAgent>());
  return squareRoster;
}

let squareSignedIn: Promise<Set<string>> | null = null;
/** The agents an app is signed in as, from the Square's own list of app sign-ins, read once per page load. */
function readSquareSignedIn(): Promise<Set<string>> {
  squareSignedIn ??= fetch('/api/v1/apps', { headers: { accept: 'application/json' } })
    .then((r) => (r.ok ? (r.json() as Promise<{ grants?: { principal_id: string }[] }>) : { grants: [] }))
    .then((d) => new Set((d.grants ?? []).map((g) => g.principal_id)))
    .catch(() => new Set<string>());
  return squareSignedIn;
}

/**
 * An agent's status on TensorBank's Agents inside a Square, in the Square's own words (apps/web words.ts): whether it may
 * work at all ("Enabled", "Disabled": the Square's switch) and whether it has reached the Square ("Connected", "Signed in,
 * hasn’t called yet" for one an app signed in as that hasn't called since, "Not connected yet": the Square's knowledge;
 * the Bank's own "connected" counts sign-ins to the Bank, which a Square's agents never make). The same words the Square's
 * Agents shows for the same agent.
 */
export function SquareAgentState({ id, status }: { id: string; status: string }) {
  const [seen, setSeen] = useState<string | null | undefined>(undefined);
  const [signedIn, setSignedIn] = useState(false);
  useEffect(() => {
    let live = true;
    void readSquareRoster().then((m) => live && setSeen(m.has(id) ? m.get(id)!.last_seen_at : undefined));
    void readSquareSignedIn().then((s) => live && setSignedIn(s.has(id)));
    return () => {
      live = false;
    };
  }, [id]);
  return (
    <>
      <Badge tone={status === 'active' ? 'ok' : 'neutral'} title="Whether it may work at all: you switch this in your Square’s Agents">
        {status === 'active' ? 'Enabled' : 'Disabled'}
      </Badge>
      {seen === undefined ? null : (
        <Badge tone={seen ? 'accent' : 'neutral'} title="Whether it has reached your Square">
          {seen ? 'Connected' : signedIn ? 'Signed in, hasn’t called yet' : 'Not connected yet'}
        </Badge>
      )}
    </>
  );
}

/** A screen without a heading of its own (the Library: its search field is its top) gets one inside a Square, heard and
 * not drawn: every screen then has a first heading to land on, as the Square's screens do. */
export function SquareHeading({ children }: { children: string }) {
  return SQUARE ? <h1 className="sr-only">{children}</h1> : null;
}

/**
 * Arriving in TensorBank from the Square (the apps' switch, a link, the Square's palette) is a page load, which leaves
 * focus on nothing. As the Square does when a screen opens, focus goes to the screen's heading once it is drawn, unless
 * something has taken it meanwhile (a field, the agent a link asked for). Only when the page before was the Square's (a
 * reload, or an address opened by itself, starts as any page does). Once per page load; nothing in plain TensorBank.
 */
export function useSquareArrival(): void {
  useEffect(() => {
    if (!SQUARE) return;
    // The Square notes the moment it is left (packages/shell Shell.tsx): a page that opens within a few seconds of it, in
    // the same tab, was reached from the Square.
    let left = 0;
    try {
      left = Number(sessionStorage.getItem(`${LAST}left`) ?? 0);
      sessionStorage.removeItem(`${LAST}left`);
    } catch {
      left = 0;
    }
    if (!left || Date.now() - left > 8000) return;
    const t0 = performance.now();
    let timer = 0;
    const tick = () => {
      const at = document.activeElement;
      if (at && at !== document.body && at !== document.documentElement) return;
      const h = document.querySelector<HTMLElement>('#main h1');
      if (!h) {
        if (performance.now() - t0 < 3000) timer = window.setTimeout(tick, 80);
        return;
      }
      if (!h.hasAttribute('tabindex')) h.setAttribute('tabindex', '-1');
      h.focus({ preventScroll: true });
      showFocus(h);
    };
    timer = window.setTimeout(tick, 0);
    return () => window.clearTimeout(timer);
  }, []);
}

/**
 * /bank/agents?id=<agent> inside a Square shows that agent alone (the Square's Memory access links here for one agent's
 * policy: it was one card in a long roster). This strip says so and gives the two ways on: back to the agent's page in
 * the Square, or the whole roster here.
 */
export function SquareOneAgent({ id, name, onAll }: { id: string; name: string; onAll: () => void }) {
  return (
    <nav className="square-one-agent" aria-label="This agent’s policy">
      <p>
        <strong>Only {name}’s policy is shown:</strong> what it may read and save in TensorBank.
      </p>
      <span className="square-one-agent-ways">
        <a className="btn btn-secondary btn-sm" href={`/agents/${encodeURIComponent(id)}?tab=memory`}>
          <Icon name="arrow-left" size={14} /> Back to {name} in your Square
        </a>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => {
            onAll();
            navigate('/agents', { replace: true });
          }}
        >
          Show every agent’s policy
        </button>
      </span>
    </nav>
  );
}

let projectNames: Promise<string[]> | null = null;

/**
 * "Also may save to" as text, without losing a name (QC3-1): a project's name may hold a comma ("Research, Private"), and
 * the text splits at commas, so such a name, or one starting with a double quote, is written in double quotes (a quote
 * in it doubled). Plain TensorBank joins with ", " as it did.
 */
export function squareProjectsText(list: string[]): string {
  if (!SQUARE) return list.join(', ');
  return list.map((n) => (n.includes(',') || n.trimStart().startsWith('"') ? `"${n.replace(/"/g, '""')}"` : n)).join(', ');
}

/**
 * The names in that text, as the policy takes them (the first twenty): split at commas, each trimmed, empty ones
 * dropped; a name that starts with a double quote runs to its closing quote, commas and all ("" is a quote in it), and
 * one whose quote isn't closed yet (while it is typed) to the end. Text typed without quotes reads as it always did.
 */
export function squareProjectsParse(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i <= text.length) {
    let j = i;
    while (j < text.length && /\s/.test(text.charAt(j))) j++;
    let name = '';
    let k = j;
    if (text.charAt(j) === '"') {
      k = j + 1;
      while (k < text.length) {
        if (text.charAt(k) === '"') {
          if (text.charAt(k + 1) === '"') {
            name += '"';
            k += 2;
            continue;
          }
          k++;
          break;
        }
        name += text.charAt(k++);
      }
    }
    const comma = text.indexOf(',', k);
    name += comma < 0 ? text.slice(k) : text.slice(k, comma);
    name = name.trim();
    if (name) out.push(name);
    i = comma < 0 ? text.length + 1 : comma + 1;
  }
  return out.slice(0, 20);
}

/**
 * "Also may save to" inside a Square, as one token field (the ten fixes after the second hill climb, fix 7; it was a text
 * field, a row of chips for the same names and a row of projects to add). One box holds the names: at rest each is a chip
 * that takes its name out again; with focus in it, the same names are the text they are saved from, with a comma between
 * them, typed and corrected freely (a space or a comma stays as typed), and they are chips again when focus leaves.
 * Under it, the projects TensorBank already holds that aren't in it yet, each a button that adds its name. The field's
 * value is the whole list throughout, and what the policy takes from it is what the plain field's took (`onText`: the
 * text as typed; `onTidy`: when focus leaves).
 */
export function SquareSaveTo({ text, inbox, onText, onTidy }: { text: string; inbox: string; onText: (text: string) => void; onTidy: () => void }) {
  const [names, setNames] = useState<string[]>([]);
  const [editing, setEditing] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  // Turning the text back into chips changes the field's height, and with it where everything under it is. A press that
  // takes focus away (Save policy, a suggestion) must land where it was aimed, so that change waits until the press has
  // ended (it moved Save policy from under the press on a phone: the press then saved nothing). Leaving by the keyboard
  // waits a moment too, which is not seen.
  const pressing = useRef(false);
  const rest = useRef<number | undefined>(undefined);
  const pendingRest = useRef(false);
  useEffect(() => {
    const down = () => {
      pressing.current = true;
    };
    const up = () => {
      pressing.current = false;
      if (!pendingRest.current) return;
      pendingRest.current = false;
      // After the click this press ends in.
      rest.current = window.setTimeout(() => setEditing(false), 0);
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('pointerup', up, true);
    document.addEventListener('pointercancel', up, true);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('pointerup', up, true);
      document.removeEventListener('pointercancel', up, true);
      window.clearTimeout(rest.current);
    };
  }, []);
  useEffect(() => {
    let live = true;
    projectNames ??= api
      .get<{ projects: { project: string | null }[] }>('/projects')
      .then((d) => d.projects.map((p) => p.project).filter((p): p is string => !!p))
      .catch(() => []);
    void projectNames.then((list) => live && setNames(list));
    return () => {
      live = false;
    };
  }, []);
  // The names as the policy takes them from the text (squareProjectsParse; a name with a comma is quoted, QC3-1).
  const has = squareProjectsParse(text);
  const taken = new Set([inbox, ...has].map((p) => p.trim().toLowerCase()));
  const offered = names.filter((n) => !taken.has(n.toLowerCase())).slice(0, 12);
  // A chip pressed is gone once the list is drawn again: focus goes to the one that takes its place (the one before it,
  // the field itself when none is left), never to the top of the page.
  const refocus = (sel: string, i: number) =>
    window.setTimeout(() => {
      const left = Array.from(box.current?.querySelectorAll<HTMLElement>(sel) ?? []);
      (left[i] ?? left[i - 1] ?? input.current)?.focus();
    }, 0);
  return (
    <div className="field square-saveto" ref={box}>
      <span id="square-saveto-l">Also may save to</span>
      <div
        className={editing ? 'square-tokens editing' : 'square-tokens'}
        onMouseDown={(e) => {
          // A press on the box itself, beside its chips, is a press on the field.
          if (e.target !== e.currentTarget) return;
          e.preventDefault();
          input.current?.focus();
        }}
      >
        {!editing && has.length ? (
          <ul className="square-token-list" aria-label="Projects it may save to">
            {has.map((n, i) => (
              <li key={`${i}:${n}`}>
                <button
                  type="button"
                  className="square-chip square-chip-on"
                  aria-label={`Remove ${n}`}
                  onClick={() => {
                    onText(squareProjectsText(has.filter((_, j) => j !== i)));
                    refocus('.square-token-list button', i);
                  }}
                >
                  {n} <Icon name="x" size={11} />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <span className={!editing && has.length ? 'square-token-entry at-rest' : 'square-token-entry'}>
          <input
            ref={input}
            value={text}
            maxLength={1700}
            placeholder="A project’s name"
            aria-label="Also may save to"
            aria-describedby="square-saveto-says"
            onFocus={() => {
              window.clearTimeout(rest.current);
              pendingRest.current = false;
              setEditing(true);
            }}
            onBlur={() => {
              onTidy();
              if (pressing.current) pendingRest.current = true;
              else rest.current = window.setTimeout(() => setEditing(false), 120);
            }}
            onChange={(e) => onText(e.target.value)}
          />
          {/* At rest the names are the chips: where to type the next one is said in their place, and drawn only. */}
          {!editing && has.length ? (
            <span className="square-token-add" aria-hidden="true">
              Add a project…
            </span>
          ) : null}
        </span>
      </div>
      <span className="small square-saveto-says" id="square-saveto-says">
        {editing ? 'Names with a comma between them; a name may have spaces, and one with a comma goes in quotes.' : 'Projects it may name when it saves, beside its inbox.'}
      </span>
      {offered.length ? (
        <div className="square-chips square-suggest" role="group" aria-label="Suggestions: add one of your projects">
          <span className="muted small">Suggestions:</span>
          {offered.map((n, i) => (
            <button
              key={n}
              type="button"
              className="square-chip"
              aria-label={`Add ${n}`}
              onClick={() => {
                onText(squareProjectsText([...has, n].slice(0, 20)));
                refocus('.square-suggest button', i);
              }}
            >
              <Icon name="plus" size={11} /> {n}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Inside a Square, what an agent's rules let it read is shown with Reading, under its rules (it was under Saving, where
 * it read as a count of saves): how many records, and the first few by name, each opening the record.
 */
export function SquareReadable({ preview }: { preview: { readable: number; total: number; sample: { id: string; title: string }[] } }) {
  if (!SQUARE) return null;
  return (
    <div className="preview card square-readable">
      <div className="preview-count">
        <span className="stat-value">{preview.readable}</span>
        <span className="muted">of {preview.total} records readable with these rules</span>
      </div>
      {preview.sample.length ? (
        <ul className="preview-list">
          {preview.sample.map((s) => (
            <li key={s.id}>
              <a
                href={withBase(`/library?r=${s.id}`)}
                className="ellipsis"
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                  e.preventDefault();
                  navigate(`/library?r=${s.id}`);
                }}
              >
                {s.title}
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">Nothing yet: this bot can read only what its team saves.</p>
      )}
    </div>
  );
}

/**
 * After Save policy inside a Square: what was saved is said beside the button and takes focus (the button is disabled
 * while it saves, which would drop focus to the top of the page), so the keyboard and a screen reader stay where the
 * owner was working. `at` is when the last save succeeded (0: none yet, or another save has started or failed since);
 * `current`, whether the form still holds what that save saved: once it is changed the notice goes (QC3-3), as it would
 * otherwise say an unsaved change is in force. Focus moves to it only as a save succeeds, never as an edit puts the form
 * back as it was saved.
 */
export function SquareSaved({ at, current, name }: { at: number; current: boolean; name: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const shown = !!at && current;
  useEffect(() => {
    if (SQUARE && shown) ref.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new save moves focus
  }, [at]);
  if (!SQUARE || !shown) return null;
  return (
    <p className="square-saved" role="status" tabIndex={-1} ref={ref}>
      <Icon name="check" size={14} /> Saved: {name}’s policy is in force now.
    </p>
  );
}

// ---- The ten fixes after the second hill climb (Square mode only) -----------------------------------------

/** "Add rule" under Also allow and under Always deny was one name twice in a list of buttons: inside a Square each says
 * which it adds. Plain TensorBank keeps "Add rule". */
export function squareRuleLabel(kind: 'allow' | 'deny'): string {
  return SQUARE ? (kind === 'allow' ? 'Add allow rule' : 'Add deny rule') : 'Add rule';
}

/** A class of the Bank's own with one more inside a Square ("section-label square-plain-h"), which square.css restyles
 * there (the policy's "Reading" and "Saving" in sentence case, as the Square writes its headings). */
export function squareClass(own: string, inSquare: string): string {
  return SQUARE ? `${own} ${inSquare}` : own;
}

/**
 * A card's title with its badges. Plain TensorBank: one heading holding both, as it was. Inside a Square the name alone is
 * the heading and the badges sit beside it, outside its name, so a screen reader's list of headings says "Morning Digest",
 * not "Morning Digest Enabled Not connected yet No index yet".
 */
export function SquareTitle({ className, name, children }: { className: string; name: ReactNode; children: ReactNode }) {
  if (!SQUARE)
    return (
      <h2 className={className}>
        {name}
        {children}
      </h2>
    );
  return (
    <div className={`${className} square-title`}>
      <h2>{name}</h2>
      {children}
    </div>
  );
}

interface Step {
  href: string;
  label: string;
}

/** The steps of the page shown now, from the Square's screen down to this page (the page that drew <SquareCrumbs> says
 * so); the top bar reads them (SquareTopTrail). */
let squareTrail: Step[] | null = null;
const trailWatchers = new Set<() => void>();
const watchTrail = (fn: () => void) => {
  trailWatchers.add(fn);
  return () => {
    trailWatchers.delete(fn);
  };
};
function setSquareTrail(t: Step[] | null): void {
  squareTrail = t;
  for (const fn of trailWatchers) fn();
}

/** A path as the Square draws one (its components/Wayfinding.tsx Trail): the app it starts in as a name, each place on
 * the way a link, the page itself last. */
function SquareTrail({ steps, className }: { steps: Step[]; className: string }) {
  const sep = (
    <span className="crumbs-sep" aria-hidden="true">
      ›
    </span>
  );
  return (
    <nav className={className} aria-label="Breadcrumb">
      <span className="crumbs-lead">TensorSquare</span>
      {/* Each step keeps its separator before it, so a path that wraps (a phone) never ends a line with one. */}
      {steps.map((s, i) => (
        <span className="crumbs-step" key={s.href}>
          {sep}
          <a href={s.href} aria-current={i === steps.length - 1 ? 'page' : undefined} className={i === steps.length - 1 ? 'crumbs-here' : undefined}>
            {s.label}
          </a>
        </span>
      ))}
    </nav>
  );
}

/**
 * The Square's breadcrumb on TensorBank's Agents inside a Square (the page had none: the Square's Memory access links
 * here, and nothing said where "here" was or led back but one button). The way the owner came, outermost first: the
 * Square's Agents, the agent, its Memory access, then this page; each a link back into the Square. Drawn as the Square
 * draws a page's path: in the top bar on wide screens (SquareTopTrail), above the page's heading on a phone.
 */
export function SquareCrumbs({ agent }: { agent?: { id: string; name: string } }) {
  const steps: Step[] = !SQUARE
    ? []
    : agent
      ? [
          { href: '/agents', label: 'Agents' },
          { href: `/agents/${encodeURIComponent(agent.id)}`, label: agent.name },
          { href: `/agents/${encodeURIComponent(agent.id)}?tab=memory`, label: 'Memory access' },
          { href: withBase(`/agents?id=${encodeURIComponent(agent.id)}`), label: 'All rules in TensorBank' },
        ]
      : [
          { href: '/agents', label: 'Agents' },
          { href: withBase('/agents'), label: 'Every agent’s rules in TensorBank' },
        ];
  const key = JSON.stringify(steps);
  useEffect(() => {
    if (!SQUARE) return;
    setSquareTrail(JSON.parse(key) as Step[]);
    return () => setSquareTrail(null);
  }, [key]);
  return SQUARE ? <SquareTrail steps={steps} className="square-crumbs" /> : null;
}

/** The same path in the top bar, on wide screens, where the Square's own top bar carries a page's path. */
export function SquareTopTrail() {
  const steps = useSyncExternalStore(watchTrail, () => squareTrail);
  if (!SQUARE || !steps) return null;
  return (
    <div className="top-place">
      <SquareTrail steps={steps} className="top-place-trail" />
    </div>
  );
}

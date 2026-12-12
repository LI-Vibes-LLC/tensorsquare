import { useEffect, useLayoutEffect, useRef, type MouseEvent, type ReactNode } from 'react';
import { assumeInput, readStored, readText, writeStored } from '@tensorsquare/ui';
import { isExternal, navigate } from './router';

// The module shell (B24, TensorBank's navigation redesign). The top bar starts with the apps, TensorSquare
// first, as links (this toggle stays): the Square's own app here, and TensorBank, its own app at /bank,
// reached with a full page load; and, where the Square has it on, TensorHall (H0: "Square | Bank | Hall"),
// part of this app under /hall, reached with a move within it. The fork draws the same switch in the Bank's top bar (bank/apps/web/src/square/square.tsx
// SquareModules), with the same class names, so both apps look alike. Each module remembers its last route (session
// storage, which the fork reads too) and the Square its scroll position and what had keyboard focus in its content, so
// switching back lands where you were, with focus on the control that had it (or, where none did or it has gone, on the
// first heading in view), never on nothing.
// What sits in the rail, the rest of the top bar and the phone's navigation is the app's (apps/web App.tsx).
// Keyboard order follows the page as it is drawn (nav.css places each part in the shell's grid): the skip links, the top
// bar from start to end (the apps; where you are, or on a phone search; then the theme and account controls), the
// navigation (on wide screens, search first), and the content. The skip links pass the bars in one Tab.

export interface ModuleDef {
  id: string;
  name: string;
  mark: ReactNode;
  /** Every route of the module starts with this (TensorSquare: "/", TensorBank: "/bank"). */
  base: string;
  /** Where the module opens when there is no route of it to go back to (default: its base). */
  home?: string;
}

export function moduleFor(modules: ModuleDef[], path: string): ModuleDef {
  // The longest base that the path is under wins ("/bank/…" before "/").
  const sorted = [...modules].sort((a, b) => b.base.length - a.base.length);
  return sorted.find((m) => (m.base === '/' ? true : path === m.base || path.startsWith(`${m.base}/`))) ?? modules[0]!;
}

const LAST = 'ts.module.last.';
/** The Square's scroll position when the owner left it for another app: { href, top }, and with it what had keyboard
 * focus in the content then (`focus`: a FocusMark, or none). */
const SCROLL = 'ts.module.scroll';
/** How the owner was driving as a page was left (the keyboard, or a pointer): the next page, this app's or the other's,
 * starts as that, so focus it moves on arriving draws its ring only after a key (plain text, as the routes). */
const LEFT_INPUT = `${LAST}left.input`;

/** Enough of a control to find it again once its page has been loaded anew, and never another in its place (QC3-2): its
 * id where it has a lasting one; else the thing it belongs to (`ctx`: the nearest `data-focus-ctx`, that thing's own id,
 * as "request:<id>"), its tag, its name and which of the controls so named in that thing it is; else, only where no
 * other control on the screen has its name, its tag and name. */
interface FocusMark {
  id: string | null;
  ctx?: string | null;
  tag: string;
  name: string;
  nth: number;
}

/** What takes keyboard focus by itself: a control the owner can have been on (never a heading focus was moved to). */
const CONTROLS = 'a[href], button, input, select, textarea, summary, [tabindex="0"]';

/** A control's name, as far as finding it again needs: its label, else what it shows (a field's value is never part of it). */
function controlName(el: HTMLElement): string {
  const labels = (el as HTMLInputElement).labels;
  const field = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT';
  const said = el.getAttribute('aria-label') || (labels?.length ? Array.from(labels, (l) => l.textContent ?? '').join(' ') : '') || (el as HTMLInputElement).placeholder || (field ? '' : el.textContent) || '';
  return said.replace(/\s+/g, ' ').trim().slice(0, 120);
}

/** The controls so named in `scope`, the scope itself first where it is one (a card that takes focus itself). */
const named = (scope: HTMLElement, tag: string, name: string): HTMLElement[] =>
  [...(scope.tagName === tag ? [scope] : []), ...Array.from(scope.querySelectorAll<HTMLElement>(tag))].filter((e) => controlName(e) === name);

/** The thing a control belongs to, where a screen repeats a control for each of several things (`data-focus-ctx`). */
function ctxOf(el: HTMLElement, root: HTMLElement): HTMLElement | null {
  const c = el.closest<HTMLElement>('[data-focus-ctx]');
  return c && root.contains(c) ? c : null;
}

/** The mark for a control, or none where it couldn't be told apart on return from another so named: the heading in view
 * is focused then, never a stand-in found by its position. */
function markOf(el: HTMLElement, root: HTMLElement): FocusMark | null {
  const name = controlName(el);
  // An id React made for this render (":r1:") names nothing after a reload.
  const id = el.id && !el.id.startsWith(':') ? el.id : null;
  if (id) return { id, tag: el.tagName, name, nth: 0 };
  const scope = ctxOf(el, root);
  if (scope) return { id: null, ctx: scope.dataset.focusCtx ?? '', tag: el.tagName, name, nth: Math.max(0, named(scope, el.tagName, name).indexOf(el)) };
  return named(root, el.tagName, name).length === 1 ? { id: null, tag: el.tagName, name, nth: 0 } : null;
}

/** Whether focus can land on it now (QC4-5): not disabled, not inside something inert or hidden, and drawn. */
function canFocus(el: HTMLElement): boolean {
  return !el.matches(':disabled') && !el.closest('[inert], [hidden], [aria-hidden="true"]') && el.getClientRects().length > 0;
}

function findMark(m: FocusMark, root: HTMLElement): HTMLElement | null {
  const usable = (el: HTMLElement | null | undefined) => (el && canFocus(el) ? el : null);
  // A control with a lasting id is that control or nothing: never another in its place (another request's answer field).
  if (m.id) {
    const byId = document.getElementById(m.id);
    return byId && byId.tagName === m.tag && root.contains(byId) ? usable(byId) : null;
  }
  // One of a thing's controls is found in that thing only; the thing gone, it is gone.
  if (m.ctx != null) {
    const scope = Array.from(root.querySelectorAll<HTMLElement>('[data-focus-ctx]')).find((e) => e.dataset.focusCtx === m.ctx);
    return scope ? usable(named(scope, m.tag, m.name)[m.nth]) : null;
  }
  // Else only the one control so named: where two now are, neither is taken for it.
  const same = named(root, m.tag, m.name);
  return same.length === 1 ? usable(same[0]) : null;
}

const isMark = (v: unknown): v is FocusMark =>
  !!v &&
  typeof v === 'object' &&
  ((v as FocusMark).id === null || typeof (v as FocusMark).id === 'string') &&
  ((v as FocusMark).ctx == null || typeof (v as FocusMark).ctx === 'string') &&
  typeof (v as FocusMark).tag === 'string' &&
  typeof (v as FocusMark).name === 'string' &&
  typeof (v as FocusMark).nth === 'number';

/** Where focus goes when nothing in the content had it, or what had it is gone: the first heading in view where the
 * content now stands (the screen's own heading at its top), so the keyboard and a screen reader go on from what shows. */
function headingInView(root: HTMLElement): HTMLElement {
  const box = root.getBoundingClientRect();
  const heads = Array.from(root.querySelectorAll<HTMLElement>('h1, h2, h3'));
  return heads.find((h) => h.getClientRects().length > 0 && h.getBoundingClientRect().top >= box.top - 1 && h.getBoundingClientRect().bottom <= box.bottom) ?? heads[0] ?? root;
}

/** The bases of the modules besides the Square's own: TensorBank's and TensorHall's, whether or not this page lists them
 * (a route under one is never the Square's). */
const OTHER_BASES = ['/bank', '/hall'];

/** Where a module was last left, else where it opens. Only a route of that module, never anything else stored there.
 * Kept as plain text, as the fork keeps the Bank's (square.tsx SquareModules). */
export function rememberedRoute(m: ModuleDef, modules: ModuleDef[] = []): string {
  const v = readText(LAST + m.id, 'session');
  if (v && v.startsWith(m.base) && !v.startsWith('//') && moduleOwns(m, v, modules)) return v;
  return m.home ?? m.base;
}

const under = (base: string, v: string) => v === base || v.startsWith(`${base}/`) || v.startsWith(`${base}?`);

/** A route of a module: under its base, and never under another module's (the Square's "/" holds every other base). */
function moduleOwns(m: ModuleDef, v: string, modules: ModuleDef[]): boolean {
  if (m.base !== '/') return under(m.base, v);
  const others = new Set([...OTHER_BASES, ...modules.filter((x) => x.base !== '/').map((x) => x.base)]);
  return ![...others].some((b) => under(b, v));
}

/** The apps, first in the top bar: links, the current one marked, each called by its whole name at every size
 * ("TensorSquare", "TensorBank"; compact type on a phone, nav.css), as the palette, the place line and the pages say it. */
function ModuleSwitch({ modules, active, href, onLeave }: { modules: ModuleDef[]; active: ModuleDef; href: string; onLeave: () => void }) {
  return (
    <nav className="module-switch" aria-label="Apps" data-apps={modules.length}>
      {modules.map((m) => {
        const here = m.id === active.id;
        const to = here ? href : rememberedRoute(m, modules);
        // Another app (TensorBank at /bank) is a full page load, and the Square's place is kept for coming back; the
        // Square's own routes and TensorHall's (part of this app), a move within it.
        const go = (e: MouseEvent<HTMLAnchorElement>) => {
          if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          if (here) return;
          if (isExternal(to)) onLeave();
          navigate(to);
        };
        return (
          <a key={m.id} href={to} className="module-switch-item" aria-current={here ? 'page' : undefined} onClick={go}>
            {m.mark}
            <span className="module-switch-name">{m.name}</span>
          </a>
        );
      })}
    </nav>
  );
}

export function Shell({
  modules,
  path,
  href,
  rail,
  top,
  end,
  banner,
  skips,
  inert,
  children,
}: {
  modules: ModuleDef[];
  path: string;
  href: string;
  /** The sidebar on wide screens; the tab bar and Menu on a phone. Either way it follows the top bar in keyboard order. */
  rail: ReactNode;
  /** The rest of the top bar, after the apps. */
  top: ReactNode;
  /** The theme and account controls, at the top bar's end. */
  end?: ReactNode;
  banner?: ReactNode;
  /** More skip links after "Skip to content" (Today: "Skip to what needs you"). */
  skips?: ReactNode;
  /** While the phone's Menu covers the page: nothing behind it takes focus or a click. */
  inert?: boolean;
  children: ReactNode;
}) {
  const active = moduleFor(modules, path);
  const content = useRef<HTMLElement>(null);
  // The control in the content that last had keyboard focus on this screen: another screen starts with none; another
  // view of the same screen (a tab chosen: only the address's query changes) keeps it.
  const lastControl = useRef<HTMLElement | null>(null);
  useEffect(() => {
    lastControl.current = null;
    const el = content.current;
    if (!el) return;
    const on = (e: FocusEvent) => {
      if (e.target instanceof HTMLElement && e.target !== el && e.target.matches(CONTROLS)) lastControl.current = e.target;
    };
    el.addEventListener('focusin', on);
    return () => el.removeEventListener('focusin', on);
  }, [path]);

  // Remember where each module was (the fork reads the Square's to link back here).
  useEffect(() => {
    writeStored(LAST + active.id, href, 'session');
  }, [active.id, href]);

  // Coming back from another app to where the Square was left: its scroll position too, once the screen has drawn
  // enough to scroll to it (best effort, for a second or two); then keyboard focus, on the control that had it once the
  // screen has drawn it, else on the first heading in view (never scrolling the content away from where it was put).
  useLayoutEffect(() => {
    // A page starts as the page before was left (it said so as it was left): reached by a press or a tap, as a pointer;
    // from the keyboard, as the keyboard, on a touch screen too (a tablet with a keyboard; QC3-4), as the Bank does.
    const was = readText(LEFT_INPUT, 'session');
    if (was === 'keyboard' || was === 'pointer') assumeInput(was);
    writeStored(LEFT_INPUT, null, 'session');
    const saved = readStored(SCROLL, (v): v is { href: string; top: number; focus?: unknown } => !!v && typeof v === 'object' && typeof (v as { href?: unknown }).href === 'string' && typeof (v as { top?: unknown }).top === 'number', 'session');
    writeStored(SCROLL, null, 'session');
    const at = () => window.location.pathname + window.location.search;
    if (!saved || saved.href !== at()) return;
    const mark = isMark(saved.focus) ? saved.focus : null;
    const t0 = performance.now();
    let timer: number | undefined;
    // Only while nothing has taken focus meanwhile (a field the owner has already pressed, a dialog).
    const free = () => !document.activeElement || document.activeElement === document.body || document.activeElement === content.current;
    const refocus = () => {
      const el = content.current;
      if (!el || at() !== saved.href || !free()) return;
      const had = mark ? findMark(mark, el) : null;
      // What had it may still be on its way (a list being read), and so may the screen's heading: waited for, a second
      // or two.
      if (((mark && !had) || !el.querySelector('h1, h2, h3')) && performance.now() - t0 < 2500) {
        timer = window.setTimeout(refocus, 80);
        return;
      }
      // A heading takes focus once it may; whatever was asked to take it, focus is checked to be there (QC4-5): a control
      // that couldn't take it (disabled, hidden, inert) gives way to the heading in view, never to nothing.
      const put = (t: HTMLElement) => {
        if (!t.matches(CONTROLS) && !t.hasAttribute('tabindex')) t.setAttribute('tabindex', '-1');
        t.focus({ preventScroll: true });
        return document.activeElement === t;
      };
      let target = had ?? headingInView(el);
      if (!put(target) && target !== headingInView(el)) {
        target = headingInView(el);
        put(target);
      }
      // A text field goes on where its text ends.
      if (target instanceof HTMLTextAreaElement || (target instanceof HTMLInputElement && /^(text|search|url|tel|email|password)$/.test(target.type))) {
        try {
          target.setSelectionRange(target.value.length, target.value.length);
        } catch {
          // a field that takes no selection: left as it is
        }
      }
      el.scrollTop = saved.top;
    };
    const tick = () => {
      const el = content.current;
      // Moved on meanwhile (QC81-4): another screen is never scrolled to where this one was.
      if (!el || at() !== saved.href) return;
      if (el.scrollHeight - el.clientHeight >= saved.top || performance.now() - t0 > 2000) {
        el.scrollTop = saved.top;
        refocus();
      } else timer = window.setTimeout(tick, 80);
    };
    tick();
    return () => window.clearTimeout(timer);
  }, []);
  const leave = () => {
    if (active.base !== '/') return;
    const el = content.current;
    const had = lastControl.current;
    const focus = el && had && had.isConnected && el.contains(had) ? markOf(had, el) : null;
    writeStored(SCROLL, { href, top: el?.scrollTop ?? 0, ...(focus ? { focus } : {}) }, 'session');
  };
  // Leaving this page for another app (a full page load: the switch, a link, the palette) is noted with the time, so
  // that app can tell an arrival from the Square from a page opened by itself, and put focus on its heading as the
  // Square does when a screen opens (the fork's useSquareArrival). Plain text, as the routes above.
  useEffect(() => {
    const left = () => {
      try {
        sessionStorage.setItem(`${LAST}left`, String(Date.now()));
        sessionStorage.setItem(LEFT_INPUT, document.documentElement.dataset.input === 'pointer' ? 'pointer' : 'keyboard');
      } catch {
        // not noted: the other app opens as any page does
      }
    };
    window.addEventListener('pagehide', left);
    return () => window.removeEventListener('pagehide', left);
  }, []);

  return (
    <div className="shell">
      <a className="skip" href="#main">
        Skip to content
      </a>
      {skips}
      <header className="topbar">
        <ModuleSwitch modules={modules} active={active} href={href} onLeave={leave} />
        {top}
        {end ? (
          <div className="topbar-end" role="group" aria-label="Theme and account">
            {end}
          </div>
        ) : null}
      </header>
      {rail}
      {banner}
      <main id="main" className="content" ref={content} tabIndex={-1} inert={inert}>
        {children}
      </main>
    </div>
  );
}

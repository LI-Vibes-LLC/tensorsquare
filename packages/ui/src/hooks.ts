import { useEffect, useRef, useState } from 'react';

export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** Re-renders every `ms` so relative times stay current. */
export function useTick(ms = 30_000): void {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

/** Below 900px the shell is the phone's: a tab bar and a Menu sheet instead of the sidebar (nav.css). */
export const PHONE_QUERY = '(max-width: 900px)';

/** Whether a media query matches now, kept current as the window changes. */
export function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const changed = () => setOn(m.matches);
    changed();
    m.addEventListener('change', changed);
    return () => m.removeEventListener('change', changed);
  }, [query]);
  return on;
}

/** How many modal layers (the palette, every Dialog, Customize, the phone's Menu) are open: a screen's shortcuts wait
 * until none is (TensorBank's QC417-6, QC418-1, QC419-1). */
let modals = 0;

/** While `open`, a modal layer is up: every useHotkey not marked overModal is suspended, and modalOpen() says so. */
export function useModal(open: boolean): void {
  useEffect(() => {
    if (!open) return;
    modals++;
    return () => {
      modals--;
    };
  }, [open]);
}

/**
 * Whether anything modal covers the screen: a layer registered with useModal, or a native dialog opened some other way
 * (QC418-1: keys pressed in a dialog still reach the window, and a screen's own key handlers). A screen's shortcut that
 * isn't a useHotkey (a held message's a/e/x) asks this before it acts.
 */
export function modalOpen(): boolean {
  return modals > 0 || !!document.querySelector('dialog[open]');
}

export function useHotkey(match: (e: KeyboardEvent) => boolean, fn: (e: KeyboardEvent) => void, enabled = true, opts: { overModal?: boolean } = {}): void {
  const ref = useRef(fn);
  ref.current = fn;
  const matchRef = useRef(match);
  matchRef.current = match;
  const overModal = !!opts.overModal;
  useEffect(() => {
    if (!enabled) return;
    const h = (e: KeyboardEvent) => {
      if (!overModal && modalOpen()) return;
      if (matchRef.current(e)) ref.current(e);
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [enabled, overModal]);
}

export function isTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
}

// ---- How the owner is driving: the keyboard, or a pointer (a mouse, a finger) --------------------------------------
// Focus the app itself moves (to a screen's heading, a dialog's title, what an action changed) is always moved, for the
// keyboard and for a screen reader; its ring is drawn only when the move began from the keyboard, as the browser's own
// :focus-visible decides for focus the owner moves. After a press or a tap a ring round a heading reads as a stuck
// selection. Kept on <html data-input> so the stylesheets can ask too (nav.css). Before any key or press: the keyboard,
// except on a touch screen (as the browser treats a page just opened).
type InputKind = 'keyboard' | 'pointer';
let input: InputKind = 'keyboard';
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const set = (kind: InputKind) => {
    input = kind;
    document.documentElement.dataset.input = kind;
  };
  set(window.matchMedia?.('(pointer: coarse)').matches ? 'pointer' : 'keyboard');
  // A modifier on its own is not yet a key press (Ctrl held for a click).
  window.addEventListener('keydown', (e) => !['Shift', 'Control', 'Alt', 'Meta'].includes(e.key) && set('keyboard'), true);
  window.addEventListener('pointerdown', () => set('pointer'), true);
}

/**
 * How the owner was driving on the page before this one, carried over a full page load (the apps' switch, a link to the
 * other app: packages/shell Shell.tsx notes it as a page is left). Until the first key or press here, focus the app
 * moves follows it: no ring round a heading after a press that loaded the page.
 */
export function assumeInput(kind: InputKind): void {
  input = kind;
  if (typeof document !== 'undefined') document.documentElement.dataset.input = kind;
}

/** Whether the last thing the owner did was press a key (so focus the app moves should show its ring). */
export function keyboardInput(): boolean {
  return input === 'keyboard';
}

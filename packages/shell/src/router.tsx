import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent, type ReactNode } from 'react';

// A small history router: the app has a handful of screens and keeps most state in the query string.

const listeners = new Set<() => void>();
function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  window.addEventListener('popstate', fn);
  return () => {
    listeners.delete(fn);
    window.removeEventListener('popstate', fn);
  };
}
const snapshot = () => window.location.pathname + window.location.search;

/** Paths another app serves (the Square's TensorBank at /bank): reached with a full page load. TensorHall (/hall) is part
 * of the Square's own app: a move within it. */
const EXTERNAL = ['/bank'];
export function isExternal(to: string): boolean {
  const p = to.split(/[?#]/)[0]!;
  return EXTERNAL.some((e) => p === e || p.startsWith(`${e}/`));
}

// Told of each move to somewhere else (TensorBank's QC420-1): a new place (a link, the palette, a button) or Back and
// Forward, whether or not the screen changes. Not a replace, which is a screen keeping its own address in step (its tab,
// its filters, the item it selected once its list loaded).
const movers = new Set<() => void>();

export function navigate(to: string, opts: { replace?: boolean } = {}): void {
  if (isExternal(to)) {
    if (opts.replace) window.location.replace(to);
    else window.location.assign(to);
    return;
  }
  if (to === snapshot()) return;
  if (opts.replace) history.replaceState(null, '', to);
  else history.pushState(null, '', to);
  for (const fn of listeners) fn();
  if (!opts.replace) for (const fn of movers) fn();
}

/** Calls `fn` after each move to another place (navigate without replace, Back, Forward); returns the unsubscribe. */
export function onMove(fn: () => void): () => void {
  movers.add(fn);
  window.addEventListener('popstate', fn);
  return () => {
    movers.delete(fn);
    window.removeEventListener('popstate', fn);
  };
}

export interface Location {
  path: string;
  query: URLSearchParams;
  href: string;
}

export function useLocation(): Location {
  const href = useSyncExternalStore(subscribe, snapshot);
  const url = new URL(href, window.location.origin);
  return { path: url.pathname, query: url.searchParams, href };
}

/** Returns a copy of the current query with some keys changed (null removes a key). */
export function withQuery(loc: Location, changes: Record<string, string | null | undefined>, path = loc.path): string {
  const q = new URLSearchParams(loc.query);
  for (const [k, v] of Object.entries(changes)) {
    if (v === null || v === undefined || v === '') q.delete(k);
    else q.set(k, v);
  }
  const s = q.toString();
  return s ? `${path}?${s}` : path;
}

export function Link({ to, replace, children, onClick, ...rest }: { to: string; replace?: boolean; children: ReactNode } & AnchorHTMLAttributes<HTMLAnchorElement>) {
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to, { replace: replace ?? false });
  };
  return (
    <a href={to} onClick={handle} {...rest}>
      {children}
    </a>
  );
}

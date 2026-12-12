import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';

export interface Query<T> {
  data: T | undefined;
  error: ApiError | undefined;
  loading: boolean;
  reload: () => void;
  /** A value, or an update from the latest value (so overlapping changes each apply to the newest state). */
  setData: (d: T | ((prev: T | undefined) => T | undefined)) => void;
  /** The path the data was fetched from (the path asked for may have moved on while it loads). */
  dataPath: string | undefined;
  /** opts.stamp's value when the request that brought the data began. */
  dataStamp: number | undefined;
  /** The path whose request failed with `error` (cleared when one succeeds): an error is about that path only. */
  errorPath: string | undefined;
  /** opts.stamp's value when the request that failed with `error` began. */
  errorStamp: number | undefined;
}

/** Fetches `path` (null = skip) and refetches when it changes. Stale responses are ignored. */
export function useApi<T>(path: string | null, opts: { stamp?: () => number } = {}): Query<T> {
  const [data, setData] = useState<T>();
  const [dataPath, setDataPath] = useState<string>();
  const [dataStamp, setDataStamp] = useState<number>();
  const stampRef = useRef(opts.stamp);
  stampRef.current = opts.stamp;
  const [error, setError] = useState<ApiError>();
  const [errorPath, setErrorPath] = useState<string>();
  const [errorStamp, setErrorStamp] = useState<number>();
  const [loading, setLoading] = useState(path !== null);
  const [nonce, setNonce] = useState(0);
  const seq = useRef(0);

  useEffect(() => {
    if (path === null) {
      setLoading(false);
      return;
    }
    const mine = ++seq.current;
    const stamp = stampRef.current?.();
    setLoading(true);
    // A request a newer one replaces (the path changed, a reload) is cancelled, not just ignored when it answers (CQ348-1).
    const ctl = new AbortController();
    api
      .get<T>(path, { signal: ctl.signal })
      .then((d) => {
        if (mine !== seq.current) return;
        setData(d);
        setDataPath(path);
        setDataStamp(stamp);
        setError(undefined);
        setErrorPath(undefined);
        setErrorStamp(undefined);
      })
      .catch((e: unknown) => {
        if (mine !== seq.current) return;
        setError(e instanceof ApiError ? e : new ApiError(0, 'error', String(e)));
        setErrorPath(path);
        setErrorStamp(stamp);
      })
      .finally(() => {
        if (mine === seq.current) setLoading(false);
      });
    return () => ctl.abort();
  }, [path, nonce]);

  // A response already on its way is dropped from now on, not only once the refetch starts (after the next render).
  const reload = useCallback(() => {
    seq.current++;
    setNonce((n) => n + 1);
  }, []);
  return { data, error, loading, reload, setData, dataPath, dataStamp, errorPath, errorStamp };
}

/**
 * What a query holds for `path`, the request on screen (CQ419-1): its data and its error only when they came from that
 * request (and, given a `stamp`, from one begun at that stamp). The query keeps another request's data while the next
 * loads and after it fails, so whatever is listed or acted on reads this instead (QC418-3, QC419-2).
 */
export function answerTo<T>(q: Query<T>, path: string | null, stamp?: number): { data: T | undefined; error: ApiError | undefined } {
  const ours = (p: string | undefined, s: number | undefined) => path !== null && p === path && (stamp === undefined || s === stamp);
  return { data: ours(q.dataPath, q.dataStamp) ? q.data : undefined, error: ours(q.errorPath, q.errorStamp) ? q.error : undefined };
}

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

/** Below 900px the shell is the phone's: a tab bar and a Menu sheet instead of the sidebar (styles.css). */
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

/** How many modal layers (the palette, every Dialog) are open: screens' shortcuts wait until none is (QC417-6, QC418-1). */
let modals = 0;

/** While `open`, a modal layer is up: every useHotkey not marked overModal is suspended. */
export function useModal(open: boolean): void {
  useEffect(() => {
    if (!open) return;
    modals++;
    return () => {
      modals--;
    };
  }, [open]);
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
      if (modals > 0 && !overModal) return;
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

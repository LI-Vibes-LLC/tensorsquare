import { useCallback, useEffect, useRef, useState } from 'react';
import { readStored, readText, writeStored } from '@tensorsquare/ui';
import { api, ApiError, bankApi, sessionTag } from './api';

// TensorBank's useApi (apps/web/src/hooks.ts): fetch a path, refetch when it changes, drop stale answers.

export interface Query<T> {
  data: T | undefined;
  error: ApiError | undefined;
  loading: boolean;
  reload: () => void;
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

/** How long a polled request may stay unanswered before it is given up on and asked again (at least three polls). */
const POLL_STALL_MS = 30_000;

export function useApi<T>(path: string | null, opts: { pollMs?: number; stamp?: () => number } = {}): Query<T> {
  // Data is kept with the path it came from and shown only for that path: when the path changes, nothing of the
  // previous screen's object can be acted on while the new one loads.
  const [state, setState] = useState<{ path: string | null; data: T | undefined; stamp: number | undefined }>({ path, data: undefined, stamp: undefined });
  const [failure, setFailure] = useState<{ error: ApiError; path: string; stamp: number | undefined }>();
  const [loading, setLoading] = useState(path !== null);
  const [nonce, setNonce] = useState(0);
  const seq = useRef(0);
  const stampRef = useRef(opts.stamp);
  stampRef.current = opts.stamp;
  // Light polling while the screen is visible (Needs you changes as agents talk), one request at a time (QC4-6): the
  // next is asked for `pollMs` after the last one answered, never while it is still on its way, so a slow answer is
  // still taken. After a failure the wait doubles (up to a minute, or four polls if longer); a request that hasn't
  // answered within POLL_STALL_MS (or three polls) is given up on and asked again. A reload asks at once, as before.
  const pollRef = useRef(opts.pollMs);
  pollRef.current = opts.pollMs;
  const poll = useRef<{ timer?: number; fails: number }>({ fails: 0 });

  useEffect(() => {
    window.clearTimeout(poll.current.timer);
    if (path === null) {
      setLoading(false);
      return;
    }
    const mine = ++seq.current;
    const stamp = stampRef.current?.();
    setLoading(true);
    const again = () => {
      if (mine !== seq.current) return;
      if (document.visibilityState === 'visible') setNonce((n) => n + 1);
      else poll.current.timer = window.setTimeout(again, pollRef.current ?? POLL_STALL_MS);
    };
    const every = pollRef.current;
    if (every) poll.current.timer = window.setTimeout(again, Math.max(POLL_STALL_MS, every * 3));
    api
      .get<T>(path)
      .then((d) => {
        if (mine !== seq.current) return;
        poll.current.fails = 0;
        setState({ path, data: d, stamp });
        setFailure(undefined);
      })
      .catch((e: unknown) => {
        if (mine !== seq.current) return;
        poll.current.fails++;
        setFailure({ error: e instanceof ApiError ? e : new ApiError(0, 'ERROR', String(e)), path, stamp });
      })
      .finally(() => {
        if (mine !== seq.current) return;
        setLoading(false);
        window.clearTimeout(poll.current.timer);
        const ms = pollRef.current;
        if (ms) poll.current.timer = window.setTimeout(again, Math.min(ms * 2 ** poll.current.fails, Math.max(ms * 4, 60_000)));
      });
  }, [path, nonce]);
  useEffect(
    () => () => {
      // Gone: an answer still on its way schedules nothing more.
      seq.current++;
      window.clearTimeout(poll.current.timer);
    },
    [],
  );

  const reload = useCallback(() => {
    seq.current++;
    setNonce((n) => n + 1);
  }, []);
  const setData = useCallback(
    (d: T | ((prev: T | undefined) => T | undefined)) =>
      setState((s) => ({ ...s, data: typeof d === 'function' ? (d as (prev: T | undefined) => T | undefined)(s.data) : d })),
    [],
  );
  const mine = state.path === path;
  return {
    data: mine ? state.data : undefined,
    error: failure?.error,
    loading,
    reload,
    setData,
    dataPath: mine && state.data !== undefined ? (state.path ?? undefined) : undefined,
    dataStamp: mine ? state.stamp : undefined,
    errorPath: failure?.path,
    errorStamp: failure?.stamp,
  };
}

/**
 * What a query holds for `path`, the request on screen (TensorBank's CQ419-1): its data and its error only when they
 * came from that request (and, given a `stamp`, from one begun at that stamp). A list, a count, a selection, a bulk
 * action or "Show more" reads this, so it never acts on what an earlier filter found or failed to find (QC418-3,
 * QC419-2).
 */
export function answerTo<T>(q: Query<T>, path: string | null, stamp?: number): { data: T | undefined; error: ApiError | undefined } {
  const ours = (p: string | undefined, s: number | undefined) => path !== null && p === path && (stamp === undefined || s === stamp);
  return { data: ours(q.dataPath, q.dataStamp) ? q.data : undefined, error: ours(q.errorPath, q.errorStamp) ? q.error : undefined };
}

/** Runs an action with a busy flag and a toast on failure. */
export function useAction(toast: (tone: 'ok' | 'err' | 'info', text: string) => void) {
  const [busy, setBusy] = useState<string | null>(null);
  const run = useCallback(
    async <T,>(key: string, fn: () => Promise<T>, done?: string): Promise<T | undefined> => {
      setBusy(key);
      try {
        const out = await fn();
        if (done) toast('ok', done);
        return out;
      } catch (e) {
        toast('err', e instanceof ApiError ? e.message : String(e));
        return undefined;
      } finally {
        setBusy(null);
      }
    },
    [toast],
  );
  return { busy, run };
}

/** Whether this Square has a TensorBank: its API answers (installed), says there is none (404), or hasn't answered yet
 * (undefined). Any other failure counts as installed, so its places stay offered. Asked once per page load (the palette
 * marks TensorBank's places unavailable on a Square without one). */
export type BankPresence = 'installed' | 'none' | undefined;
let bankPresence: BankPresence;
let bankAsked: Promise<BankPresence> | null = null;
function askBankPresence(): Promise<BankPresence> {
  bankAsked ??= bankApi
    .get<unknown>('/session')
    .then((): BankPresence => 'installed')
    .catch((e: unknown): BankPresence => (e instanceof ApiError && e.status === 404 ? 'none' : 'installed'))
    .then((p) => (bankPresence = p));
  return bankAsked;
}
export function useBankPresence(): BankPresence {
  const [p, setP] = useState<BankPresence>(bankPresence);
  useEffect(() => {
    let live = true;
    void askBankPresence().then((v) => live && setP(v));
    return () => {
      live = false;
    };
  }, []);
  return p;
}

const DRAFT = 'ts.draft.';
/** A draft left untouched this long is forgotten: put back no more, and removed when next seen. */
const DRAFT_HOURS = 4;

/** A kept draft: its value, the sign-in it was written in (api.ts sessionTag), and when it was last written. */
interface KeptDraft {
  v: unknown;
  s: string;
  t: number;
}
const isKept = (x: unknown): x is KeptDraft => !!x && typeof x === 'object' && 'v' in x && typeof (x as KeptDraft).s === 'string' && typeof (x as KeptDraft).t === 'number';
/** Whether a kept draft may be put back now: this sign-in's, and not abandoned. */
const current = (d: KeptDraft, tag: string | null) => !!tag && d.s === tag && d.t <= Date.now() && Date.now() - d.t < DRAFT_HOURS * 3_600_000;

// What looks like a credential (packages/policy secrets.ts, its high-precision patterns and its `password = …` rule): a
// draft holding one is kept only as long as its screen, never written to storage.
const CREDENTIAL = [
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/,
  /\bsk-(?:proj-|ant-|svcacct-)?[A-Za-z0-9_-]{20,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{40,}/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /\btb(?:at|rt|ac|cs|dv|s)_[A-Za-z0-9_-]{20,}/,
  /\bts(?:ak|ses|csrf|svc|dl|sq|iv|cr|ri|se|at|rt|ac|wk|bk|su|sr|hp|i)_[A-Za-z0-9_.-]{20,}/,
  /\/setup#[A-Za-z0-9_-]{30,}/,
];
const ASSIGNMENT = /\b(?:api[_-]?key|secret|password|passwd|token|client[_-]?secret|auth[_-]?token)["']?\s*[:=]\s*["']?([^\s"'`,;()\\]{12,})/gi;
function holdsCredential(v: unknown): boolean {
  if (typeof v === 'string') return CREDENTIAL.some((re) => re.test(v)) || [...v.matchAll(ASSIGNMENT)].some((m) => /[A-Za-z]/.test(m[1]!) && /\d/.test(m[1]!));
  if (v && typeof v === 'object') return Object.values(v).some(holdsCredential);
  return false;
}

/** Every draft kept in this tab's storage (for one sign-in or another). */
function draftKeys(): string[] {
  try {
    const s = window.sessionStorage;
    const out: string[] = [];
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i);
      if (k?.startsWith(DRAFT)) out.push(k);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Forgets the drafts kept in this tab (QC2-3 of hill climb 2): all of them when signed out (signing out, a session that
 * ended, a page that finds itself signed out), or, signed in, those of another sign-in and those abandoned.
 */
export function forgetDrafts(signedInAs: string | null = null): void {
  for (const k of draftKeys()) {
    const kept = signedInAs ? readStored(k, isKept, 'session') : null;
    if (!kept || !current(kept, signedInAs)) writeStored(k, null, 'session');
  }
}

/**
 * Something the owner has written and not sent yet (an answer on Today, a question in Ask an agent): kept in this tab
 * (session storage, under ts.draft.<key>), so it is still there after leaving the screen, closing a dialog by mistake,
 * or a trip to TensorBank and back (another app: a full page load). Setting it back to `empty` (as sending does) forgets
 * it. Storage that is blocked only means the draft lives as long as the screen does, as before. It is kept for this
 * sign-in only and put back only in it, is forgotten on signing out or when the session ends (App.tsx forgetDrafts), and
 * after DRAFT_HOURS untouched; one that looks like it holds a password, key or token is never written to storage (QC2-3).
 */
export function useDraft<T>(key: string, empty: T, valid: (v: unknown) => v is T): [T, (next: T | ((prev: T) => T)) => void] {
  const at = `${DRAFT}${key}`;
  const blank = JSON.stringify(empty);
  const [value, setValue] = useState<T>(() => {
    const kept = readStored(at, isKept, 'session');
    if (kept && current(kept, sessionTag()) && valid(kept.v)) return kept.v;
    if (kept || readText(at, 'session') !== null) writeStored(at, null, 'session');
    return empty;
  });
  const set = useCallback(
    (next: T | ((prev: T) => T)) =>
      setValue((prev) => {
        const v = typeof next === 'function' ? (next as (prev: T) => T)(prev) : next;
        const tag = sessionTag();
        const keep = JSON.stringify(v) !== blank && !holdsCredential(v);
        writeStored(at, tag && keep ? ({ v, s: tag, t: Date.now() } satisfies KeptDraft) : null, 'session');
        return v;
      }),
    [at, blank],
  );
  return [value, set];
}

/** A draft that is plain text. */
export const isText = (v: unknown): v is string => typeof v === 'string';

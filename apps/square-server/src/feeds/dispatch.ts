import { randomUUID } from 'node:crypto';
import * as z from 'zod';
import { SquareError } from '@tensorsquare/contracts';
import { redactSecrets } from '@tensorsquare/policy';
import { getSetting, setSetting } from '../db.js';
import type { Principal } from '../principals.js';
import type { Square } from '../square.js';
import { getFeed, type FeedRow } from './feeds.js';

// The website update (the owner): when a feed publishes a new item (a record, or a new version of one), the
// Square starts the website's update job on GitHub (a workflow_dispatch), once the item can be read at the feed's public
// address. Publishing itself is never touched: the owner's Publish (server) and the worker's auto mode both just add
// entries to feed_entries, and this looks for entries above the last one it handled, so it can never block, slow or undo
// a publish. It runs in the server process only (the worker has no vault key): a timer every 10 s, plus a nudge after the
// owner's Publish (routes.ts).
//
// Per feed, in the settings table (no migration: 56+ are TensorHall's):
//  - feed_dispatch:<feed id>        what to start (enabled, repository, workflow file, ref) and its revision;
//  - feed_dispatch_token:<feed id>  the GitHub token, sealed under the vault's master key (Vault.sealDetached, bound to
//                                   feed-dispatch:<feed id>); never readable through any API; never exported;
//  - feed_dispatch_state:<feed id>  the last entry handled, the batch waiting (to be readable, or between tries) and the
//                                   last result; never exported. All three go when the feed is deleted (feeds.ts).
// The request goes only to api.github.com (never configurable). Only HTTP 204 is success; any other answer is tried
// again twice (after 5 s, then 20 s), then given up and shown to the owner as failed. Several entries published
// close together share one request (the newest; the website reads the whole feed). Removals never start one.
//
// The state is changed only by compare-and-set (QC-fd1-2): each write names the exact value it replaces, so of two
// processes (or two passes) that read the same state, one write wins and the other stops. A request is claimed (its
// runner and time, in the state) before anything leaves; a claim older than the lease belongs to a process that is gone:
// one still being admitted (nothing sent yet) is released and tried again, one being sent is reported as unknown and never
// sent again. A result, the frontier (handled_seq) and the batch's removal are one write (QC-fd1-3). Each request is
// first admitted to custody as an external effect (QC-fd1-1): custody unreachable, it waits, and publishing is never held.

/** The one host requests go to. */
export const GITHUB_API = 'https://api.github.com';
const API_VERSION = '2022-11-28';

const configKey = (feedId: string) => `feed_dispatch:${feedId}`;
const tokenKey = (feedId: string) => `feed_dispatch_token:${feedId}`;
export const stateKey = (feedId: string) => `feed_dispatch_state:${feedId}`;
const sealContext = (feedId: string) => `feed-dispatch:${feedId}`;
/** Every setting of one feed's website update (removed with the feed: feeds.ts deleteFeed). */
/**
 * The token's generation (M1-1): advanced by every store and every removal (one with no token stored too), and read by a
 * store before it waits for custody and again under the lock that writes: a removal while a store waits wins.
 */
const genKey = (feedId: string) => `feed_dispatch_gen:${feedId}`;
const tokenGen = (sq: Square, feedId: string) => Number(getSetting(sq.db, genKey(feedId)) ?? '0');
const bumpGen = (sq: Square, feedId: string) => setSetting(sq.db, genKey(feedId), String(tokenGen(sq, feedId) + 1));
/**
 * The feed's epoch (M2-3): advanced when the feed is deleted. A deleted feed made again (same slug) reuses its row and
 * id, so a settings change waiting for custody checks this, not only the settings' revision (which starts over).
 */
const epochKey = (feedId: string) => `feed_dispatch_epoch:${feedId}`;
const feedEpoch = (sq: Square, feedId: string) => Number(getSetting(sq.db, epochKey(feedId)) ?? '0');
/** What a deleted feed's website update leaves behind: nothing but the two counters, which outlive it (M2-3). */
export const dispatchKeys = (feedId: string) => [configKey(feedId), tokenKey(feedId), stateKey(feedId)];


/** Errors that mean the request never reached GitHub (no connection was made): safe to try again (M3-13). */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

export const DISPATCH_TIMING = {
  /** How often the timer looks. */
  tickMs: 10_000,
  /** How often a waiting item is looked for at the public address (nudges don't look sooner). */
  checkEveryMs: 10_000,
  /** How long, from when the batch was first seen, it may take to show there (QC-fd1-8: a deadline, not a count). */
  readableForMs: 10 * 60_000,
  /** Waits before the second and third tries. */
  retryWaitsMs: [5_000, 20_000] as readonly number[],
  requestTimeoutMs: 15_000,
  /** A claim older than this belongs to a process that is gone (a request takes at most requestTimeoutMs). */
  leaseMs: 5 * 60_000,
};

const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;
const WORKFLOW = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/;
// A branch or tag name as git allows one (no "..", "//", "@{", a leading "/" or "-", a trailing "/", "." or ".lock").
const REF = /^(?![/-])(?!.*(?:\.\.|\/\/|@\{|\.lock$|\/$|\.$))[A-Za-z0-9._/-]{1,200}$/;
// A GitHub token: fine-grained (github_pat_…) or classic (ghp_…). Checked only for its shape; never echoed.
const TOKEN = /^(?:github_pat_[A-Za-z0-9_]{22,251}|gh[pousr]_[A-Za-z0-9]{36,251})$/;

export interface DispatchConfig {
  enabled: boolean;
  repo: string;
  workflow: string;
  ref: string;
  rev: number;
  updated_at: string | null;
}

export type Outcome = 'started' | 'failed' | 'skipped_no_token' | 'token_unreadable' | 'not_readable' | 'withdrawn' | 'off' | 'interrupted';

/** The last request's result (or why none was sent), as the feed's page shows it. */
export interface DispatchResult {
  at: string;
  outcome: Outcome;
  /** The last answer's HTTP status (0: no answer); null when nothing was sent. */
  status: number | null;
  attempts: number;
  /** The newest entry it was for, and how many new entries it covered. */
  seq: number;
  item_id: string;
  covers: number;
  /** A short, screened summary of GitHub's answer to a failure (its message), never the body itself. */
  note: string | null;
}

interface Attempt {
  at: string;
  status: number;
}

interface Pending {
  /** The batch's newest entry still served (the one looked for), and how many it covers. */
  seq: number;
  item_id: string;
  covers: number;
  seen_at: string;
  /** Given up as not readable after this (ms), kept when newer entries join the batch. */
  deadline_ms: number;
  /** Not looked for at the public address again before this (ms). */
  next_check_ms: number;
  checks: number;
  attempts: Attempt[];
  /** The next try not before this (ms). */
  next_attempt_ms: number;
  /** Claimed by a runner: being admitted to custody (nothing sent yet) or being sent. */
  inflight: { runner: string; at_ms: number; phase: 'admitting' | 'sending' } | null;
  /** Why it waits, when not for the public address: custody couldn't be reached. */
  held: 'custody' | null;
}

interface State {
  /** Raised by every write (no two states are alike, so a compare-and-set never matches an older one). */
  n: number;
  handled_seq: number;
  pending: Pending | null;
  last: DispatchResult | null;
}

const ConfigShape = z.object({ enabled: z.boolean(), repo: z.string(), workflow: z.string(), ref: z.string(), rev: z.number().int(), updated_at: z.string().nullable() });

/** No feed has a default destination (QC-a1-30): the website update is off until the owner names the repository. */
function defaults(_f: Pick<FeedRow, 'slug'>): DispatchConfig {
  return { enabled: false, repo: '', workflow: '', ref: 'main', rev: 0, updated_at: null };
}

export function dispatchConfig(sq: Square, f: Pick<FeedRow, 'id' | 'slug'>): DispatchConfig {
  const raw = getSetting(sq.db, configKey(f.id));
  if (raw) {
    try {
      const c = ConfigShape.safeParse(JSON.parse(raw));
      if (c.success) return c.data;
    } catch {
      // Unreadable: the defaults, which the owner can save over.
    }
  }
  return defaults(f);
}

/** The state as stored (its exact text, for compare-and-set) and parsed; `s` null when it can't be read. */
function loadState(sq: Square, feedId: string): { raw: string; s: State | null } | null {
  const raw = getSetting(sq.db, stateKey(feedId));
  if (raw === null) return null;
  try {
    const s = JSON.parse(raw) as State;
    if (typeof s.handled_seq === 'number' && typeof s.n === 'number' && (s.pending === null || Array.isArray(s.pending.attempts))) return { raw, s };
  } catch {
    // Unreadable: started again from the feed as it is now, which never sends for what is already there.
  }
  return { raw, s: null };
}

/**
 * Writes `next` in place of exactly `prevRaw` (null: only if there is no state yet). Returns the new text, or null when
 * the state had changed meanwhile (another process or pass): then nothing is written.
 */
function casState(sq: Square, feedId: string, prevRaw: string | null, next: State): string | null {
  next.n += 1;
  const raw = JSON.stringify(next);
  const now = new Date(sq.now()).toISOString();
  const changed =
    prevRaw === null
      ? sq.db.prepare('INSERT OR IGNORE INTO settings (k, v, updated_at) VALUES (?, ?, ?)').run(stateKey(feedId), raw, now).changes
      : sq.db.prepare('UPDATE settings SET v = ?, updated_at = ? WHERE k = ? AND v = ?').run(raw, now, stateKey(feedId), prevRaw).changes;
  return changed === 1 ? raw : null;
}

const maxSeq = (sq: Square, feedId: string) => (sq.db.prepare('SELECT MAX(seq) AS seq FROM feed_entries WHERE feed_id = ?').get(feedId) as { seq: number | null }).seq ?? 0;

interface StoredToken {
  sealed: string;
  stored_at: string;
}

function storedToken(sq: Square, feedId: string): StoredToken | null {
  const raw = getSetting(sq.db, tokenKey(feedId));
  if (!raw) return null;
  try {
    const t = JSON.parse(raw) as StoredToken;
    return typeof t.sealed === 'string' ? t : null;
  } catch {
    return null;
  }
}

// ---- What the owner sees and changes (feeds/routes.ts, behind the owner's gate)

export interface DispatchView {
  feed_id: string;
  host: string;
  settings: DispatchConfig;
  token: { stored: boolean; stored_at: string | null };
  /** An item waiting: to show at the public address, for custody, or between tries. */
  pending: { seq: number; seen_at: string; checks: number; sending: boolean; attempts: number; held: 'custody' | null } | null;
  last: DispatchResult | null;
  /** How long an item may take to show at the public address (the policy the page names). */
  readable_minutes: number;
}

function mustFeed(sq: Square, id: string): FeedRow {
  const f = getFeed(sq, id);
  if (!f) throw new SquareError('NOT_FOUND', 'No such feed.');
  return f;
}

export function dispatchView(sq: Square, feedId: string): DispatchView {
  const f = mustFeed(sq, feedId);
  const t = storedToken(sq, f.id);
  const s = loadState(sq, f.id)?.s ?? null;
  const p = s?.pending ?? null;
  return {
    feed_id: f.id,
    host: new URL(GITHUB_API).host,
    settings: dispatchConfig(sq, f),
    token: { stored: !!t, stored_at: t?.stored_at ?? null },
    pending: p ? { seq: p.seq, seen_at: p.seen_at, checks: p.checks, sending: p.attempts.length > 0 || !!p.inflight, attempts: p.attempts.length, held: p.held } : null,
    last: s?.last ?? null,
    readable_minutes: Math.round(DISPATCH_TIMING.readableForMs / 60_000),
  };
}

const Change = z
  .object({
    expected_rev: z.number().int(),
    enabled: z.boolean().optional(),
    repo: z.string().trim().max(141).regex(REPO, 'The repository is owner/name, like your-org/your-website.').optional(),
    workflow: z.string().trim().max(110).regex(WORKFLOW, 'The workflow file is its file name, like release-watch.yml.').optional(),
    ref: z.string().trim().max(200).regex(REF, 'The branch is a branch or tag name, like main.').optional(),
  })
  .strict();
const TokenBody = z.object({ token: z.string().max(400) }).strict();

function parse<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  const r = schema.safeParse(raw);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new SquareError('INVALID_REQUEST', i?.message && !i.message.startsWith('Invalid') ? i.message : `${i?.path.join('.') || 'The request'} is not valid.`);
  }
  return r.data;
}

/**
 * The owner's change to what is started. A new repository, workflow file or branch, or turning it on, needs a fresh
 * proof (it changes where a request with the token goes) and reaches custody first (QC-fd1-1: custody unreachable, it
 * isn't applied); turning it off applies at once, history after. In history, never the token.
 */
export async function setDispatchConfig(sq: Square, owner: Principal, feedId: string, raw: unknown, opts: { confirm: () => void; stillOwner?: () => boolean }): Promise<DispatchView> {
  const b = parse(Change, raw);
  const f = mustFeed(sq, feedId);
  const c0 = dispatchConfig(sq, f);
  if (b.expected_rev !== c0.rev) throw new SquareError('CONFLICT', 'It changed since you read it: open it again.');
  const next = { enabled: b.enabled ?? c0.enabled, repo: b.repo ?? c0.repo, workflow: b.workflow ?? c0.workflow, ref: b.ref ?? c0.ref };
  if (next.enabled && (!next.repo || !next.workflow || !next.ref)) throw new SquareError('INVALID_REQUEST', 'Choose the repository, workflow file and branch before turning it on.');
  const target = next.repo !== c0.repo || next.workflow !== c0.workflow || next.ref !== c0.ref;
  const changed = target || next.enabled !== c0.enabled;
  if (!changed) return dispatchView(sq, f.id);
  const widens = target || (next.enabled && !c0.enabled);
  const payload = { slug: f.slug, enabled: next.enabled, repo: next.repo, workflow: next.workflow, ref: next.ref };
  const write = () => setSetting(sq.db, configKey(f.id), JSON.stringify({ ...next, rev: c0.rev + 1, updated_at: new Date(sq.now()).toISOString() } satisfies DispatchConfig));
  if (!widens) {
    // Turning it off: at once, history after (a restrictive control).
    sq.db.transaction(() => {
      if (dispatchConfig(sq, f).rev !== c0.rev) throw new SquareError('CONFLICT', 'It changed since you read it: open it again.');
      write();
    })();
    sq.logAfterRestrictive({ type: 'feed.website_update_changed', actor: owner.id, chain: [owner.id], subject: f.id, payload });
    return dispatchView(sq, f.id);
  }
  opts.confirm();
  const epoch0 = feedEpoch(sq, f.id);
  await sq.journal.admitExternal({ type: 'feed.website_update_changing', actor: owner.id, chain: [owner.id], subject: f.id, payload });
  try {
    sq.db
      .transaction(() => {
        if (!getFeed(sq, f.id)) throw new SquareError('NOT_FOUND', 'No such feed.');
        // M1-2: a widening commits only while the session that asked for it is still signed in.
        if (opts.stillOwner && !opts.stillOwner()) throw new SquareError('UNAUTHENTICATED', 'Sign in again.');
        // M2-3: deleted (and maybe made again) meanwhile: its settings were removed with it; this change belongs to the old one.
        if (feedEpoch(sq, f.id) !== epoch0) throw new SquareError('CONFLICT', 'The feed was deleted meanwhile: nothing was changed.');
        if (dispatchConfig(sq, f).rev !== c0.rev) throw new SquareError('CONFLICT', 'It changed since you read it: open it again.');
        write();
      })
      .immediate();
  } catch (e) {
    sq.logAfterRestrictive({ type: 'feed.website_update_change_aborted', actor: owner.id, chain: [owner.id], subject: f.id, payload: { slug: f.slug } });
    throw e;
  }
  sq.logAfterRestrictive({ type: 'feed.website_update_changed', actor: owner.id, chain: [owner.id], subject: f.id, payload });
  return dispatchView(sq, f.id);
}

/**
 * Stores (or replaces) the feed's GitHub token, sealed: a fresh proof, and custody first (it lets requests go). The answer
 * says only that it is stored.
 */
export async function storeDispatchToken(sq: Square, owner: Principal, feedId: string, raw: unknown, opts: { confirm: () => void; stillOwner?: () => boolean }): Promise<DispatchView> {
  const b = parse(TokenBody, raw);
  const token = b.token.trim();
  if (!TOKEN.test(token)) throw new SquareError('INVALID_REQUEST', 'That doesn’t look like a GitHub token: a fine-grained token starts with github_pat_.');
  const f = mustFeed(sq, feedId);
  opts.confirm();
  const replaced = !!storedToken(sq, f.id);
  const gen0 = tokenGen(sq, f.id);
  const sealed = sq.vault.sealDetached(sealContext(f.id), token);
  await sq.journal.admitExternal({ type: 'feed.website_token_storing', actor: owner.id, chain: [owner.id], subject: f.id, payload: { slug: f.slug, replaced } });
  try {
    sq.db
      .transaction(() => {
        if (!getFeed(sq, f.id)) throw new SquareError('NOT_FOUND', 'No such feed.');
        // M1-2: the session that asked still signed in, as it commits (signed out while custody admitted it: nothing stored).
        if (opts.stillOwner && !opts.stillOwner()) throw new SquareError('UNAUTHENTICATED', 'Sign in again.');
        // M1-1: removed or replaced meanwhile (another tab): this older store never puts a token back.
        if (tokenGen(sq, f.id) !== gen0) throw new SquareError('CONFLICT', 'The token was removed or replaced meanwhile: this one wasn’t stored. Open it again.');
        setSetting(sq.db, tokenKey(f.id), JSON.stringify({ sealed, stored_at: new Date(sq.now()).toISOString() } satisfies StoredToken));
        bumpGen(sq, f.id);
      })
      .immediate();
  } catch (e) {
    sq.logAfterRestrictive({ type: 'feed.website_token_store_aborted', actor: owner.id, chain: [owner.id], subject: f.id, payload: { slug: f.slug } });
    throw e;
  }
  sq.logAfterRestrictive({ type: 'feed.website_token_stored', actor: owner.id, chain: [owner.id], subject: f.id, payload: { slug: f.slug, replaced } });
  return dispatchView(sq, f.id);
}

/**
 * Removes the stored token at once (nothing is sent from then on); history after. Also for a feed already deleted
 * (QC-fd1-9): its token can always be removed.
 */
export function removeDispatchToken(sq: Square, owner: Principal, feedId: string): DispatchView | { removed: boolean } {
  const any = sq.db.prepare('SELECT id, slug, state FROM feeds WHERE id = ?').get(feedId) as { id: string; slug: string; state: string } | undefined;
  // M1-1: the generation moves on with every removal, a token stored or not: a store already waiting for custody is refused.
  const gone = sq.db.transaction(() => {
    const n = sq.db.prepare('DELETE FROM settings WHERE k = ?').run(tokenKey(feedId)).changes > 0;
    if (any) bumpGen(sq, feedId);
    return n;
  })();
  if (!any && !gone) throw new SquareError('NOT_FOUND', 'No such feed.');
  if (gone) sq.logAfterRestrictive({ type: 'feed.website_token_removed', actor: owner.id, chain: [owner.id], subject: feedId, payload: { slug: any?.slug ?? null } });
  return any && any.state !== 'deleted' ? dispatchView(sq, feedId) : { removed: gone };
}

/** A deleted feed's website update (QC-fd1-9): its settings, token and progress, gone (inside deleteFeed's transaction). */
export function forgetFeedDispatch(sq: Square, feedId: string): void {
  const del = sq.db.prepare('DELETE FROM settings WHERE k = ?');
  for (const k of dispatchKeys(feedId)) del.run(k);
  // M2-3: the token's generation and the feed's epoch move on and stay: a token save or a settings change still waiting for
  // custody never lands on the feed made again with the same slug (and id).
  bumpGen(sq, feedId);
  setSetting(sq.db, epochKey(feedId), String(feedEpoch(sq, feedId) + 1));
}

// ---- The dispatcher (the server process)

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface DispatchOptions {
  /** For tests only: a stand-in for the network (the URLs it is given are the real ones). */
  fetch?: Fetch;
  tickMs?: number;
  checkEveryMs?: number;
  readableForMs?: number;
  retryWaitsMs?: readonly number[];
  leaseMs?: number;
  /** For tests only: false runs a second dispatcher beside the registered one (as another process would). */
  register?: boolean;
}

export interface Dispatcher {
  /** Look now (after the owner's Publish), without waiting for the timer. */
  nudge(): void;
  /** One pass now, resolved when it (and any pass under way) is done: for tests. */
  run(): Promise<void>;
  stop(): void;
}

const running = new WeakMap<Square, Dispatcher>();

/** After the owner's Publish (and a feed made live): the server's dispatcher looks now. Nothing in other processes. */
export function nudgeFeedDispatch(sq: Square): void {
  running.get(sq)?.nudge();
}

const logLine = (level: 'info' | 'warn', msg: string, fields: Record<string, unknown>) => {
  const line = JSON.stringify({ level, msg, ...fields });
  if (level === 'warn') console.warn(line);
  else console.log(line);
};

/**
 * GitHub's message about a failure, for the owner's page (never the log): the whole message screened first (the exact
 * token removed, then every credential the detector finds), and only then shortened (QC-fd1-4). If any 8 characters of
 * the token still remain, nothing of the message is kept.
 */
export function summary(text: string, token: string): string | null {
  let message: unknown;
  try {
    message = (JSON.parse(text) as { message?: unknown }).message;
  } catch {
    return null;
  }
  if (typeof message !== 'string' || !message.trim()) return null;
  let s = message.slice(0, 2000);
  if (token) s = s.split(token).join('[REDACTED]');
  s = redactSecrets(s).body;
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  for (let i = 0; token && i + 8 <= token.length; i++) if (s.includes(token.slice(i, i + 8))) return 'GitHub’s message was left out: it looked like it held a credential.';
  s = s.slice(0, 120);
  return s.length ? s : null;
}

/** Starts the server's dispatcher, once per Square. Feeds without a state are started from what they hold now. */
export function startFeedDispatch(sq: Square, opts: DispatchOptions = {}): Dispatcher {
  const register = opts.register !== false;
  const existing = register ? running.get(sq) : undefined;
  if (existing) return existing;
  const doFetch: Fetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const tickMs = opts.tickMs ?? DISPATCH_TIMING.tickMs;
  const checkEvery = opts.checkEveryMs ?? DISPATCH_TIMING.checkEveryMs;
  const readableFor = opts.readableForMs ?? DISPATCH_TIMING.readableForMs;
  const waits = opts.retryWaitsMs ?? DISPATCH_TIMING.retryWaitsMs;
  const maxAttempts = 1 + waits.length;
  const leaseMs = opts.leaseMs ?? DISPATCH_TIMING.leaseMs;
  /** This process's dispatcher, as its claims name it. */
  const runner = randomUUID();
  let stopped = false;
  let busy: Promise<void> | null = null;
  let again = false;
  const sleepers = new Set<() => void>();
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (stopped || ms <= 0) return resolve();
      const done = () => {
        clearTimeout(t);
        sleepers.delete(done);
        resolve();
      };
      const t = setTimeout(done, ms);
      t.unref?.();
      sleepers.add(done);
    });
  const iso = () => new Date(sq.now()).toISOString();

  // The starting point (QC-fd1-5), before anything else can happen: every feed without a state starts from what it holds
  // now, so only what is published from here on starts the update. A feed first seen later (made after this start) has
  // nothing from before it, so everything it serves is new. Settings left by feeds deleted before deletion removed them
  // (QC-fd1-9) go now.
  for (const f of sq.db.prepare("SELECT id, state FROM feeds").all() as { id: string; state: string }[]) {
    if (f.state === 'deleted') forgetFeedDispatch(sq, f.id);
    else if (!loadState(sq, f.id)) casState(sq, f.id, null, { n: 0, handled_seq: maxSeq(sq, f.id), pending: null, last: null });
  }
  for (const r of sq.db.prepare("SELECT k FROM settings WHERE k LIKE 'feed\\_dispatch%' ESCAPE '\\'").all() as { k: string }[]) {
    const id = r.k.slice(r.k.indexOf(':') + 1);
    if (!sq.db.prepare('SELECT 1 FROM feeds WHERE id = ?').get(id)) sq.db.prepare('DELETE FROM settings WHERE k = ?').run(r.k);
  }

  /** The newest entry still served above `after`, and how many there are. */
  const newest = (feedId: string, after: number) =>
    sq.db.prepare('SELECT MAX(seq) AS seq, COUNT(*) AS n FROM feed_entries WHERE feed_id = ? AND seq > ? AND removed = 0 AND data IS NOT NULL').get(feedId, after) as { seq: number | null; n: number };
  const served = (feedId: string, seq: number) => !!sq.db.prepare('SELECT 1 FROM feed_entries WHERE feed_id = ? AND seq = ? AND removed = 0 AND data IS NOT NULL').get(feedId, seq);

  /** The batch's result, the frontier moved past it and the batch removed: one write (QC-fd1-3). */
  const finish = (f: FeedRow, raw: string, s: State, outcome: Outcome, status: number | null, note: string | null = null, extra = 0): boolean => {
    if (stopped) return false;
    const p = s.pending!;
    const attempts = p.attempts.length + extra;
    const next: State = { n: s.n, handled_seq: Math.max(s.handled_seq, p.seq), pending: null, last: { at: iso(), outcome, status, attempts, seq: p.seq, item_id: p.item_id, covers: p.covers, note } };
    if (!casState(sq, f.id, raw, next)) return false;
    const fields = { feed: f.slug, seq: p.seq, outcome, status, attempts };
    if (outcome === 'skipped_no_token') logLine('info', 'feed website update skipped: no token stored', fields);
    else logLine(outcome === 'started' ? 'info' : 'warn', 'feed website update', fields);
    // In history, after (it never holds anything up): what happened, never the token or GitHub's answer. History that
    // can't take it now loses only this note: the result is on the feed's page and in the log.
    const actor = sq.ownerIdOrSystem();
    try {
      sq.log({ type: 'feed.website_update', actor, chain: [actor], subject: f.id, payload: fields });
    } catch {
      console.error(JSON.stringify({ level: 'error', msg: 'feed website update: history append failed', feed: f.slug }));
    }
    return true;
  };

  /** Whether the item can be read at the feed's public address: its seq and id in the page after seq - 1. */
  const readable = async (f: FeedRow, p: Pending): Promise<boolean> => {
    try {
      const res = await doFetch(`${sq.config.publicUrl}/pub/${f.slug}.json?since=${p.seq - 1}`, {
        method: 'GET',
        headers: { accept: 'application/json', 'cache-control': 'no-cache' },
        redirect: 'manual',
        signal: AbortSignal.timeout(DISPATCH_TIMING.requestTimeoutMs),
      });
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        return false;
      }
      const body = (await res.json()) as { items?: { seq?: unknown; id?: unknown; removed?: unknown }[] };
      return Array.isArray(body.items) && body.items.some((i) => i.seq === p.seq && i.id === p.item_id && i.removed !== true);
    } catch {
      return false;
    }
  };

  /** One try: the request exactly as GitHub documents it. Its status (0: no answer) and a screened summary. */
  const post = async (c: DispatchConfig, token: string): Promise<{ status: number; note: string | null; unknown?: boolean }> => {
    const [owner, name] = c.repo.split('/') as [string, string];
    const url = `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/workflows/${encodeURIComponent(c.workflow)}/dispatches`;
    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': API_VERSION, 'content-type': 'application/json', 'user-agent': 'TensorSquare' },
        body: JSON.stringify({ ref: c.ref }),
        redirect: 'manual',
        signal: AbortSignal.timeout(DISPATCH_TIMING.requestTimeoutMs),
      });
      let text = '';
      try {
        text = (await res.text()).slice(0, 4000);
      } catch {
        text = '';
      }
      // QC-ab4-9: a gateway's 502 or 504 says only that GitHub's own answer didn't come back through it; the dispatch may
      // have been accepted behind it (there is no dispatch id to reconcile), so it is treated as a timeout: never sent again.
      if (res.status === 502 || res.status === 504) return { status: res.status, unknown: true, note: `GitHub’s gateway answered ${res.status} (no answer from behind it): it may have started, so it isn’t sent again.` };
      return { status: res.status, note: res.status === 204 ? null : summary(text, token) };
    } catch (e) {
      // M3-13: known not to have gone (no connection was made), or not: a timeout, or a connection cut after sending, may
      // have started the workflow.
      const code = String((e as { cause?: { code?: unknown } }).cause?.code ?? '');
      if (NOT_SENT.has(code)) return { status: 0, note: 'GitHub couldn’t be reached.' };
      return { status: 0, unknown: true, note: e instanceof Error && e.name === 'TimeoutError' ? 'No answer within 15 seconds: it may have started, so it isn’t sent again.' : 'The connection broke before GitHub answered: it may have started, so it isn’t sent again.' };
    }
  };

  /** The token, opened for the one request; null when none is stored; 'unreadable' when it can't be opened. */
  const openToken = (f: FeedRow): string | null | 'unreadable' => {
    const t = storedToken(sq, f.id);
    if (!t) return null;
    try {
      return sq.vault.openDetached(sealContext(f.id), t.sealed);
    } catch {
      return 'unreadable';
    }
  };

  /**
   * Sends the batch's request: up to three tries. Before each, the feed (still there, live) and the item (still served)
   * are checked again (QC-fd1-7), the try is claimed by compare-and-set, admitted to custody (QC-fd1-1), marked as being
   * sent, and only then sent. `raw` is the state as this pass last wrote it; anything else wrote since, it stops.
   */
  const send = async (f0: FeedRow, raw0: string, s: State) => {
    let raw = raw0;
    for (;;) {
      const p = s.pending!;
      const f = getFeed(sq, f0.id);
      if (sq.paused()) return;
      // Paused, deleted or taken back meanwhile: nothing is sent now; the next pass sees what is left.
      if (!f || f.state !== 'live' || !served(f.id, p.seq)) return;
      const c = dispatchConfig(sq, f);
      if (!c.enabled) return void finish(f, raw, s, 'off', p.attempts.at(-1)?.status ?? null);
      const sealed = storedToken(sq, f.id)?.sealed ?? null;
      const token = openToken(f);
      if (token === null) return void finish(f, raw, s, 'skipped_no_token', p.attempts.at(-1)?.status ?? null);
      if (token === 'unreadable') return void finish(f, raw, s, 'token_unreadable', p.attempts.at(-1)?.status ?? null);
      const attempt = p.attempts.length + 1;
      // Claimed: from here no other runner takes it.
      p.inflight = { runner, at_ms: sq.now(), phase: 'admitting' };
      const claimed = casState(sq, f.id, raw, s);
      if (!claimed) return;
      raw = claimed;
      const actor = sq.ownerIdOrSystem();
      try {
        await sq.journal.admitExternal({ type: 'feed.website_update_starting', actor, chain: [actor], subject: f.id, payload: { slug: f.slug, seq: p.seq, attempt, repo: c.repo, workflow: c.workflow, ref: c.ref } });
      } catch {
        if (stopped) return;
        // Custody can't be reached: nothing is sent; it waits and is tried again (publishing goes on).
        p.inflight = null;
        p.held = 'custody';
        p.next_attempt_ms = sq.now() + checkEvery;
        if (casState(sq, f.id, raw, s)) logLine('warn', 'feed website update held: custody unreachable', { feed: f.slug, seq: p.seq });
        return;
      }
      if (stopped) return;
      // QC-b6-3: what allowed this try, read again now that custody has admitted it, right before it is sent: the feed
      // still live, the item still served, sending still on with the same settings, and the same token stored. The owner
      // may have switched it off, removed or replaced the token, paused the feed or taken the item back while custody was
      // admitting it: then nothing is sent, the claim is let go, and the next pass sees what is left (off, no token...).
      const fNow = getFeed(sq, f.id);
      const cNow = fNow ? dispatchConfig(sq, fNow) : null;
      if (sq.paused() || !fNow || fNow.state !== 'live' || !served(fNow.id, p.seq) || !cNow || !cNow.enabled || cNow.rev !== c.rev || cNow.repo !== c.repo || cNow.workflow !== c.workflow || cNow.ref !== c.ref || (storedToken(sq, f.id)?.sealed ?? null) !== sealed) {
        p.inflight = null;
        if (casState(sq, f.id, raw, s)) logLine('info', 'feed website update not sent: changed while custody admitted it', { feed: f.slug, seq: p.seq });
        return;
      }
      p.inflight = { runner, at_ms: sq.now(), phase: 'sending' };
      p.held = null;
      const sending = casState(sq, f.id, raw, s);
      if (!sending) return;
      raw = sending;
      const r = await post(c, token);
      // A stopped dispatcher writes nothing more: the try stays marked as being sent, and recovery says so.
      if (stopped) return;
      p.attempts.push({ at: iso(), status: r.status });
      p.inflight = null;
      // Only the status code in the log: never GitHub's answer.
      logLine(r.status === 204 ? 'info' : 'warn', 'feed website update try', { feed: f.slug, seq: p.seq, attempt, status: r.status });
      if (r.status === 204) return void finish(f, raw, s, 'started', 204);
      // M3-13: sent, but no answer came back (it may have started the workflow): never sent again, shown as interrupted
      // for the owner to check. Only a request known not to have gone (a refused connection) is tried again.
      if (r.unknown) return void finish(f, raw, s, 'interrupted', r.status, r.note);
      if (p.attempts.length >= maxAttempts) return void finish(f, raw, s, 'failed', r.status, r.note);
      const wait = waits[p.attempts.length - 1] ?? 0;
      p.next_attempt_ms = sq.now() + wait;
      const saved = casState(sq, f.id, raw, s);
      if (!saved) return;
      raw = saved;
      await sleep(wait);
      if (stopped) return;
      // Anything written meanwhile (the feed deleted, another runner): stop here.
      if (loadState(sq, f.id)?.raw !== raw) return;
    }
  };

  const stepFeed = async (f: FeedRow) => {
    // M2-15: while the owner has paused the Square (Pause, or Emergency stop) nothing is sent: what waits keeps waiting, and
    // goes once the Square is resumed. Checked again before each try and once custody has admitted it.
    if (sq.paused()) return;
    let loaded = loadState(sq, f.id);
    if (!loaded || !loaded.s) {
      // First seen after the start (a feed made since): everything it serves is new. Unreadable: started from now.
      const s0: State = { n: loaded?.s?.n ?? 0, handled_seq: loaded ? maxSeq(sq, f.id) : 0, pending: null, last: null };
      if (!casState(sq, f.id, loaded?.raw ?? null, s0)) return;
      loaded = loadState(sq, f.id);
      if (!loaded?.s) return;
    }
    let raw = loaded.raw;
    const s = loaded.s!;
    const now = sq.now();
    let p = s.pending;
    if (p?.inflight) {
      // Another live runner's (or ours, under way): left alone until its lease runs out (QC-fd1-2).
      if (p.inflight.runner === runner || now - p.inflight.at_ms < leaseMs) return;
      if (p.inflight.phase === 'sending') return void finish(f, raw, s, 'interrupted', p.attempts.at(-1)?.status ?? null, null, 1);
      // Abandoned before anything was sent: released, and tried again.
      p.inflight = null;
      const released = casState(sq, f.id, raw, s);
      if (!released) return;
      raw = released;
    }
    // A batch whose request already ended (state from before results were written in one step): finished, never sent again.
    if (p && p.attempts.at(-1)?.status === 204) return void finish(f, raw, s, 'started', 204);
    if (p && p.attempts.length >= maxAttempts) return void finish(f, raw, s, 'failed', p.attempts.at(-1)!.status);
    // While the feed is paused nothing new is public: what was published waits until it is live.
    if (f.state !== 'live') return;
    // The batch: the newest entry still served above the frontier (QC-fd1-6: if the one looked for was taken back, an
    // older one of the batch still served takes its place; none left, the batch is over).
    const top = newest(f.id, s.handled_seq);
    if (top.seq === null) {
      if (p) finish(f, raw, s, 'withdrawn', p.attempts.at(-1)?.status ?? null);
      return;
    }
    if (!p || p.seq !== top.seq) {
      const item = sq.db.prepare('SELECT item_id FROM feed_entries WHERE feed_id = ? AND seq = ?').get(f.id, top.seq) as { item_id: string };
      p = p
        ? { ...p, seq: top.seq, item_id: item.item_id, covers: top.n, next_check_ms: now }
        : { seq: top.seq, item_id: item.item_id, covers: top.n, seen_at: iso(), deadline_ms: now + readableFor, next_check_ms: now, checks: 0, attempts: [], next_attempt_ms: 0, inflight: null, held: null };
      s.pending = p;
      const moved = casState(sq, f.id, raw, s);
      if (!moved) return;
      raw = moved;
    }
    if (!dispatchConfig(sq, f).enabled) {
      // Off (every feed but Release Watch until the owner sets it up): passed over quietly, the last result kept.
      casState(sq, f.id, raw, { ...s, handled_seq: Math.max(s.handled_seq, p.seq), pending: null });
      return;
    }
    // No token: nothing to wait for. Said in the log and on the feed's page.
    const token = openToken(f);
    if (token === null) return void finish(f, raw, s, 'skipped_no_token', null);
    if (token === 'unreadable') return void finish(f, raw, s, 'token_unreadable', null);
    // Looked for at most every checkEvery (nudges don't look sooner: QC-fd1-8); a try waits for its own time.
    if (now < p.next_check_ms || (p.attempts.length > 0 && now < p.next_attempt_ms) || (p.held && now < p.next_attempt_ms)) return;
    // Readable at the public address, checked again before every first or resumed try (QC-fd1-7).
    const ok = await readable(f, p);
    if (stopped) return;
    if (loadState(sq, f.id)?.raw !== raw) return;
    p.checks++;
    p.next_check_ms = sq.now() + checkEvery;
    if (!ok) {
      if (sq.now() >= p.deadline_ms) return void finish(f, raw, s, 'not_readable', p.attempts.at(-1)?.status ?? null);
      casState(sq, f.id, raw, s);
      return;
    }
    const checked = casState(sq, f.id, raw, s);
    if (!checked) return;
    await send(f, checked, s);
  };

  const pass = async () => {
    const feeds = sq.db.prepare("SELECT * FROM feeds WHERE state != 'deleted' ORDER BY created_at").all() as FeedRow[];
    for (const f of feeds) {
      if (stopped) return;
      try {
        await stepFeed(f);
      } catch (e) {
        // Never a token or an answer in the log: what failed, by kind.
        console.error(JSON.stringify({ level: 'error', msg: 'feed website update step', feed: f.slug, error: e instanceof Error ? e.name : 'unknown' }));
      }
    }
  };

  const run = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (busy) {
      again = true;
      return busy;
    }
    busy = (async () => {
      do {
        again = false;
        await pass();
      } while (again && !stopped);
    })().finally(() => {
      busy = null;
    });
    return busy;
  };

  const timer = setInterval(() => void run(), tickMs);
  timer.unref?.();
  const d: Dispatcher = {
    nudge: () => void run(),
    run,
    stop: () => {
      stopped = true;
      clearInterval(timer);
      for (const wake of [...sleepers]) wake();
      if (running.get(sq) === d) running.delete(sq);
    },
  };
  if (register) running.set(sq, d);
  return d;
}

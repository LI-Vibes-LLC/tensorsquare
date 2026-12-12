import express from 'express';
import { listConnections, getConnection, type Connection } from '../connections/connections.js';
import { bankAccessToken, COLLECT_SCOPES, grantGen } from '../connections/google.js';
import { getSetting, setSetting } from '../db.js';
import type { Square } from '../square.js';

// The vault token source (B16): the Bank's Gmail, Drive and Calendar collectors read through the owner's
// Google connection in the Square, marked "Remember in TensorBank". The Square keeps every Google credential (the
// client secret and the refresh token stay in its vault); the Bank holds only a link (the account, its scopes, and a
// generation naming the Square's grant) and asks the Square for an access token when it syncs, one short-lived token at a
// time, by a call signed with the key they share (bank/tokens.ts verifyCallback).
//
// - Linking shows the Bank more (the owner's mail, files and calendar), so it is admitted to history first and waits
//   for custody; unlinking (the capability off, the connection disconnected or signed in again, paused or not) goes at
//   once and is logged after.
// - The Bank gets a token only for the link it holds now: a grant replaced since (signed in again, another account) or a
//   connection no longer marked answers 409, and the Bank stops until the worker links it again.

export interface BankGoogleLink {
  connection_id: string;
  gen: number;
  email: string | null;
  sub: string;
  scopes: string[];
  /** Sent, its outcome not known: treated as possibly linked. */
  pending?: boolean;
}

const LINK = 'bank_google_link';

/** What the Bank is linked to (or may be: a link sent whose outcome isn't known). */
export function bankGoogleLink(sq: Square): BankGoogleLink | null {
  const raw = getSetting(sq.db, LINK);
  return raw ? (JSON.parse(raw) as BankGoogleLink) : null;
}

const marked = (sq: Square): Connection[] => listConnections(sq).filter((c) => c.provider === 'google' && c.status === 'connected' && (c.capabilities.collect ?? 'off') === 'on');

/** Why the owner's choice can't be linked yet, if it can't; or the link it should be. */
export function wantedBankGoogle(sq: Square): { link: BankGoogleLink } | { why: 'off' | 'several' | 'needs_signin' } {
  // Google off (N2): nothing is wanted, so the next pass unlinks the Bank (syncBankGoogle) and its collectors stop.
  if (!sq.config.googleOn) return { why: 'off' };
  const cs = marked(sq);
  if (cs.length === 0) return { why: 'off' };
  // One Google account feeds the Bank: two marked would leave which one ambiguous, so neither is linked until one is.
  if (cs.length > 1) return { why: 'several' };
  const c = cs[0]!;
  const granted = Array.isArray(c.config.granted_scopes) ? (c.config.granted_scopes as string[]) : [];
  const sub = typeof c.config.account_sub === 'string' ? c.config.account_sub : null;
  if (!sub || !COLLECT_SCOPES.every((s) => granted.includes(s)) || !sq.vault.has(c.id, 'refresh_token')) return { why: 'needs_signin' };
  return { link: { connection_id: c.id, gen: grantGen(c), email: c.account, sub, scopes: granted } };
}

/** For the owner's Connections screen. */
export function bankGoogleState(sq: Square): { state: 'off' | 'several' | 'needs_signin' | 'linking' | 'linked'; connection_id: string | null } {
  const w = wantedBankGoogle(sq);
  if ('why' in w) return { state: w.why, connection_id: null };
  const have = bankGoogleLink(sq);
  return { state: have && !have.pending && same(have, w.link) ? 'linked' : 'linking', connection_id: w.link.connection_id };
}

const same = (a: BankGoogleLink, b: BankGoogleLink) => a.connection_id === b.connection_id && a.gen === b.gen && a.sub === b.sub && JSON.stringify([...a.scopes].sort()) === JSON.stringify([...b.scopes].sort());

/** The generation the Bank holds for a link: the connection and its grant. */
export const linkGeneration = (l: BankGoogleLink): string => `${l.connection_id}:${l.gen}`;

const REV = 'bank_google_rev';

/**
 * A command decided and numbered in one IMMEDIATE transaction (QC53-1): `decide` re-reads what the owner wants and records
 * what is about to be sent, and the number is taken in the same transaction, so a later decision always has a higher
 * number than an earlier one, whichever of the Square's processes made each. Null when `decide` says there is nothing to
 * send now.
 */
function reserve<T>(sq: Square, decide: () => T | null): { rev: number; value: T } | null {
  return sq.db
    .transaction(() => {
      const value = decide();
      if (value === null) return null;
      const rev = Number(getSetting(sq.db, REV) ?? '0') + 1;
      setSetting(sq.db, REV, String(rev));
      return { rev, value };
    })
    .immediate();
}

/** Whether no command was decided after this one (QC52-2): only then may its outcome be recorded. */
const latest = (sq: Square, rev: number): boolean => Number(getSetting(sq.db, REV) ?? '0') === rev;

/**
 * Sends a numbered command (QC52-2). The Bank applies it only if newer than the last it applied; refused as older (a
 * Square restored behind it), this Square's numbering moves past the Bank's and the next pass sends again.
 */
async function send(sq: Square, path: string, body: Record<string, unknown>, rev: number): Promise<void> {
  const r = await sq.bank!.admin('POST', path, { ...body, rev });
  if (r.status === 409) {
    const theirs = Number((r.body as { rev?: unknown } | null)?.rev);
    if (Number.isSafeInteger(theirs)) {
      sq.db.transaction(() => {
        if (Number(getSetting(sq.db, REV) ?? '0') < theirs) setSetting(sq.db, REV, String(theirs));
      })();
    }
    throw new Error('TensorBank had a newer Google link command: sent again on the next pass');
  }
  if (r.status !== 200) throw new Error(`TensorBank refused the Google link command (${r.status})`);
}

/** What the Bank holds now (QC51-6: a Bank restored from its own backup may hold an older link, or none). */
async function bankHolds(sq: Square): Promise<string | null> {
  const r = await sq.bank!.admin('GET', '/square/google');
  if (r.status !== 200) throw new Error(`TensorBank didn’t say what Google link it holds (${r.status})`);
  const g = (r.body as { generation?: unknown } | null)?.generation;
  return typeof g === 'string' ? g : null;
}

/**
 * The Bank's Google link as the owner has it now, checked against what the Bank itself holds (QC51-6), every pass of the
 * worker's Bank loop and at once after the owner changes a connection or pauses (kickBankGoogle). A link that may be out
 * there and isn't the one wanted is withdrawn first, at once; a new one is admitted to history, marked pending, and sent.
 */
export async function syncBankGoogle(sq: Square): Promise<'linked' | 'unlinked' | 'unchanged'> {
  const bank = sq.bank;
  if (!bank) return 'unchanged';
  // What this pass saw before asking the Bank: if any of it changes meanwhile (another pass decided something), this
  // pass's decision is stale and it stops (QC54-3); the next pass starts again from what is current.
  const seen = { rev: getSetting(sq.db, REV), link: getSetting(sq.db, LINK) };
  const w = wantedBankGoogle(sq);
  const want = 'link' in w && !sq.paused() ? w.link : null;
  const have = bankGoogleLink(sq);
  const holds = await bankHolds(sq);
  if (want && have && !have.pending && same(have, want) && holds === linkGeneration(want)) return 'unchanged';
  if (!want && !have && holds === null) return 'unchanged';
  let unlinked = false;
  if (have || holds !== null) {
    // The saved link goes first, with the unlink's number: from now on no token is given for it, whatever the Bank does.
    const u = reserve(sq, () => {
      if (getSetting(sq.db, REV) !== seen.rev || getSetting(sq.db, LINK) !== seen.link) return null;
      setSetting(sq.db, LINK, '');
      return true;
    });
    if (!u) return 'unchanged';
    await send(sq, '/square/google/unlink', {}, u.rev);
    sq.logAfterRestrictive({ type: 'bank.google_unlinked', actor: 'system', chain: ['system'], subject: have?.connection_id ?? null, payload: { connection: have?.connection_id ?? null, held: holds } });
    unlinked = true;
  }
  if (!want) return unlinked ? 'unlinked' : 'unchanged';
  // Showing the Bank the owner's mail, files and calendar: within custody's bounds, and in history before it goes.
  sq.assertMayExpand();
  sq.log({ type: 'bank.google_linking', actor: 'system', chain: ['system'], subject: want.connection_id, payload: { connection: want.connection_id, account: want.email, scopes: want.scopes } });
  // Still the owner's choice, now that history has it: checked, numbered and marked pending in one transaction (QC53-1).
  const l = reserve(sq, () => {
    const again = wantedBankGoogle(sq);
    if (!('link' in again) || !same(again.link, want) || sq.paused()) return null;
    setSetting(sq.db, LINK, JSON.stringify({ ...want, pending: true }));
    return want;
  });
  if (!l) return unlinked ? 'unlinked' : 'unchanged';
  await send(sq, '/square/google/link', { generation: linkGeneration(want), email: want.email, sub: want.sub, scopes: want.scopes }, l.rev);
  // Recorded only if nothing was decided after it, and only if it is still the owner's choice: in one transaction.
  const recorded = sq.db
    .transaction(() => {
      const now = wantedBankGoogle(sq);
      if (!latest(sq, l.rev) || !('link' in now) || !same(now.link, want) || sq.paused()) return false;
      setSetting(sq.db, LINK, JSON.stringify(want));
      return true;
    })
    .immediate();
  return recorded ? 'linked' : 'unchanged';
}

let kicked: Promise<unknown> = Promise.resolve();

/**
 * At once, after the owner changes a connection, signs in or pauses (QC51-3): the Bank unlinked (or linked) without
 * waiting for the worker's next pass. One at a time in this process; the worker's passes put right anything that fails.
 */
export function kickBankGoogle(sq: Square): void {
  if (!sq.bank) return;
  kicked = kicked.then(() => syncBankGoogle(sq)).catch(() => undefined);
}

/**
 * How long the Bank may use a token it is given (QC51-3): a minute, then it asks again, so turning collection off or
 * pausing stops a sync in progress within a minute even if the Bank never hears of it.
 */
export const BANK_TOKEN_USE_MS = 60_000;

/** The link the Bank may use now: the one sent, still the owner's choice, not paused. */
function authorized(sq: Square): BankGoogleLink | null {
  if (sq.paused()) return null;
  const have = bankGoogleLink(sq);
  const w = wantedBankGoogle(sq);
  return have && !have.pending && 'link' in w && same(have, w.link) ? have : null;
}

function withinCustody(sq: Square): boolean {
  try {
    sq.assertMayExpand();
    return true;
  } catch {
    return false;
  }
}

/** Nonces of Bank callbacks already taken (each token is good once), until they expire. */
const seen = new Map<string, number>();

/**
 * The Bank's call for an access token: POST /bank-callback/google-token, from this host only (not through the gateway),
 * signed with the shared key for this purpose, once. Anything else is the one not-found answer (next()). Answers 409 when
 * the link the Bank names isn't the current one, 423 while paused.
 */
export function bankCallbacks(sq: Square): express.Router {
  const r = express.Router();
  // The caller first (anything not the Bank's signed call leaves this router: the one not-found answer), then the body.
  const caller: express.RequestHandler = (req, res, next) => {
    const bank = sq.bank;
    const auth = req.get('authorization') ?? '';
    const local = req.headers['x-forwarded-for'] === undefined && /^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? '');
    const nowSec = Math.floor(Date.now() / 1000);
    const v = bank && local && auth.startsWith('Bearer ') ? bank.keys.verifyCallback(auth.slice(7).trim(), nowSec) : null;
    if (!v || v.purpose !== 'google-token' || seen.has(v.nonce)) return next('router');
    for (const [n, exp] of seen) if (exp < nowSec) seen.delete(n);
    if (seen.size >= 10_000) return void res.status(503).json({ error: 'BUSY' });
    seen.set(v.nonce, nowSec + 120);
    next();
  };
  r.post('/bank-callback/google-token', caller, express.json({ limit: '4kb', inflate: false }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const generation = (req.body as { generation?: unknown } | undefined)?.generation;
    if (sq.paused()) return void res.status(423).json({ error: 'PAUSED', message: 'The Square is paused.' });
    // Google off (N2): no token, so no request reaches Google for the Bank (409 stops its sync).
    if (!sq.config.googleOn) return void res.status(409).json({ error: 'STALE', message: 'Google isn’t available on this Square.' });
    const have = authorized(sq);
    if (!have || typeof generation !== 'string' || generation !== linkGeneration(have)) return void res.status(409).json({ error: 'STALE', message: 'That Google link isn’t the current one.' });
    // Reading the owner's Google is covered traffic: never past custody's bounds (QC51-5).
    if (!withinCustody(sq)) return void res.status(503).json({ error: 'CUSTODY', message: 'History is behind: try again shortly.' });
    const c = getConnection(sq, have.connection_id);
    if (!c) return void res.status(409).json({ error: 'STALE', message: 'That Google link isn’t the current one.' });
    // Still this link, still allowed, at the moment the refresh goes and once the token is in hand (QC51-4).
    const still = () => {
      const a = authorized(sq);
      return !!a && same(a, have) && withinCustody(sq);
    };
    try {
      const t = await bankAccessToken(sq, c, still);
      if (!still()) return void res.status(409).json({ error: 'STALE', message: 'That Google link isn’t the current one.' });
      const useUntil = Math.min(t.expiresAt, Date.now() + BANK_TOKEN_USE_MS);
      sq.log({ type: 'bank.google_token', actor: 'system', chain: ['system'], subject: c.id, payload: { connection: c.id, use_until: new Date(useUntil).toISOString() } });
      res.json({ access_token: t.token, expires_at: useUntil });
    } catch {
      res.status(502).json({ error: 'GOOGLE_UNAVAILABLE', message: 'Google didn’t give a token just now.' });
    }
  });
  return r;
}

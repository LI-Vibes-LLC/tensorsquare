import express, { type Request, type Response, type Router } from 'express';
import http from 'node:http';
import { ownerGate, type OwnerReq } from '../api.js';
import { ownerUsername } from '../auth/owner.js';
import { httpStatusFor, isSquareError } from '@tensorsquare/contracts';
import { findSecrets } from '@tensorsquare/policy';
import { clearCookieHeader, CONFIRM_MESSAGE, endSession, isFresh, readCookie, requireFresh, SESSION_COOKIE, sessionFor } from '../auth/sessions.js';
import { BankUnavailable, type BankLink } from './link.js';
import type { Square } from '../square.js';
import { BANK_SIGNED_OUT_SESSION } from '../shell.js';
import { getPrincipal, isAssistant } from '../principals.js';

// The Bank's screens inside the Square: its web app at /bank, its admin API at /bank/api. The owner
// signs in to the Square only; each call here passes the Square's owner gate (session; for a change the CSRF token and
// this Square's own page) and goes on to the Bank on loopback with the owner token. Nothing of the browser's is passed
// on but the method, path, query, body and its type: no cookies, no Square tokens.

/**
 * What the Square owns, so the Bank's own versions are refused here: signing in and out, the owner's password,
 * recovery codes and sessions, restoring a backup over the Bank, adding, connecting and removing agents (they are the
 * Square's: Agents), the owner's ChatGPT-style connections, devices, and Google's sign-in (B16: the Square's Google connection).
 * Matched on the path as Express routes it: decoded, any case, without trailing slashes.
 */
const SQUARE_OWNED: { methods: 'changes' | 'all'; re: RegExp }[] = [
  { methods: 'changes', re: /^\/session$/ },
  { methods: 'all', re: /^\/settings\/(password|recovery-codes|sessions)(\/|$)/ },
  { methods: 'all', re: /^\/restore(\/|$)/ },
  { methods: 'changes', re: /^\/agents$/ },
  { methods: 'all', re: /^\/agents\/onboard$/ },
  { methods: 'all', re: /^\/agents\/[^/]+\/(connect|sub-bots)$/ },
  { methods: 'changes', re: /^\/connections(\/|$)/ },
  { methods: 'changes', re: /^\/devices(\/|$)/ },
  // Google's sign-in is the Square's (B16, bank/google.ts: the Bank reads through the owner's Google connection here):
  // the Bank's own client, sign-in and disconnect are refused; which labels, folders and calendars it collects are its own.
  { methods: 'all', re: /^\/google\/(client|connect|finish|disconnect)$/ },
  // The Square's own channel to the Bank (agent reconcile, history summaries): only BankLink uses it, never a browser.
  { methods: 'all', re: /^\/square(\/|$)/ },
  // TensorBank 0.7 (B18). Waking agents is the Square's: the Bank's work triggers would keep third-party
  // addresses and tokens outside the Square's vault and call them past its egress rules. Its guided first workflow fetches
  // any address the owner pastes from the Bank itself and waits for an app connection a Square never has; the Square's
  // own onboarding takes its place.
  { methods: 'changes', re: /^\/triggers(\/|$)/ },
  { methods: 'all', re: /^\/start(\/|$)/ },
];

/** DELETE /agents/:id removes an agent: the Square's to do. */
const REMOVE_AGENT = /^\/agents\/[^/]+$/;

/** The path as the Bank's router would match it, or null when it can't be read the same way twice. */
export function routedPath(raw: string): string | null {
  let p: string;
  try {
    p = decodeURIComponent(raw);
  } catch {
    return null;
  }
  // An encoded slash or backslash, a dot segment or a NUL could be read differently by the Bank: refused.
  if (/[\\\0]/.test(p) || /%2f/i.test(raw) || /(^|\/)\.\.?(\/|$)/.test(p)) return null;
  return (
    p
      .replace(/\/{2,}/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase() || '/'
  );
}

export function squareOwned(method: string, routed: string): boolean {
  const change = method !== 'GET' && method !== 'HEAD';
  if (method === 'DELETE' && REMOVE_AGENT.test(routed)) return true;
  return SQUARE_OWNED.some((r) => (r.methods === 'all' || change) && r.re.test(routed));
}

const PASS_RESPONSE_HEADERS = ['content-type', 'content-length', 'content-disposition', 'cache-control', 'retry-after', 'ratelimit', 'ratelimit-policy'];

/**
 * The Bank's screens' addresses (bank/apps/web/src/App.tsx; one TensorBank adds is added here when it is pulled): the
 * only /bank addresses that get a page, the Bank's own or, without it, the Square's placeholder (QC14-6, QC15-3).
 */
// The Bank's screens' addresses: with its web app, in the owner's app shell (shell.ts).
export { BANK_SCREENS } from '../shell.js';

export function bankRouter(sq: Square): Router {
  const r = express.Router();
  const bank = sq.bank;
  const { requireOwner } = ownerGate(sq);

  r.use('/bank/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  // A Square without a Bank says so only to its owner (QC34-3): signed out, its /bank/api answers as every other.
  const noBank = (res: Response) => void res.status(404).json({ error: 'not_found', message: 'This Square has no TensorBank.' });

  // The Bank's app asks who is signed in: the Square's owner, when the Square's session is live.
  r.get('/bank/api/session', async (req: Request, res: Response) => {
    const s = sessionFor(sq.db, readCookie(req.headers.cookie, SESSION_COOKIE));
    if (!s) return void res.json(BANK_SIGNED_OUT_SESSION);
    if (!bank) return noBank(res);
    try {
      const b = await bank!.admin('GET', '/session');
      // Signed out while the Bank answered (QC74-3): signed out here too.
      if (sessionFor(sq.db, readCookie(req.headers.cookie, SESSION_COOKIE))?.id !== s.id) return void res.json(BANK_SIGNED_OUT_SESSION);
      const v = b.body as { authenticated?: boolean; version?: string } | null;
      if (b.status !== 200 || !v?.authenticated) return void res.status(502).json({ error: 'bank_refused', message: 'TensorBank did not accept this Square. Check that it runs in Square mode with this Square’s key.' });
      res.json({ authenticated: true, owner_exists: true, username: ownerUsername(sq.db), expires_at: null, version: v.version ?? null, google: sq.config.googleOn });
    } catch {
      res.status(502).json({ error: 'offline', message: 'TensorBank is not answering. It may be starting; try again in a moment.' });
    }
  });

  r.use('/bank/api', requireOwner, (req: OwnerReq, res: Response) => {
    if (!bank) return noBank(res);
    const q = req.originalUrl.indexOf('?');
    const rawPath = req.originalUrl.slice('/bank/api'.length, q < 0 ? undefined : q) || '/';
    const query = q < 0 ? '' : req.originalUrl.slice(q);
    const routed = routedPath(rawPath);
    if (routed === null) return void res.status(400).json({ error: 'invalid_request', message: 'That address can’t be read.' });
    // The Bank app's "Sign out" signs out of the Square: there is one sign-in.
    if (req.method === 'DELETE' && routed === '/session') {
      endSession(sq.db, req.session!.id);
      res.locals.signingOut = true;
      res.setHeader('Set-Cookie', clearCookieHeader());
      return void res.json({ ok: true });
    }
    // An assistant's limits (assistants and bots, S15): the one change under /connections that passes, through its own
    // authority path. Every other change there stays the Square's.
    if (req.method === 'PUT' && READ_LIMITS.test(routed)) return void changeReadLimits(sq, req, res, routed, rawPath, query).catch(() => {
      if (!res.headersSent) res.status(500).json({ error: 'server_error', message: 'Something went wrong on the Square.' });
    });
    // Google off (N2): the Bank's Google screens and settings (labels, folders, calendars, sync) aren't reachable.
    if (!sq.config.googleOn && /^\/google(\/|$)/.test(routed)) return void res.status(404).json({ error: 'not_available', message: 'Google isn’t available on this Square.' });
    // Deleting records and exporting the Bank (N1 item 8) need a recent proof of who is signed in.
    if (!isFresh(req.session!) && ((req.method === 'POST' && /^\/records\/[^/]+\/delete$/.test(routed)) || (req.method === 'GET' && routed === '/export'))) {
      return void res.status(403).json({ error: 'CONFIRM_REQUIRED', message: CONFIRM_MESSAGE });
    }
    if (req.method === 'POST' && routed === '/records/bulk') return void bulkRecords(sq, req, res, rawPath, query).catch(() => {
      if (!res.headersSent) res.status(500).json({ error: 'server_error', message: 'Something went wrong on the Square.' });
    });
    if (squareOwned(req.method, routed)) {
      return void res.status(403).json({ error: 'square_owned', message: 'Your Square does this: agents are added, connected and removed under Agents, and your account is in Settings.' });
    }
    if (req.method === 'PUT' && routed === '/schedule-settings') return void changeScheduleSettings(sq, req, res, rawPath, query).catch(() => {
      if (!res.headersSent) res.status(500).json({ error: 'server_error', message: 'Something went wrong on the Square.' });
    });
    const authority = AUTHORITY.find((a) => a.method === req.method && a.re.test(routed));
    if (authority) return void changeAuthority(sq, req, res, authority, routed, rawPath, query).catch(() => {
      if (!res.headersSent) res.status(500).json({ error: 'server_error', message: 'Something went wrong on the Square.' });
    });
    const setting = SETTINGS.find((a) => a.method === req.method && a.re.test(routed));
    if (setting) return void changeSetting(sq, req, res, setting, routed, rawPath, query).catch(() => {
      if (!res.headersSent) res.status(500).json({ error: 'server_error', message: 'Something went wrong on the Square.' });
    });
    const sharing = SHARING.find((a) => a.method === req.method && a.re.test(routed));
    if (sharing) return void changeSharing(sq, req, res, sharing, routed, rawPath, query).catch(() => {
      if (!res.headersSent) res.status(500).json({ error: 'server_error', message: 'Something went wrong on the Square.' });
    });
    forward(bank!, req, res, `/api${rawPath}${query}`, () => sessionFor(sq.db, readCookie(req.headers.cookie, SESSION_COOKIE))?.id === req.session?.id);
  });

  // The Bank's web app (its files and its screens' page) is in the owner's app shell (shell.ts).
  return r;
}

/**
 * The Bank's changes to what an agent may reach: its memory policy. Like the Square's own grants, a change that widens
 * access waits until history is within its custody bounds and is admitted to history first; one that only narrows is
 * applied at once and logged after. (Voice guides' readers and writers aren't here: the gateway doesn't offer agents the
 * voice tools, mcp/server.ts gatewayOffers, so those settings give no agent anything.)
 */
const AUTHORITY: { method: string; re: RegExp; kind: 'memory_policy' }[] = [{ method: 'PUT', re: /^\/agents\/[^/]+\/policy$/, kind: 'memory_policy' }];

/**
 * One authority change per agent at a time, from reading the current policy to the Bank applying the new one, so a
 * change is always classified against the policy it replaces (the Bank checks a version only when a change names one).
 * All of them pass through this one process: the Bank is reachable only through the Square.
 */
const authorityLocks = new Map<string, Promise<void>>();
async function serially(key: string, fn: () => Promise<void>): Promise<void> {
  const before = authorityLocks.get(key) ?? Promise.resolve();
  const mine = before.then(fn, fn);
  const settled = mine.catch(() => undefined);
  authorityLocks.set(key, settled);
  try {
    await mine;
  } finally {
    if (authorityLocks.get(key) === settled) authorityLocks.delete(key);
  }
}

type Rule = { field?: unknown; value?: unknown };
interface MemoryPolicy {
  read?: { everything?: boolean; team?: boolean; allow?: Rule[]; deny?: Rule[] };
  write?: { project?: string; perHour?: number; projects?: string[] };
}

// A malformed rule (null, say) gets a key of its own, so it never matches a real one and nothing throws (QC5-1). An allow
// rule is kept only as given, case and all (QC4-1): the Bank matches a record id exactly, so an allow whose value only
// changed case can start matching something new: widening.
const ruleKey = (r: Rule | null) => `${String(r?.field)}\u0000${String(r?.value).trim()}`;
/**
 * A deny rule as given, case kept (QC1-2, assistants and bots): the Bank matches a record id exactly, so a deny whose
 * value only changed case can stop matching. Any deny not kept exactly counts as dropped: widening.
 */
const denyKey = (r: Rule | null) => `${String(r?.field)}\u0000${String(r?.value).trim()}`;

/** Whether `next` lets the agent reach anything `prev` didn't (unknown shapes count as widening). */
export function policyWidens(prev: MemoryPolicy | undefined, next: MemoryPolicy | undefined, teamChanged: boolean): boolean {
  if (!prev?.read || !prev.write || !next?.read || !next.write) return true;
  if (teamChanged) return true;
  if (next.read.everything && !prev.read.everything) return true;
  if (next.read.team && !prev.read.team) return true;
  const prevAllow = new Set((prev.read.allow ?? []).map(ruleKey));
  if ((next.read.allow ?? []).some((r) => !prevAllow.has(ruleKey(r)))) return true;
  const nextDeny = new Set((next.read.deny ?? []).map(denyKey));
  if ((prev.read.deny ?? []).some((r) => !nextDeny.has(denyKey(r)))) return true;
  if ((next.write.perHour ?? 0) > (prev.write.perHour ?? 0)) return true;
  const prevProjects = new Set([prev.write.project, ...(prev.write.projects ?? [])].map((p) => String(p).toLowerCase()));
  return [next.write.project, ...(next.write.projects ?? [])].some((p) => !prevProjects.has(String(p).toLowerCase()));
}

const MAX_AUTHORITY_BODY = 256 * 1024;

async function readBody(req: Request): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_AUTHORITY_BODY) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

/** What is recorded of a change (counts and switches: never the rules' text, which may name projects and tags). */
function policyShape(p: MemoryPolicy | undefined) {
  return {
    everything: !!p?.read?.everything,
    team: !!p?.read?.team,
    allow: p?.read?.allow?.length ?? 0,
    deny: p?.read?.deny?.length ?? 0,
    per_hour: p?.write?.perHour ?? 0,
    projects: 1 + (p?.write?.projects?.length ?? 0),
  };
}

/** The owner's session that made the request, still live (QC58-2); checked again after every wait before a change goes (QC71-3). */
function sameSession(sq: Square, req: OwnerReq): boolean {
  return sessionFor(sq.db, readCookie(req.headers.cookie, SESSION_COOKIE))?.id === req.session?.id;
}

const SIGN_IN_AGAIN = { error: 'UNAUTHENTICATED', message: 'Sign in again.' };

/** The Bank's answer to a change, passed on only to the session still signed in (QC74-3): signed out meanwhile, nothing of it is. */
function answer(sq: Square, req: OwnerReq, res: Response, out: { status: number; body: Buffer | string }): void {
  if (!sameSession(sq, req)) return void res.status(401).json(SIGN_IN_AGAIN);
  res.status(out.status === 401 ? 502 : out.status).type('application/json').send(out.body);
}

async function changeAuthority(sq: Square, req: OwnerReq, res: Response, a: (typeof AUTHORITY)[number], routed: string, rawPath: string, query: string): Promise<void> {
  const bank = sq.bank!;
  const owner = req.owner!;
  try {
    const raw = await readBody(req);
    if (raw === null) return void res.status(413).json({ error: 'too_large', message: 'That change is too large.' });
    // The same session, still live, now the body is in (QC58-2).
    if (!sameSession(sq, req)) return void res.status(401).json(SIGN_IN_AGAIN);
    let body: { policy?: MemoryPolicy; team?: string | null; expected_rev?: unknown };
    try {
      body = bankJson(raw) as typeof body;
    } catch {
      return void res.status(400).json({ error: 'invalid_request', message: 'Send the change as JSON.' });
    }
    // The agent, as the Bank's router reads the path (decoded, without doubled slashes): one lock per agent.
    const target = routed.split('/')[2] ?? '';
    await serially(target, async () => {
      const cur = await bank.admin('GET', `/agents/${encodeURIComponent(target)}`);
      if (cur.status !== 200) {
        return void res.status(cur.status === 404 ? 404 : 502).json(cur.status === 404 ? { error: 'not_found', message: 'No such agent in TensorBank.' } : { error: 'offline', message: 'TensorBank is not answering.' });
      }
      if (!sameSession(sq, req)) return void res.status(401).json(SIGN_IN_AGAIN);
      const prev = cur.body as { policy?: MemoryPolicy; team?: string | null; policy_rev?: unknown };
      // Edited from a policy changed since (another tab, Stop sharing): refused before anything is recorded, as the Bank
      // itself would refuse it (QC78-1), so a stale editor never undoes a newer change.
      if (typeof body.expected_rev === 'string' && body.expected_rev !== prev.policy_rev) {
        return void res.status(409).json({ error: 'conflict', message: 'This agent’s memory access changed since you opened it; reload it and make your change again.' });
      }
      const widens = policyWidens(prev.policy, body.policy, body.team !== undefined && body.team !== prev.team);
      const event = { actor: owner.id, chain: [owner.id], subject: target, payload: { kind: a.kind, target, from: policyShape(prev.policy), to: policyShape(body.policy), widens } };
      if (widens) {
        // Widening what an agent reads (N1 item 8): a recent proof of who is signed in first.
        requireFresh(req.session);
        sq.assertMayExpand();
        sq.log({ type: 'bank.authority_changing', ...event });
      }
      // Bound to the policy it was classified against, as an assistant's limits are (QC3-1): one that names no version
      // is sent naming this one, so a change made since (a project renamed, which moves its rules) is refused by the Bank.
      const bound = typeof body.expected_rev === 'string' || typeof prev.policy_rev !== 'string' ? raw : Buffer.from(JSON.stringify({ ...body, expected_rev: prev.policy_rev }));
      const out = await bank.adminRaw(req.method, `${rawPath}${query}`, bound, bound === raw ? (req.get('content-type') ?? 'application/json') : 'application/json');
      if (out.status >= 200 && out.status < 300) {
        if (!widens) sq.logAfterRestrictive({ type: 'bank.authority_changed', ...event });
      } else if (widens) {
        sq.log({ type: 'bank.authority_aborted', ...event, payload: { ...event.payload, status: out.status } });
      }
      answer(sq, req, res, out);
    });
  } catch (e) {
    if (res.headersSent) return;
    if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
    if (e instanceof BankUnavailable) return void res.status(502).json({ error: 'offline', message: e.message });
    throw e;
  }
}

/**
 * A body the proxy classifies, read as JSON (QC3-1). The Bank drops NUL characters from every string it is sent
 * (`nulFreeJson`), so a value the proxy sees as "de\u0000lete" the Bank would act on as "delete": a body with a NUL in it
 * is refused, so what is checked here is what the Bank does. Throws a SyntaxError when it can't be read.
 */
function bankJson(raw: Buffer): unknown {
  const text = raw.toString('utf8');
  if (text.includes('\u0000') || /\\u0000/i.test(text)) throw new SyntaxError('NUL');
  return JSON.parse(text) as unknown;
}

/** POST /records/bulk: a deletion of many records needs a recent proof (N1 item 8); its other actions pass as before. */
async function bulkRecords(sq: Square, req: OwnerReq, res: Response, rawPath: string, query: string): Promise<void> {
  const raw = await readBody(req);
  if (raw === null) return void res.status(413).json({ error: 'too_large', message: 'That change is too large.' });
  if (!sameSession(sq, req)) return void res.status(401).json(SIGN_IN_AGAIN);
  let action: unknown;
  try {
    action = (bankJson(raw) as { action?: unknown } | null)?.action;
  } catch {
    return void res.status(400).json({ error: 'invalid_request', message: 'Send the change as JSON.' });
  }
  if (action === 'delete' && !isFresh(req.session!)) return void res.status(403).json({ error: 'CONFIRM_REQUIRED', message: CONFIRM_MESSAGE });
  try {
    answer(sq, req, res, await sq.bank!.adminRaw(req.method, `${rawPath}${query}`, raw, req.get('content-type') ?? 'application/json'));
  } catch (e) {
    if (e instanceof BankUnavailable) return void res.status(502).json({ error: 'offline', message: e.message });
    throw e;
  }
}

/** PUT /connections/:id/limits: the deny rules capping what one of the owner's apps reads (assistants and bots, S15). */
const READ_LIMITS = /^\/connections\/[^/]+\/limits$/;

/**
 * An assistant's limits (S15-S18), the authority path a bot's memory policy takes: only for an assistant on this Square's
 * roster (S16, else 404). A change that drops any deny rule it has now widens what the assistant reads: it waits until
 * history is within its custody bounds and is admitted to history first; one that only adds rules applies at once and is
 * logged after. History records counts only, never the rules' text (S18). The body goes on to the Bank bound to the
 * limits it was classified against (its `expected`, QC3-1), so the Bank refuses it over any change made since.
 */
async function changeReadLimits(sq: Square, req: OwnerReq, res: Response, routed: string, rawPath: string, query: string): Promise<void> {
  const bank = sq.bank!;
  const owner = req.owner!;
  const target = routed.split('/')[2] ?? '';
  const ours = () => {
    const p = getPrincipal(sq.db, target);
    return !!p && p.status !== 'removed' && isAssistant(p);
  };
  const notOurs = () => void res.status(404).json({ error: 'not_found', message: 'Not one of your assistants.' });
  try {
    if (!ours()) return notOurs();
    const raw = await readBody(req);
    if (raw === null) return void res.status(413).json({ error: 'too_large', message: 'That change is too large.' });
    if (!sameSession(sq, req)) return void res.status(401).json(SIGN_IN_AGAIN);
    let body: { deny?: unknown; expected?: unknown };
    try {
      body = bankJson(raw) as typeof body;
    } catch {
      return void res.status(400).json({ error: 'invalid_request', message: 'Send the change as JSON.' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return void res.status(400).json({ error: 'invalid_request', message: 'Send the change as JSON.' });
    // Each rule a field and a value (QC5-1): anything else is the sender's mistake, refused before it is classified.
    if (Array.isArray(body.deny) && body.deny.some((r) => !r || typeof r !== 'object' || typeof (r as Rule).field !== 'string' || typeof (r as Rule).value !== 'string')) {
      return void res.status(400).json({ error: 'invalid_request', message: 'Each limit is a field and a value.' });
    }
    // One lock per agent, shared with its other authority changes.
    await serially(target, async () => {
      const cur = await bank.admin('GET', '/connections');
      if (cur.status !== 200) return void res.status(502).json({ error: 'offline', message: 'TensorBank is not answering.' });
      // Checked again after the wait: removed meanwhile, or signed out, nothing goes.
      if (!sameSession(sq, req)) return void res.status(401).json(SIGN_IN_AGAIN);
      if (!ours()) return notOurs();
      const conn = ((cur.body as { connections?: { id?: unknown; read_limits?: unknown }[] } | null)?.connections ?? []).find((c) => c.id === target);
      if (!conn) return notOurs();
      // The write is bound to the limits it was classified against (QC3-1): a change made since (a project renamed,
      // which moves its deny rules, or another tab) is refused here or, between this read and the write, by the Bank.
      const snapshot = typeof conn.read_limits === 'string' ? conn.read_limits : null;
      if (body.expected !== undefined && (body.expected ?? null) !== snapshot) {
        return void res.status(409).json({ error: 'conflict', message: 'These limits changed since you opened them; reload them and make your change again.' });
      }
      let prev: Rule[] = [];
      try {
        prev = typeof conn.read_limits === 'string' ? (JSON.parse(conn.read_limits) as Rule[]) : [];
      } catch {
        prev = [];
      }
      if (!Array.isArray(prev)) prev = [];
      // A shape that isn't a list of rules counts as widening (the Bank refuses it anyway).
      const next = Array.isArray(body.deny) ? (body.deny as Rule[]) : null;
      const kept = new Set((next ?? []).map(denyKey));
      const widens = next === null || prev.some((r) => !kept.has(denyKey(r)));
      const event = { actor: owner.id, chain: [owner.id], subject: target, payload: { kind: 'read_limits', target, from: { deny: prev.length }, to: { deny: next?.length ?? 0 }, widens } };
      if (widens) {
        // Widening what an agent reads (N1 item 8): a recent proof of who is signed in first.
        requireFresh(req.session);
        sq.assertMayExpand();
        sq.log({ type: 'bank.authority_changing', ...event });
      }
      const bound = Buffer.from(JSON.stringify({ ...body, expected: snapshot }));
      const out = await bank.adminRaw(req.method, `${rawPath}${query}`, bound, 'application/json');
      if (out.status >= 200 && out.status < 300) {
        if (!widens) sq.logAfterRestrictive({ type: 'bank.authority_changed', ...event });
      } else if (widens) {
        sq.log({ type: 'bank.authority_aborted', ...event, payload: { ...event.payload, status: out.status } });
      }
      answer(sq, req, res, out);
    });
  } catch (e) {
    if (res.headersSent) return;
    if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
    if (e instanceof BankUnavailable) return void res.status(502).json({ error: 'offline', message: e.message });
    throw e;
  }
}

/**
 * The Bank's time zone is the owner's, set in the Square's Schedules (B21, QC70-12) and sent to the Bank numbered
 * (bank/timezone.ts): a change made in the Bank would be undone on the worker's next pass, after replanning its schedules
 * in another zone. So a change to it here is refused (QC78-2); a body naming the zone the Bank already has passes, without
 * it (so it can't undo a newer zone the Square sends meanwhile), as do the Bank's other schedule settings (quiet hours).
 */
async function changeScheduleSettings(sq: Square, req: OwnerReq, res: Response, rawPath: string, query: string): Promise<void> {
  const bank = sq.bank!;
  try {
    const raw = await readBody(req);
    if (raw === null) return void res.status(413).json({ error: 'too_large', message: 'That change is too large.' });
    if (!sameSession(sq, req)) return void res.status(401).json(SIGN_IN_AGAIN);
    let body: unknown;
    try {
      body = bankJson(raw);
    } catch {
      return void res.status(400).json({ error: 'invalid_request', message: 'Send the change as JSON.' });
    }
    let send = raw;
    if (body && typeof body === 'object' && !Array.isArray(body) && 'time_zone' in body) {
      const { time_zone: asked, ...rest } = body as Record<string, unknown>;
      const cur = await bank.admin('GET', '/schedule-settings');
      if (cur.status !== 200) return void res.status(502).json({ error: 'offline', message: 'TensorBank is not answering.' });
      if (asked !== (cur.body as { time_zone?: unknown } | null)?.time_zone) {
        return void res.status(403).json({ error: 'square_owned', message: 'Your Square sets the time zone: change it in Schedules, and TensorBank follows.' });
      }
      send = Buffer.from(JSON.stringify(rest));
    }
    if (!sameSession(sq, req)) return void res.status(401).json(SIGN_IN_AGAIN);
    answer(sq, req, res, await bank.adminRaw(req.method, `${rawPath}${query}`, send, 'application/json'));
  } catch (e) {
    if (res.headersSent) return;
    if (e instanceof BankUnavailable) return void res.status(502).json({ error: 'offline', message: e.message });
    throw e;
  }
}

/**
 * The Bank's Google switches that let agents read what is collected (QC52-1): a calendar's "bots" and a Gmail label's
 * "share_apps" (B16 opened the Bank's Google settings through this proxy). Turning one on widens what agents may read, so
 * it waits for custody and is admitted to history first; turning one off applies at once and is logged after; a change
 * that leaves the switch alone passes as it is.
 */
const SHARING: { method: string; re: RegExp; kind: 'calendar_share' | 'label_share'; field: 'bots' | 'share_apps'; list: 'calendars' | 'labels'; id: 'calendar_id' | 'label_id' }[] = [
  { method: 'PUT', re: /^\/google\/calendars\/[^/]+$/, kind: 'calendar_share', field: 'bots', list: 'calendars', id: 'calendar_id' },
  { method: 'PATCH', re: /^\/google\/labels\/[^/]+$/, kind: 'label_share', field: 'share_apps', list: 'labels', id: 'label_id' },
];

async function changeSharing(sq: Square, req: OwnerReq, res: Response, a: (typeof SHARING)[number], routed: string, rawPath: string, query: string): Promise<void> {
  const bank = sq.bank!;
  const owner = req.owner!;
  try {
    const raw = await readBody(req);
    if (raw === null) return void res.status(413).json({ error: 'too_large', message: 'That change is too large.' });
    // The same session, still live, now the body is in (QC58-2).
    if (!sameSession(sq, req)) return void res.status(401).json(SIGN_IN_AGAIN);
    let body: Record<string, unknown>;
    try {
      body = bankJson(raw) as Record<string, unknown>;
    } catch {
      return void res.status(400).json({ error: 'invalid_request', message: 'Send the change as JSON.' });
    }
    // Its ID as the Bank's router gives it (decoded, case kept: Gmail's label IDs have capitals), not the lowercased match.
    const target = decodeURIComponent(rawPath).replace(/\/{2,}/g, '/').replace(/\/+$/, '').split('/')[3] ?? '';
    // Checked before anything about it is recorded (QC53-4): an ID as the Bank accepts one (Google's calendar and label
    // forms), and never one that looks like a credential, whose value would otherwise go into history.
    if (!/^[\w.@#+-]{1,300}$/.test(target) || findSecrets(target).length > 0) return void res.status(400).json({ error: 'invalid_request', message: 'Not a calendar or label ID.' });
    const asked = body && typeof body === 'object' ? body[a.field] : undefined;
    // One change per calendar or label at a time, classified against what it replaces.
    await serially(`${a.kind}:${target}`, async () => {
      let was = false;
      if (asked === true || asked === false) {
        const cur = await bank.admin('GET', '/google');
        if (cur.status !== 200) return void res.status(502).json({ error: 'offline', message: 'TensorBank is not answering.' });
        const rows = ((cur.body as Record<string, unknown> | null)?.[a.list] ?? []) as Record<string, unknown>[];
        const row = rows.find((r) => r[a.id] === target);
        was = !!row && (row[a.field] === true || row[a.field] === 1);
      }
      if (!sameSession(sq, req)) return void res.status(401).json(SIGN_IN_AGAIN);
      const widens = asked === true && !was;
      const narrows = asked === false && was;
      const event = { actor: owner.id, chain: [owner.id], subject: target, payload: { kind: a.kind, target, shared: asked === true, widens } };
      if (widens) {
        // Widening what an agent reads (N1 item 8): a recent proof of who is signed in first.
        requireFresh(req.session);
        sq.assertMayExpand();
        sq.log({ type: 'bank.authority_changing', ...event });
      }
      const out = await bank.adminRaw(req.method, `${rawPath}${query}`, raw, req.get('content-type') ?? 'application/json');
      if (out.status >= 200 && out.status < 300) {
        if (narrows) sq.logAfterRestrictive({ type: 'bank.authority_changed', ...event });
      } else if (widens) {
        sq.log({ type: 'bank.authority_aborted', ...event, payload: { ...event.payload, status: out.status } });
      }
      answer(sq, req, res, out);
    });
  } catch (e) {
    if (res.headersSent) return;
    if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
    if (e instanceof BankUnavailable) return void res.status(502).json({ error: 'offline', message: e.message });
    throw e;
  }
}

/**
 * TensorBank 0.7's other switches over what agents get (B18), through the same authority path as a memory policy: one that
 * widens waits for custody and is admitted to history first; one that narrows applies at once and is logged after.
 * - Project briefs: letting bots read the newest brief, not only the accepted one, lets every agent read AI briefs the
 *   owner hasn't reviewed (widens); back to the accepted one narrows.
 * - What was provided → Stop sharing: a deny rule in that agent's policy (narrows only).
 * - The Librarian: allowing an agent to ask for briefs, written by the owner's AI worker (widens); turning it off narrows.
 * One change per agent (or for the setting) at a time, classified against what it replaces.
 */
interface SettingRule {
  method: string;
  re: RegExp;
  kind: 'brief_bots_read' | 'stop_sharing' | 'librarian';
  /** The lock and the history subject: the agent it is about, or the setting; null when the change names none. */
  subject(routed: string, body: Record<string, unknown>): string | null;
  /** Whether it widens or narrows, against the Bank's current state ('offline' when that can't be read). */
  classify(bank: BankLink, subject: string, body: Record<string, unknown>): Promise<{ widens: boolean; narrows: boolean; payload: Record<string, unknown> } | 'offline'>;
}

const BANK_ID = /^[\w-]{1,60}$/;

const SETTINGS: SettingRule[] = [
  {
    method: 'PUT',
    re: /^\/brief-settings$/,
    kind: 'brief_bots_read',
    subject: () => 'brief-settings',
    async classify(bank, _subject, body) {
      const cur = await bank.admin('GET', '/brief-settings');
      if (cur.status !== 200) return 'offline';
      const was = (cur.body as { bots_read?: unknown } | null)?.bots_read === 'newest';
      return { widens: body.bots_read === 'newest' && !was, narrows: body.bots_read === 'accepted' && was, payload: { bots_read: body.bots_read === 'newest' ? 'newest' : 'accepted' } };
    },
  },
  {
    method: 'POST',
    re: /^\/access\/stop-sharing$/,
    kind: 'stop_sharing',
    subject: (_routed, body) => (typeof body.principal_id === 'string' && BANK_ID.test(body.principal_id) ? body.principal_id.toLowerCase() : null),
    async classify(_bank, _subject, body) {
      const record = typeof body.record_id === 'string' && BANK_ID.test(body.record_id) && findSecrets(body.record_id).length === 0 ? body.record_id : null;
      return { widens: false, narrows: true, payload: { record } };
    },
  },
  {
    method: 'PUT',
    re: /^\/agents\/[^/]+\/librarian$/,
    kind: 'librarian',
    subject: (routed) => routed.split('/')[2] ?? null,
    async classify(bank, subject, body) {
      const cur = await bank.admin('GET', `/agents/${encodeURIComponent(subject)}/librarian`);
      if (cur.status !== 200) return 'offline';
      const was = (cur.body as { enabled?: unknown } | null)?.enabled === true;
      return { widens: body.enabled === true && !was, narrows: body.enabled === false && was, payload: { enabled: body.enabled === true } };
    },
  },
];

async function changeSetting(sq: Square, req: OwnerReq, res: Response, a: SettingRule, routed: string, rawPath: string, query: string): Promise<void> {
  const bank = sq.bank!;
  const owner = req.owner!;
  try {
    const raw = await readBody(req);
    if (raw === null) return void res.status(413).json({ error: 'too_large', message: 'That change is too large.' });
    // The same session, still live, now the body is in (QC58-2).
    if (!sameSession(sq, req)) return void res.status(401).json(SIGN_IN_AGAIN);
    let body: Record<string, unknown>;
    try {
      const parsed = bankJson(raw);
      body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return void res.status(400).json({ error: 'invalid_request', message: 'Send the change as JSON.' });
    }
    const subject = a.subject(routed, body);
    // Checked before anything about it is recorded: an ID as the Bank gives one, never one that looks like a credential.
    if (!subject || !(subject === 'brief-settings' || BANK_ID.test(subject)) || findSecrets(subject).length > 0) {
      return void res.status(400).json({ error: 'invalid_request', message: 'Not an agent this Bank knows.' });
    }
    // An agent's changes share its lock with its memory policy's (changeAuthority), so each is classified against what it
    // replaces.
    await serially(subject, async () => {
      const c = await a.classify(bank, subject, body);
      if (c === 'offline') return void res.status(502).json({ error: 'offline', message: 'TensorBank is not answering.' });
      if (!sameSession(sq, req)) return void res.status(401).json(SIGN_IN_AGAIN);
      const event = { actor: owner.id, chain: [owner.id], subject, payload: { kind: a.kind, target: subject, ...c.payload, widens: c.widens } };
      if (c.widens) {
        // Widening what an agent reads (N1 item 8): a recent proof of who is signed in first.
        requireFresh(req.session);
        sq.assertMayExpand();
        sq.log({ type: 'bank.authority_changing', ...event });
      }
      const out = await bank.adminRaw(req.method, `${rawPath}${query}`, raw, req.get('content-type') ?? 'application/json');
      if (out.status >= 200 && out.status < 300) {
        if (c.narrows) sq.logAfterRestrictive({ type: 'bank.authority_changed', ...event });
      } else if (c.widens) {
        sq.log({ type: 'bank.authority_aborted', ...event, payload: { ...event.payload, status: out.status } });
      }
      answer(sq, req, res, out);
    });
  } catch (e) {
    if (res.headersSent) return;
    if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
    if (e instanceof BankUnavailable) return void res.status(502).json({ error: 'offline', message: e.message });
    throw e;
  }
}

/**
 * Passes one request on to the Bank's admin API as the owner, streaming both ways. The body's last piece is held back
 * until the owner's session is checked again (QC58-2): the Bank never has a whole body from a session that ended while
 * it was being uploaded.
 */
function forward(bank: BankLink, req: Request, res: Response, upstreamPath: string, stillLive: () => boolean): void {
  const target = new URL(bank.config.adminUrl);
  const headers: http.OutgoingHttpHeaders = { authorization: `Bearer ${bank.keys.ownerToken}`, accept: req.get('accept') ?? 'application/json' };
  const type = req.get('content-type');
  if (type) headers['content-type'] = type;
  const length = req.get('content-length');
  if (length) headers['content-length'] = length;
  else if (req.get('transfer-encoding')) headers['transfer-encoding'] = 'chunked';
  const upstream = http.request({ host: target.hostname, port: target.port, method: req.method, path: upstreamPath, headers, timeout: 120_000 }, (up) => {
    // A Bank that refuses the owner token is misconfigured, not a signed-out owner: never a 401 the app would read as one.
    if (up.statusCode === 401) {
      up.resume();
      return void res.status(502).json({ error: 'bank_refused', message: 'TensorBank did not accept this Square. Check that it runs in Square mode with this Square’s key.' });
    }
    // Signed out while the Bank worked on it (QC73-2): its answer goes nowhere.
    if (!stillLive()) {
      up.destroy();
      upstream.destroy();
      return void res.status(401).json({ error: 'UNAUTHENTICATED', message: 'Sign in again.' });
    }
    res.status(up.statusCode ?? 502);
    for (const h of PASS_RESPONSE_HEADERS) {
      const v = up.headers[h];
      if (v !== undefined) res.setHeader(h, v);
    }
    // And one still streaming is cut off when its session ends.
    const watch = setInterval(() => {
      if (stillLive()) return;
      clearInterval(watch);
      up.destroy();
      res.destroy();
    }, 5000);
    watch.unref();
    res.once('close', () => clearInterval(watch));
    up.pipe(res);
  });
  upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
  upstream.on('error', () => {
    if (!res.headersSent) res.status(502).json({ error: 'offline', message: 'TensorBank is not answering. It may be starting; try again in a moment.' });
    else res.destroy();
  });
  req.on('aborted', () => upstream.destroy());
  let held: Buffer | null = null;
  req.on('data', (c: Buffer) => {
    if (held && !upstream.write(held)) req.pause();
    held = c;
  });
  upstream.on('drain', () => req.resume());
  req.on('end', () => {
    if (!stillLive()) {
      upstream.destroy();
      if (!res.headersSent) res.status(401).json({ error: 'UNAUTHENTICATED', message: 'Sign in again.' });
      return;
    }
    upstream.end(held ?? undefined);
  });
}

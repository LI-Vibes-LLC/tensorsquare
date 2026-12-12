import { hallShapeToday } from './hall/shape/today.js';
import { hallFirstHandoff } from './hall/first.js';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import * as z from 'zod';
import { httpStatusFor, isSquareError, MEDIATION_MODES, REACHABILITY, SquareError } from '@tensorsquare/contracts';
import { ACTIONS, allowedActions, decide, findSecrets, parseRules, redactSecrets, type ActionId } from '@tensorsquare/policy';
import { loginSource, OWNER_SIGNIN_HELD, ownerGeneration, ownerPrincipalId, ownerUsername, RECOVERY_SHAPE, SIGNIN_HELD_MESSAGE, verifyOwnerLogin } from './auth/owner.js';
import { getSetting } from './db.js';
import { checkRegistration, commitPasskey, confirmOptions, hasPasskeyFor, listPasskeys, registerOptions, removePasskey, renamePasskey, rpFor, signInOptions, verifyConfirm, verifySignIn, type Rp } from './auth/passkeys.js';
import { SIGNED_OUT_SESSION } from './shell.js';
import { WIRE_LIMIT } from './a2a/server.js';
import { clearCookieHeader, CONFIRM_MESSAGE, cookieHeader, createSession, csrfFor, csrfMatches, endSession, isFresh, markAuthenticated, PASSKEY_SESSION_SEC, readCookie, requireFresh, SESSION_COOKIE, sessionFor, type Session } from './auth/sessions.js';
import { freshProof, getPrincipal, listPrincipals, party, principalView, type Principal } from './principals.js';
import type { Square } from './square.js';
import { DOCS, effectiveMode, ENGINES, presenceRev, presenceSettings, presenceStats, profileAgents, render, setPresence, type Doc, type Engine, type Rendered } from './presence/presence.js';
import { beginSetup, dismissGettingStarted, finishSetup, gettingStarted } from './ops/setup.js';
import { accountView, beginTotp, changePassword, dismissResetNotice, finishTotp, renewRecoveryCodes, revokeResetLink } from './auth/account.js';
import { systemMetrics, workerLoops } from './ops/metrics.js';
import { navPrefs, navRev, setNavPrefs } from './ops/nav.js';
import { listBackups } from './backup/backups.js';
import { finalHeaders, previewForRoad, resolveAudience, type Requester } from './presence/routes.js';
import { approveRoad, connectWithCode, createRoadInvite, introduce, listRoads, refreshRemoteRoster, roadViewById, setRoadSettings, setRoadState } from './roads/roads.js';
import { OPS, PROVIDER_DEFS } from './connections/catalog.js';
import { accessPreview, agentQualification, disconnectAgent, qualifyAgent } from './connections/agents.js';
import { feedsAttention } from './feeds/feeds.js';
import { newViaSignIn } from './oauth/oauth.js';
import { unseenSwitchOffs } from './help/help.js';
import { listStatuses, needingOwner } from './status/status.js';
import { handoffView, listHandoffs, returnedUnseen, seenHandoff } from './handoffs.js';
import { bankChanges, squareChanges, undoAgentChange } from './agentchanges.js';
import { connectionView, createConnection, decideEffect, describeEntry, disconnectConnection, enterSecret, getConnection, heldEffectCount, listConnections, listEffects, reissueEntryLink, requestEntryLink, secretRequestsForOwner, testConnection, updateConnection, type EffectStatus } from './connections/connections.js';
import { finishGoogleSignIn, redirectUri, startGoogleSignIn } from './connections/google.js';
import { approveRequest, connectSettings, createInvite, declineRequest, ejectGuest, listGuests, listInvites, listRequests, quarantinedCount, recordingNotice, revokeInvite, setConnectSettings } from './guests/guests.js';
import { publicUploads } from './uploads.js';
import { bankGoogleState } from './bank/google.js';
import { commonsLookup, commonsStatus, directoryImpressions } from './presence/commons.js';
import { monitorResults, monitorRev, monitorSettings, runMonitor, setMonitor } from './presence/monitor.js';
import { hallOn } from './hall/switch.js';
import { hallToday } from './hall/health/weekly.js';

// /api/v1: the owner's screens. Cookie session + CSRF token on every change, and the request's Origin must be this
// Square's own. Every change is attributed to the owner principal in history.

export interface OwnerReq extends Request {
  session?: Session;
  owner?: Principal;
}

/**
 * The owner's gate, shared by /api/v1 and the Bank's API behind the Square (bank/proxy.ts): the session cookie; for a
 * change also the CSRF token and a request from this Square's own page.
 */
export function ownerGate(sq: Square): {
  originOk: (req: Request) => boolean;
  requireOwner: (req: OwnerReq, res: Response, next: NextFunction) => void;
  stillOwner: (req: OwnerReq, res: Response, next: NextFunction) => void;
  sessionLive: (req: OwnerReq) => () => boolean;
} {
  const allowedOrigins = new Set([sq.config.publicUrl, ...sq.config.extraOrigins]);
  const originOk = (req: Request) => {
    const origin = req.get('origin');
    if (origin) return allowedOrigins.has(origin);
    // No Origin (some same-origin requests): then the browser must at least say it is same-origin.
    const site = req.get('sec-fetch-site');
    return site === undefined || site === 'same-origin';
  };
  const requireOwner = (req: OwnerReq, res: Response, next: NextFunction) => {
    const s = sessionFor(sq.db, readCookie(req.headers.cookie, SESSION_COOKIE));
    if (!s) return void res.status(401).json({ error: 'UNAUTHENTICATED', message: 'Sign in again.' });
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (!originOk(req) || !csrfMatches(s, req.get('x-csrf-token'))) return void res.status(403).json({ error: 'FORBIDDEN', message: 'Reload the page and try again.' });
    }
    const owner = getPrincipal(sq.db, ownerPrincipalId(sq.db) ?? '');
    if (!owner) return void res.status(401).json({ error: 'UNAUTHENTICATED', message: 'Sign in again.' });
    req.session = s;
    req.owner = owner;
    // Whatever the handler waited on (custody, the Bank, a model, a peer), its answer goes only to the session that
    // asked, still signed in (QC75-3): signed out meanwhile, 401 and nothing of the answer. Signing out itself says so.
    const json = res.json.bind(res);
    res.json = (out: unknown) => {
      if (!res.locals.signingOut && sessionFor(sq.db, readCookie(req.headers.cookie, SESSION_COOKIE))?.id !== s.id) {
        res.status(401);
        return json({ error: 'UNAUTHENTICATED', message: 'Sign in again.' });
      }
      return json(out);
    };
    next();
  };
  /**
   * The same session, still live, once the body is in (QC58-2): an upload held open past a sign-out (or the operator's
   * sessions:end) does nothing. Run after the body parser, before any handler.
   */
  const stillOwner = (req: OwnerReq, res: Response, next: NextFunction) => {
    const s = sessionFor(sq.db, readCookie(req.headers.cookie, SESSION_COOKIE));
    if (!s || !req.session || s.id !== req.session.id) return void res.status(401).json({ error: 'UNAUTHENTICATED', message: 'Sign in again.' });
    next();
  };
  /** The owner's session that made this request, still signed in: checked again by actions that wait (QC72-2, QC73-1). */
  const sessionLive = (req: OwnerReq) => {
    const sid = req.session?.id;
    return () => sessionFor(sq.db, readCookie(req.headers.cookie, SESSION_COOKIE))?.id === sid;
  };
  return { originOk, requireOwner, stillOwner, sessionLive };
}

const ID = /^[a-z]{3}_[0-9a-z]{26}$/;

function param(req: Request, name: string): string {
  const v = req.params[name];
  if (typeof v !== 'string' || !ID.test(v)) throw new SquareError('NOT_FOUND', 'Not found.');
  return v;
}

function body<T>(schema: z.ZodType<T>, req: Request): T {
  const r = schema.safeParse(req.body ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw new SquareError('INVALID_REQUEST', i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'Invalid request');
  }
  return r.data;
}

function send(res: Response, e: unknown): void {
  if (isSquareError(e)) {
    if (e.retryAfterSec !== undefined) res.set('Retry-After', String(e.retryAfterSec));
    res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
    return;
  }
  console.error(JSON.stringify({ level: 'error', msg: 'api', error: e instanceof Error ? e.name : 'unknown' }));
  res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong.' });
}

/** Wraps a handler so thrown (and rejected) Square errors become their HTTP answers. */
function h(fn: (req: OwnerReq, res: Response) => unknown | Promise<unknown>) {
  return (req: OwnerReq, res: Response) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .then((out) => {
        if (!res.headersSent) res.json(out ?? { ok: true });
      })
      .catch((e: unknown) => send(res, e));
  };
}

const Login = z.object({ password: z.string().min(1).max(1024), code: z.string().min(1).max(64) });
const Text = z.string().min(1).max(64 * 1024);
const NewThread = z.object({ to: z.array(z.string().min(1).max(48)).min(1).max(8), text: Text, title: z.string().max(200).optional(), ask: z.boolean().default(true) });
const ThreadMessage = z.object({ to: z.array(z.string().min(1).max(48)).min(1).max(8).optional(), text: Text, ask: z.boolean().default(false) });
const Answer = z.object({ text: Text, decline: z.boolean().optional() });
// A release names the version the owner reviewed (and, to edit, the new text): a stale screen can't approve something else.
const Release = z.object({ version_id: z.string().regex(ID), text: z.string().max(64 * 1024).optional(), recipients: z.array(z.string().regex(ID)).max(8).optional() });
const Reject = z.object({ reason: z.string().max(500).optional(), recipients: z.array(z.string().regex(ID)).max(8).optional() });
const AgentPatch = z.object({
  description: z.string().max(500).optional(),
  status: z.enum(['active', 'disabled']).optional(),
  reachability: z.array(z.enum(REACHABILITY)).min(1).max(REACHABILITY.length).optional(),
  a2a_url: z.string().max(500).nullable().optional(),
  rules: z.array(z.unknown()).max(200).optional(),
  // The revision the rules were read at (GET ./access rules_rev): replacing them from an older one is refused (QC18-6).
  rules_rev: z.string().max(40).optional(),
  // Named only to refuse it (assistants and bots, S3): a role is fixed when the agent is added or adopted.
  role: z.unknown().optional(),
});
const Mediation = z.object({ from_id: z.string().regex(ID), to_id: z.string().regex(ID), mode: z.enum(MEDIATION_MODES).nullable() });
const Pause = z.object({ paused: z.boolean() });

/**
 * A roster change reaches the Bank now rather than on the worker's next pass (the Square's gateway already stops a
 * disabled or removed agent at once; this keeps the Bank's own screens right too). Best effort: the worker catches up.
 */
function bankSoon(sq: Square): void {
  void sq.bank?.syncPrincipals(sq.db).catch(() => undefined);
}

export function apiRouter(sq: Square): Router {
  const r = express.Router();
  const json = express.json({ limit: WIRE_LIMIT, inflate: false });
  // Sign-in and setup (QC37-1): their bodies are small, and a password check (Argon2, 64 MiB each) runs two at a time
  // at most. More at once are refused straight away, not queued, so a burst can't take the process past its memory cap
  // before the lockout counts the failures.
  const small = [publicUploads(sq), express.json({ limit: '4kb', inflate: false })];
  let argonBusy = 0;
  const argonSlot = (_req: Request, res: Response, next: NextFunction) => {
    if (argonBusy >= 2) {
      res.set('Retry-After', '2');
      return void res.status(429).json({ error: 'RATE_LIMITED', message: 'Busy checking other sign-ins: try again in a moment.' });
    }
    argonBusy++;
    // Freed when the handler answers (its check done), not when the client hangs up: a dropped connection mustn't
    // free a slot whose check still runs.
    let freed = false;
    const end = res.end.bind(res) as (...a: unknown[]) => Response;
    res.end = ((...a: unknown[]) => {
      if (!freed) {
        freed = true;
        argonBusy--;
      }
      return end(...a);
    }) as Response['end'];
    next();
  };
  const { originOk, requireOwner, stillOwner, sessionLive } = ownerGate(sq);

  r.use('/api/v1', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  // Who is signed in. Without a session it tells nothing about this Square (QC33-5): the answer an address that is no
  // Square gives too (shell.ts, the host's gateway).
  r.get('/api/v1/session', (req: Request, res: Response) => {
    const s = sessionFor(sq.db, readCookie(req.headers.cookie, SESSION_COOKIE));
    if (!s) return void res.json(SIGNED_OUT_SESSION);
    res.json({ authenticated: true, owner_exists: true, username: ownerUsername(sq.db), csrf: csrfFor(s.token), handle: sq.config.handle, features: { google: sq.config.googleOn, ...(sq.config.hallCeiling ? { hall: hallOn(sq), hall_allowed: true } : {}) } });
  });

  const LOCKED = 'Too many failed attempts from this network. Password sign-in from here is locked for 15 minutes; a passkey or a recovery code still works.';
  // The address a ceremony runs on: the page's Origin (sent with every change), else this request's own address.
  const pageRp = (req: Request): Rp | null => rpFor(sq.config, req.get('origin') ?? `${req.protocol}://${req.get('host') ?? ''}`);
  const needRp = (req: Request): Rp => {
    const rp = pageRp(req);
    if (!rp) throw new SquareError('CONFLICT', 'Passkeys can’t be used at this address: open your Square at its https address.');
    return rp;
  };
  // Passkey sign-in has its own limits: failed password attempts from an address never stop a passkey (audit C3).
  const passkeyLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'RATE_LIMITED', message: 'Too many passkey attempts. Wait a few minutes.' } });
  const passkeyBody = [publicUploads(sq), express.json({ limit: '16kb', inflate: false })];
  // A failed ceremony inside a signed-in session isn't a signed-out session (QC1-5): the page keeps it and can retry.
  const inSession = async <T,>(p: Promise<T>): Promise<T> => {
    try {
      return await p;
    } catch (e) {
      if (isSquareError(e) && e.code === 'UNAUTHENTICATED') throw new SquareError('FORBIDDEN', e.message);
      throw e;
    }
  };
  // Recovery codes have their own limit (QC1-3): failed passwords and authenticator codes from an address can't use up
  // the attempts its recovery codes get. The bodies are parsed first (small, bounded) to tell them apart.
  const recoveryAttempt = (req: Request) => RECOVERY_SHAPE.test(String((req.body as { code?: unknown } | undefined)?.code ?? '').replace(/\s+/g, ''));
  const recoveryLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, skip: (req) => !recoveryAttempt(req), standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'RATE_LIMITED', message: 'Too many recovery-code attempts. Wait a few minutes.' } });
  const signedIn = (res: Response, generation: string, passkeyId?: string) => {
    const s = createSession(sq.db, generation, undefined, passkeyId ? { passkeyId } : {});
    res.setHeader('Set-Cookie', passkeyId ? cookieHeader(s.token, PASSKEY_SESSION_SEC) : cookieHeader(s.token));
    return s;
  };

  const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, skip: (req) => recoveryAttempt(req), standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'RATE_LIMITED', message: 'Too many sign-in attempts. Wait a few minutes.' } });

  r.post(
    '/api/v1/session',
    small,
    loginLimiter,
    recoveryLimiter,
    argonSlot,
    h(async (req, res) => {
      if (!originOk(req)) throw new SquareError('FORBIDDEN', 'Sign in from this Square’s own page.');
      const b = body(Login, req);
      const out = await verifyOwnerLogin(sq.db, sq.sealer, b.password, b.code.replace(/\s+/g, ''), loginSource(req.ip));
      if (!out.ok) {
        if (out.reason === 'locked') throw new SquareError('RATE_LIMITED', LOCKED, { retryAfterSec: 900 });
        if (out.reason === 'held') throw new SquareError('FORBIDDEN', SIGNIN_HELD_MESSAGE);
        throw new SquareError('UNAUTHENTICATED', 'That password and code don’t match.');
      }
      const s = createSession(sq.db, out.generation);
      res.setHeader('Set-Cookie', cookieHeader(s.token));
      sq.log({ type: 'owner.signed_in', actor: ownerPrincipalId(sq.db)!, chain: [ownerPrincipalId(sq.db)!], subject: null, payload: { recovery_code: out.usedRecoveryCode } });
      return { ok: true, csrf: s.csrf, used_recovery_code: out.usedRecoveryCode };
    }),
  );

  // Onboarding (ops/setup.ts): the owner account from a one-time setup link. No session yet; the link is the credential.
  const setupLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'RATE_LIMITED', message: 'Too many attempts. Wait a few minutes.' } });
  const SetupBegin = z.object({ token: z.string().min(20).max(100) });
  const SetupFinish = SetupBegin.extend({ username: z.string().min(1).max(32), password: z.string().min(1).max(1024), code: z.string().min(1).max(16) });
  r.post(
    '/api/v1/setup/begin',
    setupLimiter,
    small,
    h((req) => {
      if (!originOk(req)) throw new SquareError('FORBIDDEN', 'Open the setup link in this Square’s own page.');
      return beginSetup(sq, body(SetupBegin, req).token);
    }),
  );
  r.post(
    '/api/v1/setup/finish',
    setupLimiter,
    small,
    argonSlot,
    h(async (req, res) => {
      if (!originOk(req)) throw new SquareError('FORBIDDEN', 'Open the setup link in this Square’s own page.');
      const b = body(SetupFinish, req);
      const out = await finishSetup(sq, b.token, b);
      // Setup ends signed in (N1), so its last step can offer a passkey straight away.
      // If the session can't be made, the recovery codes still go back (they are never shown again, QC1-7): the owner
      // then signs in as usual.
      try {
        const generation = ownerGeneration(sq.db);
        if (!generation) return out;
        const s = signedIn(res, generation);
        return { ...out, csrf: s.csrf, passkeys_here: pageRp(req) !== null };
      } catch {
        res.removeHeader('Set-Cookie');
        return out;
      }
    }),
  );

  // Passkey sign-in (N1, auth/passkeys.ts): options, then the browser's answer. No session yet.
  r.post(
    '/api/v1/passkeys/sign-in/options',
    passkeyLimiter,
    passkeyBody,
    h(async (req) => {
      if (!originOk(req)) throw new SquareError('FORBIDDEN', 'Sign in from this Square’s own page.');
      // Restored and held (QC-a3-24): no ceremony at all, as the password path, until the reset link sets new factors.
      if (getSetting(sq.db, OWNER_SIGNIN_HELD) !== null) throw new SquareError('FORBIDDEN', SIGNIN_HELD_MESSAGE);
      return { options: await signInOptions(sq.db, needRp(req)) };
    }),
  );
  r.post(
    '/api/v1/passkeys/sign-in',
    passkeyLimiter,
    passkeyBody,
    h(async (req, res) => {
      if (!originOk(req)) throw new SquareError('FORBIDDEN', 'Sign in from this Square’s own page.');
      if (getSetting(sq.db, OWNER_SIGNIN_HELD) !== null) throw new SquareError('FORBIDDEN', SIGNIN_HELD_MESSAGE);
      const out = await verifySignIn(sq.db, needRp(req), (req.body as { response?: unknown } | undefined)?.response);
      let s;
      try {
        s = signedIn(res, out.generation, out.passkeyId);
      } catch {
        throw new SquareError('UNAUTHENTICATED', 'Your sign-in changed meanwhile. Try again.');
      }
      const owner = ownerPrincipalId(sq.db)!;
      sq.log({ type: 'owner.signed_in', actor: owner, chain: [owner], subject: null, payload: { recovery_code: false, passkey: out.passkeyId } });
      return { ok: true, csrf: s.csrf, used_recovery_code: false };
    }),
  );

  // Everything below needs the owner's session; changes also need the CSRF token and a same-origin request.
  r.use('/api/v1', requireOwner, json, stillOwner);

  // How this Square is doing (ops/metrics.ts): counts and times only.
  r.get('/api/v1/system', h(() => systemMetrics(sq, listBackups(sq)[0]?.created_at ?? null)));
  r.get('/api/v1/getting-started', h(() => gettingStarted(sq)));
  r.post('/api/v1/getting-started/dismiss', h(() => dismissGettingStarted(sq)));
  // How the owner arranged the navigation (ops/nav.ts, B24): every browser shows the same.
  r.get('/api/v1/ui/nav', h(() => ({ nav: navPrefs(sq), rev: navRev(sq) })));
  r.put('/api/v1/ui/nav', h((req) => ({ nav: setNavPrefs(sq, req.body), rev: navRev(sq) })));

  // The owner's account (S1, auth/account.ts): a new password, a new authenticator, new recovery codes, each after a
  // fresh proof; and the operator's reset link, which the owner can cancel, and its notice once used.
  r.get('/api/v1/account', h(() => accountView(sq)));
  r.post('/api/v1/account/password', argonSlot, h(async (req) => (requireFresh(req.session), await changePassword(sq, req.owner!, req.session!, req.body))));
  r.post('/api/v1/account/totp/begin', h((req) => (requireFresh(req.session), beginTotp(sq, req.session!))));
  r.post('/api/v1/account/totp/finish', h((req) => (requireFresh(req.session), finishTotp(sq, req.owner!, req.session!, req.body))));
  r.post('/api/v1/account/recovery-codes', h((req) => (requireFresh(req.session), renewRecoveryCodes(sq, req.owner!, req.session!))));
  r.post('/api/v1/account/reset-link/revoke', h((req) => revokeResetLink(sq, req.owner!)));
  r.post('/api/v1/account/reset-notice/dismiss', h(() => dismissResetNotice(sq)));

  // Whether this session proved who is using it recently (N1 item 8): asked before a download a link starts, so the
  // confirmation dialog can come first (QC3-3).
  r.post('/api/v1/session/fresh', h((req) => (requireFresh(req.session), { ok: true })));
  r.delete(
    '/api/v1/session',
    h((req, res) => {
      endSession(sq.db, req.session!.id);
      res.locals.signingOut = true;
      res.setHeader('Set-Cookie', clearCookieHeader());
      return { ok: true };
    }),
  );

  // The owner's passkeys (N1): list, add (after a recent proof of who is signed in), rename, remove. Removing one ends
  // the sessions it made, this one included; adding one signs nobody out.
  r.get(
    '/api/v1/passkeys',
    h((req) => {
      const rp = pageRp(req);
      return {
        passkeys: listPasskeys(sq.db),
        here: rp?.rpID ?? null,
        here_has_passkey: rp ? hasPasskeyFor(sq.db, rp.rpID) : false,
        this_session_passkey: req.session!.passkeyId,
        fresh: isFresh(req.session!),
      };
    }),
  );
  // Proving who is signed in again: a passkey tap, or the password and an authenticator or recovery code. Password
  // attempts count towards the same lock as sign-in.
  const Confirm = z.object({ password: z.string().min(1).max(1024), code: z.string().min(1).max(64) });
  r.post(
    '/api/v1/session/confirm',
    loginLimiter,
    recoveryLimiter,
    argonSlot,
    h(async (req) => {
      const b = body(Confirm, req);
      const out = await verifyOwnerLogin(sq.db, sq.sealer, b.password, b.code.replace(/\s+/g, ''), loginSource(req.ip));
      if (!out.ok) {
        if (out.reason === 'locked') throw new SquareError('RATE_LIMITED', LOCKED, { retryAfterSec: 900 });
        if (out.reason === 'held') throw new SquareError('FORBIDDEN', SIGNIN_HELD_MESSAGE);
        // Not 401: the session is still signed in, only this proof failed (QC1-5).
        throw new SquareError('FORBIDDEN', 'That password and code don’t match.');
      }
      if (!sessionLive(req)() || !markAuthenticated(sq.db, req.session!.id)) throw new SquareError('UNAUTHENTICATED', 'Sign in again.');
      return { ok: true, used_recovery_code: out.usedRecoveryCode };
    }),
  );
  r.post('/api/v1/passkeys/confirm/options', passkeyLimiter, h(async (req) => ({ options: await confirmOptions(sq.db, needRp(req), req.session!.id) })));
  r.post(
    '/api/v1/passkeys/confirm',
    passkeyLimiter,
    h(async (req) => {
      await inSession(verifyConfirm(sq.db, needRp(req), (req.body as { response?: unknown } | undefined)?.response, req.session!.id));
      if (!sessionLive(req)() || !markAuthenticated(sq.db, req.session!.id)) throw new SquareError('UNAUTHENTICATED', 'Sign in again.');
      return { ok: true };
    }),
  );
  r.post(
    '/api/v1/passkeys/register/options',
    passkeyLimiter,
    h(async (req) => {
      if (!isFresh(req.session!)) throw new SquareError('CONFIRM_REQUIRED', CONFIRM_MESSAGE);
      return { options: await registerOptions(sq.db, needRp(req), req.session!.id, sq.config.handle) };
    }),
  );
  r.post(
    '/api/v1/passkeys/register',
    passkeyLimiter,
    h(async (req) => {
      const b = (req.body ?? {}) as { response?: unknown; name?: unknown };
      const pending = await inSession(checkRegistration(sq.db, needRp(req), b.response, req.session!.id, b.name));
      // A new way to sign in widens access (QC1-2): within custody's bounds, in history before it can be used, and if
      // adding it fails, history says so.
      sq.assertMayExpand();
      const owner = req.owner!.id;
      const about = { passkey: pending.id, name: pending.name, rp_id: pending.rpID };
      sq.log({ type: 'owner.passkey_adding', actor: owner, chain: [owner], subject: null, payload: about });
      let passkey;
      try {
        passkey = commitPasskey(sq.db, pending, req.session!.id);
      } catch (e) {
        sq.logAfterRestrictive({ type: 'owner.passkey_add_aborted', actor: owner, chain: [owner], subject: null, payload: about });
        throw e;
      }
      sq.logAfterRestrictive({ type: 'owner.passkey_added', actor: owner, chain: [owner], subject: null, payload: about });
      return { passkey };
    }),
  );
  const PasskeyPatch = z.object({ name: z.string().max(200) });
  r.patch('/api/v1/passkeys/:id', h((req) => ({ passkey: renamePasskey(sq.db, param(req, 'id'), body(PasskeyPatch, req).name) })));
  r.delete(
    '/api/v1/passkeys/:id',
    h((req, res) => {
      const id = param(req, 'id');
      const out = removePasskey(sq.db, id);
      if (!out) throw new SquareError('NOT_FOUND', 'No such passkey.');
      const owner = req.owner!.id;
      // A name stored before names were checked (QC5-1) goes to history scrubbed; the removal itself never waits on it.
      const name = findSecrets(out.passkey.name).length ? redactSecrets(out.passkey.name).body : out.passkey.name;
      sq.logAfterRestrictive({ type: 'owner.passkey_removed', actor: owner, chain: [owner], subject: null, payload: { passkey: id, name, rp_id: out.passkey.rp_id, sessions_ended: out.sessionsEnded } });
      const signedOut = req.session!.passkeyId === id;
      if (signedOut) {
        res.locals.signingOut = true;
        res.setHeader('Set-Cookie', clearCookieHeader());
      }
      return { ok: true, sessions_ended: out.sessionsEnded, signed_out: signedOut };
    }),
  );

  // Invites, guests and requests to connect

  r.get('/api/v1/invites', h(() => ({ invites: listInvites(sq), notice: recordingNotice(sq) })));
  r.post('/api/v1/invites', h((req) => createInvite(sq, req.owner!, req.body)));
  r.delete('/api/v1/invites/:id', h((req) => ({ invite: revokeInvite(sq, req.owner!, param(req, 'id')) })));
  r.get('/api/v1/guests', h(() => ({ guests: listGuests(sq) })));
  r.delete(
    '/api/v1/guests/:id',
    h((req) => {
      const out = ejectGuest(sq, req.owner!, param(req, 'id'));
      return out;
    }),
  );
  r.get('/api/v1/connect-requests', h(() => ({ requests: listRequests(sq), settings: connectSettings(sq) })));
  r.put('/api/v1/connect-settings', h((req) => ({ settings: setConnectSettings(sq, req.owner!, req.body) })));
  r.post('/api/v1/connect-requests/:id/approve', h((req) => approveRequest(sq, req.owner!, param(req, 'id'), req.body)));
  r.post('/api/v1/connect-requests/:id/decline', h((req) => ({ request: declineRequest(sq, req.owner!, param(req, 'id')) })));

  // Roads to other Squares

  r.get('/api/v1/roads', h(() => ({ roads: listRoads(sq), identity: { did: sq.identity.did, key: sq.identity.fingerprint } })));
  r.post('/api/v1/roads/invites', h((req) => createRoadInvite(sq, req.owner!, req.body)));
  r.post('/api/v1/roads/connect', h(async (req) => ({ road: await connectWithCode(sq, req.owner!, req.body) })));
  r.get('/api/v1/roads/:id', h((req) => ({ road: roadViewById(sq, param(req, 'id')) })));
  r.post('/api/v1/roads/:id/approve', h((req) => ({ road: approveRoad(sq, req.owner!, param(req, 'id')) })));
  // Widening what a Road lets cross takes a fresh proof (N1 item 8; broad QC1-2); narrowing never does.
  r.put('/api/v1/roads/:id/settings', h((req) => ({ road: setRoadSettings(sq, req.owner!, param(req, 'id'), req.body, { confirmWidening: () => requireFresh(req.session) }) })));
  r.post('/api/v1/roads/:id/pause', h((req) => ({ road: setRoadState(sq, req.owner!, param(req, 'id'), 'paused') })));
  r.post('/api/v1/roads/:id/resume', h((req) => ({ road: setRoadState(sq, req.owner!, param(req, 'id'), 'open') })));
  r.post('/api/v1/roads/:id/close', h((req) => ({ road: setRoadState(sq, req.owner!, param(req, 'id'), 'closed') })));
  r.post('/api/v1/roads/:id/refresh', h(async (req) => ({ road: await refreshRemoteRoster(sq, param(req, 'id')) })));
  r.post('/api/v1/roads/:id/introduce', h((req) => introduce(sq, req.owner!, param(req, 'id'), req.body)));

  // Presence

  r.get(
    '/api/v1/presence',
    h(() => {
      const settings = presenceSettings(sq);
      return { settings, rev: presenceRev(sq), effective_mode: effectiveMode(settings, sq.now()), engines: ENGINES, agents: profileAgents(sq), stats: presenceStats(sq), impressions: directoryImpressions(sq), connect: connectSettings(sq), origin: sq.config.publicUrl };
    }),
  );
  r.put('/api/v1/presence', h((req) => ({ settings: setPresence(sq, req.owner!, req.body), rev: presenceRev(sq) })));
  // The TensorSquare directory (presence/commons.ts, B13): whether this Square is listed, and finding another by handle.
  r.get('/api/v1/commons', h(() => commonsStatus(sq)));
  // Whether the Bank's Google collectors read through a connection here (bank/google.ts, B16).
  r.get('/api/v1/bank/google', h(() => bankGoogleState(sq)));
  r.get('/api/v1/commons/lookup', h((req) => commonsLookup(sq, typeof req.query.handle === 'string' ? req.query.handle : '')));
  // The answer-engine monitor (presence/monitor.ts, B14): its settings, what it found, and a round now.
  r.get('/api/v1/presence/monitor', h(() => ({ settings: monitorSettings(sq), rev: monitorRev(sq), results: monitorResults(sq), connections: listConnections(sq).filter((c) => c.provider === 'model').map((c) => ({ id: c.id, name: c.name, status: c.status, models: (c.config.models as string[] | undefined) ?? [] })) })));
  r.put('/api/v1/presence/monitor', h((req) => ({ settings: setMonitor(sq, req.owner!, req.body), rev: monitorRev(sq) })));
  r.post('/api/v1/presence/monitor/run', h(async (req) => ({ ran: await runMonitor(sq, req.owner!, { force: true, live: sessionLive(req) }), results: monitorResults(sq) })));
  // Preview as (AC-S09): the same render() the served route calls, for the audience asked about.
  r.get(
    '/api/v1/presence/preview',
    h((req) => {
      const q = req.query as Record<string, string | undefined>;
      const doc = (DOCS as readonly string[]).includes(q.doc ?? '') ? (q.doc as Doc) : 'html';
      const kind = q.audience ?? 'visitor';
      // The requester as a served route would see it, resolved by the same function (QC13-9). "agent" and "anonymous"
      // are a visitor: serving tells them apart only by the document asked for.
      const shown = (r: Rendered) => ({ ...r, headers: finalHeaders(sq, r) });
      if (kind === 'road') return shown(previewForRoad(sq, doc, typeof q.id === 'string' && /^rod_[0-9a-z]{26}$/.test(q.id) ? q.id : ''));
      const who: Requester =
        kind === 'engine'
          ? { kind: 'engine', engine: (Object.keys(ENGINES).includes(q.engine ?? '') ? q.engine : 'other') as Engine | 'other' }
          : kind === 'guest' && q.id
            ? { kind: 'guest', guest_id: q.id }
            : { kind: 'visitor' };
      return shown(render(sq, doc, resolveAudience(sq, doc, who)));
    }),
  );

  // Today and Needs you

  // Changes by agents (S7), from history, with Undo where it can be.
  r.get(
    '/api/v1/agent-changes',
    h(async (req) => {
      const num = (k: string) => (typeof req.query[k] === 'string' && /^\d{1,15}$/.test(req.query[k] as string) ? Number(req.query[k]) : undefined);
      const square = squareChanges(sq, num('before'));
      let bank: Awaited<ReturnType<typeof bankChanges>> | { changes: []; next: null; error: string };
      try {
        bank = await bankChanges(sq, num('bank_before'));
      } catch (e) {
        bank = { changes: [], next: null, error: e instanceof Error ? e.message : 'TensorBank couldn’t be read.' };
      }
      return { square, bank };
    }),
  );
  r.post('/api/v1/agent-changes/undo', h((req) => undoAgentChange(sq, req.owner!, req.body, { stillOwner: sessionLive(req) })));
  // Hand-offs (S6): one page each, with their thread and log.
  r.get('/api/v1/handoffs', h((req) => listHandoffs(sq, typeof req.query.before === 'string' ? req.query.before : undefined)));
  r.get('/api/v1/handoffs/:id', h((req) => handoffView(sq, req.owner!, param(req, 'id'), typeof req.query.before === 'string' ? req.query.before : undefined)));
  r.post('/api/v1/handoffs/:id/seen', h((req) => seenHandoff(sq, param(req, 'id'))));
  // What each agent says it is doing (S5): its own claim.
  r.get('/api/v1/agent-status', h(() => ({ statuses: listStatuses(sq) })));
  r.get('/api/v1/today', h(() => ({ ...sq.today(), held_items: sq.heldItems(), held_effects: listEffects(sq, { status: 'held', limit: 25 }), secret_requests: secretRequestsForOwner(sq), connect_requests: quarantinedCount(sq), owner_requests: sq.requestsForOwner(), input_needed: sq.ownerInputNeeded(), account: (({ reset_link, reset_at }) => ({ reset_link, reset_at }))(accountView(sq)), signin_new: newViaSignIn(sq), assistant_switch_offs: unseenSwitchOffs(sq), agent_needs_you: needingOwner(sq), handoffs_returned: returnedUnseen(sq), feeds: feedsAttention(sq), custody: { ...sq.journal.status(), unlogged_controls: sq.unloggedControls(), witness: sq.witnessStatus() }, worker: workerLoops(sq), hall: hallToday(sq), hall_shape: hallShapeToday(sq), hall_first_handoff: hallFirstHandoff(sq) })));
  r.get('/api/v1/held', h(() => ({ items: sq.heldItems() })));
  // What the rail and Today's badge need, without any message content (the shell polls this on every screen).
  r.get('/api/v1/counts', h(() => ({ ...sq.ownerCounts(), held_effects: heldEffectCount(sq), secret_requests: secretRequestsForOwner(sq).length, connect_requests: quarantinedCount(sq), agent_needs_you: needingOwner(sq).length, presence: effectiveMode(presenceSettings(sq), sq.now()), paused: sq.paused() })));
  r.post(
    '/api/v1/held/:id/release',
    h(async (req) => {
      const b = body(Release, req);
      return sq.release(req.owner!, param(req, 'id'), { versionId: b.version_id, text: b.text, recipients: b.recipients, live: sessionLive(req) });
    }),
  );
  r.post(
    '/api/v1/held/:id/reject',
    h(async (req) => {
      const b = body(Reject, req);
      return sq.reject(req.owner!, param(req, 'id'), { reason: b.reason, recipients: b.recipients });
    }),
  );

  // Conversations

  r.get(
    '/api/v1/threads',
    h((req) => {
      const participant = typeof req.query.participant === 'string' && ID.test(req.query.participant) ? req.query.participant : undefined;
      const before = typeof req.query.before === 'string' && req.query.before.length <= 80 ? req.query.before : undefined;
      const threads = sq.listThreads({ held: req.query.held === '1', participant, before, limit: 50 });
      const last = threads[threads.length - 1];
      // The cursor for the next page (QC14-7), when this one is full.
      return { threads, next_before: threads.length === 50 && last ? `${last.updated_at}|${last.id}` : null };
    }),
  );
  r.get(
    '/api/v1/threads/:id',
    h((req) => {
      const before = typeof req.query.before === 'string' && req.query.before.length <= 80 ? req.query.before : undefined;
      const t = sq.threadFor(req.owner!, param(req, 'id'), 200, before);
      if (!t) throw new SquareError('NOT_FOUND', 'No such conversation.');
      // Only the requests of the messages on this page (QC15-9): opened by one of them, or answered or followed up by one.
      const ids = t.messages.map((m) => m.id);
      const reqIds = t.messages.map((m) => m.request_id).filter((x): x is string => !!x);
      const marks = (n: number) => (n ? Array(n).fill('?').join(',') : "''");
      const requests = sq.db
        .prepare(`SELECT * FROM requests WHERE thread_id = ? AND (message_id IN (${marks(ids.length)}) OR ask_message_id IN (${marks(ids.length)}) OR id IN (${marks(reqIds.length)})) ORDER BY created_at`)
        .all(t.thread.id, ...ids, ...ids, ...reqIds) as Parameters<Square['requestView']>[0][];
      return { ...t, requests: requests.map((x) => sq.requestView(x)) };
    }),
  );
  r.post(
    '/api/v1/threads',
    h((req) => {
      const b = body(NewThread, req);
      return sq.submit({ sender: req.owner!, binding: 'owner_ui', intent: b.ask ? 'ask' : 'reply', to: b.to, text: b.text, title: b.title });
    }),
  );
  r.post(
    '/api/v1/threads/:id/messages',
    h((req) => {
      const b = body(ThreadMessage, req);
      return sq.submit({ sender: req.owner!, binding: 'owner_ui', intent: b.ask ? 'ask' : 'reply', to: b.to, threadId: param(req, 'id'), text: b.text });
    }),
  );
  r.post(
    '/api/v1/requests/:id/answer',
    h((req) => {
      const b = body(Answer, req);
      return sq.submit({ sender: req.owner!, binding: 'owner_ui', intent: 'reply', requestId: param(req, 'id'), text: b.text, decline: b.decline });
    }),
  );
  r.post(
    '/api/v1/requests/:id/cancel',
    h((req) => sq.requestView(sq.cancelRequest(req.owner!, param(req, 'id')))),
  );

  // Agents (the roster) and their permissions

  r.get('/api/v1/agents', h(() => ({ principals: listPrincipals(sq.db).map(principalView) })));
  r.post(
    '/api/v1/agents',
    h((req) => {
      // An assistant, or an agent its first rules make a reader, needs a recent proof (N1 item 8, B3 verify-26): asked by
      // the gate at the write (principals.ts guardCredential), with this session's proof.
      const out = sq.addAgent(req.owner!, req.body, { proof: freshProof(() => requireFresh(req.session)) });
      bankSoon(sq);
      return { agent: principalView(out.principal), key: out.key, delivery_token: out.deliveryToken };
    }),
  );
  // Adopting a historical Bank agent (after moving a standalone TensorBank in): its id, fresh key, this Square's permissions.
  r.post(
    '/api/v1/agents/adopt',
    h(async (req) => {
      // An adopted agent may become an assistant (its Bank kind decides): always a recent proof (N1 item 8).
      requireFresh(req.session);
      const out = await sq.adoptAgent(req.owner!, req.body, { proof: freshProof(() => requireFresh(req.session)), live: sessionLive(req) });
      bankSoon(sq);
      return { agent: principalView(out.principal), key: out.key, delivery_token: out.deliveryToken, already: out.already };
    }),
  );
  r.patch(
    '/api/v1/agents/:id',
    h((req) => {
      const b = body(AgentPatch, req);
      if (b.role !== undefined) throw new SquareError('INVALID_REQUEST', "An agent's role can't be changed. Remove it and add it again.");
      if (b.rules !== undefined) {
        const cur = getPrincipal(sq.db, param(req, 'id'));
        if (!cur || b.rules_rev !== cur.updated_at) throw new SquareError('CONFLICT', 'Its permissions changed since you opened them: reload and look again.');
      }
      const { rules_rev: _rev, role: _role, ...patch } = b;
      // Widening what an agent may do needs a recent proof (N1 item 8); narrowing never waits for one.
      const out = sq.patchAgent(req.owner!, param(req, 'id'), patch, { proof: freshProof(() => requireFresh(req.session)) });
      bankSoon(sq);
      return { agent: principalView(out.principal), delivery_token: out.deliveryToken };
    }),
  );
  r.post(
    '/api/v1/agents/:id/rotate-key',
    h((req) => {
      // A new key for an assistant or a reader needs a recent proof: the gate at the write asks (B3 class I).
      return { key: sq.rotateKey(req.owner!, param(req, 'id'), freshProof(() => requireFresh(req.session))) };
    }),
  );
  r.delete(
    '/api/v1/agents/:id',
    h((req) => {
      const out = sq.removeAgent(req.owner!, param(req, 'id'));
      bankSoon(sq);
      return out;
    }),
  );
  r.get(
    '/api/v1/agents/:id/access',
    h((req) => {
      const p = getPrincipal(sq.db, param(req, 'id'));
      if (!p || p.kind !== 'agent' || p.status === 'removed') throw new SquareError('NOT_FOUND', 'No such agent.');
      const roster = listPrincipals(sq.db).filter((x) => x.status === 'active').map(party);
      const allowed = allowedActions(party(p), p.rules, roster);
      return { rules: p.rules, rules_rev: p.updated_at, allowed, total: Object.keys(ACTIONS).length };
    }),
  );
  r.get('/api/v1/actions', h(() => ({ actions: (Object.keys(ACTIONS) as ActionId[]).map((id) => ACTIONS[id]) })));

  // Mediation between pairs

  r.get(
    '/api/v1/mediation',
    h(() => {
      const ps = listPrincipals(sq.db).filter((p) => p.status === 'active');
      const overrides = new Map(sq.listRelationships().map((x) => [`${x.from_id}>${x.to_id}`, x.mode]));
      const pairs = [];
      for (const a of ps) {
        if (a.kind !== 'agent') continue;
        for (const b of ps) {
          if (a.id === b.id || b.kind === 'owner' || b.kind === 'member') continue;
          const eff = sq.effectiveMediation(a.id, b.id)!;
          pairs.push({ from_id: a.id, to_id: b.id, mode: eff.mode, reason: eff.reason, override: overrides.get(`${a.id}>${b.id}`) ?? null });
        }
      }
      return { pairs };
    }),
  );
  r.put(
    '/api/v1/mediation',
    h((req) => {
      const b = body(Mediation, req);
      // A looser mode takes a fresh proof (N1 item 8; broad QC1-2); a stricter one never does.
      sq.setRelationship(req.owner!, b.from_id, b.to_id, b.mode, { confirmWidening: () => requireFresh(req.session) });
      return sq.effectiveMediation(b.from_id, b.to_id);
    }),
  );

  // Activity (history)

  r.get(
    '/api/v1/activity',
    h((req) => {
      const q = req.query;
      const str = (v: unknown, max: number) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined);
      const before = str(q.before, 12);
      const events = sq.journal.list({
        beforeSeq: before && /^\d+$/.test(before) ? Number(before) : undefined,
        type: str(q.type, 64),
        actor: str(q.actor, 40),
        subject: str(q.subject, 40),
        limit: 50,
      });
      return { events };
    }),
  );
  r.get('/api/v1/activity/status', h(() => ({ ...sq.journal.status(), unlogged_controls: sq.unloggedControls(), witness: sq.witnessStatus() })));
  r.post(
    '/api/v1/activity/verify',
    h(async (req) => {
      const report = await sq.journal.verify({ checkBlocks: sq.config.timestamps });
      sq.log({ type: 'history.verified', actor: req.owner!.id, chain: [req.owner!.id], subject: null, payload: { ok: report.ok, problems: report.problems.length, checked: report.checked_events } });
      return report;
    }),
  );

  // Connections, the vault and effects

  // Google off (N2): an existing Google connection is still listed (so it can be disconnected), but Google isn't
  // offered as a new one, nor its ops, nor its sign-in address.
  r.get(
    '/api/v1/connections',
    h(() => {
      const google = sq.config.googleOn;
      const providers = google ? PROVIDER_DEFS : Object.fromEntries(Object.entries(PROVIDER_DEFS).filter(([k]) => k !== 'google'));
      const ops = google ? OPS : Object.fromEntries(Object.entries(OPS).filter(([, o]) => o.provider !== 'google'));
      return { connections: listConnections(sq).map((c) => connectionView(sq, c)), providers, ops, redirect_uri: google ? redirectUri(sq) : null, google };
    }),
  );
  r.post('/api/v1/connections', h((req) => ({ connection: connectionView(sq, createConnection(sq, req.owner!, req.body, { confirmWidening: () => requireFresh(req.session) })) })));
  r.get(
    '/api/v1/connections/:id',
    h((req) => {
      const c = getConnection(sq, param(req, 'id'));
      if (!c) throw new SquareError('NOT_FOUND', 'No such connection.');
      return { connection: connectionView(sq, c), effects: listEffects(sq, { limit: 50 }).filter((e) => e.connection_id === c.id) };
    }),
  );
  r.patch('/api/v1/connections/:id', h((req) => ({ connection: connectionView(sq, updateConnection(sq, req.owner!, param(req, 'id'), req.body, { confirmWidening: () => requireFresh(req.session) })) })));
  r.post('/api/v1/connections/:id/test', h(async (req) => ({ connection: connectionView(sq, await testConnection(sq, req.owner!, param(req, 'id'), sessionLive(req))) })));
  r.post('/api/v1/connections/:id/disconnect', h(async (req) => ({ connection: connectionView(sq, await disconnectConnection(sq, req.owner!, param(req, 'id'))) })));
  r.post('/api/v1/connections/:id/secret-link', h((req) => requestEntryLink(sq, req.owner!, param(req, 'id'), String((req.body as { name?: unknown } | undefined)?.name ?? ''))));
  r.post('/api/v1/connections/:id/google/start', h((req) => startGoogleSignIn(sq, req.owner!, param(req, 'id'))));
  r.post(
    '/api/v1/oauth/google/finish',
    h(async (req) => {
      const b = body(z.object({ state: z.string().max(200), code: z.string().max(2000) }), req);
      const id = await finishGoogleSignIn(sq, req.owner!, b.state, b.code, sessionLive(req));
      return { connection: connectionView(sq, getConnection(sq, id)!) };
    }),
  );
  r.get('/api/v1/secret-requests', h(() => ({ requests: secretRequestsForOwner(sq) })));
  r.post('/api/v1/secret-requests/:id/link', h((req) => reissueEntryLink(sq, req.owner!, param(req, 'id'))));
  // The entry page: the token comes in the body (never a URL a log could keep).
  r.post('/api/v1/secret-entry/describe', h((req) => describeEntry(sq, req.owner!, body(z.object({ token: z.string().max(200) }), req).token)));
  r.post(
    '/api/v1/secret-entry',
    h((req) => {
      const b = body(z.object({ token: z.string().max(200), value: z.string().min(1).max(16 * 1024) }), req);
      return enterSecret(sq, req.owner!, b.token, b.value);
    }),
  );
  r.get('/api/v1/effects', h((req) => ({ effects: listEffects(sq, { ...(typeof req.query.status === 'string' && /^[a-z]+$/.test(req.query.status) ? { status: req.query.status as EffectStatus } : {}), limit: 100 }) })));
  r.post('/api/v1/effects/:id/decide', h(async (req) => ({ effect: await decideEffect(sq, req.owner!, param(req, 'id'), req.body, sessionLive(req)) })));

  // Agents in the Add wizard: the live Access preview, the Test step, Disconnect (AC-22)
  r.post('/api/v1/access-preview', h((req) => accessPreview(sq, (req.body as { rules?: unknown } | undefined)?.rules ?? [], typeof (req.body as { agent_id?: unknown })?.agent_id === 'string' ? ((req.body as { agent_id: string }).agent_id) : undefined)));
  r.get('/api/v1/agents/:id/qualification', h((req) => ({ qualification: agentQualification(sq, param(req, 'id')) })));
  r.post('/api/v1/agents/:id/qualify', h((req) => ({ qualification: qualifyAgent(sq, req.owner!, param(req, 'id')) })));
  r.post(
    '/api/v1/agents/:id/disconnect',
    h((req) => {
      const out = disconnectAgent(sq, req.owner!, param(req, 'id'));
      bankSoon(sq);
      return out;
    }),
  );

  // Settings and pause-all

  r.get('/api/v1/settings', h(() => ({ paused: sq.paused(), handle: sq.config.handle, retention_days: sq.config.retentionDays, custody: sq.journal.status().custody, public_url: sq.config.publicUrl, google: sq.config.googleOn })));
  r.post(
    '/api/v1/pause',
    h((req) => {
      sq.setPaused(req.owner!, body(Pause, req).paused);
      return { paused: sq.paused() };
    }),
  );

  r.use('/api/v1', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Not found.' });
  });
  return r;
}

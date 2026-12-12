import { OAuthError, OAuthErrorCode, type AuthInfo } from '@modelcontextprotocol/server';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { DB } from '../db/db.js';
import { getPrincipal, grantableScopes } from '../principals.js';
import type { SessionInfo } from '../admin/sessions.js';
import { nowIso, nowSec, safeEqual } from '../util.js';

// TensorSquare mode: this Bank runs inside one owner's Square (TensorSquare's fork, docs/fork-ledger.md). Without
// TB_SQUARE_MODE=1 nothing here applies and the fork behaves as plain TensorBank. In Square mode the Square is the only
// way in:
//
// - The owner's browser reaches the admin API only through the Square (/bank/api), which checks the Square session and
//   sends the owner token below. The Bank has no owner account of its own, so its sign-in, password and restore are off.
// - Agents reach the MCP tools only through the Square's gateway, with a short-lived token the Square signs naming the
//   agent. The Bank's own OAuth tokens are refused.
//
// Both come from one key the Square writes (TB_SQUARE_KEY_FILE, base64url, at least 32 bytes). The same derivation is in
// apps/square-server/src/bank/tokens.ts; test/bank.test.ts there checks the two agree.

export interface SquareMode {
  /** What the owner token must be: tssvc_ + base64url(HMAC(key, "owner")). */
  ownerToken: string;
  agentKey: Buffer;
  /** What this Bank signs its calls to the Square with (B16, square/google.ts). */
  callbackKey: Buffer;
}

const OWNER_LABEL = 'tensorsquare bank owner v1';
const AGENT_LABEL = 'tensorsquare bank agent v1';
const CALLBACK_LABEL = 'tensorsquare bank callback v1';
/** How long a callback token lives: one call, minted just before it (the Square refuses more than 60 s). */
export const CALLBACK_TOKEN_SEC = 30;
/** The longest an agent token may live: the Square mints one per call. */
export const AGENT_TOKEN_MAX_SEC = 300;
/** What a Square token may name: a bot's memory scopes, and the work scopes an assistant's carries (assistants and bots). */
const AGENT_SCOPES = new Set(['memory:read', 'memory:write', 'work:read', 'work:write']);
/** The kinds the Square projects: a bot as an agent, an assistant as one of the owner's apps (assistant or chatgpt). */
const SQUARE_KINDS: ReadonlySet<string> = new Set(['agent', 'assistant', 'chatgpt']);

let enabled: boolean | undefined;
let keys: SquareMode | null = null;

export function squareModeFromKey(key: Buffer): SquareMode {
  if (key.length < 32) throw new Error('The TensorSquare key must be at least 32 bytes');
  return {
    ownerToken: `tssvc_${createHmac('sha256', key).update(OWNER_LABEL).digest('base64url')}`,
    agentKey: createHmac('sha256', key).update(AGENT_LABEL).digest(),
    callbackKey: createHmac('sha256', key).update(CALLBACK_LABEL).digest(),
  };
}

/** Whether this Bank runs inside a Square (TB_SQUARE_MODE=1), read once. */
export function squareModeOn(env: NodeJS.ProcessEnv = process.env): boolean {
  enabled ??= env.TB_SQUARE_MODE === '1';
  return enabled;
}

/**
 * The tokens' keys in Square mode. Until the Square has written its key file (it may start after the Bank), null: then
 * every request is refused, and the file is read again on the next one.
 */
export function squareKeys(env: NodeJS.ProcessEnv = process.env): SquareMode | null {
  if (!squareModeOn(env)) return null;
  if (keys) return keys;
  try {
    keys = env.TB_SQUARE_KEY_FILE ? squareModeFromKey(Buffer.from(fs.readFileSync(env.TB_SQUARE_KEY_FILE, 'utf8').trim(), 'base64url')) : null;
  } catch {
    keys = null;
  }
  return keys;
}

/**
 * A call from this Bank to its Square (B16): tsbk_<claims>.<mac>, the claims {u: purpose, n: nonce, exp}, good once and
 * for CALLBACK_TOKEN_SEC. Null outside Square mode or before the key is there.
 */
export function squareCallbackToken(purpose: string, now: number = nowSec(), env: NodeJS.ProcessEnv = process.env): string | null {
  const m = squareKeys(env);
  if (!m) return null;
  const payload = Buffer.from(JSON.stringify({ u: purpose, n: randomBytes(16).toString('base64url'), exp: now + CALLBACK_TOKEN_SEC })).toString('base64url');
  return `tsbk_${payload}.${createHmac('sha256', m.callbackKey).update(payload).digest('base64url')}`;
}

/** Tests: Square mode with this key, plain TensorBank (null), or as the environment says (undefined). */
export function setSquareMode(key: Buffer | null | undefined): void {
  enabled = key === undefined ? undefined : key !== null;
  keys = key ? squareModeFromKey(key) : null;
}

/**
 * The admin session check (admin/sessions.ts touchSession). Undefined in plain TensorBank (its own sessions apply);
 * in Square mode only the owner token is a session.
 */
export function squareOwnerSession(token: string, now: number): SessionInfo | null | undefined {
  if (!squareModeOn()) return undefined;
  const m = squareKeys();
  return m && safeEqual(token, m.ownerToken) ? { createdAt: now, expiresAt: now + 60 } : null;
}

/**
 * The MCP token check (auth/oauth.ts verifyAccessToken). Undefined in plain TensorBank; in Square mode only a token the
 * Square signed for an active, unremoved principal it projected passes: a bot (kind agent; not a sub-bot: those act
 * through their primary) or an assistant (the owner's app kinds, assistant or chatgpt).
 */
export function squareAgentAuth(db: DB, token: string, resource: string): AuthInfo | undefined {
  if (!squareModeOn()) return undefined;
  const invalid = () => new OAuthError(OAuthErrorCode.InvalidToken, 'Access token is invalid or expired');
  const m = squareKeys();
  if (!m) throw invalid();
  const match = /^tssq_([A-Za-z0-9_-]{1,2048})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match) throw invalid();
  const expected = createHmac('sha256', m.agentKey).update(match[1]!).digest('base64url');
  if (!safeEqual(match[2]!, expected)) throw invalid();
  let claims: { p?: unknown; s?: unknown; exp?: unknown };
  try {
    claims = JSON.parse(Buffer.from(match[1]!, 'base64url').toString('utf8')) as typeof claims;
  } catch {
    throw invalid();
  }
  const now = nowSec();
  if (typeof claims.p !== 'string' || typeof claims.exp !== 'number' || !Array.isArray(claims.s)) throw invalid();
  if (claims.exp <= now || claims.exp > now + AGENT_TOKEN_MAX_SEC) throw invalid();
  const p = getPrincipal(db, claims.p);
  if (!p || !SQUARE_KINDS.has(p.kind) || p.parent_id || p.removed_at || p.status !== 'active') throw new OAuthError(OAuthErrorCode.InvalidToken, 'Connection is disabled');
  // Only a principal the Square projected (square_principals): a historical Bank agent or app connection brought over by
  // a migration is nobody's credential until the owner adopts it in the Square (a rehearsal finding).
  if (!squareProjected(db, p.id)) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Connection is disabled');
  // No more than its kind may be granted (assistants and bots, B1): a bot never holds a work scope, whatever the token says.
  const grantable = new Set(grantableScopes(p.kind));
  const scopes = claims.s.filter((s): s is string => typeof s === 'string' && AGENT_SCOPES.has(s) && grantable.has(s));
  return { token, clientId: 'tensorsquare', scopes, expiresAt: claims.exp, resource: new URL(resource), extra: { principalId: p.id } };
}

/** Whether the Square projected this principal (square/routes.ts ensureSquareTables); before that table exists, none. */
export function squareProjected(db: DB, id: string): boolean {
  try {
    return db.prepare('SELECT 1 FROM square_principals WHERE id = ?').get(id) !== undefined;
  } catch {
    return false;
  }
}

/**
 * Where the owner opens a record inside the Square (TB_SQUARE_UI_URL, e.g. https://alice.example/bank): record links
 * returned to agents point there, not at this Bank's own loopback port. Null in plain TensorBank or when unset.
 */
export function squareUiBase(env: NodeJS.ProcessEnv = process.env): string | null {
  return squareModeOn(env) ? uiBase(env.TB_SQUARE_UI_URL) : null;
}

function uiBase(v: string | undefined): string | null {
  if (!v) return null;
  try {
    const u = new URL(v);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.search || u.hash || u.username || u.password) return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/**
 * The MCP address /api/system gives the setup steps (QC-a1-16): plain TensorBank's own; inside a Square, the Square's
 * own /mcp on its public origin (this Bank's own address is loopback), and null when that is unset or invalid, never
 * the loopback address (QC-a1-rc-13): the steps then say it could not be loaded.
 */
export function setupMcpResource(config: { mcpResource: string }, on: boolean = squareModeOn(), env: NodeJS.ProcessEnv = process.env): string | null {
  if (!on) return config.mcpResource;
  const base = uiBase(env.TB_SQUARE_UI_URL);
  return base ? `${new URL(base).origin}/mcp` : null;
}

/**
 * The public address /api/system names (QC-a1-verify-8): plain TensorBank's own; inside a Square, the Square's public
 * origin, and null when that is unset or invalid, never this Bank's loopback address (as setupMcpResource).
 */
export function setupPublicUrl(config: { publicUrl: string }, on: boolean = squareModeOn(), env: NodeJS.ProcessEnv = process.env): string | null {
  if (!on) return config.publicUrl;
  const base = uiBase(env.TB_SQUARE_UI_URL);
  return base ? new URL(base).origin : null;
}

/**
 * Agents' reads (agents.ts botReadSql, inside its lineage check). In Square mode memory never carries one agent's words to
 * another: an agent reads its own saves and records no agent saved (the owner's, sources'), as its policy says, but never
 * another agent's save, nor anything derived from or citing one (lineage), in any version. Agent-to-agent content goes
 * through the Square, where the owner's mediation applies; to share what one agent saved, the owner saves it as their
 * own note. (Review is not used as a release: a confirmation, a source default or an older revision would each be a
 * path around mediation, QC6-1..3.) Nor the Square's own history summaries (source 'tensorsquare', routes.ts
 * SQUARE_SOURCE) or what derives from them: they count every agent's activity, which no one agent may see (QC35-3);
 * they are the owner's. Nothing in plain TensorBank.
 */
export function squareAgentReadSql(who: { id: string }, a: string): { sql: string; args: unknown[] } {
  if (!squareModeOn()) return { sql: '1', args: [] };
  // Its own saves always (QC59-5: an agent whose name gives no slug, or the name TensorSquare, saves under the label
  // 'tensorsquare' too); the summaries' source is excluded among records no agent saved. An agent's save whose author
  // isn't known here (TensorBank 0.7's package import keeps a record's origin but not its principal: B18) is no one
  // agent's to read.
  // Worker-derived intelligence (moving a standalone TensorBank in): what the owner's AI workers wrote as AI work
  // (a derived record, origin 'ai', by an 'assistant' or 'chatgpt' principal: the Bank's AI-work connections, never a projected
  // agent) is shared like the owner's own records, under the agent's policy. Its author stays the worker. It still passes
  // the lineage check around this filter (agents.ts botReadSql), so a digest derived from or citing another agent's save
  // stays out of reach, and the history summaries' source stays excluded. What such a connection saved as a memory
  // (memory.ts saveMemory: kind 'source', origin 'ai') is its own, like an agent's save, and stays closed (QC1-1); so
  // too after a package import, which keeps its kind and origin but not its author (broad QC2-1): a source record of
  // origin 'ai' whose author isn't known here is no one agent's to read either. Derived AI work stays as above.
  return {
    sql: `(${a}.origin_principal_id = ? OR (COALESCE(${a}.source, '') != 'tensorsquare' AND ((${a}.origin_principal_id IS NULL AND ${a}.origin_kind != 'agent' AND NOT (${a}.origin_kind = 'ai' AND ${a}.kind = 'source')) OR (${a}.kind = 'derived' AND ${a}.origin_kind = 'ai' AND ${a}.origin_principal_id IN (SELECT wp.id FROM principals wp WHERE wp.kind IN (${SQUARE_WORKER_KINDS.map(() => '?').join(', ')}))))))`,
    args: [who.id, ...SQUARE_WORKER_KINDS],
  };
}

/** The Bank's AI-work connections (principals.ts kinds), whose AI work agents may read under their policy. */
export const SQUARE_WORKER_KINDS = ['assistant', 'chatgpt'] as const;

/**
 * Handoffs (TensorBank 0.7, handoffs.ts createHandoff): in Square mode only the owner hands work over in the Bank. A
 * handoff's goal and questions are the sender's words, delivered to another agent by name; between agents that is the
 * Square's to carry, under its roster, mediation and history (B18; the gateway doesn't offer agents the tool either).
 */
export function squareRefusesHandoff(sender: 'owner' | { id: string }): boolean {
  return squareModeOn() && sender !== 'owner' && !carrying;
}

let carrying = false;

/**
 * Records the owner took out of a handoff the Square carried (QC68-5, square/handoffs.ts): not handed over, and not
 * offered back as supporting records for its goal either. Nothing in plain TensorBank.
 */
export function squareHandoffExcluded(db: DB, handoffId: string): string[] {
  if (!squareModeOn()) return [];
  try {
    return (db.prepare('SELECT record_id FROM square_handoff_exclusions WHERE handoff_id = ?').all(handoffId) as { record_id: string }[]).map((r) => r.record_id);
  } catch {
    // Before the fork's table exists: nothing was excluded.
    return [];
  }
}

/**
 * Handoffs the Square carried (square_handoffs) that the hourly cleanup is about to delete, closed before `closedBefore`
 * (handoffs.ts pruneHandoffs): recorded first, durably (broad QC3-1). The Square keeps its note that a receiver opened
 * one (handoff_opens) and its recovery drill checks every such note against the Bank: one whose handoff is gone with
 * this record expired normally; one gone without it was lost. Written before the delete, so a crash between the two
 * leaves only a record for a handoff still there (deleted next hour). Nothing in plain TensorBank.
 */
export function squareHandoffsExpiring(db: DB, closedBefore: string): void {
  if (!squareModeOn()) return;
  // Before the Square has carried a handoff, there is nothing to record.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'square_handoffs'").get()) return;
  db.exec('CREATE TABLE IF NOT EXISTS square_handoff_expiries (handoff_id TEXT PRIMARY KEY, closed_at TEXT NOT NULL, expired_at TEXT NOT NULL)');
  db.prepare(
    `INSERT OR IGNORE INTO square_handoff_expiries (handoff_id, closed_at, expired_at)
       SELECT h.id, h.closed_at, ? FROM handoffs h JOIN square_handoffs s ON s.handoff_id = h.id WHERE h.status = 'closed' AND h.closed_at < ?`,
  ).run(nowIso(), closedBefore);
}

/**
 * The Square carrying a handoff it mediated (B19, square/handoffs.ts): the one way an agent's handoff is made here, from
 * the message as the receiver got it. Synchronous, so nothing else runs while it is set.
 */
export function squareCarries<T>(fn: () => T): T {
  carrying = true;
  try {
    return fn();
  } finally {
    carrying = false;
  }
}

/**
 * A listening socket systemd holds for this Bank (socket activation: tensorsquare-bank-mcp@ and -admin@.socket in the
 * Square's deploy/), named by its port, or null. systemd keeps the port bound while the Bank restarts, so no other
 * process on the host can take it and receive the Square's tokens meant for this Bank (QC35-1). Plain TensorBank, run
 * without it, binds its ports itself as always.
 */
export function squareInheritedFd(port: number, env: NodeJS.ProcessEnv = process.env): number | null {
  if (env.LISTEN_PID !== String(process.pid)) return null;
  const n = Number(env.LISTEN_FDS);
  if (!Number.isInteger(n) || n <= 0) return null;
  const i = (env.LISTEN_FDNAMES ?? '').split(':').indexOf(String(port));
  return i >= 0 && i < n ? 3 + i : null;
}


import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createHash } from 'node:crypto';
import type { Config } from '../config.js';
import { getSetting, type DB } from '../db.js';
import { listPrincipals } from '../principals.js';
import { AGENT_SCOPES, ASSISTANT_SCOPES, bankKeys, type BankKeys } from './tokens.js';

// The Square's side of its Bank (TensorBank in Square mode on loopback, bank/apps/server/src/square/): the owner's admin
// calls, the agents' MCP tools (each call as that agent, with a token minted for it), and keeping the Bank's agents the
// same as the Square's.

/** The ids the Bank takes for what the Square files (its SummaryBody, bank/apps/server/src/square/routes.ts). */
const BANK_SUMMARY_ID = /^[a-z]{3,10}_[0-9a-z]{10,40}$/;
/** The Hall's rows' short names (rc3-21): their own ids (hall_report_<week>, hall_lesson_<id>) don't fit the Bank's. */
const SUMMARY_KINDS: Record<string, string> = { hall_report: 'hrep', hall_lesson: 'hles' };

/**
 * The id a bank_outbox row is filed under. A history summary's own id fits the Bank's rule and is sent as it is. Any
 * other (the Hall's weekly reports and lessons) goes as its kind's short name and a hash of its own id: the same row
 * always gets the same id, so a repeat after a lost answer is still filed once, and no fork change is needed.
 */
export function bankSummaryId(row: { id: string; kind: string }): string {
  if (BANK_SUMMARY_ID.test(row.id)) return row.id;
  return `${Object.hasOwn(SUMMARY_KINDS, row.kind) ? SUMMARY_KINDS[row.kind] : 'sqrow'}_${createHash('sha256').update(row.id).digest('hex').slice(0, 32)}`;
}

/** A Bank MCP tool as listed to one agent. */
export interface BankTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

/** How long one agent's Bank tool list is reused before it is asked for again. */
const TOOLS_TTL_MS = 60_000;
/** After the Bank didn't answer, how long the last list (or none) is used before asking again: no request waits on a Bank that is down. */
const TOOLS_RETRY_MS = 15_000;
const ADMIN_TIMEOUT_MS = 10_000;
/** Loopback: a Bank that hasn't answered the handshake by then is down or stuck. */
const CONNECT_TIMEOUT_MS = 3_000;
const CALL_TIMEOUT_MS = 60_000;
/** A reconcile goes out at least this often even when nothing changed (the Bank may have been restored meanwhile). */
const RESYNC_MS = 10 * 60_000;

export class BankUnavailable extends Error {}

/** The Bank answered, refusing the call's arguments (MCP invalid params): a definite answer, never "try again" (QC-b2-rc-16). */
export class BankRefused extends Error {
  /** What the Bank's schema said, cut short (field paths and limits, never record text): fed back to the plan's model (rc2-17). */
  constructor(
    message: string,
    readonly detail: string | null = null,
  ) {
    super(message);
  }
}

/** The schema's complaint from an MCP invalid-params error: the issue messages and paths only, at most 600 characters. */
export function refusalDetail(e: unknown): string | null {
  const m = String((e as { message?: unknown } | null)?.message ?? '');
  const at = m.indexOf('[');
  const end = m.lastIndexOf(']');
  if (at >= 0 && end > at) {
    try {
      const issues = JSON.parse(m.slice(at, end + 1)) as { path?: unknown[]; message?: unknown }[];
      if (Array.isArray(issues)) return issues.map((i) => `${(i.path ?? []).join('.')}: ${String(i.message ?? '')}`).join('; ').slice(0, 600) || null;
    } catch {
      // not the SDK's list: the text below
    }
  }
  // Otherwise the words after "invalid arguments ...:", on one line.
  const words = m.replace(/^[\s\S]*?invalid arguments[^:]*:/i, '').replace(/\s+/g, ' ').trim();
  return words ? words.slice(0, 600) : null;
}

export class BankLink {
  readonly keys: BankKeys;
  readonly #tools = new Map<string, { at: number; tools: BankTool[]; failed?: boolean }>();
  readonly #inflight = new Map<string, Promise<BankTool[]>>();
  #synced: { digest: string; at: number } | null = null;

  constructor(
    readonly config: NonNullable<Config['bank']>,
    key: Buffer,
    readonly clock: () => number = Date.now,
    /** The roster each token's scopes are read from (assistants and bots, S6); without it, every agent is a bot. */
    readonly roster?: DB,
  ) {
    this.keys = bankKeys(key);
  }

  /**
   * What a token for this agent may carry (S6): an assistant's work scopes, else a bot's. Read from the Square's database
   * at each mint, never cached; the Bank grants no more than the principal's kind there allows (mode.ts squareAgentAuth).
   */
  scopesFor(principalId: string): readonly string[] {
    const p = this.roster?.prepare('SELECT kind, role FROM principals WHERE id = ?').get(principalId) as { kind: string; role: string } | undefined;
    return p?.kind === 'agent' && p.role === 'assistant' ? ASSISTANT_SCOPES : AGENT_SCOPES;
  }

  /** An admin API call as the owner (the Square has checked the owner's session). */
  async admin(method: string, apiPath: string, body?: unknown): Promise<{ status: number; body: unknown }> {
    let res: Response;
    try {
      res = await fetch(`${this.config.adminUrl}/api${apiPath}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(ADMIN_TIMEOUT_MS),
        headers: { authorization: `Bearer ${this.keys.ownerToken}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new BankUnavailable('TensorBank is not answering.');
    }
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    return { status: res.status, body: parsed };
  }

  /** An admin API call as the owner with a body passed through as it came (the proxy's authority changes). */
  async adminRaw(method: string, apiPath: string, body: Buffer, contentType: string): Promise<{ status: number; body: string }> {
    let res: Response;
    try {
      res = await fetch(`${this.config.adminUrl}/api${apiPath}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(ADMIN_TIMEOUT_MS),
        headers: { authorization: `Bearer ${this.keys.ownerToken}`, 'content-type': contentType },
        body,
      });
    } catch {
      throw new BankUnavailable('TensorBank is not answering.');
    }
    return { status: res.status, body: await res.text() };
  }

  /**
   * Makes the Bank's agents the Square's: when the list changed since the last reconcile, or every few minutes. Disabling
   * takes effect at the Square's gateway at once whatever this does; this keeps the Bank's own screens and policies right.
   */
  async syncPrincipals(db: DB, opts: { force?: boolean } = {}): Promise<'synced' | 'unchanged'> {
    // One consistent read: the roster and its revision (a counter every roster change bumps, db.ts migration 4) together. Removed agents are listed as removed:
    // only an explicit removal removes in the Bank, and an older snapshot than one already applied is refused there.
    const { principals, revision } = db
      .transaction(() => {
        const agents = listPrincipals(db, { includeRemoved: true }).filter((p) => p.kind === 'agent');
        return {
          // Each with its role (S5): the Bank makes an assistant one of the owner's apps, a bot an agent.
          principals: agents.map((p) => ({ id: p.id, name: p.name, status: p.status === 'active' ? ('active' as const) : p.status === 'removed' ? ('removed' as const) : ('disabled' as const), role: p.role })),
          revision: Number(getSetting(db, 'roster_revision') ?? '0'),
        };
      })
      .deferred();
    const digest = createHash('sha256').update(JSON.stringify(principals)).digest('hex');
    const now = this.clock();
    if (!opts.force && this.#synced?.digest === digest && now - this.#synced.at < RESYNC_MS) return 'unchanged';
    const assistants = new Set(principals.filter((p) => p.role === 'assistant' && p.status !== 'removed').map((p) => p.id));
    // An older Bank ignores roles and would make an assistant an agent for good (QC1-4): before every roster with an
    // assistant in it, an empty roster (which changes nothing there) asks the Bank running now whether it knows them
    // (QC2-1: never remembered, as the Bank may have been put back meanwhile). Only a yes lets the roster go; a stale
    // revision (409) goes on to the roster's own answer below, which is the same 409.
    if (assistants.size > 0) {
      const probe = await this.admin('PUT', '/square/principals', { revision, principals: [] });
      if (probe.status !== 409 && (probe.status !== 200 || (probe.body as { roles?: unknown } | null)?.roles !== true)) {
        this.#synced = null;
        throw new BankUnavailable(
          probe.status === 200 ? 'TensorBank does not know assistants yet (an older version is running): its agent list is not synced.' : `TensorBank refused the agent list (${probe.status}).`,
        );
      }
    }
    const r = await this.admin('PUT', '/square/principals', { revision, principals });
    if (r.status === 409) {
      // The Bank holds a newer revision (QC40-4): this Square was put back behind its Bank (restored from a backup or an
      // export, which hold no Bank), or another pass got there first. Either way this pass is no sync: the revision moves
      // past the Bank's if it is behind it, and the next pass sends a fresh roster (an equal or newer revision is taken).
      const held = Number((r.body as { revision?: unknown } | null)?.revision);
      const now = Number(getSetting(db, 'roster_revision') ?? '0');
      if (Number.isFinite(held) && held >= now) db.prepare("UPDATE settings SET v = ?, updated_at = ? WHERE k = 'roster_revision' AND v = ?").run(String(held + 1), new Date(this.clock()).toISOString(), String(now));
      this.#synced = null;
      throw new BankUnavailable('TensorBank holds a newer agent list than this Square (restored from a backup?): sending it again.');
    }
    if (r.status !== 200) throw new BankUnavailable(`TensorBank refused the agent list (${r.status}).`);
    const answer = r.body as { roles?: unknown; skipped?: unknown } | null;
    // An older Bank (S7) ignores the roles, and would make an assistant a bot: no sync until a Bank that knows them runs.
    if (answer?.roles !== true && assistants.size > 0) {
      this.#synced = null;
      throw new BankUnavailable('TensorBank does not know assistants yet (an older version is running): its agent list is not synced.');
    }
    // An assistant the Bank holds as another kind (made by an older Bank, say) is skipped there, never changed (R2): not
    // a sync. Its role can't change either, so the owner removes it and adds it again (QC1-4).
    const wrong = Array.isArray(answer?.skipped) ? answer.skipped.filter((id) => assistants.has(String(id))).length : 0;
    if (wrong > 0) {
      this.#synced = null;
      throw new BankUnavailable(`TensorBank holds ${wrong} of your assistant${wrong === 1 ? '' : 's'} as another kind: remove ${wrong === 1 ? 'it' : 'each'} under Agents and add ${wrong === 1 ? 'it' : 'each'} again.`);
    }
    this.#synced = { digest, at: now };
    // A list that failed (an agent the Bank didn't know yet, QC1-4 of S2) is asked for again now that it does.
    for (const [id, t] of this.#tools) if (t.failed || !principals.some((p) => p.id === id && p.status === 'active')) this.#tools.delete(id);
    return 'synced';
  }

  /**
   * Files the history summaries waiting in bank_outbox (history.ts outboxSink) as Bank records, oldest first. Each is
   * filed once: the Bank answers a repeat with the record it already made, so a lost answer is safely sent again. One
   * the Bank refuses is tried again later (backing off, up to a day apart) and doesn't hold up the others; a Bank that
   * isn't answering ends the pass.
   */
  async deliverSummaries(db: DB, limit = 10): Promise<number> {
    const now = this.clock();
    const rows = db
      .prepare('SELECT id, kind, title, body, attempts FROM bank_outbox WHERE delivered_at IS NULL AND next_attempt_ms <= ? ORDER BY created_at, id LIMIT ?')
      .all(now, limit) as { id: string; kind: string; title: string; body: string; attempts: number }[];
    let filed = 0;
    let refused = 0;
    for (const row of rows) {
      const r = await this.admin('POST', '/square/history-summaries', { id: bankSummaryId(row), kind: row.kind, title: row.title, body_md: row.body });
      const ref = (r.body as { record_id?: unknown } | null)?.record_id;
      if ((r.status === 200 || r.status === 201) && typeof ref === 'string') {
        db.prepare('UPDATE bank_outbox SET delivered_at = ?, bank_ref = ? WHERE id = ? AND delivered_at IS NULL').run(new Date(this.clock()).toISOString(), ref, row.id);
        filed++;
        continue;
      }
      refused++;
      const wait = Math.min(24 * 3_600_000, 60_000 * 2 ** Math.min(row.attempts, 11));
      db.prepare('UPDATE bank_outbox SET attempts = attempts + 1, next_attempt_ms = ? WHERE id = ?').run(now + wait, row.id);
    }
    if (refused) throw new BankUnavailable(`TensorBank refused ${refused} history summar${refused === 1 ? 'y' : 'ies'}; tried again later.`);
    return filed;
  }


  async #client(principalId: string, scopes?: readonly string[]): Promise<Client> {
    const c = new Client({ name: 'tensorsquare-gateway', version: '1.0.0' });
    // The Bank checks the expiry against its own clock: the real one. Narrower scopes may be asked for, never wider.
    const own = this.scopesFor(principalId);
    const token = this.keys.agentToken(principalId, Math.floor(Date.now() / 1000), scopes ? own.filter((s) => scopes.includes(s)) : own);
    try {
      await c.connect(new StreamableHTTPClientTransport(new URL(this.config.mcpUrl), { requestInit: { headers: { authorization: `Bearer ${token}` }, redirect: 'error' } }), {
        timeout: CONNECT_TIMEOUT_MS,
      });
    } catch {
      await c.close().catch(() => undefined);
      throw new BankUnavailable('TensorBank is not answering.');
    }
    return c;
  }

  /**
   * The Bank tools this agent has (the Bank decides: an agent gets memory tools, never AI work), briefly cached. When the
   * Bank doesn't answer, the last list is used for a while (its calls then say the Bank is unavailable).
   */
  async toolsFor(principalId: string): Promise<BankTool[]> {
    const hit = this.#tools.get(principalId);
    if (hit && this.clock() - hit.at < (hit.failed ? TOOLS_RETRY_MS : TOOLS_TTL_MS)) return hit.tools;
    let c: Client;
    try {
      c = await this.#client(principalId);
    } catch (e) {
      this.#tools.set(principalId, { at: this.clock(), tools: hit?.tools ?? [], failed: true });
      throw e;
    }
    try {
      const tools: BankTool[] = [];
      let cursor: string | undefined;
      do {
        const page = await c.listTools(cursor ? { cursor } : {}, { timeout: ADMIN_TIMEOUT_MS });
        for (const t of page.tools) {
          tools.push({
            name: t.name,
            ...(t.title ? { title: t.title } : {}),
            ...(t.description ? { description: t.description } : {}),
            inputSchema: t.inputSchema as Record<string, unknown>,
            ...(t.annotations ? { annotations: t.annotations as Record<string, unknown> } : {}),
            ...(t._meta ? { _meta: t._meta } : {}),
          });
        }
        cursor = page.nextCursor;
      } while (cursor && tools.length < 200);
      this.#tools.set(principalId, { at: this.clock(), tools });
      return tools;
    } catch {
      this.#tools.set(principalId, { at: this.clock(), tools: hit?.tools ?? [], failed: true });
      throw new BankUnavailable('TensorBank did not list its tools.');
    } finally {
      await c.close().catch(() => undefined);
    }
  }

  /**
   * The agent's Bank tools for a new MCP request, without making it wait on the Bank: a cached list (even a stale one,
   * refreshed meanwhile in the background), or, the first time, the Bank's answer if it comes within `waitMs`, else none
   * this time. The Square's own tools never wait longer than that on a slow Bank.
   */
  async toolsSoon(principalId: string, waitMs = 1_500): Promise<BankTool[]> {
    const hit = this.#tools.get(principalId);
    if (hit && this.clock() - hit.at < (hit.failed ? TOOLS_RETRY_MS : TOOLS_TTL_MS)) return hit.tools;
    let pending = this.#inflight.get(principalId);
    if (!pending) {
      pending = this.toolsFor(principalId).finally(() => this.#inflight.delete(principalId));
      pending.catch(() => undefined);
      this.#inflight.set(principalId, pending);
    }
    if (hit) return hit.tools;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([pending, new Promise<BankTool[]>((resolve) => (timer = setTimeout(() => resolve([]), waitMs)))]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** One Bank tool call as this agent: the Bank applies the agent's memory policy and records it as the agent's. */
  async callTool(principalId: string, name: string, args: Record<string, unknown>, authorize: () => void = () => undefined, opts: { scopes?: readonly string[] } = {}): Promise<Record<string, unknown>> {
    // opts.scopes: a narrower token for this one call (the plan's look at work without taking it: no work:write, so the
    // Bank holds nothing for it, QC-b2-17).
    const c = await this.#client(principalId, opts.scopes);
    try {
      // Still allowed now that the connection is open (it may have been revoked, or the Square paused, meanwhile)...
      authorize();
      let out: Record<string, unknown>;
      try {
        out = (await c.callTool({ name, arguments: args }, { timeout: CALL_TIMEOUT_MS })) as Record<string, unknown>;
      } catch (e) {
        // JSON-RPC -32602: the Bank refused the arguments (its schema), which a retry can't change.
        if ((e as { code?: unknown } | null)?.code === -32602) throw new BankRefused('TensorBank refused the call’s arguments.', refusalDetail(e));
        throw new BankUnavailable('TensorBank did not answer the call.');
      }
      // ...and still allowed to be told the answer.
      authorize();
      return out;
    } finally {
      await c.close().catch(() => undefined);
    }
  }
}

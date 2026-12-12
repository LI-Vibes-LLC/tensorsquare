import * as z from 'zod';
import { newId, randomSecret, sha256hex, SquareError } from '@tensorsquare/contracts';
import { findSecrets } from '@tensorsquare/policy';
import { getPrincipal, type Principal } from '../principals.js';
import type { Square } from '../square.js';
import { visibleNoticeIds } from '../work/work.js';

// The desktop helper (S8; D18, D24). A PowerShell script the owner runs in a terminal on their own machine
// (helper/script.ts, served at /helper.ps1). It holds a helper key (tshp_, made here once, stored on that machine for
// that user only) and every few seconds asks this Square, outbound only, whether anything is waiting for the agents the
// key names. The answer is a count, never content: the agent it starts reads its inbox over MCP under its own access.
// Only what the agent's inbox would hand it now counts (Square.readableWaiting: who may reach it, mediation as it is now,
// requests not ended), and its schedules' instructions it hasn't read (broad QC2-4); held messages aren't waiting for
// it. A claim names the connection the CLI will run with, which must be this Square's and signed in as that agent (broad
// QC2-5). A run is claimed here before the helper starts it (QC1-2,
// QC1-7): the claim is refused while the Square is paused, the agent isn't active, nothing is waiting, or another run of
// that agent is open (one at a time, across every helper and machine, until it ends or its lease runs out). Its end is
// reported here too, once however often it is sent (QC1-10). No content either way. Which folder an agent runs in, and
// whether it may write there, is set only in the helper's own file on that machine, never from the Square or an agent.

export const HELPER_LIMITS = { helpers: 10, agents: 10, nameMax: 60, waitingMax: 100, runMinutesMax: 120 } as const;
/** How long past its own time limit a claimed run stays open if its end is never reported (the helper was closed). */
const LEASE_GRACE_MS = 2 * 60_000;

interface HelperRow {
  id: string;
  name: string;
  key_hash: string;
  agents: string;
  created_at: string;
  revoked_at: string | null;
  last_seen_at: string | null;
}

const iso = (sq: Square) => new Date(sq.now()).toISOString();
const CreateBody = z.object({ name: z.string().trim().min(1).max(HELPER_LIMITS.nameMax), agent_ids: z.array(z.string().max(40)).min(1).max(HELPER_LIMITS.agents) }).strict();

function view(sq: Square, h: HelperRow) {
  return {
    id: h.id,
    name: h.name,
    agents: (JSON.parse(h.agents) as string[]).map((id) => ({ id, name: getPrincipal(sq.db, id)?.name ?? 'Removed' })),
    created_at: h.created_at,
    revoked_at: h.revoked_at,
    last_seen_at: h.last_seen_at,
  };
}

export function listHelpers(sq: Square) {
  return (sq.db.prepare('SELECT * FROM helpers ORDER BY created_at DESC').all() as HelperRow[]).map((h) => view(sq, h));
}

/** A helper key for these agents (a fresh proof first: it lets programs be started on the owner's machine). Shown once. */
export function createHelper(sq: Square, owner: Principal, raw: unknown, opts: { confirm: () => void }): { helper: ReturnType<typeof view>; key: string } {
  const b = CreateBody.safeParse(raw);
  if (!b.success) throw new SquareError('INVALID_REQUEST', 'A helper has a name and one to ten agents.');
  // Never a key pasted as its name (final QC5-4): it would be kept and logged in plain text.
  if (findSecrets(b.data.name).length) throw new SquareError('INVALID_REQUEST', 'That name looks like a password, key or token: give the helper a plain name.');
  const ids = [...new Set(b.data.agent_ids)];
  for (const id of ids) {
    const p = getPrincipal(sq.db, id);
    if (!p || p.kind !== 'agent' || p.status !== 'active') throw new SquareError('INVALID_REQUEST', 'Choose active agents of yours.');
  }
  if ((sq.db.prepare('SELECT COUNT(*) AS n FROM helpers WHERE revoked_at IS NULL').get() as { n: number }).n >= HELPER_LIMITS.helpers) throw new SquareError('CONFLICT', `At most ${HELPER_LIMITS.helpers} helpers.`);
  opts.confirm();
  const id = newId('helper');
  const key = randomSecret('tshp');
  sq.assertMayExpand();
  sq.log({ type: 'helper.created', actor: owner.id, chain: [owner.id], subject: id, payload: { name: b.data.name, agents: ids } });
  sq.db.prepare('INSERT INTO helpers (id, name, key_hash, agents, created_at) VALUES (?, ?, ?, ?, ?)').run(id, b.data.name, sha256hex(key), JSON.stringify(ids), iso(sq));
  return { helper: view(sq, sq.db.prepare('SELECT * FROM helpers WHERE id = ?').get(id) as HelperRow), key };
}

export function revokeHelper(sq: Square, owner: Principal, id: string): { revoked: true } {
  if (sq.db.prepare('UPDATE helpers SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(iso(sq), id).changes !== 1) throw new SquareError('NOT_FOUND', 'No such helper.');
  sq.logAfterRestrictive({ type: 'helper.revoked', actor: owner.id, chain: [owner.id], subject: id, payload: {} });
  return { revoked: true };
}

/** The helper a bearer key belongs to, if live. */
export function helperFor(sq: Square, bearer: string | undefined): HelperRow | null {
  if (!bearer || !/^tshp_[A-Za-z0-9_-]{20,}$/.test(bearer)) return null;
  const h = sq.db.prepare('SELECT * FROM helpers WHERE key_hash = ? AND revoked_at IS NULL').get(sha256hex(bearer)) as HelperRow | undefined;
  if (!h) return null;
  if (!h.last_seen_at || Date.parse(h.last_seen_at) < sq.now() - 60_000) sq.db.prepare('UPDATE helpers SET last_seen_at = ? WHERE id = ?').run(iso(sq), h.id);
  return h;
}

/** Whether this helper's key still holds, read again (QC1-4: after its request body arrived, right before acting). */
export function helperStillLive(sq: Square, h: HelperRow): boolean {
  return !!sq.db.prepare('SELECT 1 FROM helpers WHERE id = ? AND revoked_at IS NULL').get(h.id);
}

/** Its agents that are active now. */
function agentsOf(sq: Square, h: HelperRow): Principal[] {
  return (JSON.parse(h.agents) as string[]).map((id) => getPrincipal(sq.db, id)).filter((p): p is Principal => !!p && p.kind === 'agent' && p.status === 'active');
}

/**
 * What would start the agent now, counted up to `limit`: what its inbox would hand it, and the instructions its schedules
 * gave it that it hasn't read (broad QC2-4: the owner's own words, given as a notice, which a wake-up names too).
 */
function waitingFor(sq: Square, p: Principal, limit: number): number {
  const messages = sq.readableWaiting(p, limit).length;
  if (messages >= limit) return messages;
  const runs = (sq.db.prepare("SELECT id FROM notices WHERE principal_id = ? AND kind = 'schedule.fired' AND read_at IS NULL ORDER BY created_at, id LIMIT ?").all(p.id, limit) as { id: string }[]).map((r) => r.id);
  return messages + (runs.length ? visibleNoticeIds(sq, p, limit - messages, { only: runs }).length : 0);
}

/** What would start each agent now, counted (at most HELPER_LIMITS.waitingMax). A paused Square wakes nobody. */
export function waiting(sq: Square, h: HelperRow): { agents: { agent_id: string; name: string; waiting: number }[]; paused: boolean } {
  const paused = sq.paused();
  return { agents: agentsOf(sq, h).map((p) => ({ agent_id: p.id, name: p.name, waiting: paused ? 0 : waitingFor(sq, p, HELPER_LIMITS.waitingMax) })), paused };
}

/**
 * Why the connection the helper will start the agent's CLI with isn't this Square's, signed in as that agent, or null
 * (broad QC2-5). The helper reads it from the tool's own MCP settings on that machine: its address, and the agent key it
 * sends if it has one (only the key's SHA-256 comes here, never the key; it is never logged). A key must be a live one of
 * this agent. Without one the tool signs in through the Square's app sign-in (OAuth), whose identity the helper can't
 * read: then this agent must at least have such a sign-in.
 */
function connectionRefusal(sq: Square, agent: Principal, mcpUrl: string, keySha256: string | undefined): string | null {
  let u: URL;
  try {
    u = new URL(mcpUrl);
  } catch {
    return 'its MCP connection has no address the helper could read';
  }
  const local = (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.protocol === 'http:';
  const ours = u.origin === sq.config.publicUrl || sq.config.extraOrigins.includes(u.origin) || local;
  if (!ours || u.pathname.replace(/\/+$/, '') !== '/mcp' || u.search || u.username || u.password) return 'its MCP connection is for another address, not this Square';
  if (keySha256 !== undefined) {
    const mine = sq.db.prepare('SELECT 1 FROM agent_keys WHERE key_hash = ? AND principal_id = ? AND revoked_at IS NULL').get(keySha256, agent.id);
    return mine ? null : 'its MCP connection signs in with a key that isn’t this agent’s (another agent’s, or one revoked)';
  }
  const signedIn = sq.db.prepare('SELECT 1 FROM oauth_grants WHERE principal_id = ? AND revoked_at IS NULL').get(agent.id);
  return signedIn ? null : 'its MCP connection signs in through an app sign-in, and no app is signed in as this agent';
}

interface RunRow {
  id: string;
  helper_id: string;
  agent_id: string;
  tool: string;
  started_at: string;
  lease_until_ms: number;
  ended_at: string | null;
  exit_code: number | null;
}

const RunId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const RunBody = z.discriminatedUnion('event', [
  z
    .object({
      event: z.literal('started'),
      run_id: RunId,
      agent_id: z.string().max(40),
      tool: z.enum(['claude', 'codex']),
      minutes: z.number().int().min(1).max(HELPER_LIMITS.runMinutesMax),
      // The connection the CLI will run with (broad QC2-5): its address, and the SHA-256 of the agent key it sends, if any.
      mcp_url: z.string().min(1).max(500),
      key_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    })
    .strict(),
  // elapsed_ms (M2-12): how long the process ran, measured by the helper (an older helper sends none).
  z.object({ event: z.literal('ended'), run_id: RunId, exit_code: z.number().int().min(-1_000_000).max(1_000_000).nullable(), elapsed_ms: z.number().int().min(0).max(86_400_000).optional() }).strict(),
]);

/**
 * A run claimed before the helper starts it, or its end. Claiming is refused unless, right now, the key holds, the
 * Square isn't paused, the agent is this helper's and active, its inbox would hand it something, and no other run of it
 * is open: the helper starts nothing without this answer. Both are idempotent by the helper's run id, and acknowledged
 * only once their history entry is written (a failure there is an error the helper retries). No content.
 */
export function reportRun(sq: Square, h: HelperRow, raw: unknown): { recorded: true; run_id: string } {
  const b = RunBody.safeParse(raw);
  if (!b.success) {
    // A helper from before connections were checked (broad QC2-5) claims without one: it is told to update.
    const older = typeof raw === 'object' && raw !== null && (raw as { event?: unknown }).event === 'started' && !('mcp_url' in raw);
    throw new SquareError('INVALID_REQUEST', older ? 'This helper is older than your Square: download helper.ps1 from your Square again.' : 'A run is claimed (started) or ended, by its run id.');
  }
  const d = b.data;
  return sq.db
    .transaction(() => {
      if (!helperStillLive(sq, h)) throw new SquareError('UNAUTHENTICATED', 'That helper key isn’t valid here (revoked, or for another Square).');
      const had = sq.db.prepare('SELECT * FROM helper_runs WHERE id = ?').get(d.run_id) as RunRow | undefined;
      if (had && had.helper_id !== h.id) throw new SquareError('NOT_FOUND', 'No such run.');
      if (d.event === 'started') {
        if (had) {
          if (had.agent_id !== d.agent_id) throw new SquareError('CONFLICT', 'That run id is taken.');
          return { recorded: true as const, run_id: had.id };
        }
        if (sq.paused()) throw new SquareError('PAUSED', 'The Square is paused: nothing starts.');
        const agent = agentsOf(sq, h).find((p) => p.id === d.agent_id);
        if (!agent) throw new SquareError('FORBIDDEN', 'That agent isn’t this helper’s, or isn’t active.');
        const now = sq.now();
        if (sq.db.prepare('SELECT 1 FROM helper_runs WHERE agent_id = ? AND ended_at IS NULL AND lease_until_ms > ?').get(agent.id, now)) throw new SquareError('CONFLICT', 'It is already running.');
        // Started as the agent it is claimed for, at this Square (broad QC2-5): else another identity would run on its
        // claim, under its limits and in its history.
        const refused = connectionRefusal(sq, agent, d.mcp_url, d.key_sha256);
        if (refused) throw new SquareError('FORBIDDEN', `Not started: ${refused}. Give each agent its own MCP connection, signed in as that agent.`);
        if (!waitingFor(sq, agent, 1)) throw new SquareError('CONFLICT', 'Nothing is waiting for it now.');
        // Starting a program on the owner's machine waits while history is behind its custodian, as wake-ups do (final
        // QC1-3). Ends are still taken then.
        sq.assertMayExpand();
        sq.db
          .prepare('INSERT INTO helper_runs (id, helper_id, agent_id, tool, started_at, lease_until_ms) VALUES (?, ?, ?, ?, ?, ?)')
          .run(d.run_id, h.id, agent.id, d.tool, iso(sq), now + d.minutes * 60_000 + LEASE_GRACE_MS);
        // In the same transaction: if history can't take it, the claim isn't made and nothing starts.
        sq.log({ type: 'helper.run_started', actor: agent.id, chain: [agent.id], subject: h.id, payload: { helper: h.id, run: d.run_id, tool: d.tool } });
        return { recorded: true as const, run_id: d.run_id };
      }
      if (!had) throw new SquareError('NOT_FOUND', 'No such run.');
      if (had.ended_at) return { recorded: true as const, run_id: had.id };
      // M2-12: the run's own time, kept for its minutes: what the helper measured, never more than since it started here nor
      // than the time it was allowed (its lease); from an older helper, the time until its end arrived, within the same bound.
      const since = Math.max(0, sq.now() - Date.parse(had.started_at));
      const allowed = Math.max(0, had.lease_until_ms - Date.parse(had.started_at));
      const elapsed = Math.min(d.elapsed_ms ?? since, since, allowed);
      sq.db.prepare('UPDATE helper_runs SET ended_at = ?, exit_code = ?, elapsed_ms = ? WHERE id = ?').run(iso(sq), d.exit_code, elapsed, had.id);
      sq.log({ type: 'helper.run_ended', actor: had.agent_id, chain: [had.agent_id], subject: h.id, payload: { helper: h.id, run: had.id, tool: had.tool, ...(d.exit_code !== null ? { exit_code: d.exit_code } : {}) } });
      return { recorded: true as const, run_id: had.id };
    })
    .immediate();
}

/** The runs the helpers claimed, newest first: when, which agent, and how each ended (or that it is still open). */
export function helperRuns(sq: Square): { started_at: string; ended_at: string | null; agent: string; helper: string; tool: string; exit_code: number | null; open: boolean }[] {
  const now = sq.now();
  return (sq.db.prepare('SELECT * FROM helper_runs ORDER BY started_at DESC, id LIMIT 50').all() as RunRow[]).map((r) => ({
    started_at: r.started_at,
    ended_at: r.ended_at,
    agent: getPrincipal(sq.db, r.agent_id)?.name ?? 'Removed',
    helper: r.helper_id,
    tool: r.tool,
    exit_code: r.exit_code,
    open: !r.ended_at && r.lease_until_ms > now,
  }));
}

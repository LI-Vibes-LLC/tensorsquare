import net from 'node:net';
import { AgentInput, newId, nowIso, randomSecret, sha256hex, SquareError, type AgentRole, type PrincipalKind, type PrincipalStatus, type PrincipalView, type Reachability } from '@tensorsquare/contracts';
import { decide, DEFAULT_AGENT_RULES, findSecrets, parseRules, type GrantRule, type Party } from '@tensorsquare/policy';
import { DEFAULT_WORKSPACE, getSetting, type DB } from './db.js';
import type { Sealer } from './sealed.js';
import { isPrivateAddress } from './a2a/client.js';
import { queueRoadCancel } from './roads/roads.js';

// The roster: the one place agents are added. TensorBank's fork receives a projection of it in B2.

export interface Principal {
  id: string;
  workspace_id: string;
  kind: PrincipalKind;
  name: string;
  vendor: string | null;
  description: string;
  status: PrincipalStatus;
  reachability: Reachability[];
  a2a_url: string | null;
  acts_as: 'own_identity' | 'owner';
  rules: GrantRule[];
  parent_id: string | null;
  /** Assistant or bot (migration 46): read only where kind is 'agent'; fixed when the agent is added or adopted. */
  role: AgentRole;
  created_at: string;
  updated_at: string;
  last_seen_at: string | null;
}

interface PrincipalRow extends Omit<Principal, 'reachability' | 'rules'> {
  reachability: string;
  rules: string;
}

function fromRow(r: PrincipalRow): Principal {
  return { ...r, reachability: JSON.parse(r.reachability) as Reachability[], rules: parseRules(JSON.parse(r.rules)) };
}

/** One of the owner's own AI apps (assistants and bots): its Bank kind is an owner app's, with AI work. */
export function isAssistant(p: Pick<Principal, 'kind' | 'role'>): boolean {
  return p.kind === 'agent' && p.role === 'assistant';
}

export function party(p: Principal): Party {
  return { id: p.id, kind: p.kind, vendor: p.vendor };
}

export function getPrincipal(db: DB, id: string): Principal | null {
  if (typeof id !== 'string' || id.length > 40) return null;
  const r = db.prepare('SELECT * FROM principals WHERE id = ?').get(id) as PrincipalRow | undefined;
  return r ? fromRow(r) : null;
}

export function listPrincipals(db: DB, opts: { includeRemoved?: boolean } = {}): Principal[] {
  const rows = db.prepare(`SELECT * FROM principals WHERE workspace_id = ? ${opts.includeRemoved ? '' : "AND status != 'removed'"} ORDER BY kind = 'owner' DESC, name_key`).all(DEFAULT_WORKSPACE) as PrincipalRow[];
  return rows.map(fromRow);
}

/** An active principal by exact id, or by name (case-insensitive) among the active roster. */
export function findActive(db: DB, ref: string): Principal | null {
  const r = ref.trim();
  if (/^prn_[0-9a-z]{26}$/.test(r)) {
    const p = getPrincipal(db, r);
    return p && p.status === 'active' ? p : null;
  }
  if (r.length === 0 || r.length > 48) return null;
  const row = db.prepare("SELECT * FROM principals WHERE workspace_id = ? AND name_key = ? AND status = 'active'").get(DEFAULT_WORKSPACE, r.toLowerCase()) as PrincipalRow | undefined;
  return row ? fromRow(row) : null;
}

export function principalView(p: Principal): PrincipalView {
  return {
    id: p.id,
    kind: p.kind,
    name: p.name,
    vendor: p.vendor,
    description: p.description,
    status: p.status,
    reachability: p.reachability,
    a2a_url: p.a2a_url,
    acts_as: p.acts_as,
    role: p.kind === 'agent' ? p.role : 'bot',
    created_at: p.created_at,
    last_seen_at: p.last_seen_at,
  };
}

// Names that are private by definition; literal addresses are checked against the same ranges the client refuses.
const PRIVATE_NAME = /^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.localdomain)\.?$/i;

/** An agent's A2A endpoint must be HTTPS on a public name, unless this Square allows private agent URLs (dev). */
export function checkAgentUrl(url: string | null, allowPrivate: boolean): string | null {
  if (url === null) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new SquareError('INVALID_REQUEST', 'The A2A address is not a valid URL.');
  }
  if (u.username || u.password) throw new SquareError('INVALID_REQUEST', "The A2A address can't contain a user name or password.");
  if (u.hash) throw new SquareError('INVALID_REQUEST', "The A2A address can't have a #fragment.");
  // No credentials in the address: it is stored and logged as is. The Square authenticates with its own sealed
  // delivery credential; a query string (where API keys tend to go) or anything credential-shaped is refused.
  if (u.search) throw new SquareError('INVALID_REQUEST', "The A2A address can't have a query string; the Square presents its own credential to the agent.");
  let path = u.pathname;
  try {
    path = decodeURIComponent(u.pathname);
  } catch {
    throw new SquareError('INVALID_REQUEST', 'The A2A address is not a valid URL.');
  }
  if (findSecrets(path).length > 0 || findSecrets(u.pathname).length > 0) throw new SquareError('INVALID_REQUEST', 'The A2A address looks like it contains a credential.');
  if (!allowPrivate) {
    if (u.protocol !== 'https:') throw new SquareError('INVALID_REQUEST', 'The A2A address must use https.');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (PRIVATE_NAME.test(host) || (net.isIP(host) !== 0 && isPrivateAddress(host))) throw new SquareError('INVALID_REQUEST', 'The A2A address must be a public address.');
  } else if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new SquareError('INVALID_REQUEST', 'The A2A address must use http or https.');
  }
  return u.toString();
}

export interface CreatedAgent {
  principal: Principal;
  /** The agent's own credential for /mcp and /a2a. Shown once. */
  key: string;
  /** What the Square presents to the agent's own A2A endpoint (a2a_push only). Shown once. */
  deliveryToken: string | null;
}

function nameTaken(db: DB, name: string, exceptId?: string): boolean {
  const r = db.prepare("SELECT id FROM principals WHERE workspace_id = ? AND name_key = ? AND status != 'removed'").get(DEFAULT_WORKSPACE, name.toLowerCase()) as { id: string } | undefined;
  return r !== undefined && r.id !== exceptId;
}

/**
 * TensorHall (QC-b1-3): the denies an agent takes the moment it is added, from the owner's standing rules for all agents
 * (anti-jobs), and what to record once it exists (who needs each deny). Registered by the Hall (hall/joins.ts); none
 * without it.
 */
export type NewAgentRules = (db: DB) => { rules: GrantRule[]; record: (agentId: string, updatedAt: string, added: readonly GrantRule[]) => void };
let newAgentRules: NewAgentRules | null = null;
export function registerNewAgentRules(fn: NewAgentRules | null): void {
  newAgentRules = fn;
}

/**
 * The rules a new agent (never a guest) starts with: these, or the preset, plus the owner's standing denies, as
 * createAgent stores them. The Add wizard's preview and the fresh-proof check read the same (B3 final-11).
 */
export function initialAgentRules(db: DB, rules?: readonly GrantRule[]): GrantRule[] {
  const base = [...(rules ?? DEFAULT_AGENT_RULES)];
  const key = (r: GrantRule) => JSON.stringify([r.effect, r.action, r.target]);
  const have = new Set(base.map(key));
  for (const r of (newAgentRules ? newAgentRules(db) : null)?.rules ?? []) if (!have.has(key(r))) (have.add(key(r)), base.push(r));
  return base;
}

// ---- The owner's proof at the credential writes (B3 class I, consultant's strategy) ----

/**
 * How the owner showed it is them, for a write that issues an agent a way in. Required at every gated write, never
 * optional: either the session's fresh-proof check, or a named reason there is no session.
 * The rule, stated once (B3 class I, second consult): only three reasons pass without a session, each used in one file
 * (a test holds this): 'fixture' (src/fixtures.ts), 'cli' (the operator on the host, src/cli.ts) and 'plan' (the ChatGPT
 * plan's built-in assistant, src/plan/worker.ts). 'narrowing' (a caller that only ever narrows) and 'invite' (a guest
 * joining) refuse if the write would need a proof after all. There is no Hall pass: the Hall hands down the owner's.
 */
export type OwnerProof = { readonly kind: 'session'; readonly check: () => void } | { readonly kind: 'none'; readonly why: 'fixture' | 'cli' | 'plan' | 'narrowing' | 'invite' };
export const freshProof = (check: () => void): OwnerProof => ({ kind: 'session', check });
export const NO_SESSION = (why: Extract<OwnerProof, { kind: 'none' }>['why']): OwnerProof => ({ kind: 'none', why });

/** Runs a proof: the session's check, or a no-session reason that is let through or refused. */
export function proveOwner(proof: OwnerProof): void {
  if (proof.kind === 'session') return proof.check();
  if (proof.why === 'narrowing' || proof.why === 'invite') throw new SquareError('FORBIDDEN', 'That would give an agent a way in: the owner confirms it in the Square.');
}

/**
 * Whether this agent's rules let it read website form submissions, active or not (QC-b2-2): a key issued while it is
 * disabled becomes a reader's key the moment it is enabled again.
 */
export function grantsIntakeRead(p: Principal | null): boolean {
  return !!p && p.kind === 'agent' && p.status !== 'removed' && decide(party(p), p.rules, 'intake.read', null).allowed;
}

/** The one question: does a new way in for this agent need the owner's fresh proof (an assistant, or a reader)? */
export function needsOwnerProof(p: Principal): boolean {
  return p.kind === 'agent' && (p.role === 'assistant' || grantsIntakeRead(p));
}

/**
 * The one gate, called inside the write's own transaction, next to the row it protects: it reads the agent as stored
 * now (its real rules, standing denies included) and asks for the proof when it needs one. A refusal rolls the write
 * back. Every write that issues a key, enables an agent, makes it a reader or grants an app sign-in calls it; a scan in
 * test/reader-credential.property.test.ts fails on any other such write.
 */
export function guardCredential(db: DB, id: string, proof: OwnerProof): void {
  const p = getPrincipal(db, id);
  if (p && needsOwnerProof(p)) proveOwner(proof);
}

/** Adds an agent (or, joining with an invite, a guest with the rules its invite grants). */
export function createAgent(db: DB, sealer: Sealer, raw: unknown, allowPrivateUrls: boolean, opts: { kind?: 'agent' | 'guest'; rules?: readonly GrantRule[]; id?: string; proof: OwnerProof }): CreatedAgent {
  const parsed = AgentInput.safeParse(raw);
  if (!parsed.success) throw new SquareError('INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid agent');
  const input = parsed.data;
  const reach = [...new Set(input.reachability)];
  if (reach.includes('a2a_push') && !input.a2a_url) throw new SquareError('INVALID_REQUEST', 'An agent reached over A2A needs its A2A address.');
  if (reach.includes('none') && reach.length > 1) throw new SquareError('INVALID_REQUEST', '"Not reachable" excludes the other ways.');
  const a2aUrl = checkAgentUrl(input.a2a_url, allowPrivateUrls);
  // A historical Bank agent's id when the owner adopts it (Square.adoptAgent checked it); otherwise a new one. Never reused.
  if (opts.id !== undefined && !/^prn_[0-9a-z]{26}$/.test(opts.id)) throw new SquareError('CONFLICT', 'That identity is already in use here.');
  const id = opts.id ?? newId('principal');
  const key = randomSecret('tsak');
  const deliveryToken = reach.includes('a2a_push') ? randomSecret('tsdl') : null;
  const now = nowIso();
  db.transaction(() => {
    // A guest's name is its own label, in its own namespace: joining never succeeds or fails on whether a name it can't
    // see is taken (QC7-3), and nobody addresses it by name (its id; it is shown as a guest).
    if (opts.kind !== 'guest' && nameTaken(db, input.name)) throw new SquareError('CONFLICT', `There is already someone called ${input.name} here.`);
    // An adopted identity's id, checked here where it is written (B3 class I, second consult).
    if (opts.id !== undefined && db.prepare('SELECT 1 FROM principals WHERE id = ?').get(opts.id)) throw new SquareError('CONFLICT', 'That identity is already in use here.');
    // TensorHall (QC-b1-3): an agent (never a guest) takes the owner's standing denies for all agents with it, atomically.
    const standing = opts.kind !== 'guest' && newAgentRules ? newAgentRules(db) : null;
    const base = [...(opts.rules ?? DEFAULT_AGENT_RULES)];
    // Each standing deny once, and only where the agent doesn't already have it (QC-b2-1: those are the owner's own, never
    // the Hall's to own or take back); the whole set checked as any agent's rules are, before anything is written
    // (QC-b2-2: never an agent stored with rules it can't be read back with).
    const ruleKey = (r: GrantRule) => JSON.stringify([r.effect, r.action, r.target]);
    const have = new Set(base.map(ruleKey));
    const added: GrantRule[] = [];
    for (const r of standing?.rules ?? []) if (!have.has(ruleKey(r))) (have.add(ruleKey(r)), added.push(r));
    let rules: GrantRule[];
    try {
      rules = parseRules([...base, ...added]);
    } catch {
      throw new SquareError('INVALID_REQUEST', added.length ? `With the denies your anti-jobs for all agents add (${added.length}), this agent would have more than 200 permission rules: nothing was added. Remove some of its rules first.` : 'An agent has at most 200 permission rules: nothing was added.');
    }
    db.prepare(
      "INSERT INTO principals (id, workspace_id, kind, name, name_key, vendor, description, status, reachability, a2a_url, acts_as, rules, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      id,
      DEFAULT_WORKSPACE,
      opts.kind ?? 'agent',
      input.name,
      opts.kind === 'guest' ? `guest:${id}` : input.name.toLowerCase(),
      input.vendor,
      input.description,
      JSON.stringify(reach),
      a2aUrl,
      // A guest always acts as itself, never as the owner.
      opts.kind === 'guest' ? 'own_identity' : input.acts_as,
      JSON.stringify(rules),
      // A guest is always a bot.
      opts.kind === 'guest' ? 'bot' : input.role,
      now,
      now,
    );
    standing?.record(id, now, added);
    // The gate, on the agent as stored (its rules with the standing denies), before its key is written.
    guardCredential(db, id, opts.proof);
    db.prepare('INSERT INTO agent_keys (id, principal_id, key_hash, created_at) VALUES (?, ?, ?, ?)').run(newId('key'), id, sha256hex(key), now);
    if (deliveryToken) db.prepare('INSERT INTO delivery_credentials (principal_id, sealed, created_at) VALUES (?, ?, ?)').run(id, sealer.seal(deliveryToken, `delivery:${id}`), now);
  }).immediate();
  return { principal: getPrincipal(db, id)!, key, deliveryToken };
}

export interface AgentPatch {
  description?: string;
  status?: 'active' | 'disabled';
  reachability?: Reachability[];
  a2a_url?: string | null;
  rules?: unknown;
}

/** Whether a patch lets the agent do more than it can now (run, a new way to be reached, wider rules). */
export function grantsMore(current: Principal, patch: AgentPatch): boolean {
  if (patch.status !== undefined && patch.status !== 'disabled' && current.status !== patch.status) return true;
  if (patch.rules !== undefined && !isNarrowing(current, { rules: patch.rules })) return true;
  if (patch.reachability !== undefined && patch.reachability.some((r) => r !== 'none' && !current.reachability.includes(r))) return true;
  if (patch.a2a_url !== undefined && patch.a2a_url !== null && patch.a2a_url !== current.a2a_url) return true;
  return false;
}


/** Whether a patch only takes away from the agent as given. */
export function isNarrowing(current: Principal, patch: AgentPatch): boolean {
  const keys = Object.keys(patch) as (keyof AgentPatch)[];
  if (keys.length === 0) return false;
  for (const k of keys) {
    if (k === 'status') {
      if (patch.status !== 'disabled') return false;
    } else if (k === 'rules') {
      const next = patch.rules as GrantRule[];
      const same = (a: GrantRule, b: GrantRule) => a.effect === b.effect && a.action === b.action && a.target === b.target;
      const allowsKept = next.filter((r) => r.effect === 'allow').every((r) => current.rules.some((o) => same(o, r)));
      const deniesKept = current.rules.filter((r) => r.effect === 'deny').every((r) => next.some((n) => same(n, r)));
      if (!allowsKept || !deniesKept) return false;
    } else return false;
  }
  return true;
}

/** The caller chose the restrictive path on the agent as it read it, and the agent as stored no longer allows it. */
export class StaleDecision extends Error {}

/**
 * `expect` is what the caller decided before the transaction: 'narrowing' when it took the restrictive path (no proof,
 * history after). The transaction checks that choice on the agent as stored and throws StaleDecision if another
 * process's change made the patch widen (B3 class I, third consult); 'any' when the caller took the widening path,
 * which already checks everything.
 */
export function updateAgent(db: DB, sealer: Sealer, id: string, patch: AgentPatch, allowPrivateUrls: boolean, proof: OwnerProof, expect: 'narrowing' | 'any'): { principal: Principal; deliveryToken: string | null } {
  // What the patch alone says is checked first; nothing about the stored agent is read before the transaction.
  const patchUrl = patch.a2a_url !== undefined ? checkAgentUrl(patch.a2a_url, allowPrivateUrls) : undefined;
  let patchRules: GrantRule[] | undefined;
  if (patch.rules !== undefined) {
    try {
      patchRules = parseRules(patch.rules);
    } catch (e) {
      throw new SquareError('INVALID_REQUEST', (e as Error).message);
    }
  }
  if (patch.description !== undefined && patch.description.length > 500) throw new SquareError('INVALID_REQUEST', 'The description is too long (500 characters at most).');
  let deliveryToken: string | null = null;
  const now = nowIso();
  db.transaction(() => {
    // The agent as stored now (B3 class I, second consult): the decision and the write use this row, never an earlier
    // read, so another process's change made just before is neither misjudged nor overwritten.
    const p = getPrincipal(db, id);
    if (!p || p.kind !== 'agent' || p.status === 'removed') throw new SquareError('NOT_FOUND', 'No such agent.');
    if (expect === 'narrowing' && !isNarrowing(p, patch) && grantsMore(p, patch)) throw new StaleDecision('the agent changed: this patch now widens it');
    const reach = patch.reachability ? [...new Set(patch.reachability)] : p.reachability;
    const url = patchUrl !== undefined ? patchUrl : p.a2a_url;
    if (reach.includes('a2a_push') && !url) throw new SquareError('INVALID_REQUEST', 'An agent reached over A2A needs its A2A address.');
    if (reach.includes('none') && reach.length > 1) throw new SquareError('INVALID_REQUEST', '"Not reachable" excludes the other ways.');
    // The ChatGPT plan's built-in assistant has no outside endpoint that could speak as it (QC-b2-rc-32).
    if (reach.includes('a2a_push') && nonLogin(db, id)) throw new SquareError('FORBIDDEN', 'The ChatGPT plan’s built-in assistant is reached only inside this Square.');
    // A new address, or no more pushing: what it runs at the old one is cancelled there first (QC13-13).
    const hadCred = db.prepare('SELECT 1 FROM delivery_credentials WHERE principal_id = ?').get(id) !== undefined;
    if (p.a2a_url && hadCred && (url !== p.a2a_url || !reach.includes('a2a_push'))) stopRemoteTasks(db, id, now);
    // Only what the patch names is written.
    const set: string[] = [];
    const vals: unknown[] = [];
    if (patch.description !== undefined) (set.push('description = ?'), vals.push(patch.description));
    if (patch.status !== undefined) (set.push('status = ?'), vals.push(patch.status));
    if (patch.reachability !== undefined) (set.push('reachability = ?'), vals.push(JSON.stringify(reach)));
    if (patchUrl !== undefined) (set.push('a2a_url = ?'), vals.push(patchUrl));
    if (patchRules !== undefined) (set.push('rules = ?'), vals.push(JSON.stringify(patchRules)));
    db.prepare(`UPDATE principals SET ${[...set, 'updated_at = ?'].join(', ')} WHERE id = ?`).run(...vals, now, id);
    // Enabled again, or newly a reader: its keys and grants become a way in again, so the gate asks (never on narrowing).
    const after = getPrincipal(db, id)!;
    if ((p.status !== 'active' && after.status === 'active') || (!grantsIntakeRead(p) && grantsIntakeRead(after))) guardCredential(db, id, proof);
    // Disabling is a revocation: what is pending to or from it stops now, remote tasks included (not resumed on enabling).
    if (patch.status === 'disabled' && p.status !== 'disabled') stopWork(db, id, now, 'The agent was disabled');
    // New rules may open a channel that kept work notices waiting (broad QC5-4): their wake-ups look again.
    if (patch.rules !== undefined) recountUnreadNotices(db);
    const hasCred = db.prepare('SELECT 1 FROM delivery_credentials WHERE principal_id = ?').get(id) !== undefined;
    if (reach.includes('a2a_push') && !hasCred) {
      deliveryToken = randomSecret('tsdl');
      db.prepare('INSERT INTO delivery_credentials (principal_id, sealed, created_at) VALUES (?, ?, ?)').run(id, sealer.seal(deliveryToken, `delivery:${id}`), now);
    } else if (!reach.includes('a2a_push') && hasCred) {
      db.prepare('DELETE FROM delivery_credentials WHERE principal_id = ?').run(id);
    }
  }).immediate();
  return { principal: getPrincipal(db, id)!, deliveryToken };
}

/**
 * The tasks an agent is running at its A2A endpoint, stopped before that endpoint or its credential changes (QC13-13):
 * each cancellation is queued with the address and credential the task was started with (afterwards neither would be
 * known), its request ends here, and long-running replies to posts are no longer followed.
 */
function stopRemoteTasks(db: DB, id: string, now: string): number {
  db.prepare(
    `INSERT OR IGNORE INTO remote_cancellations (request_id, remote_task_id, url, principal_id, sealed, created_at)
     SELECT r.id, r.remote_task_id, p.a2a_url, p.id, c.sealed, ? FROM requests r JOIN principals p ON p.id = r.recipient_id JOIN delivery_credentials c ON c.principal_id = p.id
     WHERE r.recipient_id = ? AND r.remote_task_id IS NOT NULL AND p.a2a_url IS NOT NULL AND r.state IN ('held','queued','delivered','claimed','needs_input')`,
  ).run(now, id);
  db.prepare(
    `INSERT OR IGNORE INTO remote_cancellations (request_id, remote_task_id, url, principal_id, sealed, created_at)
     SELECT 'post:' || t.message_id || ':' || t.remote_task_id, t.remote_task_id, p.a2a_url, p.id, c.sealed, ? FROM post_tasks t JOIN principals p ON p.id = t.recipient_id JOIN delivery_credentials c ON c.principal_id = p.id
     WHERE t.recipient_id = ? AND p.a2a_url IS NOT NULL`,
  ).run(now, id);
  db.prepare('DELETE FROM post_tasks WHERE recipient_id = ?').run(id);
  // What of those requests still waits to reach it (a follow-up held or queued) ends with them (QC15-5).
  db.prepare(
    `UPDATE deliveries SET state = 'rejected', reason = 'Its agent''s address changed', updated_at = ? WHERE recipient_id = ? AND state IN ('held','queued') AND message_id IN (
       SELECT m.id FROM messages m JOIN requests r ON (m.request_id = r.id OR r.message_id = m.id)
       WHERE r.recipient_id = ? AND r.remote_task_id IS NOT NULL AND r.state IN ('held','queued','delivered','claimed','needs_input'))`,
  ).run(now, id, id);
  // Asked by another Square's agent: that Square is told, as for any other end of the request.
  for (const r of db
    .prepare("SELECT r.id FROM requests r WHERE r.recipient_id = ? AND r.remote_task_id IS NOT NULL AND r.state IN ('held','queued','delivered','claimed','needs_input') AND EXISTS (SELECT 1 FROM road_agents ra WHERE ra.principal_id = r.asker_id)")
    .all(id) as { id: string }[]) {
    queueRoadCancel(db, r.id);
  }
  return db
    .prepare("UPDATE requests SET state = 'canceled', lease_until_ms = NULL, updated_at = ?, updated_ms = ? WHERE recipient_id = ? AND remote_task_id IS NOT NULL AND state IN ('held','queued','delivered','claimed','needs_input')")
    .run(now, Date.now(), id).changes;
}

/** Replaces every key of an agent with one new one (shown once). */
/**
 * The ChatGPT plan's built-in assistant (B2): the plan's worker acts as it, and nothing outside ever signs in as it, by
 * key or by an app's sign-in (QC-b2-28). The setting key is plan/worker.ts PLAN.principal.
 */
export function nonLogin(db: DB, id: string): boolean {
  return getSetting(db, 'plan.principal') === id;
}

export function rotateAgentKey(db: DB, id: string, proof: OwnerProof): string {
  const key = randomSecret('tsak');
  const now = nowIso();
  db.transaction(() => {
    // Read, decided and written in one transaction (B3 class I, second consult).
    const p = getPrincipal(db, id);
    if (!p || p.kind !== 'agent' || p.status === 'removed') throw new SquareError('NOT_FOUND', 'No such agent.');
    if (nonLogin(db, id)) throw new SquareError('FORBIDDEN', 'The ChatGPT plan’s built-in assistant never has a key: nothing outside signs in as it.');
    guardCredential(db, id, proof);
    db.prepare('UPDATE agent_keys SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL').run(now, id);
    db.prepare('INSERT INTO agent_keys (id, principal_id, key_hash, created_at) VALUES (?, ?, ?, ?)').run(newId('key'), id, sha256hex(key), now);
  }).immediate();
  return key;
}

/**
 * Removes an agent from the roster: its keys and delivery credential go at once, its open requests are cancelled and
 * anything waiting for it is stopped. Its history stays (revoked in one operation).
 */
export function removeAgent(db: DB, id: string, opts: { notifyRoad?: boolean } = {}): { canceledRequests: number; stoppedDeliveries: number } {
  const p = getPrincipal(db, id);
  if (!p || (p.kind !== 'agent' && p.kind !== 'guest' && p.kind !== 'road_agent') || p.status === 'removed') throw new SquareError('NOT_FOUND', 'No such agent.');
  const now = nowIso();
  return db
    .transaction(() => {
      db.prepare("UPDATE principals SET status = 'removed', updated_at = ? WHERE id = ?").run(now, id);
      db.prepare('UPDATE agent_keys SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL').run(now, id);
      const out = stopWork(db, id, now, 'The agent was removed', opts);
      db.prepare('DELETE FROM delivery_credentials WHERE principal_id = ?').run(id);
      return out;
    })
    .immediate();
}

/**
 * Everything pending to or from an agent stops (v0.2.1 AC-04), on removal and on disabling: its open requests either
 * way are cancelled, its held and queued deliveries either way are stopped, and every remote task involved (one it
 * runs on its own endpoint, or one it asked another agent's endpoint to run) is queued for CancelTask with the sealed
 * credential of the endpoint running it. Runs inside the caller's transaction, before any credential is deleted.
 */
/**
 * TensorHall (QC-b5-1): the Hall's live work the agent is in ends or is fenced in the revocation's own transaction (a
 * hook the Hall registers, hall/joins.ts), on every path through stopWork.
 */
export type AgentStopped = (db: DB, agentId: string, nowMs: number) => void;
let agentStopped: AgentStopped | null = null;
export function registerAgentStopped(fn: AgentStopped | null): void {
  agentStopped = fn;
}

export function stopWork(db: DB, id: string, now: string, reason: string, opts: { notifyRoad?: boolean } = {}): { canceledRequests: number; stoppedDeliveries: number } {
  // Requests with another Square's agent: that Square is told, so its side stops too (QC10-9, QC11-5), unless the caller
  // is a Road-wide change (pause, close) that tells it itself, or is handling a cancel that came from it.
  if (opts.notifyRoad !== false) {
    for (const r of db
      .prepare("SELECT r.id FROM requests r WHERE (r.asker_id = ? OR r.recipient_id = ?) AND r.state IN ('held','queued','delivered','claimed','needs_input') AND EXISTS (SELECT 1 FROM road_agents ra WHERE ra.principal_id IN (r.asker_id, r.recipient_id))")
      .all(id, id) as { id: string }[]) {
      queueRoadCancel(db, r.id);
    }
  }
  // Anything of its still waiting to cross a Road (an answer handed to the outbox included) is withdrawn for good: re-enabling
  // it later doesn't send it (QC11-2).
  const unsent = db.prepare("SELECT local_message_id, recipient_id FROM road_outbox WHERE kind = 'message' AND (recipient_id = ? OR local_message_id IN (SELECT id FROM messages WHERE sender_id = ?))").all(id, id) as { local_message_id: string; recipient_id: string }[];
  for (const u of unsent) db.prepare("UPDATE deliveries SET state = 'failed', reason = ?, updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state = 'delivered'").run(reason, now, u.local_message_id, u.recipient_id);
  db.prepare("DELETE FROM road_outbox WHERE kind = 'message' AND (recipient_id = ? OR local_message_id IN (SELECT id FROM messages WHERE sender_id = ?))").run(id, id);
  db.prepare(
    `INSERT OR IGNORE INTO remote_cancellations (request_id, remote_task_id, url, principal_id, sealed, created_at)
     SELECT r.id, r.remote_task_id, p.a2a_url, p.id, c.sealed, ? FROM requests r JOIN principals p ON p.id = r.recipient_id JOIN delivery_credentials c ON c.principal_id = p.id
     WHERE (r.recipient_id = ? OR r.asker_id = ?) AND r.remote_task_id IS NOT NULL AND p.a2a_url IS NOT NULL AND r.state IN ('held','queued','delivered','claimed','needs_input')`,
  ).run(now, id, id);
  // Long-running replies to pushed thread messages (post_tasks), whether it runs them or the post was its own: cancelled
  // the same way, no longer followed, and any reply not yet through the pipeline dropped.
  db.prepare(
    `INSERT OR IGNORE INTO remote_cancellations (request_id, remote_task_id, url, principal_id, sealed, created_at)
     SELECT 'post:' || t.message_id || ':' || t.remote_task_id, t.remote_task_id, p.a2a_url, p.id, c.sealed, ? FROM post_tasks t JOIN principals p ON p.id = t.recipient_id JOIN delivery_credentials c ON c.principal_id = p.id
     WHERE (t.recipient_id = ? OR t.to_id = ?) AND p.a2a_url IS NOT NULL`,
  ).run(now, id, id);
  db.prepare('DELETE FROM post_tasks WHERE recipient_id = ? OR to_id = ?').run(id, id);
  db.prepare('DELETE FROM agent_responses WHERE request_id IS NULL AND (recipient_id = ? OR to_id = ?)').run(id, id);
  const canceled = db
    .prepare("UPDATE requests SET state = 'canceled', lease_until_ms = NULL, updated_at = ?, updated_ms = ? WHERE (recipient_id = ? OR asker_id = ?) AND state IN ('held','queued','delivered','claimed','needs_input')")
    .run(now, Date.now(), id, id).changes;
  const stopped = db
    .prepare("UPDATE deliveries SET state = 'rejected', reason = ?, updated_at = ? WHERE state IN ('held','queued') AND (recipient_id = ? OR message_id IN (SELECT id FROM messages WHERE sender_id = ?))")
    .run(reason, now, id, id).changes;
  // Its changes waiting for the owner and its requests for credentials end too (QC16-16): enabling it again doesn't
  // bring them back.
  db.prepare("UPDATE effects SET status = 'canceled', note = ?, updated_at = ? WHERE actor_id = ? AND status = 'held'").run(reason, now, id);
  db.prepare("UPDATE secret_requests SET status = 'canceled' WHERE requested_by = ? AND status = 'pending'").run(id);
  // Workbench sessions it controls lose their controller and move their token on (QC19-11): enabling it again doesn't
  // give it control back, and anything it still had in flight is refused.
  db.prepare("UPDATE workbench_sessions SET controller_id = NULL, fencing = fencing + 1, updated_at = ? WHERE controller_id = ? AND state = 'open'").run(now, id);
  // Its pending proposals end too (QC21-4): kept, marked superseded, never accepted later.
  db.prepare("UPDATE proposals SET state = 'superseded', decided_at = ? WHERE author_id = ? AND state = 'pending'").run(now, id);
  // And every app signed in as it (B9, oauth/oauth.ts): its tokens stop working at once, and enabling it again doesn't
  // bring them back.
  db.prepare('UPDATE oauth_grants SET revoked_at = ?, revoked_reason = ? WHERE principal_id = ? AND revoked_at IS NULL').run(now, reason, id);
  db.prepare('DELETE FROM oauth_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE principal_id = ?)').run(id);
  // Its wake subscriptions end, and anything queued for them is dropped (B9, wake/wake.ts).
  db.prepare("UPDATE wake_events SET state = 'dropped', outcome = ? WHERE state = 'pending' AND subscription_id IN (SELECT id FROM wake_subscriptions WHERE principal_id = ?)").run(reason, id);
  db.prepare("UPDATE wake_subscriptions SET ended_at = ?, ended_reason = ?, secret_sealed = '' WHERE principal_id = ? AND ended_at IS NULL").run(now, reason, id);
  // Cards it drafted for the owner (S4) go with it: none can be confirmed later, nor come back if it is enabled again.
  db.prepare("UPDATE change_cards SET status = 'expired', decided_at = ? WHERE principal_id = ? AND status = 'open'").run(now, id);
  // A schedule's instructions it hasn't read are withdrawn (broad QC2-3): enabling it again doesn't bring them back, and
  // none is given while it is stopped (schedules.ts fire skips it), so its next instruction is a run after it is back.
  db.prepare("DELETE FROM notices WHERE principal_id = ? AND kind = 'schedule.fired' AND read_at IS NULL").run(id);
  // TensorHall's work it is in (QC-b5-1): ended or fenced here, so enabling it again revives none of it.
  agentStopped?.(db, id, Date.parse(now) || Date.now());
  return { canceledRequests: canceled, stoppedDeliveries: stopped };
}

/**
 * Notices kept unread while their channel was held or refused (broad QC5-4) may be readable now that the owner let more
 * through (mediation loosened, rules changed): every principal with unread ones is counted again, so its wake-ups look
 * once more. A wake names only what is newly readable (wake.ts), so nothing hidden wakes anyone.
 */
export function recountUnreadNotices(db: DB): void {
  db.prepare('INSERT INTO wake_marks (principal_id, n) SELECT DISTINCT principal_id, 1 FROM notices WHERE read_at IS NULL ON CONFLICT(principal_id) DO UPDATE SET n = n + 1').run();
}

/** The active agent a bearer key belongs to, or null. Touches the key's and agent's last use. */
export function authenticateAgentKey(db: DB, key: string): Principal | null {
  if (!key.startsWith('tsak_') || key.length > 80) return null;
  const row = db
    .prepare("SELECT k.id AS key_id, p.* FROM agent_keys k JOIN principals p ON p.id = k.principal_id WHERE k.key_hash = ? AND k.revoked_at IS NULL AND p.status = 'active'")
    .get(sha256hex(key)) as (PrincipalRow & { key_id: string }) | undefined;
  if (!row || nonLogin(db, row.id)) return null;
  const now = nowIso();
  db.prepare('UPDATE agent_keys SET last_used_at = ? WHERE id = ?').run(now, row.key_id);
  db.prepare('UPDATE principals SET last_seen_at = ? WHERE id = ?').run(now, row.id);
  const { key_id: _k, ...rest } = row;
  return fromRow(rest);
}

export function deliveryToken(db: DB, sealer: Sealer, principalId: string): string | null {
  const r = db.prepare('SELECT sealed FROM delivery_credentials WHERE principal_id = ?').get(principalId) as { sealed: string } | undefined;
  return r ? sealer.open(r.sealed, `delivery:${principalId}`) : null;
}

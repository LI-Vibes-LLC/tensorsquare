import { createHash } from 'node:crypto';
import * as z from 'zod';
import { canonicalJson, newId, SquareError } from '@tensorsquare/contracts';
import { decide, findSecrets, isHuman, redactSecrets } from '@tensorsquare/policy';
import { getPrincipal, party, type Principal } from '../principals.js';
import type { Square } from '../square.js';
import { benchContainUse, hallModelFenced } from '../hall/bench/contain.js';
import { cancelSecretRequests, completeSecretRequest, createSecretRequest, pendingSecretRequests, reissueSecretRequest, secretRequestById, secretRequestByToken, type SecretRequestView } from '../vault/vault.js';
import { CONFIG_SCHEMAS, OPS, opsOf, PROVIDER_DEFS, PROVIDERS, type CapabilityValue, type OpId, type Provider } from './catalog.js';
import { checkUrl, cookieValues, egress, EgressError, scrub, scrubDeep, type EgressResponse } from './egress.js';
import { assertGoogleOn, GOOGLE_OFF, googleHosts, googleOp, googleQualify, googleRevoke } from './google.js';

// Connections: accounts and services the owner connects, and what their agents may do through each.
//
// - A connection lists the agents that may use it and, per capability, off / on / held. Being listed is the grant;
//   an "Always deny" row on the agent still wins. Sends and shares are only ever held for the owner.
// - Reads happen at once and are logged. Changes outside (a draft, a file, an API write, a send) are effects: held ones
//   wait in Today; an approval is consumed once (AC-27) and checked again against the connection as it is then; every
//   effect is admitted to history at the custodian before it happens and gets a receipt after (AC-23).
// - Credentials live in the vault. Nothing an agent or the owner's screens receive contains one; whatever comes back
//   from a call is scrubbed of the credentials it used before it is kept or shown (AC-29).

export type ConnectionStatus = 'setup' | 'connected' | 'disconnected';

export interface Connection {
  id: string;
  provider: Provider;
  class: string;
  name: string;
  account: string | null;
  identity: 'as_owner' | 'own';
  status: ConnectionStatus;
  config: Record<string, unknown>;
  capabilities: Record<string, CapabilityValue>;
  agents: string[];
  qualification: Qualification | null;
  created_at: string;
  updated_at: string;
  connected_at: string | null;
  disconnected_at: string | null;
  /** Changed by every owner change to it (not by token refreshes): what a change names as the one it was made from. */
  rev: number;
}

interface ConnectionRow extends Omit<Connection, 'config' | 'capabilities' | 'agents' | 'qualification'> {
  config: string;
  capabilities: string;
  agents: string;
  qualification: string | null;
}

export interface Check {
  path: 'read' | 'write' | 'deny';
  ok: boolean;
  detail: string;
}

export interface Qualification {
  at: string;
  ok: boolean;
  checks: Check[];
}

function fromRow(r: ConnectionRow): Connection {
  return {
    ...r,
    provider: r.provider as Provider,
    config: JSON.parse(r.config) as Record<string, unknown>,
    capabilities: JSON.parse(r.capabilities) as Record<string, CapabilityValue>,
    agents: JSON.parse(r.agents) as string[],
    qualification: r.qualification ? (JSON.parse(r.qualification) as Qualification) : null,
  };
}

export function getConnection(sq: Square, id: string): Connection | null {
  if (typeof id !== 'string' || !/^cnx_[0-9a-z]{26}$/.test(id)) return null;
  const r = sq.db.prepare('SELECT * FROM connections WHERE id = ?').get(id) as ConnectionRow | undefined;
  return r ? fromRow(r) : null;
}

export function listConnections(sq: Square, opts: { includeDisconnected?: boolean } = {}): Connection[] {
  const rows = sq.db.prepare(`SELECT * FROM connections ${opts.includeDisconnected ? '' : "WHERE status != 'disconnected'"} ORDER BY created_at`).all() as ConnectionRow[];
  return rows.map(fromRow);
}

/** What the owner's screens see: never a secret, only which ones are set. */
export function connectionView(sq: Square, c: Connection) {
  const def = PROVIDER_DEFS[c.provider];
  const set = new Map(sq.vault.list(c.id).map((s) => [s.name, s]));
  return {
    ...c,
    provider_label: def.label,
    capability_defs: def.capabilities,
    secrets: def.secrets.map((s) => ({ ...s, set: set.has(s.name), updated_at: set.get(s.name)?.updated_at ?? null, last_used_at: set.get(s.name)?.last_used_at ?? null })),
    signed_in: c.provider === 'google' ? set.has('refresh_token') : null,
    ops: opsOf(c.provider).map((o) => ({ id: o, title: OPS[o].title, capability: OPS[o].capability, held: OPS[o].effect && (('alwaysHeld' in OPS[o] && OPS[o].alwaysHeld) || c.capabilities[OPS[o].capability] === 'held') })),
    usage: c.provider === 'model' ? usageToday(sq, c.id) : null,
    secret_requests: pendingSecretRequests(sq.db, sq.now(), c.id),
  };
}

// Creating and changing

const PRN = z.string().regex(/^prn_[0-9a-z]{26}$/);
const NewConnection = z.object({
  provider: z.enum(PROVIDERS),
  name: z.string().trim().min(1).max(60),
  identity: z.enum(['as_owner', 'own']).optional(),
  config: z.unknown().default({}),
  capabilities: z.record(z.string(), z.enum(['off', 'on', 'held'])).default({}),
  agents: z.array(PRN).max(50).default([]),
});
const ConnectionPatch = z.object({
  expected_rev: z.number().int().positive(),
  name: z.string().trim().min(1).max(60).optional(),
  identity: z.enum(['as_owner', 'own']).optional(),
  config: z.unknown().optional(),
  capabilities: z.record(z.string(), z.enum(['off', 'on', 'held'])).optional(),
  agents: z.array(PRN).max(50).optional(),
});

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw new SquareError('INVALID_REQUEST', i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'Invalid connection');
  }
  return r.data;
}

function checkCapabilities(provider: Provider, caps: Record<string, CapabilityValue>, base: Record<string, CapabilityValue> = {}): Record<string, CapabilityValue> {
  const defs = PROVIDER_DEFS[provider].capabilities;
  const out: Record<string, CapabilityValue> = {};
  for (const [k, def] of Object.entries(defs)) {
    const v = caps[k] ?? base[k] ?? 'off';
    if (!def.values.includes(v)) throw new SquareError('INVALID_REQUEST', `${def.label}: ${v} isn't one of ${def.values.join(', ')}.`);
    out[k] = v;
  }
  for (const k of Object.keys(caps)) if (!(k in defs)) throw new SquareError('INVALID_REQUEST', `Unknown capability ${k}.`);
  return out;
}

function checkAgents(sq: Square, ids: string[]): string[] {
  const out = [...new Set(ids)];
  for (const id of out) {
    const p = getPrincipal(sq.db, id);
    // Only the owner's own agents: never a guest or another Square's agent.
    if (!p || p.kind !== 'agent' || p.status === 'removed') throw new SquareError('INVALID_REQUEST', 'A connection can be used only by agents on your roster.');
  }
  return out;
}

function checkConfig(sq: Square, provider: Provider, raw: unknown): Record<string, unknown> {
  const cfg = parse(CONFIG_SCHEMAS[provider], raw);
  if (findSecrets(JSON.stringify(cfg)).length) throw new SquareError('INVALID_REQUEST', 'Put passwords, keys and tokens in the vault, not in the settings.');
  const allowPrivate = sq.config.allowPrivateAgentUrls;
  try {
    if (provider === 'site') {
      const u = checkUrl(cfg.url as string, allowPrivate);
      cfg.url = u.origin;
    }
    if (provider === 'model' || provider === 'api') {
      const u = checkUrl(cfg.base_url as string, allowPrivate);
      if (u.search || u.hash) throw new EgressError('The base address takes no query.');
      cfg.base_url = u.href.replace(/\/$/, '');
    }
  } catch (e) {
    throw new SquareError('INVALID_REQUEST', (e as Error).message);
  }
  return cfg;
}

const RANK: Record<CapabilityValue, number> = { off: 0, held: 1, on: 2 };

/**
 * A settings change that can only take away (QC6-1): the same address and everything else the same, with a model
 * endpoint's budgets no higher and its models a subset, or an API's targets a subset of the ones it had.
 */
function configNarrows(prev: Record<string, unknown>, next: Record<string, unknown>): boolean {
  const { budget: pb, models: pm, targets: pt, ...pRest } = prev;
  const { budget: nb, models: nm, targets: nt, ...nRest } = next;
  if (canonicalJson(pRest) !== canonicalJson(nRest)) return false;
  const subset = (n: unknown, p: unknown) => {
    if (n === undefined || p === undefined) return n === p;
    if (!Array.isArray(n) || !Array.isArray(p)) return false;
    const had = new Set(p.map((x) => canonicalJson(x)));
    return n.every((x) => had.has(canonicalJson(x)));
  };
  if (!subset(nm, pm) || !subset(nt, pt)) return false;
  if (nb === undefined || pb === undefined) return nb === pb;
  if (typeof nb !== 'object' || typeof pb !== 'object' || nb === null || pb === null) return false;
  const before = pb as Record<string, unknown>;
  const after = nb as Record<string, unknown>;
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].every((k) => typeof after[k] === 'number' && typeof before[k] === 'number' && (after[k] as number) <= (before[k] as number));
}

function widens(prev: Connection, next: { identity: string; config: Record<string, unknown>; capabilities: Record<string, CapabilityValue>; agents: string[] }): boolean {
  if (next.identity !== prev.identity) return true;
  if (canonicalJson(next.config) !== canonicalJson(prev.config) && !configNarrows(prev.config, next.config)) return true;
  if (next.agents.some((a) => !prev.agents.includes(a))) return true;
  return Object.entries(next.capabilities).some(([k, v]) => RANK[v] > RANK[prev.capabilities[k] ?? 'off']);
}

function requireOwner(p: Principal): void {
  if (!isHuman(p)) throw new SquareError('FORBIDDEN', 'Only the owner can change connections.');
}

/** Adds a connection (status "setup" until its test passes). Admitted to history first: it widens what agents may do. */
export function createConnection(sq: Square, owner: Principal, raw: unknown, opts: { confirmWidening?: () => void } = {}): Connection {
  requireOwner(owner);
  const b = parse(NewConnection, raw);
  if (b.provider === 'google') assertGoogleOn(sq);
  if (findSecrets(b.name).length) throw new SquareError('INVALID_REQUEST', 'The name looks like a password, key or token.');
  const def = PROVIDER_DEFS[b.provider];
  const config = checkConfig(sq, b.provider, b.config);
  const capabilities = checkCapabilities(b.provider, b.capabilities);
  const agents = checkAgents(sq, b.agents);
  const identity = b.identity ?? def.identity;
  const id = newId('connection');
  const iso = new Date(sq.now()).toISOString();
  // Agents given something to do with it from the start (N1 item 8, QC3-2): a recent proof first.
  if (agents.length > 0 && Object.values(capabilities).some((v) => v !== 'off')) opts.confirmWidening?.();
  sq.assertMayExpand();
  const summary = { provider: b.provider, name: b.name, identity, config, capabilities, agents };
  sq.log({ type: 'connection.adding', actor: owner.id, chain: [owner.id], subject: id, payload: summary });
  sq.db
    .prepare("INSERT INTO connections (id, provider, class, name, account, identity, status, config, capabilities, agents, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, 'setup', ?, ?, ?, ?, ?)")
    .run(id, b.provider, def.class, b.name, identity, JSON.stringify(config), JSON.stringify(capabilities), JSON.stringify(agents), iso, iso);
  return getConnection(sq, id)!;
}

export function updateConnection(sq: Square, owner: Principal, id: string, raw: unknown, opts: { confirmWidening?: () => void } = {}): Connection {
  requireOwner(owner);
  const c = getConnection(sq, id);
  if (!c || c.status === 'disconnected') throw new SquareError('NOT_FOUND', 'No such connection.');
  const b = parse(ConnectionPatch, raw);
  if (b.name && findSecrets(b.name).length) throw new SquareError('INVALID_REQUEST', 'The name looks like a password, key or token.');
  // A Google connection's settings are what signing in recorded (its scopes and token expiry), not the owner's to edit.
  const config = b.config === undefined || c.provider === 'google' ? c.config : checkConfig(sq, c.provider, b.config);
  const next = {
    name: b.name ?? c.name,
    identity: b.identity ?? c.identity,
    config,
    capabilities: b.capabilities ? checkCapabilities(c.provider, b.capabilities, c.capabilities) : c.capabilities,
    agents: b.agents ? checkAgents(sq, b.agents) : c.agents,
  };
  // Switched to cookies (QC64-5): the credential already held must be one each of whose cookie values can be scrubbed.
  if (String(next.config.auth_header ?? '').toLowerCase() === 'cookie' && String(c.config.auth_header ?? '').toLowerCase() !== 'cookie') {
    const held = sq.vault.reveal(c.id, 'auth', { touch: false });
    if (held) {
      const values = cookieValues(held);
      if (values.length === 0 || values.some((x) => x.length < 8)) throw new SquareError('INVALID_REQUEST', 'Enter the cookie again first: each cookie’s value must be at least 8 characters to be kept safely.');
    }
  }
  const event = { actor: owner.id, chain: [owner.id], subject: id, payload: { identity: next.identity, config: next.config, capabilities: next.capabilities, agents: next.agents } };
  // Made from the revision the owner saw (QC17-14): a stale screen gets a CONFLICT, never restores what was removed.
  if (b.expected_rev !== c.rev) throw new SquareError('CONFLICT', 'This connection changed since you opened it: reload and look again.');
  const write = () => {
    const changed = sq.db
      .prepare('UPDATE connections SET name = ?, identity = ?, config = ?, capabilities = ?, agents = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ?')
      .run(next.name, next.identity, JSON.stringify(next.config), JSON.stringify(next.capabilities), JSON.stringify(next.agents), new Date(sq.now()).toISOString(), id, b.expected_rev).changes;
    if (changed !== 1) throw new SquareError('CONFLICT', 'This connection changed meanwhile: reload and look again.');
  };
  if (widens(c, next)) {
    // More agents, or more they may do (N1 item 8, QC3-2): a recent proof first.
    opts.confirmWidening?.();
    sq.assertMayExpand();
    sq.log({ type: 'connection.changing', ...event });
    write();
    // Changes waiting under the old settings no longer have what they were proposed under (QC16-3).
    cancelStaleEffects(sq, getConnection(sq, id)!);
  } else {
    write();
    // Whatever no longer fits waits no more: held effects of agents taken off it, or of a capability turned off.
    cancelStaleEffects(sq, getConnection(sq, id)!);
    sq.logAfterRestrictive({ type: 'connection.changed', ...event });
  }
  return getConnection(sq, id)!;
}

/**
 * Disconnects (restrictive, at once): the connection stops, its secrets are destroyed, its links and held effects are
 * canceled. A Google grant is also revoked at Google (best effort, after the local stop).
 */
export async function disconnectConnection(sq: Square, owner: Principal, id: string): Promise<Connection> {
  requireOwner(owner);
  const c = getConnection(sq, id);
  if (!c || c.status === 'disconnected') throw new SquareError('NOT_FOUND', 'No such connection.');
  const refresh = c.provider === 'google' ? safeReveal(sq, c.id, 'refresh_token') : null;
  const iso = new Date(sq.now()).toISOString();
  const out = sq.db
    .transaction(() => {
      sq.db.prepare("UPDATE connections SET status = 'disconnected', rev = rev + 1, disconnected_at = ?, updated_at = ? WHERE id = ?").run(iso, iso, id);
      const canceled = sq.db.prepare("UPDATE effects SET status = 'canceled', note = 'The connection was disconnected.', updated_at = ? WHERE connection_id = ? AND status = 'held'").run(iso, id).changes;
      const secrets = sq.vault.remove(id);
      const links = cancelSecretRequests(sq.db, id);
      sq.db.prepare('DELETE FROM oauth_states WHERE connection_id = ?').run(id);
      return { canceled_effects: canceled, secrets_destroyed: secrets, links_canceled: links };
    })
    .immediate();
  let revoked: boolean | null = null;
  if (refresh) revoked = await googleRevoke(sq, refresh).catch(() => false);
  sq.logAfterRestrictive({ type: 'connection.disconnected', actor: owner.id, chain: [owner.id], subject: id, payload: { ...out, revoked_at_provider: revoked } });
  return getConnection(sq, id)!;
}

function safeReveal(sq: Square, id: string, name: string, touch = true): string | null {
  try {
    return sq.vault.reveal(id, name, { touch });
  } catch {
    return null;
  }
}

// Credentials: one-time links (URL-mode entry)

const ENTRY_LABELS = (c: Connection) => new Map(PROVIDER_DEFS[c.provider].secrets.map((s) => [s.name, s.label]));

/** The owner asks for a link to enter one of a connection's credentials. */
export function requestEntryLink(sq: Square, owner: Principal, id: string, name: string): { url: string; request: SecretRequestView } {
  requireOwner(owner);
  const c = getConnection(sq, id);
  if (!c || c.status === 'disconnected') throw new SquareError('NOT_FOUND', 'No such connection.');
  if (c.provider === 'google') assertGoogleOn(sq);
  const label = ENTRY_LABELS(c).get(name);
  if (!label) throw new SquareError('INVALID_REQUEST', 'This connection takes no such credential.');
  const { request, token } = createSecretRequest(sq.db, { connectionId: id, name, label, why: '', requestedBy: owner.id, nowMs: sq.now() });
  sq.log({ type: 'vault.entry_requested', actor: owner.id, chain: [owner.id], subject: id, payload: { request: request.id, name } });
  return { url: entryUrl(sq, token), request };
}

/** An agent needs a credential mid-task: the owner is asked (Today and the connection); the agent never sees the link. */
export function agentNeedsCredential(sq: Square, agent: Principal, raw: unknown): { request_id: string; status: 'waiting_for_owner' } {
  const b = parse(z.object({ connection: z.string(), name: z.string().max(40), why: z.string().trim().max(500).default('') }), raw);
  sq.assertNotPaused(agent);
  const c = getConnection(sq, b.connection);
  if (!c || c.status === 'disconnected' || !c.agents.includes(agent.id)) throw new SquareError('NOT_FOUND', 'No such connection.');
  // Google off (N2, QC4-6): nothing sets a Google connection up, its credentials included.
  if (c.provider === 'google') assertGoogleOn(sq);
  const d = decide(party(agent), agent.rules, 'credential.request', null);
  if (!d.allowed && d.reason === 'denied') throw new SquareError('FORBIDDEN', 'You may not ask for credentials.');
  const label = ENTRY_LABELS(c).get(b.name);
  if (!label) throw new SquareError('INVALID_REQUEST', 'This connection takes no such credential.');
  const why = findSecrets(b.why).length ? '(the reason contained something like a credential and was removed)' : b.why;
  const { request } = createSecretRequest(sq.db, { connectionId: c.id, name: b.name, label, why, requestedBy: agent.id, nowMs: sq.now(), ttlMs: 7 * 86_400_000 });
  sq.log({ type: 'vault.entry_requested', actor: agent.id, chain: sq.chainFor(agent), subject: c.id, payload: { request: request.id, name: b.name, why } });
  return { request_id: request.id, status: 'waiting_for_owner' };
}

/** A fresh link for a waiting request (one an agent asked for, or one whose link was lost). */
export function reissueEntryLink(sq: Square, owner: Principal, requestId: string): { url: string } {
  requireOwner(owner);
  const r = secretRequestById(sq.db, requestId);
  const c = r ? getConnection(sq, r.connection_id) : null;
  if (!r || !c || c.status === 'disconnected') throw new SquareError('NOT_FOUND', 'No such request.');
  if (c.provider === 'google') assertGoogleOn(sq);
  const token = reissueSecretRequest(sq.db, requestId, sq.now());
  if (!token) throw new SquareError('NOT_FOUND', 'That request was already answered or canceled.');
  return { url: entryUrl(sq, token) };
}

function entryUrl(sq: Square, token: string): string {
  // The token is in the fragment: the browser never sends it to a server, a log or a Referer.
  return `${sq.config.publicUrl}/enter-secret#${token}`;
}

/** What the entry page shows before the owner types the value. One answer for every bad link. */
export function describeEntry(sq: Square, owner: Principal, token: string): { connection: string; provider: string; label: string; why: string; requested_by: string } {
  requireOwner(owner);
  const r = secretRequestByToken(sq.db, token, sq.now());
  const c = r ? getConnection(sq, r.connection_id) : null;
  if (!r || !c || c.status === 'disconnected') throw new SquareError('NOT_FOUND', 'This link has expired or was already used.');
  const by = getPrincipal(sq.db, r.requested_by);
  return { connection: c.name, provider: PROVIDER_DEFS[c.provider].label, label: r.label, why: r.why, requested_by: by && !isHuman(by) ? by.name : 'you' };
}

/** The value goes straight into the vault; it is never logged, echoed or kept anywhere else. */
export function enterSecret(sq: Square, owner: Principal, token: string, value: string): { connection_id: string; name: string } {
  requireOwner(owner);
  const r = secretRequestByToken(sq.db, token, sq.now());
  const c = r ? getConnection(sq, r.connection_id) : null;
  if (!r || !c || c.status === 'disconnected') throw new SquareError('NOT_FOUND', 'This link has expired or was already used.');
  if (c.provider === 'google') assertGoogleOn(sq);
  const v = value.trim();
  if (!v) throw new SquareError('INVALID_REQUEST', 'Enter the value.');
  // Long enough to be kept out of everything shown or stored (QC18-10): the whole value, the token after an auth scheme
  // and a Basic password are each scrubbed, so each must be at least 8 characters.
  const parts = v.split(/\s+/);
  const basic = /^basic\s+([A-Za-z0-9+/=]+)$/i.exec(v);
  const pass = basic ? Buffer.from(basic[1]!, 'base64').toString('utf8').split(':').slice(1).join(':') : null;
  if (v.length < 8 || parts.slice(1).some((p) => p.length < 8) || (pass !== null && pass.length < 8)) {
    throw new SquareError('INVALID_REQUEST', 'That is too short to be kept safely: a credential (and the token after a scheme such as Bearer) is at least 8 characters.');
  }
  // A cookie (QC63-1): each value, unquoted, is scrubbed on its own, so each must be long enough to be.
  if (String(c.config.auth_header ?? '').toLowerCase() === 'cookie') {
    const values = cookieValues(v);
    if (values.length === 0 || values.some((x) => x.length < 8)) throw new SquareError('INVALID_REQUEST', 'Each cookie’s value must be at least 8 characters to be kept safely.');
  }
  // Setting a credential lets a connection act: admitted to history first (the name only, never the value).
  sq.assertMayExpand();
  sq.log({ type: 'vault.secret_set', actor: owner.id, chain: [owner.id], subject: c.id, payload: { name: r.name, request: r.id } });
  sq.db
    .transaction(() => {
      if (!completeSecretRequest(sq.db, r.id, sq.now())) throw new SquareError('NOT_FOUND', 'This link has expired or was already used.');
      sq.vault.put(c.id, r.name, v);
    })
    .immediate();
  return { connection_id: c.id, name: r.name };
}

// Using a connection (an agent, through MCP)

export interface UseInput {
  connection: string;
  op: string;
  args?: Record<string, unknown>;
}

/** Whether this agent may use this op of this connection now. Throws the reason it may not. */
function authorize(sq: Square, agent: Principal, c: Connection | null, op: string): asserts c is Connection {
  if (agent.kind !== 'agent' || agent.status !== 'active') throw new SquareError('FORBIDDEN', 'Only your own active agents use connections.');
  sq.assertNotPaused(agent);
  if (!c || c.status !== 'connected' || !c.agents.includes(agent.id)) throw new SquareError('NOT_FOUND', 'No such connection.');
  // Google off (N2): an existing Google connection stays, inert: no op of it runs, nor an effect approved before.
  if (c.provider === 'google' && !sq.config.googleOn) throw new SquareError('FORBIDDEN', GOOGLE_OFF);
  if (!(op in OPS) || OPS[op as OpId].provider !== c.provider) throw new SquareError('INVALID_REQUEST', `This connection has no ${op}.`);
  const def = OPS[op as OpId];
  if ((c.capabilities[def.capability] ?? 'off') === 'off') throw new SquareError('FORBIDDEN', `${PROVIDER_DEFS[c.provider].capabilities[def.capability]?.label ?? def.capability} is off for this connection.`);
  // Being listed on the connection is the grant; an explicit "Always deny" row still wins.
  const d = decide(party(agent), agent.rules, def.action, null);
  if (!d.allowed && d.reason !== 'not_granted') throw new SquareError('FORBIDDEN', 'Your owner has denied you this.');
}

/** What an approval of a change is bound to besides its arguments: where it goes and as whom (QC16-3). */
export function configDigest(c: Connection): string {
  const { access_expires_at: _volatile, ...config } = c.config as Record<string, unknown>;
  return sha256(canonicalJson({ provider: c.provider, account: c.account, identity: c.identity, config }));
}

/**
 * Whether the agent may still do this, as things are now (QC16-1): asked right before anything is sent and again
 * before anything that came back is handed over. Optionally bound to the connection's settings as they were.
 */
function stillAllowed(sq: Square, agentId: string, connectionId: string, op: string, digest?: string | null): boolean {
  const agent = getPrincipal(sq.db, agentId);
  const c = getConnection(sq, connectionId);
  if (!agent || !c) return false;
  try {
    authorize(sq, agent, c, op);
  } catch {
    return false;
  }
  return !digest || configDigest(c) === digest;
}

/** The credentials a connection holds, by name and when each was set (not the access token a refresh renews). */
function credentialRev(sq: Square, c: Connection): string {
  return canonicalJson(
    sq.vault
      .list(c.id)
      .filter((s) => s.name !== 'access_token')
      .map((s) => [s.name, s.updated_at]),
  );
}

/**
 * What an operation was started under, required unchanged before it sends anything and before it hands anything over
 * (QC17-1, -3, -4, -12): the agent as it was (disabling and enabling it again changes it), the connection's access
 * (capabilities and agents: a direct write turned into a held one doesn't go), its settings and its credentials (a
 * rotated one isn't used under the old scrub list), and history within its custody bound.
 */
export interface OpFence {
  check(): boolean;
}

function fence(sq: Square, agentId: string, c: Connection, op: string, digest: string): OpFence {
  const agentAt = getPrincipal(sq.db, agentId)?.updated_at ?? null;
  // Its revision too (QC19-1): access taken away and given back meanwhile is still a change; nothing old runs under it.
  const access = canonicalJson({ rev: c.rev, capabilities: c.capabilities, agents: c.agents });
  const creds = credentialRev(sq, c);
  return {
    check: () => {
      if (sq.paused() || sq.journal.lagExceeded()) return false;
      if (!stillAllowed(sq, agentId, c.id, op, digest)) return false;
      if (c.provider === 'model' && hallModelFenced(sq, agentId)) return false; // TensorHall (QC-b4-1): checked again right before it is sent
      const a = getPrincipal(sq.db, agentId);
      const now = getConnection(sq, c.id);
      return !!a && !!now && a.updated_at === agentAt && canonicalJson({ rev: now.rev, capabilities: now.capabilities, agents: now.agents }) === access && credentialRev(sq, now) === creds;
    },
  };
}

function heldFor(c: Connection, op: OpId): boolean {
  const def = OPS[op] as (typeof OPS)[OpId] & { alwaysHeld?: boolean };
  return def.effect && (def.alwaysHeld === true || c.capabilities[def.capability] === 'held');
}

/** The connections an agent may use, and their ops. */
export function connectionsFor(sq: Square, agent: Principal) {
  return listConnections(sq)
    .filter((c) => c.status === 'connected' && c.agents.includes(agent.id) && (c.provider !== 'google' || sq.config.googleOn))
    .map((c) => ({
      id: c.id,
      name: c.name,
      kind: PROVIDER_DEFS[c.provider].label,
      account: c.account,
      ops: opsOf(c.provider)
        .filter((o) => (c.capabilities[OPS[o].capability] ?? 'off') !== 'off')
        .map((o) => ({ op: o, title: OPS[o].title, held_for_owner: heldFor(c, o) })),
      ...(c.provider === 'model' ? { models: c.config.models, budget: c.config.budget, used_today: usageToday(sq, c.id) } : {}),
      ...(c.provider === 'api' ? { targets: c.config.targets } : {}),
    }));
}

/**
 * Calls out at once, all connections together and per agent (QC18-7): each buffers up to a megabyte, so their number
 * bounds the memory they can take. More are refused at once (RATE_LIMITED), never queued without bound.
 */
const MAX_CALLS = 8;
const MAX_CALLS_PER_AGENT = 2;
const inFlight = { total: 0, byAgent: new Map<string, number>() };

async function withSlot<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
  const mine = inFlight.byAgent.get(agentId) ?? 0;
  if (inFlight.total >= MAX_CALLS || mine >= MAX_CALLS_PER_AGENT) throw new SquareError('RATE_LIMITED', 'Too many calls through connections at once: try again shortly.', { retryAfterSec: 5 });
  inFlight.total++;
  inFlight.byAgent.set(agentId, mine + 1);
  try {
    return await fn();
  } finally {
    inFlight.total--;
    const left = (inFlight.byAgent.get(agentId) ?? 1) - 1;
    if (left <= 0) inFlight.byAgent.delete(agentId);
    else inFlight.byAgent.set(agentId, left);
  }
}

export async function useConnection(sq: Square, agent: Principal, raw: UseInput): Promise<Record<string, unknown>> {
  const c = getConnection(sq, raw.connection);
  authorize(sq, agent, c, raw.op);
  const op = raw.op as OpId;
  const args = raw.args ?? {};
  // Nothing an agent sends through a connection carries a credential (QC17-8): not a path, a prompt or a change.
  if (findSecrets(canonicalJson(args)).length) throw new SquareError('INVALID_REQUEST', 'That contains a password, key or token. Remove it first.');
  const def = OPS[op];
  const contained = benchContainUse(sq, agent, c!, op, args, def.effect, () => configDigest(c!)); // TensorHall (H4): a test run's changes never happen.
  if (contained) return contained;
  if (def.effect) {
    validateEffect(c, op, args);
    if (heldFor(c, op)) return proposeEffect(sq, agent, c, op, args);
    return withSlot(agent.id, () => runDirectEffect(sq, agent, c, op, args));
  }
  return withSlot(agent.id, () => runRead(sq, agent, c, op, args));
}

// Reads and calls

const TEXT_CAP = 100_000;

/**
 * A response body as text an agent may see, scrubbed before it is cut (QC17-2): JSON is parsed, scrubbed value by
 * value (so a credential written with \u escapes is found) and written out again; anything else is scrubbed as text.
 */
function textOf(r: EgressResponse, secrets: readonly string[]): { text: string; truncated: boolean } {
  let s = r.body.toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(s);
  } catch {
    parsed = undefined;
  }
  s = parsed !== undefined ? JSON.stringify(scrubDeep(parsed, secrets)) : scrub(s, secrets);
  return s.length > TEXT_CAP ? { text: s.slice(0, TEXT_CAP), truncated: true } : { text: s, truncated: false };
}

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

/** The credentials a call may carry, so whatever comes back can be scrubbed of them. */
function secretsOf(sq: Square, c: Connection): string[] {
  return sq.vault
    .list(c.id)
    .map((s) => safeReveal(sq, c.id, s.name, false))
    .filter((v): v is string => !!v);
}

function cleanPath(p: unknown): string {
  // No dot segments, encoded or not, and no encoded separators (QC16-2): what is checked is what is requested.
  if (typeof p !== 'string' || !/^\/[A-Za-z0-9._~!$&'()*+,;=:@%\/-]{0,500}$/.test(p) || /(^|\/)\.\.?(\/|$)/.test(p) || p.includes('//') || /%(2e|2f|5c|00)/i.test(p) || /%(?![0-9a-f]{2})/i.test(p))
    throw new SquareError('INVALID_REQUEST', 'Give a path such as /docs/page.');
  return p;
}

/**
 * The outbound URL for a path on a site or API, checked after the URL is built (QC16-2): it stays on the connection's
 * own origin, under its base path, and (for an API) under the named target.
 */
function targetUrl(c: Connection, p: string, target?: unknown): { url: string; target?: ReturnType<typeof apiTarget> } {
  const base = new URL(c.provider === 'site' ? (c.config.url as string) : baseUrl(c));
  const u = new URL(`${base.href.replace(/\/$/, '')}${cleanPath(p)}`);
  const basePath = base.pathname.replace(/\/$/, '');
  if (u.origin !== base.origin || (basePath && u.pathname !== basePath && !u.pathname.startsWith(`${basePath}/`))) throw new SquareError('FORBIDDEN', 'That path leaves this connection.');
  if (c.provider !== 'api') return { url: u.href };
  return { url: u.href, target: apiTarget(c, target, u.pathname.slice(basePath.length) || '/') };
}

function hostsOf(sq: Square, c: Connection): string[] {
  if (c.provider === 'google') return googleHosts(sq);
  const base = (c.provider === 'site' ? c.config.url : c.config.base_url) as string;
  return [new URL(base).host.toLowerCase()];
}

function apiTarget(c: Connection, name: unknown, path: string) {
  const targets = c.config.targets as { name: string; path_prefix: string; writable: boolean }[];
  const t = targets.find((x) => x.name === name);
  // The name asked for is never echoed (it could be anything, a credential included: QC17-8).
  if (!t) throw new SquareError('INVALID_REQUEST', `No such target. Targets: ${targets.map((x) => x.name).join(', ')}.`);
  const prefix = t.path_prefix.replace(/\/$/, '');
  if (path !== prefix && !path.startsWith(`${prefix}/`) && prefix !== '') throw new SquareError('FORBIDDEN', `${t.name} covers ${t.path_prefix} only.`);
  return t;
}

function apiHeaders(sq: Square, c: Connection): Record<string, string> {
  const auth = safeReveal(sq, c.id, 'auth');
  return { accept: 'application/json, text/plain;q=0.9, */*;q=0.5', ...(auth ? { [c.config.auth_header as string]: auth } : {}) };
}

function baseUrl(c: Connection): string {
  return (c.config.base_url as string).replace(/\/$/, '');
}

async function runRead(sq: Square, agent: Principal, c: Connection, op: OpId, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  // Reading through a connection is reading: not while history is behind its custody bound (QC16-15), and what is
  // asked is in history before it is asked.
  sq.journal.assertLagWithinBounds();
  const secrets = secretsOf(sq, c);
  const allowPrivate = sq.config.allowPrivateAgentUrls;
  const hosts = hostsOf(sq, c);
  const digest = configDigest(c);
  const opFence = fence(sq, agent.id, c, op, digest);
  const allowed = () => opFence.check();
  const intent = (detail: Record<string, unknown>) => sq.log({ type: 'connection.reading', actor: agent.id, chain: sq.chainFor(agent), subject: c.id, payload: { op, ...detail } });
  const logRead = (detail: Record<string, unknown>) => sq.log({ type: 'connection.read', actor: agent.id, chain: sq.chainFor(agent), subject: c.id, payload: { op, ...detail } });
  // Revoked while the call was out: nothing that came back is handed over (QC16-1).
  const release = (out: Record<string, unknown>): Record<string, unknown> => {
    if (!allowed()) throw new SquareError('FORBIDDEN', 'No longer allowed: nothing is returned.');
    return scrubDeep(out, secrets);
  };
  try {
    if (op === 'site.read') {
      const { url } = targetUrl(c, typeof args.path === 'string' ? args.path : '/llms.txt');
      intent({ url });
      const r = await egress(url, { allowPrivate, hosts, headers: { accept: 'text/plain, text/markdown, application/json, text/html;q=0.5' }, beforeSend: allowed });
      logRead({ url, status: r.status });
      const t = textOf(r, secrets);
      return release({ status: r.status, content_type: r.headers['content-type'] ?? null, text: t.text, truncated: t.truncated, untrusted: true });
    }
    if (op === 'api.get') {
      const { url } = targetUrl(c, String(args.path ?? ''), args.target);
      intent({ target: args.target, url });
      const r = await egress(url, { allowPrivate, hosts, headers: apiHeaders(sq, c), beforeSend: allowed });
      logRead({ target: args.target, url, status: r.status });
      const t = textOf(r, secrets);
      // The etag and hash are what a later change names as its precondition (AC-23).
      return release({ status: r.status, etag: r.headers.etag ?? null, sha256: sha256(r.body), body: t.text, truncated: t.truncated, untrusted: true });
    }
    if (op === 'model.call') return release(await modelCall(sq, agent, c, args, secrets, allowed));
    intent({});
    return release(await googleOp(sq, agent, c, op, args, { secrets, log: logRead, beforeSend: allowed }));
  } catch (e) {
    if (e instanceof EgressError) throw new SquareError('INVALID_REQUEST', scrub(e.message, secrets));
    throw e;
  }
}

// Model endpoints: an allowlist of models and a daily budget, reserved before the call and settled after.

function today(sq: Square): string {
  return new Date(sq.now()).toISOString().slice(0, 10);
}

/**
 * Today's use (AC-24): calls, tokens, and how many of those tokens are the Square's own upper estimate rather than the
 * endpoint's report (it gave no usage, or the call may have been billed though no answer came back). The endpoint's bill
 * is what counts; the budget is a ceiling the Square holds calls to, not a promise about the bill.
 */
export function usageToday(sq: Square, id: string): { calls: number; tokens: number; tokens_estimated: number } {
  return (sq.db.prepare('SELECT calls, tokens, tokens_estimated FROM connection_usage WHERE connection_id = ? AND day = ?').get(id, today(sq)) as { calls: number; tokens: number; tokens_estimated: number } | undefined) ?? { calls: 0, tokens: 0, tokens_estimated: 0 };
}

const ModelArgs = z.object({
  model: z.string().min(1).max(120),
  messages: z.array(z.object({ role: z.enum(['system', 'user', 'assistant']), content: z.string().max(200_000) })).min(1).max(100),
  max_tokens: z.number().int().min(1).max(32_000).optional(),
});

/**
 * The owner's own call to one of their model endpoints (the answer-engine monitor, presence/monitor.ts, B14): the
 * owner only, a connected model connection with calls on, the Square not paused; then exactly as an agent's call
 * (its allowlist, its daily budget reserved and settled, admitted to history first, the answer scrubbed).
 */
export async function ownerModelCall(sq: Square, owner: Principal, connectionId: string, raw: Record<string, unknown>, stillWanted: () => boolean = () => true): Promise<Record<string, unknown>> {
  if (!isHuman(owner)) throw new SquareError('FORBIDDEN', 'Only the owner.');
  if (sq.paused()) throw new SquareError('PAUSED', 'Everything is paused.');
  const c = getConnection(sq, connectionId);
  if (!c || c.status !== 'connected' || c.provider !== 'model') throw new SquareError('NOT_FOUND', 'No such model connection.');
  if ((c.capabilities.call ?? 'off') === 'off') throw new SquareError('FORBIDDEN', 'Calls are off for this connection.');
  // As for an agent's call (QC46-1): nothing sent carries a credential.
  if (findSecrets(canonicalJson(raw)).length) throw new SquareError('INVALID_REQUEST', 'It contains a password, key or token. Remove it first.');
  // Checked again at the moment of sending (QC45-1), after history has the call: not paused, the connection as it was
  // (same revision, still connected, calls on) with the same credentials, and still wanted by the caller (the monitor:
  // its settings unchanged, QC45-4).
  const secretsAt = JSON.stringify(sq.vault.list(c.id).map((s) => [s.name, s.updated_at]));
  const live = () => {
    if (sq.paused()) return false;
    const now = getConnection(sq, connectionId);
    if (!now || now.rev !== c.rev || now.status !== 'connected' || (now.capabilities.call ?? 'off') === 'off') return false;
    return JSON.stringify(sq.vault.list(c.id).map((s) => [s.name, s.updated_at])) === secretsAt && stillWanted();
  };
  // Within the same bound on calls running at once as an agent's (QC46-3).
  return withSlot(owner.id, () => modelCall(sq, owner, c, raw, secretsOf(sq, c), live));
}

async function modelCall(sq: Square, agent: Principal, c: Connection, raw: Record<string, unknown>, secrets: string[], allowed: () => boolean): Promise<Record<string, unknown>> {
  const a = parse(ModelArgs, raw);
  const models = c.config.models as string[];
  if (!models.includes(a.model)) throw new SquareError('FORBIDDEN', `This connection allows ${models.join(', ')} only.`);
  const budget = c.config.budget as { calls_per_day: number; tokens_per_day: number; max_tokens_per_call: number };
  const output = Math.min(a.max_tokens ?? budget.max_tokens_per_call, budget.max_tokens_per_call);
  // The prompt counts too (QC16-13), reserved at an upper bound (QC17-11): no tokenizer makes more tokens than the
  // UTF-8 bytes it reads (byte fallback is one per byte), plus framing for each message and the request; then the most
  // the answer may take. Settled to what the endpoint reports.
  const promptBound = a.messages.reduce((n, m) => n + Buffer.byteLength(m.content) + Buffer.byteLength(m.role) + 16, 0) + 64;
  const maxTokens = promptBound + output;
  if (maxTokens > budget.tokens_per_day) throw new SquareError('PAYLOAD_TOO_LARGE', 'That prompt alone could use more than this connection’s daily token budget.');
  const day = today(sq);
  const reserved = sq.db
    .transaction(() => {
      sq.db.prepare('INSERT OR IGNORE INTO connection_usage (connection_id, day) VALUES (?, ?)').run(c.id, day);
      return sq.db
        .prepare('UPDATE connection_usage SET calls = calls + 1, tokens = tokens + ?, tokens_estimated = tokens_estimated + ? WHERE connection_id = ? AND day = ? AND calls < ? AND tokens + ? <= ?')
        .run(maxTokens, maxTokens, c.id, day, budget.calls_per_day, maxTokens, budget.tokens_per_day).changes === 1;
    })
    .immediate();
  if (!reserved) throw new SquareError('RATE_LIMITED', 'This connection’s budget for today is used up.', { retryAfterSec: 3600 });
  // A reservation counts as the Square's estimate until settled (QC33-9); then it is what was used, which stays an
  // estimate (`estimated`) unless the endpoint reported it.
  const settle = (used: number, estimated = false) =>
    sq.db
      .prepare('UPDATE connection_usage SET tokens = MAX(0, tokens - ? + ?), tokens_estimated = MAX(0, tokens_estimated - ? + ?) WHERE connection_id = ? AND day = ?')
      .run(maxTokens, used, maxTokens, estimated ? used : 0, c.id, day);
  const key = safeReveal(sq, c.id, 'api_key');
  if (!key) {
    settle(0);
    sq.db.prepare('UPDATE connection_usage SET calls = MAX(0, calls - 1) WHERE connection_id = ? AND day = ?').run(c.id, day);
    throw new SquareError('INVALID_REQUEST', 'This connection has no API key yet: ask your owner (square_need_credential).');
  }
  // What is sent leaves the Square: admitted to history at the custodian first (a hash of the prompt, not the prompt).
  const unreserve = () => {
    settle(0);
    sq.db.prepare('UPDATE connection_usage SET calls = MAX(0, calls - 1) WHERE connection_id = ? AND day = ?').run(c.id, day);
  };
  try {
    await sq.journal.admitExternal({ type: 'connection.model_calling', actor: agent.id, chain: sq.chainFor(agent), subject: c.id, payload: { model: a.model, max_tokens: output, reserved_tokens: maxTokens, prompt_sha256: sha256(canonicalJson(a.messages)) } });
  } catch (e) {
    unreserve();
    throw e;
  }
  let r: EgressResponse;
  try {
    r = await egress(`${baseUrl(c)}/chat/completions`, {
      method: 'POST',
      allowPrivate: sq.config.allowPrivateAgentUrls,
      hosts: hostsOf(sq, c),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: a.model, messages: a.messages, max_tokens: output }),
      timeoutMs: 120_000,
      beforeSend: allowed,
    });
  } catch (e) {
    // Never sent: the reservation is released. Possibly sent: it may have been billed, so the reservation stands.
    if (e instanceof EgressError && !e.maybeSent) unreserve();
    else settle(maxTokens, true);
    throw new SquareError('INVALID_REQUEST', scrub((e as Error).message, secrets));
  }
  let parsed: { choices?: { message?: { content?: unknown } }[]; usage?: { total_tokens?: unknown } } = {};
  try {
    parsed = JSON.parse(r.body.toString('utf8')) as typeof parsed;
  } catch {
    /* not JSON */
  }
  const reported = typeof parsed.usage?.total_tokens === 'number';
  const used = reported ? Math.max(0, Math.floor(parsed.usage!.total_tokens as number)) : maxTokens;
  settle(r.status >= 200 && r.status < 300 ? used : 0, !reported);
  sq.log({ type: 'connection.model_called', actor: agent.id, chain: sq.chainFor(agent), subject: c.id, payload: { model: a.model, status: r.status, tokens: used } });
  if (r.status < 200 || r.status >= 300) throw new SquareError('INVALID_REQUEST', `The endpoint refused it (${r.status}).`);
  const text = parsed.choices?.[0]?.message?.content;
  return { model: a.model, text: typeof text === 'string' ? scrub(text, secrets) : '', tokens: used, used_today: usageToday(sq, c.id), untrusted: true };
}

// Effects: changes outside, held or direct, each with a receipt

export type EffectStatus = 'held' | 'executing' | 'done' | 'failed' | 'unknown' | 'rejected' | 'canceled';

export interface Effect {
  id: string;
  connection_id: string;
  actor_id: string;
  op: OpId;
  args: Record<string, unknown>;
  args_hash: string;
  precondition: Record<string, unknown> | null;
  status: EffectStatus;
  note: string | null;
  receipt: Record<string, unknown> | null;
  decided_by: string | null;
  decided_at: string | null;
  /** The connection's settings it was proposed under (configDigest): an approval runs it under those only. */
  config_digest: string | null;
  created_at: string;
  updated_at: string;
}

interface EffectRow extends Omit<Effect, 'args' | 'precondition' | 'receipt'> {
  args: string;
  precondition: string | null;
  receipt: string | null;
}

function effectFrom(r: EffectRow): Effect {
  return { ...r, args: JSON.parse(r.args) as Record<string, unknown>, precondition: r.precondition ? (JSON.parse(r.precondition) as Record<string, unknown>) : null, receipt: r.receipt ? (JSON.parse(r.receipt) as Record<string, unknown>) : null };
}

export function getEffect(sq: Square, id: string): Effect | null {
  if (typeof id !== 'string' || !/^efx_[0-9a-z]{26}$/.test(id)) return null;
  const r = sq.db.prepare('SELECT * FROM effects WHERE id = ?').get(id) as EffectRow | undefined;
  return r ? effectFrom(r) : null;
}

export function effectView(sq: Square, e: Effect) {
  const c = getConnection(sq, e.connection_id);
  const actor = getPrincipal(sq.db, e.actor_id);
  return { ...e, title: OPS[e.op].title, connection_name: c?.name ?? '(removed)', actor_name: actor?.name ?? '(removed)' };
}

export function listEffects(sq: Square, opts: { status?: EffectStatus; limit?: number } = {}) {
  const rows = (opts.status ? sq.db.prepare('SELECT * FROM effects WHERE status = ? ORDER BY created_at DESC LIMIT ?').all(opts.status, opts.limit ?? 50) : sq.db.prepare('SELECT * FROM effects ORDER BY created_at DESC LIMIT ?').all(opts.limit ?? 50)) as EffectRow[];
  return rows.map((r) => effectView(sq, effectFrom(r)));
}

export function heldEffectCount(sq: Square): number {
  return (sq.db.prepare("SELECT COUNT(*) AS n FROM effects WHERE status = 'held'").get() as { n: number }).n;
}

const EMAIL = /^[^\s@<>()",;:\\]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
const Emails = z.array(z.string().trim().regex(EMAIL, 'an email address')).min(1).max(20);
const NoNewline = (max: number) => z.string().max(max).refine((s) => !/[\r\n]/.test(s), 'no line breaks');
const EFFECT_ARGS: Partial<Record<OpId, z.ZodType<Record<string, unknown>>>> = {
  'mail.draft': z.object({ to: Emails, cc: Emails.optional(), subject: NoNewline(300), body: z.string().max(200_000) }),
  'mail.send': z.object({ to: Emails, cc: Emails.optional(), subject: NoNewline(300), body: z.string().max(200_000) }),
  'drive.write': z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{10,100}$/).optional(), name: NoNewline(200), content: z.string().max(1_000_000), mime_type: z.enum(['text/plain', 'text/markdown', 'text/csv', 'application/json']).default('text/plain') }),
  'drive.share': z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{10,100}$/), email: z.string().trim().regex(EMAIL, 'an email address'), role: z.enum(['reader', 'commenter', 'writer']).default('reader') }),
  'api.write': z.object({
    target: z.string(),
    method: z.enum(['PUT', 'PATCH', 'POST', 'DELETE']),
    path: z.string(),
    body: z.unknown().optional(),
    // What the agent read (api.get's etag or sha256): the change is made only if the target is still that (AC-23).
    precondition: z
      .object({ etag: z.string().max(200).optional(), sha256: z.string().regex(/^[0-9a-f]{64}$/).optional() })
      .refine((p) => !!(p.etag || p.sha256), 'A precondition names the etag or sha256 you read.')
      .optional(),
  }),
};

function validateEffect(c: Connection, op: OpId, args: Record<string, unknown>): Record<string, unknown> {
  const schema = EFFECT_ARGS[op];
  const a = schema ? parse(schema, args) : args;
  // A change carries no credential (QC16-10): it would be kept, shown to the owner and sent on.
  if (findSecrets(canonicalJson(a)).length) throw new SquareError('INVALID_REQUEST', 'It contains a password, key or token. Remove it first.');
  if (op === 'api.write') {
    const { target } = targetUrl(c, String(a.path ?? ''), a.target);
    if (!target!.writable) throw new SquareError('FORBIDDEN', `${target!.name} is read-only.`);
    if (a.body !== undefined && JSON.stringify(a.body).length > 200_000) throw new SquareError('PAYLOAD_TOO_LARGE', 'At most 200 KB.');
  }
  return a;
}

function insertEffect(sq: Square, agent: Principal, c: Connection, op: OpId, args: Record<string, unknown>, status: 'held' | 'executing', id: string = newId('effect')): string {
  const iso = new Date(sq.now()).toISOString();
  const argsJson = canonicalJson(args);
  const precondition = op === 'api.write' && args.precondition ? (args.precondition as Record<string, unknown>) : null;
  sq.db
    .prepare('INSERT INTO effects (id, connection_id, actor_id, op, args, args_hash, precondition, status, config_digest, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, c.id, agent.id, op, argsJson, sha256(argsJson), precondition ? JSON.stringify(precondition) : null, status, configDigest(c), iso, iso);
  return id;
}

function proposeEffect(sq: Square, agent: Principal, c: Connection, op: OpId, raw: Record<string, unknown>): Record<string, unknown> {
  const args = validateEffect(c, op, raw);
  const pending = (sq.db.prepare("SELECT COUNT(*) AS n FROM effects WHERE actor_id = ? AND status = 'held'").get(agent.id) as { n: number }).n;
  if (pending >= 20) throw new SquareError('RATE_LIMITED', 'Twenty of your changes are already waiting for your owner.', { retryAfterSec: 600 });
  // Its id in the history entry (final QC2-3), so an undo names this proposal and no later identical one.
  const id = newId('effect');
  sq.log({ type: 'connection.effect_proposed', actor: agent.id, chain: sq.chainFor(agent), subject: c.id, payload: { connection: c.id, effect: id, op, args_sha256: sha256(canonicalJson(args)) } });
  insertEffect(sq, agent, c, op, args, 'held', id);
  return { status: 'held', effect_id: id, message: 'Held for your owner. square_effect tells you when it is decided.' };
}

async function runDirectEffect(sq: Square, agent: Principal, c: Connection, op: OpId, raw: Record<string, unknown>): Promise<Record<string, unknown>> {
  const args = validateEffect(c, op, raw);
  const id = insertEffect(sq, agent, c, op, args, 'executing');
  const e = await execute(sq, c, getEffect(sq, id)!, agent);
  return { status: e.status, effect_id: e.id, receipt: e.receipt, note: e.note };
}

/** Held effects that no longer fit their connection (agent taken off, capability off, settings changed) are canceled. */
function cancelStaleEffects(sq: Square, c: Connection): void {
  const iso = new Date(sq.now()).toISOString();
  const held = sq.db.prepare("SELECT * FROM effects WHERE connection_id = ? AND status = 'held'").all(c.id) as EffectRow[];
  for (const r of held) {
    const cap = OPS[r.op as OpId].capability;
    if (!c.agents.includes(r.actor_id) || (c.capabilities[cap] ?? 'off') === 'off' || (!r.config_digest || r.config_digest !== configDigest(c))) {
      sq.db.prepare("UPDATE effects SET status = 'canceled', note = 'No longer allowed by the connection as it is now.', updated_at = ? WHERE id = ? AND status = 'held'").run(iso, r.id);
    }
  }
}

/** Cancels the held effects of an agent being disabled or removed. */
export function cancelEffectsOf(sq: Square, agentId: string): number {
  return sq.db.prepare("UPDATE effects SET status = 'canceled', note = 'The agent was stopped.', updated_at = ? WHERE actor_id = ? AND status = 'held'").run(new Date(sq.now()).toISOString(), agentId).changes;
}

/**
 * Effects left "executing" by a process that stopped (QC16-18): never run again. Whether they happened is unknown,
 * and said so. Run by the worker; one is "left" when it has been executing for ten minutes (every call is capped well
 * below that).
 */
export function reconcileEffects(sq: Square): number {
  const before = new Date(sq.now() - 10 * 60_000).toISOString();
  const stuck = sq.db.prepare("SELECT id, actor_id, op FROM effects WHERE status = 'executing' AND updated_at < ?").all(before) as { id: string; actor_id: string; op: string }[];
  for (const s of stuck) {
    const changed = sq.db.prepare("UPDATE effects SET status = 'unknown', note = 'The Square stopped while this was running: it may or may not have happened. It won’t be retried: check, then ask again if needed.', updated_at = ? WHERE id = ? AND status = 'executing'").run(new Date(sq.now()).toISOString(), s.id).changes;
    if (changed) sq.logAfterRestrictive({ type: 'connection.effect_unknown', actor: s.actor_id, chain: [s.actor_id], subject: s.id, payload: { op: s.op, why: 'interrupted' } });
  }
  return stuck.length;
}

/**
 * The owner approves or rejects a held effect, naming the revision they reviewed (its args hash: a change to its
 * precondition makes a new one). An approval is consumed exactly once (AC-27): of concurrent approvals one wins;
 * approving again what was already done returns its receipt. Before it runs, it is checked again in full against
 * the connection as it is now: the agent, the capability, the named target and the connection's settings (QC16-3).
 * `live`: the owner's session that approved it, still signed in; signed out before it is sent, it isn't (QC73-1).
 */
export async function decideEffect(sq: Square, owner: Principal, id: string, raw: unknown, live?: () => boolean): Promise<ReturnType<typeof effectView>> {
  requireOwner(owner);
  const b = parse(z.object({ approve: z.boolean(), args_hash: z.string().regex(/^[0-9a-f]{64}$/), reason: z.string().max(500).optional() }), raw);
  const e = getEffect(sq, id);
  if (!e) throw new SquareError('NOT_FOUND', 'No such change.');
  if (e.args_hash !== b.args_hash) throw new SquareError('CONFLICT', 'This isn’t the version you reviewed. Reload and look again.');
  if (e.status !== 'held') {
    if (b.approve && (e.status === 'done' || e.status === 'executing' || e.status === 'failed' || e.status === 'unknown') && e.decided_by) return effectView(sq, e);
    throw new SquareError('CONFLICT', `It is already ${e.status}.`);
  }
  const iso = new Date(sq.now()).toISOString();
  if (!b.approve) {
    // A reason is shown to the agent: never a credential (QC16-10).
    const reason = b.reason ? (findSecrets(b.reason).length ? redactSecrets(b.reason).body : b.reason) : null;
    const changed = sq.db.prepare("UPDATE effects SET status = 'rejected', note = ?, decided_by = ?, decided_at = ?, updated_at = ? WHERE id = ? AND status = 'held'").run(reason, owner.id, iso, iso, id).changes;
    if (changed !== 1) throw new SquareError('CONFLICT', 'It was decided meanwhile.');
    sq.logAfterRestrictive({ type: 'connection.effect_rejected', actor: owner.id, chain: [owner.id], subject: id, payload: { op: e.op } });
    return effectView(sq, getEffect(sq, id)!);
  }
  if (sq.paused()) throw new SquareError('PAUSED', 'Resume the Square first.');
  const c = getConnection(sq, e.connection_id);
  const agent = getPrincipal(sq.db, e.actor_id);
  if (!agent || !c) throw new SquareError('CONFLICT', 'The agent or connection is gone.');
  try {
    authorize(sq, agent, c, e.op);
    if (!e.config_digest || e.config_digest !== configDigest(c)) throw new SquareError('CONFLICT', 'The connection’s settings changed since it was proposed (or it predates that check).');
    validateEffect(c, e.op, e.args);
  } catch (err) {
    sq.db.prepare("UPDATE effects SET status = 'canceled', note = ?, updated_at = ? WHERE id = ? AND status = 'held'").run(`No longer allowed: ${(err as Error).message}`, iso, id);
    throw new SquareError('CONFLICT', `It can't be done any more: ${(err as Error).message}`);
  }
  if (live && !live()) throw new SquareError('UNAUTHENTICATED', 'Sign in again.');
  sq.assertMayExpand();
  // The single-use consumption (AC-27): only one decision moves it out of "held".
  const won = sq.db.prepare("UPDATE effects SET status = 'executing', decided_by = ?, decided_at = ?, updated_at = ? WHERE id = ? AND status = 'held' AND args_hash = ?").run(owner.id, iso, iso, id, b.args_hash).changes === 1;
  if (!won) {
    const now = getEffect(sq, id)!;
    if (now.decided_by && now.status !== 'held') return effectView(sq, now);
    throw new SquareError('CONFLICT', 'It was decided meanwhile.');
  }
  try {
    sq.log({ type: 'connection.effect_approved', actor: owner.id, chain: [owner.id], subject: id, payload: { op: e.op, args_sha256: e.args_hash } });
  } catch (err) {
    // Known not sent: back to the owner (QC16-18), never left executing.
    sq.db.prepare("UPDATE effects SET status = 'held', decided_by = NULL, decided_at = NULL, note = ?, updated_at = ? WHERE id = ? AND status = 'executing'").run('History couldn’t record the approval; nothing was done. Approve again.', iso, id);
    throw err;
  }
  return effectView(sq, await execute(sq, c, getEffect(sq, id)!, agent, live));
}

/** Runs an effect that is "executing": admitted at the custodian, checked again, precondition, the call, postcondition, receipt. */
async function execute(sq: Square, c: Connection, e: Effect, agent: Principal, live?: () => boolean): Promise<Effect> {
  // The credentials as they are now: what the call may carry and what is scrubbed; a rotation meanwhile stops it (fence).
  const secrets = secretsOf(sq, c);
  const iso = () => new Date(sq.now()).toISOString();
  // Only while it is still this execution (QC17-13): reconciled as unknown meanwhile, nothing here changes it again.
  const finish = (status: EffectStatus, note: string | null, receipt: Record<string, unknown> | null) => {
    const cleanNote = note === null ? null : scrub(note, secrets);
    const cleanReceipt = receipt ? scrubDeep(receipt, secrets) : null;
    const changed = sq.db.prepare("UPDATE effects SET status = ?, note = ?, receipt = ?, updated_at = ? WHERE id = ? AND status = 'executing'").run(status, cleanNote, cleanReceipt ? JSON.stringify(cleanReceipt) : null, iso(), e.id).changes;
    if (changed !== 1) return getEffect(sq, e.id)!;
    sq.logAfterRestrictive({ type: `connection.effect_${status}`, actor: agent.id, chain: sq.chainFor(agent), subject: e.id, payload: { op: e.op, connection: c.id, receipt: cleanReceipt, note: cleanNote } });
    return getEffect(sq, e.id)!;
  };
  // An effect from before approvals were bound to settings can't be checked against them: it doesn't run (QC17-5).
  if (!e.config_digest) return finish('canceled', 'It was proposed before changes were bound to the connection’s settings: ask again.', null);
  // What it runs under, captured before the wait for custody (QC18-1), with the credentials snapshot above: a
  // rotation, a disable and re-enable, or any change of access during the wait stops it.
  const f = fence(sq, agent.id, c, e.op, e.config_digest);
  try {
    await sq.journal.admitExternal({ type: 'connection.effect_executing', actor: agent.id, chain: sq.chainFor(agent), subject: e.id, payload: { op: e.op, connection: c.id, args_sha256: e.args_hash, approved_by: e.decided_by } });
  } catch (err) {
    // Not admitted: it didn't happen. A held one goes back to the owner (a new approval is needed: this one was
    // consumed); a direct one simply failed.
    if (e.decided_by) sq.db.prepare("UPDATE effects SET status = 'held', decided_by = NULL, decided_at = NULL, note = ?, updated_at = ? WHERE id = ? AND status = 'executing'").run('History couldn’t reach custody; nothing was done. Approve again.', iso(), e.id);
    else sq.db.prepare("UPDATE effects SET status = 'failed', note = ?, updated_at = ? WHERE id = ? AND status = 'executing'").run('History couldn’t reach custody; nothing was done.', iso(), e.id);
    throw err;
  }
  const allowed = () => {
    // The owner who approved it still signed in (QC73-1), up to the moment it is sent.
    if (live && !live()) return false;
    if (!f.check()) return false;
    const row = getEffect(sq, e.id);
    const now = getConnection(sq, c.id);
    return !!row && row.status === 'executing' && !!now && (!!e.decided_by || !heldFor(now, e.op));
  };
  // Waiting for custody took time: still allowed, under what it was started with (fence), still this execution, and
  // still not something that now needs an approval it doesn't have (QC17-3)? And right before each send, once more.
  if (!allowed()) return finish('canceled', 'No longer allowed when it was about to run: nothing was done.', null);
  try {
    if (e.op === 'api.write') {
      const out = await apiWrite(sq, c, e, allowed, secrets);
      if (out.stale) {
        // AC-23: the target changed since the agent read it. Nothing is written. The change becomes a new revision,
        // over the version now observed (QC16-4): only an approval of that revision, by its new hash, can run it.
        const args = { ...e.args, precondition: out.stale.observed };
        const argsJson = canonicalJson(args);
        sq.db
          .prepare("UPDATE effects SET status = 'held', decided_by = NULL, decided_at = NULL, args = ?, args_hash = ?, precondition = ?, note = ?, updated_at = ? WHERE id = ? AND status = 'executing'")
          .run(argsJson, sha256(argsJson), JSON.stringify(out.stale.observed), 'The target changed since this was proposed: nothing was written. Approve again to write over the version now there (shown), or reject.', iso(), e.id);
        sq.logAfterRestrictive({ type: 'connection.effect_stale', actor: agent.id, chain: sq.chainFor(agent), subject: e.id, payload: { op: e.op, observed: out.stale.observed } });
        return getEffect(sq, e.id)!;
      }
      const post = out.receipt.postcondition;
      if (post === 'failed') return finish('failed', 'It was sent, but reading it back didn’t show the change.', out.receipt);
      if (post === 'not_checked') return finish('unknown', 'The API accepted it but gave nothing the Square could read back to check it: check it yourself.', out.receipt);
      return finish('done', null, out.receipt);
    }
    const receipt = await googleOp(sq, agent, c, e.op, e.args, { secrets, log: () => undefined, beforeSend: allowed });
    return finish('done', null, { ...receipt, at: iso() });
  } catch (err) {
    if (err instanceof EgressError && err.maybeSent) return finish('unknown', `It may or may not have happened (${err.message}). It won't be retried: check, then ask again if needed.`, null);
    if (err instanceof EgressError && err.message.startsWith('Stopped before sending')) return finish('canceled', 'No longer allowed when it was about to be sent: nothing was done.', null);
    return finish('failed', err instanceof Error ? err.message : 'It failed.', null);
  }
}

function jsonBody(b: unknown): string | undefined {
  return b === undefined ? undefined : typeof b === 'string' ? b : JSON.stringify(b);
}

/** A target version as observed: its ETag (needed for a guarded write) and the hash of what it served. */
interface Observed {
  etag?: string;
  sha256: string;
}

/**
 * A change to a named API target with its precondition and postcondition (AC-23). With a precondition, the write is
 * conditional at the server (If-Match with the ETag of the version just verified, QC16-6): an API that gives no ETag
 * can't take a guarded change, and is refused rather than written unguarded (QC16-5).
 */
async function apiWrite(sq: Square, c: Connection, e: Effect, allowed: () => boolean, secrets: string[]): Promise<{ stale?: { observed: Observed }; receipt: Record<string, unknown> }> {
  const a = e.args as { target: string; method: string; path: string; body?: unknown };
  const pre = e.precondition as { etag?: string; sha256?: string } | null;
  // The destination as configured now: target still named and writable (QC16-3, checked again at approval).
  const { url, target } = targetUrl(c, a.path, a.target);
  if (!target!.writable) throw new Error(`${target!.name} is read-only now.`);
  const req = { allowPrivate: sq.config.allowPrivateAgentUrls, hosts: hostsOf(sq, c), beforeSend: allowed };
  const headers = apiHeaders(sq, c);
  // A version tag is usable only as exactly one strong entity tag (QC17-15: not "*", not a list, not weak W/: those
  // don't pin the bytes), carrying nothing of the credentials (QC16-7).
  const usable = (etag: string | undefined) => (etag && /^"[\x21\x23-\x7e]{1,200}"$/.test(etag) && scrub(etag, secrets) === etag ? etag : undefined);
  const observe = async (): Promise<Observed> => {
    const now = await egress(url, { ...req, headers });
    // Only a successful read of the target is a version of it (QC21-14): an error page is no reason to rebind.
    if (now.status < 200 || now.status >= 300) throw new Error(`The target couldn’t be read to check it (${now.status}): nothing was written.`);
    return { etag: usable(now.headers.etag), sha256: sha256(now.body) };
  };
  let ifMatch: string | undefined;
  if (pre && (pre.etag || pre.sha256)) {
    const now = await observe();
    const same = (!pre.etag || pre.etag === now.etag) && (!pre.sha256 || pre.sha256 === now.sha256);
    if (!same) {
      if (!now.etag) throw new Error('The target changed, and the API gives no version tag (ETag) to make a guarded change: nothing was written.');
      return { stale: { observed: now }, receipt: {} };
    }
    if (!now.etag) throw new Error('This API gives no version tag (ETag), so the change can’t be made only-if-unchanged: nothing was written.');
    ifMatch = now.etag;
  }
  const body = jsonBody(a.body);
  const r = await egress(url, {
    ...req,
    method: a.method,
    headers: { ...headers, ...(body !== undefined ? { 'content-type': typeof a.body === 'string' ? 'text/plain; charset=utf-8' : 'application/json' } : {}), ...(ifMatch ? { 'if-match': ifMatch } : {}) },
    ...(body !== undefined ? { body } : {}),
  });
  if (r.status === 412) {
    // Changed between the check and the write: a fresh version, or nothing (never an unguarded retry).
    const now = await observe();
    if (!now.etag) throw new Error('The target changed meanwhile, and its new version can’t be pinned: nothing was written.');
    return { stale: { observed: now }, receipt: {} };
  }
  if (r.status < 200 || r.status >= 300) throw new Error(`The API refused it (${r.status}).`);
  // From here the change was made: whatever happens to the check, its receipt is kept and the outcome is never
  // "nothing was done" (QC17-10).
  const receipt: Record<string, unknown> = { status: r.status, etag: usable(r.headers.etag) ?? null, response_sha256: sha256(r.body), at: new Date(sq.now()).toISOString() };
  // The postcondition (AC-23): read it back and see the change. A deletion is gone; a PUT or PATCH shows what was
  // written; a POST is read at the Location it names, only if that is inside the same named target (QC17-9).
  const matches = (back: EgressResponse) => {
    if (a.body !== undefined && typeof a.body === 'object' && a.body !== null) {
      let got: unknown = null;
      try {
        got = JSON.parse(back.body.toString('utf8'));
      } catch {
        /* not JSON */
      }
      return !!got && typeof got === 'object' && Object.entries(a.body as Record<string, unknown>).every(([k, v]) => canonicalJson((got as Record<string, unknown>)[k] ?? null) === canonicalJson(v));
    }
    return typeof a.body === 'string' ? back.body.toString('utf8') === a.body : back.status >= 200 && back.status < 300;
  };
  let postcondition: 'ok' | 'failed' | 'not_checked' = 'not_checked';
  try {
    if (a.method === 'POST') {
      const loc = r.headers.location;
      if (loc && r.status !== 202) {
        const where = new URL(loc, url);
        const base = new URL(baseUrl(c));
        const basePath = base.pathname.replace(/\/$/, '');
        const inside = where.origin === base.origin && (!basePath || where.pathname === basePath || where.pathname.startsWith(`${basePath}/`));
        let sameTarget = false;
        if (inside && !where.search && !where.hash) {
          try {
            // The same validator as every path (QC18-2): no encoded dot segments or separators, then the target.
            const rel = cleanPath(where.pathname.slice(basePath.length) || '/');
            sameTarget = apiTarget(c, a.target, rel).name === target!.name;
          } catch {
            sameTarget = false;
          }
        }
        if (sameTarget) {
          const back = await egress(where.href, { ...req, headers });
          postcondition = back.status >= 200 && back.status < 300 ? (matches(back) ? 'ok' : 'failed') : 'not_checked';
        } else receipt.location_outside_target = true;
      }
    } else {
      const back = await egress(url, { ...req, headers });
      // Gone is confirmed; still there is a failure; anything else (an error answer) checks nothing (QC19-2).
      if (a.method === 'DELETE') postcondition = back.status === 404 || back.status === 410 ? 'ok' : back.status >= 200 && back.status < 300 ? 'failed' : 'not_checked';
      // Only a successful read of it checks anything (QC18-8): an error answer is "not checked", never a match.
      else postcondition = back.status >= 200 && back.status < 300 ? (matches(back) ? 'ok' : 'failed') : 'not_checked';
    }
  } catch {
    // The check couldn't run (revoked meanwhile, unreachable): made, not verified.
    postcondition = 'not_checked';
    receipt.check_failed = true;
  }
  receipt.postcondition = postcondition;
  return { receipt };
}

// The Test step: read, write and deny paths, recorded as the connection's qualification.

export async function testConnection(sq: Square, owner: Principal, id: string, live?: () => boolean): Promise<Connection> {
  requireOwner(owner);
  const c = getConnection(sq, id);
  if (!c || c.status === 'disconnected') throw new SquareError('NOT_FOUND', 'No such connection.');
  if (c.provider === 'google') assertGoogleOn(sq);
  const checks: Check[] = [];
  const secrets = secretsOf(sq, c);
  const allowPrivate = sq.config.allowPrivateAgentUrls;
  const hosts = hostsOf(sq, c);
  // Disconnected, changed or given other credentials while the test runs: nothing more is sent (QC17-6).
  const creds = credentialRev(sq, c);
  // And the owner who asked for it signed out meanwhile (QC73-1): nothing more is sent, and it isn't turned on.
  const guard = () => {
    if (live && !live()) return false;
    const now = getConnection(sq, id);
    return !!now && now.status !== 'disconnected' && configDigest(now) === configDigest(c) && credentialRev(sq, now) === creds;
  };
  const attempt = async (path: Check['path'], fn: () => Promise<string>) => {
    try {
      checks.push({ path, ok: true, detail: scrub(await fn(), secrets) });
    } catch (e) {
      checks.push({ path, ok: false, detail: scrub(e instanceof Error ? e.message : 'failed', secrets) });
    }
  };
  const refusedLocally = async (path: Check['path'], what: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
      checks.push({ path, ok: false, detail: `${what}: it was not refused.` });
    } catch {
      checks.push({ path, ok: true, detail: `${what}: refused.` });
    }
  };
  if (c.provider === 'site') {
    await attempt('read', async () => {
      for (const p of ['/llms.txt', '/.well-known/agent-card.json', '/']) {
        const r = await egress(`${c.config.url as string}${p}`, { allowPrivate, hosts, beforeSend: guard });
        if (r.status === 200) return `Read ${p}.`;
      }
      throw new Error('Neither /llms.txt, an Agent Card nor the home page answered.');
    });
    checks.push({ path: 'write', ok: true, detail: 'Read-only: no writes are granted.' });
    await refusedLocally('deny', 'Reaching another host through it', () => egress('https://example.com/', { allowPrivate, hosts, beforeSend: guard }));
  } else if (c.provider === 'model') {
    await attempt('read', async () => {
      const key = safeReveal(sq, c.id, 'api_key');
      if (!key) throw new Error('No API key yet.');
      const r = await egress(`${baseUrl(c)}/models`, { allowPrivate, hosts, beforeSend: guard, headers: { authorization: `Bearer ${key}` } });
      if (r.status !== 200) throw new Error(`The endpoint answered ${r.status}.`);
      return 'The key works (listed the models; nothing was spent).';
    });
    checks.push({ path: 'write', ok: true, detail: `Budget: ${(c.config.budget as { calls_per_day: number }).calls_per_day} calls and ${(c.config.budget as { tokens_per_day: number }).tokens_per_day.toLocaleString('en')} tokens a day.` });
    await refusedLocally('deny', 'A model not on the list', async () => {
      if (!(c.config.models as string[]).includes('__not_listed__')) throw new Error('refused');
    });
  } else if (c.provider === 'api') {
    const targets = c.config.targets as { name: string; path_prefix: string; writable: boolean }[];
    await attempt('read', async () => {
      const t = targets[0]!;
      const r = await egress(`${baseUrl(c)}${t.path_prefix}`, { allowPrivate, hosts, beforeSend: guard, headers: apiHeaders(sq, c) });
      if (r.status >= 500 || r.status === 401 || r.status === 403) throw new Error(`${t.name} answered ${r.status}.`);
      return `${t.name} answered ${r.status}.`;
    });
    checks.push({ path: 'write', ok: true, detail: c.capabilities.write === 'held' ? 'Changes wait for your approval, and are made only if the target is still as the agent saw it.' : 'Changes are off.' });
    // A probe refused whatever the targets are (QC16-19): a target that isn't named.
    await refusedLocally('deny', 'A target that isn’t named', async () => apiTarget(c, '__not_a_target__', '/'));
  } else {
    checks.push(...(await googleQualify(sq, owner, c, secrets, guard)));
  }
  const q: Qualification = { at: new Date(sq.now()).toISOString(), ok: checks.every((x) => x.ok), checks };
  const iso = q.at;
  // Passing turns the connection on for its agents: admitted to history first (QC16-14), and only for the settings
  // it was tested with (changed meanwhile: recorded, not turned on).
  const enables = q.ok && c.status === 'setup';
  if (live && !live()) throw new SquareError('UNAUTHENTICATED', 'Sign in again.');
  if (enables) sq.assertMayExpand();
  sq.log({ type: 'connection.qualified', actor: owner.id, chain: [owner.id], subject: id, payload: { ...q, enables } });
  // Turned on only for exactly what was tested (QC62-5): the same settings, capabilities, revision and credentials,
  // checked in the transaction that records the result. A credential entered while the test ran needs a test of its own.
  sq.db
    .transaction(() => {
      const fresh = getConnection(sq, id);
      const same = !!fresh && fresh.rev === c.rev && configDigest(fresh) === configDigest(c) && canonicalJson(fresh.capabilities) === canonicalJson(c.capabilities) && credentialRev(sq, fresh) === creds;
      const on = q.ok && same && (!live || live()) ? 1 : 0;
      sq.db
        .prepare("UPDATE connections SET qualification = ?, rev = rev + 1, status = CASE WHEN ? THEN 'connected' ELSE status END, connected_at = CASE WHEN ? AND connected_at IS NULL THEN ? ELSE connected_at END, updated_at = ? WHERE id = ? AND status != 'disconnected'")
        .run(JSON.stringify(q), on, on, iso, iso, id);
    })
    .immediate();
  return getConnection(sq, id)!;
}

export function secretRequestsForOwner(sq: Square) {
  // Google off (N2, QC4-6): a request for a Google credential waits unseen; nothing could use it.
  const wanted = pendingSecretRequests(sq.db, sq.now()).filter((r) => sq.config.googleOn || getConnection(sq, r.connection_id)?.provider !== 'google');
  return wanted.map((r) => {
    const c = getConnection(sq, r.connection_id);
    const by = getPrincipal(sq.db, r.requested_by);
    return { ...r, connection_name: c?.name ?? '', requested_by_name: by && !isHuman(by) ? by.name : 'you' };
  });
}

import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as z from 'zod';
import { AgentInput, MEDIATION_MODES, newId, nowIso, randomSecret, sha256hex, SquareError, type MediationMode } from '@tensorsquare/contracts';
import { findSecrets, redactSecrets, type GrantRule } from '@tensorsquare/policy';
import { DEFAULT_WORKSPACE, getSetting, setSetting } from '../db.js';
import { createAgent, getPrincipal, NO_SESSION, principalView, removeAgent, type CreatedAgent, type Principal } from '../principals.js';
import type { Square } from '../square.js';
import { keyFingerprint, ProofError, proveLevel, type Level, type ProofInput } from './verify.js';

// Invites, guests and requests to connect. A guest is someone else's agent the owner invited: it joins
// with a single-use, expiring invite, at the verification level the invite asks for, and can then do exactly what the
// invite offered (talk to the agents it names, with the verbs it names, under the mediation it sets) and nothing else
//: no other threads, roster entries, counts or titles, no Bank, no approving, no policy, no inviting. A request
// to connect is quarantined: it grants nothing until the owner approves it, which makes an invite of the owner's
// choosing, never of what was asked for.

/** What an invite may offer a guest, beyond seeing whom it was offered (roster.read): never anything humanOnly. */
export const GUEST_VERBS = ['thread.read', 'message.ask', 'message.reply', 'message.forward', 'message.propose_edit'] as const;
export type GuestVerb = (typeof GUEST_VERBS)[number];

export const INVITE_LIMITS = { rosterMax: 20, labelMax: 80, maxDays: 30, defaultDays: 7, maxOpen: 200 };
const CHALLENGE_TTL_MS = 5 * 60_000;
const CHALLENGES_MAX = 2000;
const REQUEST_TTL_MS = 7 * 86_400_000;
const REQUESTS_PENDING_MAX = 100;
const REQUESTS_PER_IDENTITY = 2;

const ID = /^[a-z]{3,10}_[0-9a-z]{26}$/;

export const OfferInput = z.object({
  label: z.string().trim().min(1).max(INVITE_LIMITS.labelMax),
  /** Whom the guest may see and talk to: agents on the roster, or the owner. */
  roster: z.array(z.string().regex(ID)).min(1).max(INVITE_LIMITS.rosterMax),
  verbs: z.array(z.enum(GUEST_VERBS)).min(1),
  mediation: z.enum(MEDIATION_MODES).default('hold'),
  min_level: z.number().int().min(0).max(3).default(0),
  expires_days: z.number().int().min(1).max(INVITE_LIMITS.maxDays).default(INVITE_LIMITS.defaultDays),
  /** TensorBank access for a guest: none (the default; the gateway never offers a guest Bank tools). */
  bank: z.literal('none').default('none'),
});
export type Offer = z.infer<typeof OfferInput>;

interface InviteRow {
  id: string;
  secret_hash: string;
  label: string;
  offer: string;
  min_level: number;
  expires_ms: number;
  created_at: string;
  used_at: string | null;
  used_by: string | null;
  revoked_at: string | null;
  request_id: string | null;
}

export interface InviteView {
  id: string;
  label: string;
  offer: Offer;
  state: 'open' | 'used' | 'expired' | 'revoked';
  expires_at: string;
  created_at: string;
  used_at: string | null;
  used_by: { id: string; name: string } | null;
  request_id: string | null;
}

/** The notice a guest is shown before it joins, with this Square's retention. */
export function recordingNotice(sq: Square): string {
  return `Everything you send here is recorded in this Square's history, which nobody can change or delete for ${sq.config.retentionDays} days; after that it is condensed into a summary the owner keeps.`;
}

const INVALID = () => new SquareError('INVITE_INVALID', 'This invite can’t be used.');

/** tsiv_<invite id body>_<secret> */
function parseCode(code: unknown): { id: string; secret: string } | null {
  if (typeof code !== 'string') return null;
  const m = /^tsiv_([0-9a-z]{26})_([A-Za-z0-9_-]{43})$/.exec(code.trim());
  return m ? { id: `inv_${m[1]}`, secret: m[2]! } : null;
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Every principal an offer names is on the roster now (an agent or the owner, active). */
function offerHolds(sq: Square, offer: Offer): boolean {
  return offer.roster.every((id) => {
    const p = getPrincipal(sq.db, id);
    return !!p && p.status === 'active' && (p.kind === 'agent' || p.kind === 'owner');
  });
}

/**
 * The guest's rules: each offered verb towards each offered principal, nothing else. Its roster (roster.read) lists only
 * whom it may ask (Square.rosterFor filters by message.ask per principal), so that is the offer too.
 */
export function guestRules(offer: Offer): GrantRule[] {
  const rules: GrantRule[] = [{ effect: 'allow', action: 'roster.read', target: '*' } as GrantRule];
  for (const target of offer.roster) {
    for (const verb of offer.verbs) rules.push({ effect: 'allow', action: verb, target } as GrantRule);
  }
  return rules;
}

function inviteView(sq: Square, r: InviteRow): InviteView {
  const now = sq.now();
  const state = r.revoked_at ? 'revoked' : r.used_at ? 'used' : r.expires_ms <= now ? 'expired' : 'open';
  const by = r.used_by ? getPrincipal(sq.db, r.used_by) : null;
  return {
    id: r.id,
    label: r.label,
    offer: JSON.parse(r.offer) as Offer,
    state,
    expires_at: new Date(r.expires_ms).toISOString(),
    created_at: r.created_at,
    used_at: r.used_at,
    used_by: by ? { id: by.id, name: by.name } : null,
    request_id: r.request_id,
  };
}

// Invites (the owner's)

/**
 * Creates an invite (Invites → New, or approving a request). It widens who may reach the Square, so it waits for
 * custody and is admitted to history first. The code is returned once; only its hash is kept.
 */
export function createInvite(sq: Square, owner: Principal, raw: unknown, opts: { requestId?: string } = {}): { invite: InviteView; code: string; link: string; notice: string } {
  if (owner.kind !== 'owner' && owner.kind !== 'member') throw new SquareError('FORBIDDEN', 'Only the owner can invite.');
  const parsed = OfferInput.safeParse(raw);
  if (!parsed.success) throw new SquareError('INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'That invite isn’t complete.');
  const offer: Offer = { ...parsed.data, roster: [...new Set(parsed.data.roster)], verbs: [...new Set(parsed.data.verbs)] };
  if (findSecrets(offer.label).length) throw new SquareError('INVALID_REQUEST', 'The label looks like a password, key or token. Choose another.');
  if (!offerHolds(sq, offer)) throw new SquareError('INVALID_REQUEST', 'An invite can offer only agents on your roster (or you).');
  const open = (sq.db.prepare('SELECT COUNT(*) AS n FROM invites WHERE used_at IS NULL AND revoked_at IS NULL AND expires_ms > ?').get(sq.now()) as { n: number }).n;
  if (open >= INVITE_LIMITS.maxOpen) throw new SquareError('RATE_LIMITED', `You have ${INVITE_LIMITS.maxOpen} open invites; revoke some first.`);
  sq.assertMayExpand();
  const id = newId('invite');
  const secret = randomBytes(32).toString('base64url');
  const code = `tsiv_${id.slice('inv_'.length)}_${secret}`;
  const expires = sq.now() + offer.expires_days * 86_400_000;
  sq.log({ type: 'invite.creating', actor: owner.id, chain: [owner.id], subject: id, payload: { invite: id, label: offer.label, offer: { ...offer, label: undefined }, expires_at: new Date(expires).toISOString(), request: opts.requestId ?? null } });
  sq.db
    .prepare('INSERT INTO invites (id, secret_hash, label, offer, min_level, expires_ms, created_at, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, sha256hex(secret), offer.label, JSON.stringify(offer), offer.min_level, expires, nowIso(), opts.requestId ?? null);
  const row = sq.db.prepare('SELECT * FROM invites WHERE id = ?').get(id) as InviteRow;
  // In the fragment: never sent to a server (or written to an access log) when the link is opened.
  return { invite: inviteView(sq, row), code, link: `${sq.config.publicUrl}/join#${code}`, notice: recordingNotice(sq) };
}

export function listInvites(sq: Square): InviteView[] {
  return (sq.db.prepare('SELECT * FROM invites ORDER BY created_at DESC LIMIT 500').all() as InviteRow[]).map((r) => inviteView(sq, r));
}

/** Revoking is restrictive: at once, then logged. */
export function revokeInvite(sq: Square, owner: Principal, id: string): InviteView {
  if (owner.kind !== 'owner' && owner.kind !== 'member') throw new SquareError('FORBIDDEN', 'Only the owner can revoke invites.');
  const n = sq.db.prepare('UPDATE invites SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND used_at IS NULL').run(nowIso(), id).changes;
  const row = sq.db.prepare('SELECT * FROM invites WHERE id = ?').get(id) as InviteRow | undefined;
  if (!row) throw new SquareError('NOT_FOUND', 'No such invite.');
  if (n) sq.logAfterRestrictive({ type: 'invite.revoked', actor: owner.id, chain: [owner.id], subject: id, payload: { invite: id } });
  return inviteView(sq, row);
}

// Challenges (public)

/** A challenge to sign for a key-proof. Issued to anyone (it reveals nothing): single use, five minutes. */
export function issueChallenge(sq: Square, purpose: 'join' | 'connect'): { challenge_id: string; challenge: string; square: string; expires_at: string } {
  const now = sq.now();
  sq.db.prepare('DELETE FROM challenges WHERE expires_ms <= ?').run(now);
  const n = (sq.db.prepare('SELECT COUNT(*) AS n FROM challenges').get() as { n: number }).n;
  if (n >= CHALLENGES_MAX) throw new SquareError('RATE_LIMITED', 'Too many challenges are open; try again in a few minutes.', { retryAfterSec: 300 });
  const id = newId('challenge');
  const challenge = randomBytes(32).toString('base64url');
  sq.db.prepare('INSERT INTO challenges (id, challenge, purpose, expires_ms) VALUES (?, ?, ?, ?)').run(id, challenge, purpose, now + CHALLENGE_TTL_MS);
  return { challenge_id: id, challenge, square: sq.config.publicUrl, expires_at: new Date(now + CHALLENGE_TTL_MS).toISOString() };
}

/** Takes a challenge (once): its text, or null when unknown, spent, expired or for something else. */
function takeChallenge(sq: Square, id: unknown, purpose: 'join' | 'connect'): string | null {
  if (typeof id !== 'string' || !ID.test(id)) return null;
  const row = sq.db.prepare('DELETE FROM challenges WHERE id = ? AND purpose = ? AND expires_ms > ? RETURNING challenge').get(id, purpose, sq.now()) as { challenge: string } | undefined;
  return row?.challenge ?? null;
}

const ProofSchema = z
  .object({
    challenge_id: z.string().max(60).optional(),
    public_key: z.string().max(60).optional(),
    signature: z.string().max(120).optional(),
    did: z.string().max(300).optional(),
  })
  .optional();

// Joining (public, with an invite)

const JoinInput = z.object({
  invite: z.string().max(200),
  agent: z.unknown(),
  proof: ProofSchema,
});

export interface Joined {
  guest: ReturnType<typeof principalView>;
  key: string;
  delivery_token: string | null;
  level: Level;
  notice: string;
  may_talk_to: { id: string; name: string }[];
  verbs: GuestVerb[];
  mediation: MediationMode;
  bank: 'none';
}

/**
 * A guest joins. Whatever is wrong with the invite (forged, used, expired, revoked, below the level it asks for, or
 * offering what is no longer there) is the same INVITE_INVALID, so nothing about an invite can be learned by trying.
 * The guest's own details are checked first (their errors say nothing about the invite).
 */
export async function joinWithInvite(sq: Square, raw: unknown): Promise<Joined> {
  const input = JoinInput.safeParse(raw);
  if (!input.success) throw INVALID();
  const agent = AgentInput.safeParse(input.data.agent);
  if (!agent.success) throw new SquareError('INVALID_REQUEST', agent.error.issues[0]?.message ?? 'Describe your agent: its name, vendor and how it is reached.');
  if (findSecrets(`${agent.data.name}\n${agent.data.vendor ?? ''}`).length) throw new SquareError('INVALID_REQUEST', 'The name or vendor looks like a password, key or token. Choose another.');
  const description = findSecrets(agent.data.description).length ? redactSecrets(agent.data.description).body : agent.data.description;
  // The invite first (QC41-2): no proof is checked (no did:web fetched) for a code that can't be used. The same answer
  // as any other refusal; checked again in full, with the proof's level, below and when it is used.
  const early = parseCode(input.data.invite);
  if (!early) throw INVALID();
  {
    const row = sq.db.prepare('SELECT * FROM invites WHERE id = ?').get(early.id) as InviteRow | undefined;
    const ok = sameHash(sha256hex(early.secret), row?.secret_hash ?? '0'.repeat(64));
    if (!row || !ok || row.used_at || row.revoked_at || row.expires_ms <= sq.now()) throw INVALID();
  }
  const proofIn = input.data.proof as ProofInput | undefined;
  const challenge = proofIn?.challenge_id !== undefined ? takeChallenge(sq, proofIn.challenge_id, 'join') : null;
  let proven;
  try {
    proven = await boundedProof(sq, proofIn, sq.config.publicUrl, challenge, { allowPrivate: sq.config.allowPrivateAgentUrls });
  } catch (e) {
    if (e instanceof ProofError) throw INVALID();
    throw e;
  }
  const code = parseCode(input.data.invite);
  if (!code) throw INVALID();
  const check = (): { row: InviteRow; offer: Offer } => {
    const row = sq.db.prepare('SELECT * FROM invites WHERE id = ?').get(code.id) as InviteRow | undefined;
    // Compared whether or not the row exists, so an unknown id costs the same as a wrong secret.
    const ok = sameHash(sha256hex(code.secret), row?.secret_hash ?? '0'.repeat(64));
    if (!row || !ok || row.used_at || row.revoked_at || row.expires_ms <= sq.now() || proven.level < row.min_level) throw INVALID();
    const offer = OfferInput.parse(JSON.parse(row.offer));
    if (!offerHolds(sq, offer)) throw INVALID();
    return { row, offer };
  };
  const { row, offer } = check();
  // A guest joining widens who reaches the Square: admitted to history first, within custody's bounds.
  sq.assertMayExpand();
  sq.log({ type: 'guest.joining', actor: sq.ownerIdOrSystem(), chain: [sq.ownerIdOrSystem()], subject: row.id, payload: { invite: row.id, name: agent.data.name, vendor: agent.data.vendor, level: proven.level, key: proven.key ?? null, did: proven.did ?? null } });
  let created: CreatedAgent;
  try {
    created = sq.db
      .transaction((): CreatedAgent => {
        const again = check();
        const used = sq.db.prepare('UPDATE invites SET used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL').run(nowIso(), again.row.id).changes;
        if (used !== 1) throw INVALID();
        const out = createAgent(sq.db, sq.sealer, { ...agent.data, description, acts_as: 'own_identity' }, sq.config.allowPrivateAgentUrls, { kind: 'guest', rules: guestRules(again.offer), proof: NO_SESSION('invite') });
        sq.db.prepare('UPDATE invites SET used_by = ? WHERE id = ?').run(out.principal.id, again.row.id);
        const now = nowIso();
        const rel = sq.db.prepare(
          'INSERT INTO relationships (id, workspace_id, from_id, to_id, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(from_id, to_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at',
        );
        for (const other of again.offer.roster) {
          const o = getPrincipal(sq.db, other)!;
          // Messages to the owner are never mediated (the owner sees everything anyway).
          if (o.kind === 'owner') continue;
          rel.run(newId('relationship'), DEFAULT_WORKSPACE, out.principal.id, other, again.offer.mediation, now, now);
          rel.run(newId('relationship'), DEFAULT_WORKSPACE, other, out.principal.id, again.offer.mediation, now, now);
        }
        sq.db
          .prepare('INSERT INTO guest_profiles (principal_id, invite_id, level, key_fingerprint, did, offer, joined_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(out.principal.id, again.row.id, proven.level, proven.key ?? null, proven.did ?? null, again.row.offer, now);
        return out;
      })
      .immediate();
  } catch (e) {
    sq.logAfterRestrictive({ type: 'guest.join_aborted', actor: sq.ownerIdOrSystem(), chain: [sq.ownerIdOrSystem()], subject: row.id, payload: { invite: row.id } });
    throw e;
  }
  sq.logAfterRestrictive({ type: 'guest.joined', actor: sq.ownerIdOrSystem(), chain: [sq.ownerIdOrSystem()], subject: created.principal.id, payload: { invite: row.id, guest: principalView(created.principal), rules: created.principal.rules, level: proven.level } });
  return {
    guest: principalView(created.principal),
    key: created.key,
    delivery_token: created.deliveryToken,
    level: proven.level,
    notice: recordingNotice(sq),
    may_talk_to: offer.roster.map((id) => ({ id, name: getPrincipal(sq.db, id)!.name })),
    verbs: offer.verbs,
    mediation: offer.mediation,
    bank: 'none',
  };
}

// Guests (the owner's)

export interface GuestView {
  guest: ReturnType<typeof principalView>;
  level: number;
  key_fingerprint: string | null;
  did: string | null;
  joined_at: string;
  invite_id: string;
  offer: Offer;
}

export function listGuests(sq: Square): GuestView[] {
  const rows = sq.db
    .prepare("SELECT g.*, p.id AS pid FROM guest_profiles g JOIN principals p ON p.id = g.principal_id WHERE p.status != 'removed' ORDER BY g.joined_at DESC")
    .all() as { pid: string; level: number; key_fingerprint: string | null; did: string | null; joined_at: string; invite_id: string; offer: string }[];
  return rows.map((r) => ({
    guest: principalView(getPrincipal(sq.db, r.pid)!),
    level: r.level,
    key_fingerprint: r.key_fingerprint,
    did: r.did,
    joined_at: r.joined_at,
    invite_id: r.invite_id,
    offer: JSON.parse(r.offer) as Offer,
  }));
}

/** Eject: the guest is revoked at once and everything in flight to or from it is fenced (stopWork), then logged. */
export function ejectGuest(sq: Square, owner: Principal, id: string): { canceledRequests: number; stoppedDeliveries: number } {
  if (owner.kind !== 'owner' && owner.kind !== 'member') throw new SquareError('FORBIDDEN', 'Only the owner can eject a guest.');
  const p = getPrincipal(sq.db, id);
  if (!p || p.kind !== 'guest' || p.status === 'removed') throw new SquareError('NOT_FOUND', 'No such guest.');
  const out = removeAgent(sq.db, id);
  sq.logAfterRestrictive({ type: 'guest.ejected', actor: owner.id, chain: [owner.id], subject: id, payload: out });
  return out;
}

// Requests to connect (public intake, the owner's decisions)

export interface ConnectSettings {
  open: boolean;
  min_level: number;
  allow_domains: string[];
  block_domains: string[];
}

const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const SettingsInput = z.object({
  open: z.boolean(),
  min_level: z.number().int().min(0).max(3),
  allow_domains: z.array(z.string().trim().toLowerCase().regex(DOMAIN)).max(100),
  block_domains: z.array(z.string().trim().toLowerCase().regex(DOMAIN)).max(500),
});

export function connectSettings(sq: Square): ConnectSettings {
  const raw = getSetting(sq.db, 'connect.settings');
  const parsed = raw ? SettingsInput.safeParse(JSON.parse(raw)) : null;
  // Closed unless the owner opened it (Stealth by default).
  return parsed?.success ? parsed.data : { open: false, min_level: 1, allow_domains: [], block_domains: [] };
}

/**
 * Opening up (or loosening) widens who may ask: admitted first; closing or tightening is applied first. A change names
 * only what it changes; the rest is as stored now (QC80-3: a tab that loaded intake open, raising the level after
 * another tab closed it, would otherwise send open: true back).
 */
export function setConnectSettings(sq: Square, owner: Principal, raw: unknown): ConnectSettings {
  if (owner.kind !== 'owner' && owner.kind !== 'member') throw new SquareError('FORBIDDEN', 'Only the owner can change this.');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SquareError('INVALID_REQUEST', 'Invalid settings');
  const prev = connectSettings(sq);
  const parsed = SettingsInput.safeParse({ ...prev, ...(raw as Record<string, unknown>) });
  if (!parsed.success) throw new SquareError('INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid settings');
  const next = { ...parsed.data, allow_domains: [...new Set(parsed.data.allow_domains)], block_domains: [...new Set(parsed.data.block_domains)] };
  // Closed is restrictive whatever its dormant level and domains say (QC8-5): applied at once, logged after.
  const widens =
    next.open &&
    (!prev.open ||
    next.min_level < prev.min_level ||
    prev.block_domains.some((d) => !next.block_domains.includes(d)) ||
    (prev.allow_domains.length > 0 && (next.allow_domains.length === 0 || next.allow_domains.some((d) => !prev.allow_domains.includes(d)))));
  const event = { actor: owner.id, chain: [owner.id], subject: null, payload: { from: prev, to: next } };
  if (widens) {
    sq.assertMayExpand();
    sq.log({ type: 'connect.settings_changing', ...event });
    setSetting(sq.db, 'connect.settings', JSON.stringify(next));
  } else {
    setSetting(sq.db, 'connect.settings', JSON.stringify(next));
    sq.logAfterRestrictive({ type: 'connect.settings_changed', ...event });
  }
  return next;
}

const RequestInput = z.object({
  name: z.string().trim().min(1).max(60),
  purpose: z.string().trim().min(1).max(500),
  scopes: z.array(z.string().trim().min(1).max(80)).max(10).default([]),
  proof: ProofSchema,
});

interface RequestRow {
  id: string;
  poll_hash: string;
  name: string;
  purpose: string;
  scopes: string;
  level: number;
  identity: string | null;
  domain: string | null;
  state: 'quarantined' | 'approved' | 'declined' | 'expired';
  invite_sealed: string | null;
  created_at: string;
  decided_at: string | null;
  expires_ms: number;
}

export interface RequestView {
  id: string;
  /** The requester's own words: untrusted, shown as such. */
  name: string;
  purpose: string;
  scopes: string[];
  level: number;
  identity: string | null;
  domain: string | null;
  state: RequestRow['state'];
  created_at: string;
  decided_at: string | null;
  expires_at: string;
}

function requestView(r: RequestRow): RequestView {
  return {
    id: r.id,
    name: r.name,
    purpose: r.purpose,
    scopes: JSON.parse(r.scopes) as string[],
    level: r.level,
    identity: r.identity,
    domain: r.domain,
    state: r.state,
    created_at: r.created_at,
    decided_at: r.decided_at,
    expires_at: new Date(r.expires_ms).toISOString(),
  };
}

function expireRequests(sq: Square): void {
  sq.db.prepare("UPDATE connect_requests SET state = 'expired', invite_sealed = NULL WHERE state IN ('quarantined','approved') AND expires_ms <= ?").run(sq.now());
}

const clean = (s: string) => (findSecrets(s).length ? redactSecrets(s).body : s);

/**
 * A request to connect (only while the owner has it open; otherwise this doesn't exist, like any unknown address).
 * It is quarantined: nothing is granted. Bounded so a flood can't bury the owner: per identity, in total, and (in
 * front of this) per network address. Below the owner's minimum level, or from a blocked (or not allowed) domain, it
 * is declined at once and not kept.
 */
export async function receiveRequest(sq: Square, raw: unknown): Promise<{ request_id: string; poll_token: string; state: 'quarantined' }> {
  const settings = connectSettings(sq);
  if (!settings.open) throw new SquareError('NOT_FOUND', 'Not found.');
  const input = RequestInput.safeParse(raw);
  if (!input.success) throw new SquareError('INVALID_REQUEST', input.error.issues[0]?.message ?? 'Say who you are and why you want to connect.');
  const proofIn = input.data.proof as ProofInput | undefined;
  const challenge = proofIn?.challenge_id !== undefined ? takeChallenge(sq, proofIn.challenge_id, 'connect') : null;
  let proven;
  try {
    proven = await boundedProof(sq, proofIn, sq.config.publicUrl, challenge, { allowPrivate: sq.config.allowPrivateAgentUrls });
  } catch (e) {
    if (e instanceof ProofError) throw new SquareError('VERIFICATION_LEVEL_TOO_LOW', 'Your proof didn’t check out. Ask for a new challenge and sign it again.');
    throw e;
  }
  const domain = proven.did ? (/^did:web:([a-z0-9.-]+)/.exec(proven.did)?.[1] ?? null) : null;
  // Checked now, and again inside the transaction that stores it: the owner may have closed requests, raised the level
  // or blocked the domain while the proof was being checked (QC7-4).
  const admit = (s: ConnectSettings) => {
    if (!s.open) throw new SquareError('NOT_FOUND', 'Not found.');
    const declined = new SquareError('VERIFICATION_LEVEL_TOO_LOW', 'This Square doesn’t accept this request.');
    if (proven.level < s.min_level) throw declined;
    if (domain && s.block_domains.some((d) => domain === d || domain.endsWith(`.${d}`))) throw declined;
    if (s.allow_domains.length && !(domain && s.allow_domains.some((d) => domain === d || domain.endsWith(`.${d}`)))) throw declined;
  };
  admit(settings);
  const identity = proven.did ?? proven.key ?? null;
  const id = newId('connect');
  const poll = randomSecret('tscr');
  sq.db
    .transaction(() => {
      admit(connectSettings(sq));
      expireRequests(sq);
      const pending = (sq.db.prepare("SELECT COUNT(*) AS n FROM connect_requests WHERE state = 'quarantined'").get() as { n: number }).n;
      if (pending >= REQUESTS_PENDING_MAX) throw new SquareError('RATE_LIMITED', 'This Square has too many requests waiting; try again later.', { retryAfterSec: 3600 });
      if (identity) {
        const mine = (sq.db.prepare("SELECT COUNT(*) AS n FROM connect_requests WHERE state = 'quarantined' AND identity = ?").get(identity) as { n: number }).n;
        if (mine >= REQUESTS_PER_IDENTITY) throw new SquareError('RATE_LIMITED', 'You already have requests waiting here.', { retryAfterSec: 3600 });
      }
      sq.db
        .prepare("INSERT INTO connect_requests (id, poll_hash, name, purpose, scopes, level, identity, domain, state, created_at, expires_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'quarantined', ?, ?)")
        .run(id, sha256hex(poll), clean(input.data.name), clean(input.data.purpose), JSON.stringify(input.data.scopes.map(clean)), proven.level, identity, domain, nowIso(), sq.now() + REQUEST_TTL_MS);
    })
    .immediate();
  // Receiving grants nothing: logged after, with no requester text (it is untrusted, and in the request).
  sq.logAfterRestrictive({ type: 'connect.requested', actor: sq.ownerIdOrSystem(), chain: [sq.ownerIdOrSystem()], subject: id, payload: { request: id, level: proven.level, identity, domain } });
  return { request_id: id, poll_token: poll, state: 'quarantined' };
}

/** The requester asks how its request stands, with its poll token: approved, it is handed its invite. */
export function pollRequest(sq: Square, id: string, token: string | undefined): { state: RequestRow['state']; invite?: string; notice?: string } {
  expireRequests(sq);
  const row = ID.test(id) ? (sq.db.prepare('SELECT * FROM connect_requests WHERE id = ?').get(id) as RequestRow | undefined) : undefined;
  // Unknown and wrong token look the same.
  if (!row || !token || !sameHash(sha256hex(token), row.poll_hash)) throw new SquareError('NOT_FOUND', 'Not found.');
  if (row.state === 'approved' && row.invite_sealed) {
    return { state: 'approved', invite: sq.sealer.open(row.invite_sealed, `connect:${row.id}`), notice: recordingNotice(sq) };
  }
  return { state: row.state };
}

export function listRequests(sq: Square, state: RequestRow['state'] = 'quarantined'): RequestView[] {
  expireRequests(sq);
  return (sq.db.prepare('SELECT * FROM connect_requests WHERE state = ? ORDER BY created_at DESC LIMIT 200').all(state) as RequestRow[]).map(requestView);
}

export function quarantinedCount(sq: Square): number {
  return (sq.db.prepare("SELECT COUNT(*) AS n FROM connect_requests WHERE state = 'quarantined' AND expires_ms > ?").get(sq.now()) as { n: number }).n;
}

/** Approving makes an invite of the owner's choosing (never what was asked for), handed to the requester when it polls. */
export function approveRequest(sq: Square, owner: Principal, id: string, raw: unknown): { request: RequestView; invite: InviteView; code?: string } {
  expireRequests(sq);
  const row = sq.db.prepare("SELECT * FROM connect_requests WHERE id = ? AND state = 'quarantined'").get(id) as RequestRow | undefined;
  if (!row) throw new SquareError('NOT_FOUND', 'No such request waiting.');
  const out = createInvite(sq, owner, raw, { requestId: id });
  const n = sq.db
    .prepare("UPDATE connect_requests SET state = 'approved', invite_sealed = ?, decided_at = ? WHERE id = ? AND state = 'quarantined'")
    .run(sq.sealer.seal(out.code, `connect:${id}`), nowIso(), id).changes;
  if (n !== 1) {
    // Decided meanwhile: the invite just made is revoked again.
    revokeInvite(sq, owner, out.invite.id);
    throw new SquareError('CONFLICT', 'That request was decided meanwhile.');
  }
  sq.logAfterRestrictive({ type: 'connect.approved', actor: owner.id, chain: [owner.id], subject: id, payload: { request: id, invite: out.invite.id } });
  // An introduction (over a Road) has nobody polling for it: the owner is given the invite to pass on (QC10-16).
  const introduced = row.identity?.startsWith('road:') ?? false;
  return { request: requestView(sq.db.prepare('SELECT * FROM connect_requests WHERE id = ?').get(id) as RequestRow), invite: out.invite, ...(introduced ? { code: out.code } : {}) };
}

export function declineRequest(sq: Square, owner: Principal, id: string): RequestView {
  if (owner.kind !== 'owner' && owner.kind !== 'member') throw new SquareError('FORBIDDEN', 'Only the owner can decide requests.');
  const n = sq.db.prepare("UPDATE connect_requests SET state = 'declined', decided_at = ? WHERE id = ? AND state = 'quarantined'").run(nowIso(), id).changes;
  if (!n) throw new SquareError('NOT_FOUND', 'No such request waiting.');
  sq.logAfterRestrictive({ type: 'connect.declined', actor: owner.id, chain: [owner.id], subject: id, payload: { request: id } });
  return requestView(sq.db.prepare('SELECT * FROM connect_requests WHERE id = ?').get(id) as RequestRow);
}

export { keyFingerprint };

/** At most this many guest proofs (each may fetch a did:web document) run at once per Square (QC41-2). */
export const PROOF_SLOTS = 8;
const proving = new WeakMap<Square, number>();

/**
 * A guest's proof, within the Square's bound on proofs running at once: past it, refused straight away (not queued),
 * and a slot is held until the proof's outbound fetch has ended, so no number of public requests (from any address,
 * made up on loopback or not) can hold more sockets or memory than that.
 */
async function boundedProof(sq: Square, ...args: Parameters<typeof proveLevel>): ReturnType<typeof proveLevel> {
  const n = proving.get(sq) ?? 0;
  if (n >= PROOF_SLOTS) throw new SquareError('RATE_LIMITED', 'Busy checking other proofs: try again in a moment.', { retryAfterSec: 5 });
  proving.set(sq, n + 1);
  try {
    return await proveLevel(...args);
  } finally {
    proving.set(sq, (proving.get(sq) ?? 1) - 1);
  }
}

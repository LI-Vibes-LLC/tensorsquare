import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as z from 'zod';
import { canonicalJson, MEDIATION_MODES, newId, nowIso, sha256hex, SquareError, type MediationMode } from '@tensorsquare/contracts';
import { findSecrets } from '@tensorsquare/policy';
import { DEFAULT_WORKSPACE, type DB } from '../db.js';
import { getPrincipal, principalView, removeAgent, stopWork, type Principal } from '../principals.js';
import type { Square } from '../square.js';
import { checkPeerOrigin, roadCall, RoadCallError } from './client.js';
import { didFor } from './identity.js';

// Roads: one owner's Square connected to another's. A Road opens only when both owners have approved it
// (one invites; the other connects with the invite, which is its approval; the first approves), and each pins the other
// Square's key. Every request between them is signed (RFC 9421) and replay-protected; nothing is trusted for coming from
// the same host. Each side sets, on its own: which of its agents the other may see and ask, which of the other's agents
// it accepts, the verbs, the mediation and a rate; either side can narrow, pause or close it at once, and the other is
// told. The other Square's agents arrive as road_agent principals (name@square). Messages cross through an outbox with
// idempotency keys; what was queued is checked again against the Road as it is when it is sent.

export const ROAD_VERBS = ['message.ask', 'message.reply'] as const;

const ID = /^[a-z]{3}_[0-9a-z]{26}$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;
const HANDLE = /^[a-z][a-z0-9-]{1,30}$/;

export const RoadSettings = z.object({
  /** Our agents the other Square may see and ask, and that may use the Road. None until the owner chooses. */
  expose: z.array(z.string().regex(ID)).max(50).default([]),
  /** The other Square's agents we accept: all it shows us, or these (its ids for them). */
  accept: z.union([z.literal('all'), z.array(z.string().max(60)).max(100)]).default('all'),
  verbs: z.array(z.enum(ROAD_VERBS)).default(['message.ask', 'message.reply']),
  mediation: z.enum(MEDIATION_MODES).default('hold'),
  /** Messages a minute arriving over the Road. */
  per_min: z.number().int().min(1).max(600).default(30),
  bank: z.literal('none').default('none'),
});
export type RoadSettings = z.infer<typeof RoadSettings>;

/** `held`: brought back by a restore (backup/restore-rules.ts): nothing crosses it either way until the owner closes it
 * and pairs again (a3-qc, class R1). */
export type RoadState = 'pending' | 'open' | 'paused' | 'held' | 'closed';

export interface RoadRow {
  id: string;
  label: string;
  peer_origin: string;
  peer_key: string;
  peer_did: string;
  peer_name: string;
  peer_road_id: string | null;
  local_approved_at: string | null;
  peer_approved_at: string | null;
  state: RoadState;
  peer_paused: number;
  state_rev: number;
  peer_state_rev: number;
  settings_rev: number;
  peer_roster_rev: number;
  settings: string;
  invite_id: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface RoadView {
  id: string;
  label: string;
  peer: { origin: string; name: string; did: string; key: string };
  state: RoadState;
  /** While pending, whose approval it waits for. */
  waiting_for: 'you' | 'them' | null;
  /** While pending: the label of the Road this one replaced (closed when it was proposed), if any. */
  replaces: string | null;
  peer_paused: boolean;
  settings: RoadSettings;
  /** Send it back with a change: a save based on an older one is refused. */
  settings_rev: number;
  remote_agents: { id: string; remote_id: string; name: string; vendor: string | null; accepted: boolean }[];
  created_at: string;
}

const settingsOf = (r: RoadRow): RoadSettings => RoadSettings.parse(JSON.parse(r.settings));
/** Both owners approved, and neither side has paused or closed it. */
const flowing = (r: RoadRow | undefined): r is RoadRow => !!r && r.state === 'open' && !!r.local_approved_at && !!r.peer_approved_at && r.peer_paused === 0;
const nowSec = () => Math.floor(Date.now() / 1000);
const isOwner = (p: Principal) => p.kind === 'owner' || p.kind === 'member';

export function getRoad(sq: Square, id: string): RoadRow | undefined {
  return ID.test(id) ? (sq.db.prepare('SELECT * FROM roads WHERE id = ?').get(id) as RoadRow | undefined) : undefined;
}

function roadView(sq: Square, r: RoadRow): RoadView {
  const s = settingsOf(r);
  const agents = sq.db
    .prepare("SELECT ra.*, ra.remote_vendor AS vendor, p.name FROM road_agents ra JOIN principals p ON p.id = ra.principal_id WHERE ra.road_id = ? AND p.status != 'removed' ORDER BY ra.remote_name")
    .all(r.id) as { principal_id: string; remote_id: string; remote_name: string; vendor: string | null; name: string }[];
  return {
    id: r.id,
    label: r.label,
    peer: { origin: r.peer_origin, name: r.peer_name, did: r.peer_did, key: `ed25519:${r.peer_key}` },
    state: r.state,
    waiting_for: r.state === 'pending' ? (!r.local_approved_at ? 'you' : 'them') : null,
    // The Road a valid new invitation replaced (rc-12): closed in the moment this one was made, shown on this one's card.
    replaces: r.state === 'pending' ? ((sq.db.prepare("SELECT label FROM roads WHERE peer_key = ? AND state = 'closed' AND closed_at = ? AND id != ? LIMIT 1").get(r.peer_key, r.created_at, r.id) as { label: string } | undefined)?.label ?? null) : null,
    peer_paused: r.peer_paused === 1,
    settings: s,
    settings_rev: r.settings_rev,
    remote_agents: agents.map((a) => ({ id: a.principal_id, remote_id: a.remote_id, name: a.name, vendor: a.vendor, accepted: s.accept === 'all' || s.accept.includes(a.remote_id) })),
    created_at: r.created_at,
  };
}

export function listRoads(sq: Square): RoadView[] {
  return (sq.db.prepare("SELECT * FROM roads ORDER BY state = 'closed', created_at DESC LIMIT 200").all() as RoadRow[]).map((r) => roadView(sq, r));
}

export function roadViewById(sq: Square, id: string): RoadView {
  const r = getRoad(sq, id);
  if (!r) throw new SquareError('NOT_FOUND', 'No such Road.');
  return roadView(sq, r);
}

/** The Road a road_agent principal arrived over, and the other Square's id for that agent. */
export function roadOfAgent(sq: Square, principalId: string): { road: RoadRow; remote_id: string } | null {
  const ra = sq.db.prepare('SELECT road_id, remote_id FROM road_agents WHERE principal_id = ?').get(principalId) as { road_id: string; remote_id: string } | undefined;
  const road = ra ? getRoad(sq, ra.road_id) : undefined;
  return ra && road ? { road, remote_id: ra.remote_id } : null;
}

/**
 * The grant a Road gives (Square.may, only where none of the owner's rules says either way: an explicit deny still
 * wins). Over a flowing Road, a local agent it exposes and a remote agent it accepts may ask and reply to each other with
 * the Road's verbs and read what the other sent; a road agent sees (and may ask) only the agents the Road exposes.
 */
export function roadAllows(sq: Square, actor: Principal, action: string, target: Principal | null): boolean {
  if (!target) return actor.kind === 'road_agent' && action === 'roster.read';
  const remote = actor.kind === 'road_agent' ? actor : target.kind === 'road_agent' ? target : null;
  const local = remote === actor ? target : actor;
  if (!remote || local.kind !== 'agent' || remote.status !== 'active' || local.status !== 'active') return false;
  const via = roadOfAgent(sq, remote.id);
  if (!via || !flowing(via.road)) return false;
  const s = settingsOf(via.road);
  if (!s.expose.includes(local.id)) return false;
  if (s.accept !== 'all' && !s.accept.includes(via.remote_id)) return false;
  if (action === 'thread.read') return true;
  return (s.verbs as string[]).includes(action);
}

function eq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function queue(sq: Square, roadId: string, kind: 'accept' | 'state' | 'message' | 'introduce' | 'cancel', body: Record<string, unknown>, key: string, extra: { local_message_id?: string; recipient_id?: string; version_id?: string } = {}): void {
  sq.db
    .prepare('INSERT OR IGNORE INTO road_outbox (id, road_id, kind, idempotency_key, body, local_message_id, recipient_id, version_id, next_attempt_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(newId('outbox'), roadId, kind, key, JSON.stringify({ ...body, idempotency_key: key }), extra.local_message_id ?? null, extra.recipient_id ?? null, extra.version_id ?? null, 0, nowIso());
}

// Establishing a Road

interface CodeBody {
  v: 1;
  /** The inviting Square: origin, key, handle; the invite and its secret. */
  o: string;
  k: string;
  h: string;
  i: string;
  s: string;
}

/** A Road invite (Roads → Invite a Square): a code for the other owner, single use, expiring. Widens: admitted first. */
export function createRoadInvite(sq: Square, owner: Principal, raw: unknown): { code: string; expires_at: string } {
  if (!isOwner(owner)) throw new SquareError('FORBIDDEN', 'Only the owner can invite a Square.');
  const b = z.object({ label: z.string().trim().min(1).max(80), expires_days: z.number().int().min(1).max(30).default(7) }).safeParse(raw);
  if (!b.success) throw new SquareError('INVALID_REQUEST', b.error.issues[0]?.message ?? 'Name this invite.');
  if (findSecrets(b.data.label).length) throw new SquareError('INVALID_REQUEST', 'The label looks like a password, key or token. Choose another.');
  sq.assertMayExpand();
  const id = newId('invite');
  const secret = randomBytes(32).toString('base64url');
  const expires = sq.now() + b.data.expires_days * 86_400_000;
  sq.log({ type: 'road.invite_creating', actor: owner.id, chain: [owner.id], subject: id, payload: { invite: id, label: b.data.label, expires_at: new Date(expires).toISOString() } });
  sq.db.prepare('INSERT INTO road_invites (id, secret_hash, label, expires_ms, created_at) VALUES (?, ?, ?, ?, ?)').run(id, sha256hex(secret), b.data.label, expires, nowIso());
  const body: CodeBody = { v: 1, o: sq.config.publicUrl, k: sq.identity.publicKey, h: sq.config.handle, i: id, s: secret };
  return { code: `tsri_${Buffer.from(JSON.stringify(body)).toString('base64url')}`, expires_at: new Date(expires).toISOString() };
}

function parseCode(code: unknown): CodeBody | null {
  if (typeof code !== 'string' || !/^tsri_[A-Za-z0-9_-]{40,1200}$/.test(code.trim())) return null;
  try {
    const b = JSON.parse(Buffer.from(code.trim().slice(5), 'base64url').toString('utf8')) as CodeBody;
    if (b.v !== 1 || typeof b.o !== 'string' || !KEY.test(b.k) || !HANDLE.test(b.h) || !ID.test(b.i) || !KEY.test(b.s)) return null;
    return b;
  } catch {
    return null;
  }
}

const INVITE_INVALID = () => new SquareError('INVITE_INVALID', 'That Road invite can’t be used.');

/**
 * Connecting with another owner's Road invite: their invite is their approval, this is ours. The other Square checks
 * the invite and waits for its owner; the Road opens on both sides when that owner approves. Widens: admitted first.
 */
export async function connectWithCode(sq: Square, owner: Principal, raw: unknown): Promise<RoadView> {
  if (!isOwner(owner)) throw new SquareError('FORBIDDEN', 'Only the owner can connect a Square.');
  const b = z.object({ code: z.string().max(2000), label: z.string().trim().min(1).max(80).optional() }).safeParse(raw);
  const code = b.success ? parseCode(b.data.code) : null;
  if (!b.success || !code) throw INVITE_INVALID();
  let origin: string;
  try {
    origin = checkPeerOrigin(code.o, sq.config.allowPrivateAgentUrls);
  } catch (e) {
    throw new SquareError('INVALID_REQUEST', (e as Error).message);
  }
  if (origin === sq.config.publicUrl || code.k === sq.identity.publicKey) throw new SquareError('INVALID_REQUEST', 'That is this Square’s own invite.');
  if (sq.db.prepare("SELECT 1 FROM roads WHERE peer_key = ? AND state != 'closed'").get(code.k)) throw new SquareError('CONFLICT', 'There is already a Road to that Square.');
  if (b.data.label && findSecrets(b.data.label).length) throw new SquareError('INVALID_REQUEST', 'The label looks like a password, key or token. Choose another.');
  sq.assertMayExpand();
  const id = newId('road');
  sq.log({ type: 'road.connecting', actor: owner.id, chain: [owner.id], subject: id, payload: { road: id, peer: { origin, name: code.h, key: `ed25519:${code.k}` } } });
  const now = nowIso();
  sq.db
    .prepare("INSERT INTO roads (id, label, peer_origin, peer_key, peer_did, peer_name, local_approved_at, state, settings, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)")
    .run(id, b.data.label ?? code.h, origin, code.k, didFor(origin), code.h, now, JSON.stringify(RoadSettings.parse({})), now, now);
  try {
    const out = (await roadCall(
      origin,
      '/road/v1/propose',
      { invite_id: code.i, secret: code.s, origin: sq.config.publicUrl, key: sq.identity.publicKey, name: sq.config.handle, road_id: id },
      sq.identity,
      // Its answer must be signed by the key in the invite: the one pinned from now on.
      { allowPrivate: sq.config.allowPrivateAgentUrls, nowSec: nowSec(), peerKey: code.k },
    )) as { road_id?: unknown };
    if (typeof out?.road_id !== 'string' || !ID.test(out.road_id)) throw new RoadCallError('The other Square gave no Road.');
    sq.db.prepare('UPDATE roads SET peer_road_id = ?, updated_at = ? WHERE id = ?').run(out.road_id, nowIso(), id);
  } catch (e) {
    sq.db.prepare("UPDATE roads SET state = 'closed', closed_at = ?, updated_at = ? WHERE id = ?").run(nowIso(), nowIso(), id);
    sq.logAfterRestrictive({ type: 'road.connect_failed', actor: owner.id, chain: [owner.id], subject: id, payload: { road: id } });
    if (e instanceof RoadCallError && e.code === 'INVITE_INVALID') throw INVITE_INVALID();
    throw new SquareError('INVALID_REQUEST', e instanceof Error ? e.message : 'The other Square didn’t answer.');
  }
  return roadViewById(sq, id);
}

/**
 * The other Square proposes a Road with our invite (signed by the key it presents, which we then pin). Its owner's
 * approval is in it; ours is still to come, so the Road waits. Every failure is the same INVITE_INVALID.
 */
export function receivePropose(sq: Square, raw: unknown, signerKey: string): { road_id: string; state: 'pending' } {
  const b = z
    .object({ invite_id: z.string().regex(ID), secret: z.string().regex(KEY), origin: z.string().max(300), key: z.string().regex(KEY), name: z.string().regex(HANDLE), road_id: z.string().regex(ID) })
    .safeParse(raw);
  if (!b.success || b.data.key !== signerKey || b.data.key === sq.identity.publicKey) throw INVITE_INVALID();
  let origin: string;
  try {
    origin = checkPeerOrigin(b.data.origin, sq.config.allowPrivateAgentUrls);
  } catch {
    throw INVITE_INVALID();
  }
  const id = newId('road');
  let replaced: RoadRow | undefined;
  sq.db
    .transaction(() => {
      const inv = sq.db.prepare('SELECT * FROM road_invites WHERE id = ?').get(b.data.invite_id) as { secret_hash: string; label: string; expires_ms: number; used_at: string | null; revoked_at: string | null } | undefined;
      if (!inv || !eq(sha256hex(b.data.secret), inv.secret_hash) || inv.used_at || inv.revoked_at || inv.expires_ms <= sq.now()) throw INVITE_INVALID();
      const now = nowIso();
      // A Road with that Square already (a3-qc2, rc-12: the other side was restored and closed its copy of it, so this
      // one can never carry anything again): our owner's valid invitation, signed by that key, replaces it. Closed here
      // with no notice (the other side has closed it), in the same transaction, recorded in history and shown on the new
      // Road's card (`replaces`): never silently.
      replaced = sq.db.prepare("SELECT * FROM roads WHERE peer_key = ? AND state != 'closed'").get(b.data.key) as RoadRow | undefined;
      if (replaced) {
        closeOrSet(sq, replaced, 'closed', now);
      }
      sq.db.prepare('UPDATE road_invites SET used_at = ?, road_id = ? WHERE id = ?').run(now, id, b.data.invite_id);
      sq.db
        .prepare(
          "INSERT INTO roads (id, label, peer_origin, peer_key, peer_did, peer_name, peer_road_id, peer_approved_at, state, settings, invite_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)",
        )
        .run(id, inv.label, origin, b.data.key, didFor(origin), b.data.name, b.data.road_id, now, JSON.stringify(RoadSettings.parse({})), b.data.invite_id, now, now);
    })
    .immediate();
  // It grants nothing yet (our owner hasn't approved): logged after, with the Road it replaced, if any.
  if (replaced) sq.logAfterRestrictive({ type: 'road.replaced', actor: sq.ownerIdOrSystem(), chain: [sq.ownerIdOrSystem()], subject: replaced.id, payload: { road: replaced.id, by: id, peer: { name: b.data.name, key: `ed25519:${b.data.key}` } } });
  sq.logAfterRestrictive({ type: 'road.proposed', actor: sq.ownerIdOrSystem(), chain: [sq.ownerIdOrSystem()], subject: id, payload: { road: id, peer: { origin, name: b.data.name, key: `ed25519:${b.data.key}` } } });
  return { road_id: id, state: 'pending' };
}

/** Our owner approves a Road the other Square proposed: it opens here, and the other side is told (the outbox). */
export function approveRoad(sq: Square, owner: Principal, id: string): RoadView {
  if (!isOwner(owner)) throw new SquareError('FORBIDDEN', 'Only the owner can approve a Road.');
  const r = getRoad(sq, id);
  if (!r || r.state !== 'pending' || r.local_approved_at || !r.peer_approved_at || !r.peer_road_id) throw new SquareError('NOT_FOUND', 'No Road waiting for your approval.');
  sq.assertMayExpand();
  sq.log({ type: 'road.opening', actor: owner.id, chain: [owner.id], subject: id, payload: { road: id, peer: r.peer_name } });
  sq.db
    .transaction(() => {
      const now = nowIso();
      const n = sq.db.prepare("UPDATE roads SET local_approved_at = ?, state = 'open', updated_at = ? WHERE id = ? AND state = 'pending' AND local_approved_at IS NULL").run(now, now, id).changes;
      if (n !== 1) throw new SquareError('CONFLICT', 'That Road changed meanwhile.');
      queue(sq, id, 'accept', { road_id: r.peer_road_id, peer_road_id: id }, `accept:${id}`);
    })
    .immediate();
  return roadViewById(sq, id);
}

/** The other owner approved the Road we proposed: it opens here too. */
export function receiveAccept(sq: Square, road: RoadRow, raw: unknown): { state: RoadState } {
  const b = z.object({ peer_road_id: z.string().regex(ID) }).safeParse(raw);
  if (!b.success || (road.peer_road_id && road.peer_road_id !== b.data.peer_road_id)) throw new SquareError('INVALID_REQUEST', 'Not this Road.');
  if (road.state === 'pending' && road.local_approved_at && !road.peer_approved_at) {
    // Opening widens: admitted to history first, within custody's bounds (QC10-18); the other side retries otherwise.
    sq.assertMayExpand();
    sq.log({ type: 'road.opened', actor: sq.ownerIdOrSystem(), chain: [sq.ownerIdOrSystem()], subject: road.id, payload: { road: road.id, peer: road.peer_name } });
    const now = nowIso();
    sq.db.prepare("UPDATE roads SET peer_approved_at = ?, peer_road_id = ?, state = 'open', updated_at = ? WHERE id = ? AND state = 'pending' AND peer_approved_at IS NULL").run(now, b.data.peer_road_id, now, road.id);
  }
  return { state: getRoad(sq, road.id)!.state };
}

// Settings and state

/**
 * How strictly a mediation mode treats a message (QC40-5), lower is looser: hold and owner_edits both hold it for the
 * owner, so one is no looser than the other; auto_redact lets it through cleaned; pass_through as written.
 */
export function mediationRank(m: string): number {
  return m === 'hold' || m === 'owner_edits' ? 2 : m === 'auto_redact' ? 1 : 0;
}

/** Whether the change lets anything new cross (an agent exposed or accepted, a verb, a looser mediation or rate). */
function settingsWiden(prev: RoadSettings, next: RoadSettings): boolean {
  if (next.expose.some((id) => !prev.expose.includes(id))) return true;
  if (next.accept === 'all' ? prev.accept !== 'all' : prev.accept !== 'all' && next.accept.some((id) => !(prev.accept as string[]).includes(id))) return true;
  if (next.verbs.some((v) => !prev.verbs.includes(v))) return true;
  if (mediationRank(next.mediation) < mediationRank(prev.mediation)) return true;
  return next.per_min > prev.per_min;
}

/**
 * What one side lets cross. Narrowing applies at once (logged after); widening is admitted to history first, and the
 * owner's caller may first ask for a recent proof of who is signed in (N1 item 8; broad QC1-2).
 */
export function setRoadSettings(sq: Square, owner: Principal, id: string, raw: unknown, opts: { confirmWidening?: () => void } = {}): RoadView {
  if (!isOwner(owner)) throw new SquareError('FORBIDDEN', 'Only the owner can change a Road.');
  const r = getRoad(sq, id);
  if (!r || r.state === 'closed') throw new SquareError('NOT_FOUND', 'No such Road.');
  // A held Road (rc-11) is only closed: its settings stay as the restore brought them back.
  if (r.state === 'held') throw new SquareError('CONFLICT', 'This Road came back with a restore: close it, then pair with that Square again.');
  const parsed = RoadSettings.safeParse(raw);
  if (!parsed.success) throw new SquareError('INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid settings');
  const next = parsed.data;
  // Based on the settings as they are: a save from a page that loaded older ones is refused, not applied over the newer
  // ones (QC11-13).
  const expected = (raw as { expected_rev?: unknown } | null)?.expected_rev;
  if (expected !== undefined && expected !== r.settings_rev) throw new SquareError('CONFLICT', 'These settings changed meanwhile. Reload and try again.');
  for (const pid of next.expose) {
    const p = getPrincipal(sq.db, pid);
    if (!p || p.kind !== 'agent' || p.status === 'removed') throw new SquareError('INVALID_REQUEST', 'A Road can expose only agents on your roster.');
  }
  const prev = settingsOf(r);
  const event = { actor: owner.id, chain: [owner.id], subject: id, payload: { road: id, from: prev, to: next } };
  const apply = () =>
    sq.db
      .transaction(() => {
        const n = sq.db.prepare('UPDATE roads SET settings = ?, settings_rev = settings_rev + 1, updated_at = ? WHERE id = ? AND settings_rev = ?').run(JSON.stringify(next), nowIso(), id, r.settings_rev).changes;
        if (n !== 1) throw new SquareError('CONFLICT', 'These settings changed meanwhile. Reload and try again.');
        syncRoadAgents(sq, id);
      })
      .immediate();
  if (settingsWiden(prev, next)) {
    opts.confirmWidening?.();
    sq.assertMayExpand();
    sq.log({ type: 'road.settings_changing', ...event });
    apply();
  } else {
    apply();
    sq.logAfterRestrictive({ type: 'road.settings_changed', ...event });
  }
  return roadViewById(sq, id);
}

/**
 * The status of this Road's agents from its settings now: active only while the other Square still shows the agent
 * (QC10-11) and this side accepts it. Mediation isn't written here: the Road's mode is the default for its agents' pairs
 * (roadMediation), and a pair the owner set stays as set (QC10-2).
 */
function syncRoadAgents(sq: Square, roadId: string): void {
  const r = getRoad(sq, roadId)!;
  if (r.state === 'held') return; // nothing on a held Road becomes active (rc-11)
  const s = settingsOf(r);
  const now = nowIso();
  const agents = sq.db.prepare('SELECT principal_id, remote_id, advertised FROM road_agents WHERE road_id = ?').all(roadId) as { principal_id: string; remote_id: string; advertised: number }[];
  for (const a of agents) {
    const p = getPrincipal(sq.db, a.principal_id);
    if (!p || p.status === 'removed') continue;
    const accepted = s.accept === 'all' || s.accept.includes(a.remote_id);
    const want = accepted && a.advertised === 1 && r.state !== 'closed' ? 'active' : 'disabled';
    if (p.status !== want) {
      sq.db.prepare('UPDATE principals SET status = ?, updated_at = ? WHERE id = ?').run(want, now, p.id);
      if (want === 'disabled') stopWork(sq.db, p.id, now, 'The Road no longer carries this agent');
    }
  }
}

/** The mediation a Road gives a pair of its agent and one of ours, where the owner hasn't set that pair (Square.relationshipMode). */
export function roadMediation(sq: Square, fromId: string, toId: string): MediationMode | null {
  const remote = [fromId, toId].find((id) => sq.db.prepare("SELECT 1 FROM principals WHERE id = ? AND kind = 'road_agent'").get(id));
  if (!remote) return null;
  const via = roadOfAgent(sq, remote);
  return via ? settingsOf(via.road).mediation : 'hold';
}

/**
 * Pause, resume or close, at once on this side, and the other side is told. Pausing and closing are restrictive (applied
 * first); resuming widens again (admitted first). Closing removes the Road's agents here and stops what they had open.
 */
export function setRoadState(sq: Square, owner: Principal, id: string, state: 'paused' | 'open' | 'closed'): RoadView {
  if (!isOwner(owner)) throw new SquareError('FORBIDDEN', 'Only the owner can change a Road.');
  const r = getRoad(sq, id);
  if (!r || r.state === 'closed') throw new SquareError('NOT_FOUND', 'No such Road.');
  // A restored Road isn't resumed: it is paired again, fresh (both sides start over), once the owner closes it here.
  if (r.state === 'held' && state !== 'closed') throw new SquareError('CONFLICT', 'This Road came back with a restore: close it, then pair with that Square again.');
  if (state === 'open' && (r.state !== 'paused' || !r.local_approved_at || !r.peer_approved_at)) throw new SquareError('CONFLICT', 'Only a paused Road can be resumed.');
  if (state === 'paused' && r.state !== 'open') throw new SquareError('CONFLICT', 'Only an open Road can be paused.');
  const event = { actor: owner.id, chain: [owner.id], subject: id, payload: { road: id, from: r.state, to: state } };
  if (state === 'open') {
    sq.assertMayExpand();
    sq.log({ type: 'road.resuming', ...event });
  }
  // The change and what tells the other side about it commit together (QC12-4). Pausing also cancels, one by one, what
  // was open with the other Square's agents (stopWork tells it): a quick resume can't swallow those.
  sq.db
    .transaction(() => {
      closeOrSet(sq, r, state);
      if (r.peer_road_id) {
        // In order (QC10-13): each change carries the next revision, and one still waiting to be sent is superseded.
        const rev = (sq.db.prepare('UPDATE roads SET state_rev = state_rev + 1 WHERE id = ? RETURNING state_rev').get(id) as { state_rev: number }).state_rev;
        sq.db.prepare("DELETE FROM road_outbox WHERE road_id = ? AND kind = 'state'").run(id);
        queue(sq, id, 'state', { road_id: r.peer_road_id, state, rev }, `state:${id}:${rev}`);
      }
    })
    .immediate();
  if (state !== 'open') sq.logAfterRestrictive({ type: state === 'closed' ? 'road.closed' : 'road.paused', ...event });
  return roadViewById(sq, id);
}

function closeOrSet(sq: Square, r: RoadRow, state: RoadState, at?: string): void {
  sq.db
    .transaction(() => {
      const now = at ?? nowIso();
      sq.db.prepare(`UPDATE roads SET state = ?, updated_at = ?${state === 'closed' ? ', closed_at = ?' : ''} WHERE id = ?`).run(...(state === 'closed' ? [state, now, now, r.id] : [state, now, r.id]));
      if (state === 'closed') {
        for (const a of sq.db.prepare('SELECT principal_id FROM road_agents WHERE road_id = ?').all(r.id) as { principal_id: string }[]) {
          const p = getPrincipal(sq.db, a.principal_id);
          if (p && p.status !== 'removed') removeAgent(sq.db, p.id, { notifyRoad: false });
        }
        // What was waiting to cross is dropped, except telling the other side.
        sq.db.prepare("DELETE FROM road_outbox WHERE road_id = ? AND kind != 'state'").run(r.id);
      } else if (state === 'paused') {
        for (const a of sq.db.prepare('SELECT principal_id FROM road_agents WHERE road_id = ?').all(r.id) as { principal_id: string }[]) stopWork(sq.db, a.principal_id, now, 'The Road was paused');
      }
    })
    .immediate();
}

/** The other side paused, resumed or closed its end: nothing crosses while it is paused, and its closing closes ours. */
export function receiveState(sq: Square, road: RoadRow, raw: unknown): { state: RoadState } {
  const b = z.object({ state: z.enum(['paused', 'open', 'closed']), rev: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) }).safeParse(raw);
  if (!b.success) throw new SquareError('INVALID_REQUEST', 'Unknown state.');
  // An older change than one already applied is ignored (a delayed retry), except a close, which always closes.
  if (b.data.state !== 'closed' && b.data.rev <= road.peer_state_rev) return { state: road.state };
  // The revision is taken in the same write as the change it carries: a resume refused for want of history (below)
  // leaves it to be sent again (QC11-7).
  const takeRev = () => sq.db.prepare('UPDATE roads SET peer_state_rev = MAX(peer_state_rev, ?) WHERE id = ?').run(b.data.rev, road.id);
  if (b.data.state === 'open') {
    if (road.peer_paused === 1) {
      // Resuming widens again: admitted to history first (QC10-18).
      sq.assertMayExpand();
      sq.log({ type: 'road.resumed_by_peer', actor: sq.ownerIdOrSystem(), chain: [sq.ownerIdOrSystem()], subject: road.id, payload: { road: road.id } });
    }
    sq.db
      .transaction(() => {
        sq.db.prepare('UPDATE roads SET peer_paused = 0, updated_at = ? WHERE id = ?').run(nowIso(), road.id);
        takeRev();
      })
      .immediate();
    return { state: getRoad(sq, road.id)!.state };
  }
  if (b.data.state === 'closed') {
    if (road.state !== 'closed') {
      closeOrSet(sq, road, 'closed');
      sq.logAfterRestrictive({ type: 'road.closed_by_peer', actor: sq.ownerIdOrSystem(), chain: [sq.ownerIdOrSystem()], subject: road.id, payload: { road: road.id } });
    }
  } else if (b.data.state === 'paused') {
    sq.db
      .transaction(() => {
        sq.db.prepare('UPDATE roads SET peer_paused = 1, updated_at = ? WHERE id = ?').run(nowIso(), road.id);
        takeRev();
        for (const a of sq.db.prepare('SELECT principal_id FROM road_agents WHERE road_id = ?').all(road.id) as { principal_id: string }[]) stopWork(sq.db, a.principal_id, nowIso(), 'The other Square paused the Road', { notifyRoad: false });
      })
      .immediate();
    sq.logAfterRestrictive({ type: 'road.paused_by_peer', actor: sq.ownerIdOrSystem(), chain: [sq.ownerIdOrSystem()], subject: road.id, payload: { road: road.id } });
  }
  return { state: getRoad(sq, road.id)!.state };
}

// Rosters: what each side shows the other

/** The agents we show the other Square over this Road (only while it flows). */
export function rosterForPeer(sq: Square, road: RoadRow): { rev: number; agents: { id: string; name: string; vendor: string | null; description: string }[] } {
  if (!flowing(road)) throw new SquareError('ROAD_CLOSED', 'This Road is not open.');
  const s = settingsOf(road);
  const agents = s.expose
    .map((id) => getPrincipal(sq.db, id))
    .filter((p): p is Principal => !!p && p.kind === 'agent' && p.status === 'active')
    .map((p) => ({ id: p.id, name: p.name, vendor: p.vendor, description: p.description }));
  // A revision that only grows, so the other side never takes an older answer over a newer one (QC11-9), and that moves
  // only when what this Road sees moves (QC59-4: the Square-wide roster revision told a peer when principals it can't
  // see were added or changed). Kept per Road: it starts where the old one stood, then grows by one per change seen.
  return sq.db
    .transaction(() => {
      const key = `road_roster:${road.id}`;
      const digest = createHash('sha256').update(canonicalJson(agents)).digest('hex');
      const raw = sq.db.prepare('SELECT v FROM settings WHERE k = ?').get(key) as { v: string } | undefined;
      const held = raw ? (JSON.parse(raw.v) as { rev: number; digest: string }) : null;
      if (held && held.digest === digest) return { rev: held.rev, agents };
      // A Road made before revisions were kept per Road (QC59-4) starts where its old one stood, so its peer never sees
      // it go back; one made since starts at 1, with nothing of the Square-wide counter in it (QC60-2).
      // (The epoch is recorded by migration 37, before any Road can be made after it: QC61-1.)
      const epoch = sq.db.prepare("SELECT v FROM settings WHERE k = 'road_roster_epoch'").get() as { v: string } | undefined;
      const legacy = epoch && road.created_at < epoch.v ? road.settings_rev + Number((sq.db.prepare("SELECT v FROM settings WHERE k = 'roster_revision'").get() as { v: string } | undefined)?.v ?? '0') : 1;
      const rev = held ? held.rev + 1 : legacy;
      sq.db.prepare('INSERT INTO settings (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at').run(key, JSON.stringify({ rev, digest }), nowIso());
      return { rev, agents };
    })
    .immediate();
}

const RemoteAgent = z.object({ id: z.string().regex(ID), name: z.string().trim().min(1).max(48), vendor: z.string().max(40).nullable(), description: z.string().max(500).default('') });

/** The most of the other Square's agents one Road brings here (a peer can't fill the roster, QC10-10). */
export const ROAD_AGENTS_MAX = 100;

/** Names and vendors that carry a credential are refused, never stored or shown (QC10-12). */
function carriesSecret(a: { name: string; vendor: string | null; description?: string }): boolean {
  return findSecrets(`${a.name}\n${a.vendor ?? ''}`).length > 0;
}

/**
 * One of the other Square's agents as a road_agent principal here (name@square), made or updated, and marked as one it
 * shows us. Null when it can't be taken: it carries a credential, or the Road already brought as many as it may.
 */
function upsertRoadAgent(sq: Square, road: RoadRow, a: z.infer<typeof RemoteAgent>, fromRoster = false): Principal | null {
  if (carriesSecret(a)) return null;
  const have = sq.db.prepare('SELECT principal_id FROM road_agents WHERE road_id = ? AND remote_id = ?').get(road.id, a.id) as { principal_id: string } | undefined;
  const description = findSecrets(a.description).length ? '' : a.description;
  const name = `${a.name.replace(/@/g, ' ').trim() || 'agent'}@${road.peer_name}`.slice(0, 80);
  // What it claims as its vendor is shown, never matched by policy: a road agent's policy vendor is none, so the peer
  // can't step out of a vendor-based denial by relabelling (QC12-2); the owner matches road agents by id or kind.
  const claimedVendor = a.vendor && /^[a-z0-9][a-z0-9._-]{0,39}$/.test(a.vendor) ? a.vendor : null;
  const now = nowIso();
  if (have) {
    const p = getPrincipal(sq.db, have.principal_id)!;
    if (p.status === 'removed') return null;
    sq.db.prepare('UPDATE principals SET name = ?, description = ?, vendor = NULL, updated_at = ? WHERE id = ? AND (name IS NOT ? OR description IS NOT ? OR vendor IS NOT NULL)').run(name, description, now, p.id, name, description);
    // Only a roster answer says whether it is shown; a message never re-advertises one the roster withdrew (QC12-3).
    sq.db.prepare(`UPDATE road_agents SET remote_name = ?, remote_vendor = ?${fromRoster ? ', advertised = 1' : ''} WHERE principal_id = ?`).run(a.name, claimedVendor, p.id);
    return getPrincipal(sq.db, p.id)!;
  }
  const count = (sq.db.prepare('SELECT COUNT(*) AS n FROM road_agents WHERE road_id = ?').get(road.id) as { n: number }).n;
  if (count >= ROAD_AGENTS_MAX) return null;
  const id = newId('principal');
  sq.db
    .prepare(
      "INSERT INTO principals (id, workspace_id, kind, name, name_key, vendor, description, status, reachability, a2a_url, acts_as, rules, created_at, updated_at) VALUES (?, ?, 'road_agent', ?, ?, ?, ?, 'active', '[\"none\"]', NULL, 'own_identity', '[]', ?, ?)",
    )
    .run(id, DEFAULT_WORKSPACE, name, `road:${road.id}:${a.id}`, null, description, now, now);
  sq.db.prepare('INSERT INTO road_agents (principal_id, road_id, remote_id, remote_name, remote_vendor, advertised) VALUES (?, ?, ?, ?, ?, 1)').run(id, road.id, a.id, a.name, claimedVendor);
  return getPrincipal(sq.db, id)!;
}

/**
 * Asks the other Square which agents it shows us now (its answer signed by its pinned key), and brings this side's road
 * agents up to date: one it no longer shows is no longer carried, whatever this side accepts (QC10-11).
 */
export async function refreshRemoteRoster(sq: Square, id: string): Promise<RoadView> {
  const r = getRoad(sq, id);
  if (!flowing(r) || !r.peer_road_id) throw new SquareError('ROAD_CLOSED', 'This Road is not open.');
  const out = (await roadCall(r.peer_origin, '/road/v1/roster', { road_id: r.peer_road_id }, sq.identity, { allowPrivate: sq.config.allowPrivateAgentUrls, nowSec: nowSec(), peerKey: r.peer_key })) as { agents?: unknown; rev?: unknown };
  const rev = typeof out?.rev === 'number' && Number.isSafeInteger(out.rev) && out.rev >= 0 ? out.rev : null;
  if (rev === null) throw new SquareError('INVALID_REQUEST', 'The other Square’s list wasn’t readable.');
  const list = z.array(RemoteAgent).max(50).safeParse(out?.agents);
  if (!list.success) throw new SquareError('INVALID_REQUEST', 'The other Square’s list wasn’t readable.');
  sq.db
    .transaction(() => {
      // An answer older than one already taken (two refreshes crossing) changes nothing.
      const taken = sq.db.prepare('UPDATE roads SET peer_roster_rev = ? WHERE id = ? AND peer_roster_rev <= ?').run(rev, id, rev).changes;
      if (!taken) return;
      const seen = new Set<string>();
      for (const a of list.data) if (upsertRoadAgent(sq, r, a, true)) seen.add(a.id);
      for (const ra of sq.db.prepare('SELECT remote_id FROM road_agents WHERE road_id = ?').all(id) as { remote_id: string }[]) {
        if (!seen.has(ra.remote_id)) sq.db.prepare('UPDATE road_agents SET advertised = 0 WHERE road_id = ? AND remote_id = ?').run(id, ra.remote_id);
      }
      syncRoadAgents(sq, id);
    })
    .immediate();
  return roadViewById(sq, id);
}

// Messages across a Road

const MESSAGE_BYTES = 64 * 1024;

const Incoming = z.object({
  idempotency_key: z.string().regex(/^[A-Za-z0-9._:-]{1,120}$/),
  kind: z.enum(['ask', 'answer', 'input', 'cancel']),
  from: RemoteAgent,
  /** Ours: the agent it is for (an ask, a follow-up, a cancel of our agent's request). */
  to: z.string().regex(ID).optional(),
  /** Its id for this message. */
  message_id: z.string().regex(ID),
  /** The ask it answers, continues or cancels: ours (we sent it) or theirs (they sent it). */
  about: z.object({ yours: z.string().regex(ID).optional(), mine: z.string().regex(ID).optional() }).optional(),
  hop: z.number().int().min(0).max(1000).default(0),
  text: z.string().max(MESSAGE_BYTES).default(''),
  needs_input: z.boolean().optional(),
  decline: z.boolean().optional(),
});

/** Attempts per Road in the last minute, refused ones included (they cost the peer's rate too, QC10-10). */
const attempts = new Map<string, number[]>();
function countAttempt(roadId: string, nowMs: number, perMin: number): void {
  const recent = (attempts.get(roadId) ?? []).filter((t) => t > nowMs - 60_000);
  if (recent.length >= perMin) {
    attempts.set(roadId, recent);
    throw new SquareError('RATE_LIMITED', 'Too many messages over this Road; slow down.', { retryAfterSec: 60 });
  }
  recent.push(nowMs);
  attempts.set(roadId, recent);
}

/**
 * A message from the other Square's agent. It enters the same pipeline as any other (grants, mediation, limits, history)
 * as its road_agent, only over a flowing Road, only from an agent we accept and only to an agent we expose. Everything
 * is checked before anything is made, and the road agent, the message and its record are committed together (a refused
 * message leaves nothing behind). The same message sent again (its idempotency key) is the same message.
 */
export function receiveMessage(sq: Square, road: RoadRow, raw: unknown): { message_id: string; state: string } {
  // A cancel is taken while the Road is paused (only takes away); everything else only while it flows.
  const isCancel = (raw as { kind?: unknown } | null)?.kind === 'cancel';
  if (!flowing(road) && !(isCancel && (road as RoadRow).state !== 'closed' && (road as RoadRow).local_approved_at && (road as RoadRow).peer_approved_at)) throw new SquareError('ROAD_CLOSED', 'This Road is not open.');
  const s = settingsOf(road);
  countAttempt(road.id, Date.now(), s.per_min);
  const b = Incoming.safeParse(raw);
  if (!b.success) throw new SquareError('INVALID_REQUEST', b.error.issues[0]?.message ?? 'Not a message.');
  const m = b.data;
  if (Buffer.byteLength(m.text) > MESSAGE_BYTES || (m.kind !== 'cancel' && m.text.trim().length === 0)) throw new SquareError('INVALID_REQUEST', 'The text is empty or too long.');
  if (findSecrets(m.idempotency_key).length || carriesSecret(m.from)) throw new SquareError('INVALID_REQUEST', 'That carries a credential.');
  const seen = sq.db.prepare('SELECT local_message_id FROM road_inbox WHERE road_id = ? AND idempotency_key = ?').get(road.id, sha256hex(m.idempotency_key)) as { local_message_id: string | null } | undefined;
  if (seen?.local_message_id) return { message_id: seen.local_message_id, state: 'received' };
  if (s.accept !== 'all' && !s.accept.includes(m.from.id)) throw new SquareError('ROAD_CLOSED', 'That agent is not accepted over this Road.');
  // Addressing before anything is made: an ask names an agent we expose; anything else names its request.
  if (m.kind === 'ask' && (!m.to || !s.expose.includes(m.to))) throw new SquareError('NOT_FOUND', 'No such agent here.');
  if (m.kind !== 'ask' && !sq.db.prepare('SELECT 1 FROM road_agents WHERE road_id = ? AND remote_id = ?').get(road.id, m.from.id)) throw new SquareError('NOT_FOUND', 'No such request.');
  const key = sha256hex(`road:${road.id}:${m.idempotency_key}`).slice(0, 64);
  return sq.db
    .transaction(() => {
      let messageId: string;
      let state = 'received';
      if (m.kind === 'cancel') {
        // Restrictive, and from an agent already here: resolved from the mapping as it is, never re-advertising or
        // reactivating its sender (QC11-8), whatever its status now.
        const known = sq.db.prepare('SELECT principal_id FROM road_agents WHERE road_id = ? AND remote_id = ?').get(road.id, m.from.id) as { principal_id: string } | undefined;
        const by = known ? getPrincipal(sq.db, known.principal_id) : undefined;
        const req = by ? requestAcross(sq, road.id, m, by.id) : null;
        if (!by || !req) throw new SquareError('NOT_FOUND', 'No such request.');
        cancelFromRoad(sq, req, by);
        sq.db.prepare('INSERT OR IGNORE INTO road_inbox (road_id, idempotency_key, local_message_id, created_at, created_ms) VALUES (?, ?, ?, ?, ?)').run(road.id, sha256hex(m.idempotency_key), req, nowIso(), sq.now());
        return { message_id: req, state };
      }
      const sender = upsertRoadAgent(sq, road, m.from);
      if (!sender) throw new SquareError('ROAD_CLOSED', 'That agent can’t be taken over this Road.');
      syncRoadAgents(sq, road.id);
      const current = getPrincipal(sq.db, sender.id)!;
      if (current.status !== 'active') throw new SquareError('ROAD_CLOSED', 'That agent is not accepted over this Road.');
      if (m.kind === 'ask') {
        const out = sq.submit({ sender: current, binding: 'road', intent: 'ask', to: [m.to!], text: m.text, idempotencyKey: key, hopAtLeast: m.hop });
        messageId = out.message_id;
        state = out.deliveries[0]?.state ?? state;
      } else {
        const req = requestAcross(sq, road.id, m, current.id);
        if (!req) throw new SquareError('NOT_FOUND', 'No such request.');
        const out = sq.submit({ sender: current, binding: 'road', intent: 'reply', requestId: req, text: m.text, needsInput: m.needs_input === true, decline: m.decline === true, idempotencyKey: key });
        messageId = out.message_id;
        state = out.deliveries[0]?.state ?? state;
      }
      sq.db.prepare('INSERT OR IGNORE INTO road_inbox (road_id, idempotency_key, local_message_id, created_at, created_ms) VALUES (?, ?, ?, ?, ?)').run(road.id, sha256hex(m.idempotency_key), messageId, nowIso(), sq.now());
      sq.db.prepare('INSERT OR IGNORE INTO road_links (road_id, local_message_id, remote_message_id) VALUES (?, ?, ?)').run(road.id, messageId, m.message_id);
      return { message_id: messageId, state };
    })
    .immediate();
}

/**
 * The request an answer, follow-up or cancel from the other Square is about, with both sides named (QC10-8): one ask to
 * two of its agents is two requests here, so the counterpart decides which.
 *   about.yours: an ask we sent: the request from it to the sender (it answers it, or gives up on it).
 *   about.mine: an ask they sent: we hold a copy per agent of ours it went to; the request from the sender to `to`
 *   (it follows it up, or cancels it).
 */
function requestAcross(sq: Square, roadId: string, m: z.infer<typeof Incoming>, senderId: string): string | null {
  if (m.about?.yours) {
    // Our ask, answered (or given up) by the agent it went to: that agent (a road agent of this Road) is the request's
    // recipient. The ask's acknowledgement isn't needed: its answer may arrive first (QC11-4).
    const r = sq.db.prepare('SELECT id FROM requests WHERE ask_message_id = ? AND recipient_id = ?').get(m.about.yours, senderId) as { id: string } | undefined;
    return r?.id ?? null;
  }
  if (m.about?.mine && m.to) {
    // Their ask (its copies here, one per agent of ours it went to), continued or cancelled by its asker.
    const copies = sq.db.prepare('SELECT local_message_id FROM road_links WHERE road_id = ? AND remote_message_id = ?').all(roadId, m.about.mine) as { local_message_id: string }[];
    for (const c of copies) {
      const r = sq.db.prepare('SELECT id FROM requests WHERE ask_message_id = ? AND asker_id = ? AND recipient_id = ?').get(c.local_message_id, senderId, m.to) as { id: string } | undefined;
      if (r) return r.id;
    }
  }
  return null;
}

/** A request the other Square cancelled (or whose agent it revoked): stopped here, without telling it back. */
function cancelFromRoad(sq: Square, requestId: string, by: Principal): void {
  const iso = nowIso();
  const r = sq.db.prepare('SELECT * FROM requests WHERE id = ?').get(requestId) as { message_id: string; recipient_id: string; state: string; answer_message_id: string | null } | undefined;
  if (!r) return;
  // Answered here but the answer not yet across: withdrawn, not sent to a request that ended there (QC12-9), wherever
  // it is: held for the owner, queued for the outbox (QC13-3), or in the outbox unsent.
  if (r.answer_message_id) {
    const waiting = sq.db.prepare("UPDATE deliveries SET state = 'failed', reason = 'The request was cancelled', updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state IN ('held','queued')").run(iso, r.answer_message_id, by.id).changes;
    const unsent = sq.db
      .prepare("UPDATE deliveries SET state = 'failed', reason = 'The request was cancelled', updated_at = ? WHERE message_id = ? AND state = 'delivered' AND message_id IN (SELECT local_message_id FROM road_outbox WHERE kind = 'message')")
      .run(iso, r.answer_message_id).changes;
    sq.db.prepare("DELETE FROM road_outbox WHERE kind = 'message' AND local_message_id = ?").run(r.answer_message_id);
    if (waiting + unsent > 0) sq.logAfterRestrictive({ type: 'request.answer_withdrawn', actor: by.id, chain: sq.chainFor(by), subject: requestId, payload: { request: requestId, message: r.answer_message_id, via: 'road' } });
  }
  if (!['held', 'queued', 'delivered', 'claimed', 'needs_input'].includes(r.state)) return;
  sq.queueRemoteCancelOf(requestId, iso);
  sq.db.prepare("UPDATE requests SET state = 'canceled', lease_until_ms = NULL, updated_at = ?, updated_ms = ? WHERE id = ?").run(iso, sq.now(), requestId);
  sq.db.prepare("UPDATE deliveries SET state = 'rejected', reason = 'Cancelled over the Road', updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state IN ('held','queued')").run(iso, r.message_id, r.recipient_id);
  sq.logAfterRestrictive({ type: 'request.canceled', actor: by.id, chain: sq.chainFor(by), subject: requestId, payload: { request: requestId, via: 'road' } });
}

/**
 * The worker's half: deliveries waiting for a road agent are handed to the outbox (with what the other side needs to
 * place them) when the Road lets them cross now, in the transaction that marks them delivered. One that can't cross
 * now waits; one whose Road is closed is stopped.
 */
export function queueRoadDeliveries(sq: Square): number {
  const due = sq.db
    .prepare(
      `SELECT d.*, m.kind, m.hop, m.thread_id, m.sender_id, m.request_id, ra.road_id, ra.remote_id FROM deliveries d JOIN messages m ON m.id = d.message_id JOIN road_agents ra ON ra.principal_id = d.recipient_id
       WHERE d.state = 'queued' AND d.version_id IS NOT NULL AND COALESCE(d.next_attempt_ms, 0) <= ? ORDER BY d.updated_at LIMIT 50`,
    )
    .all(sq.now()) as { message_id: string; recipient_id: string; version_id: string; kind: string; hop: number; thread_id: string; sender_id: string; request_id: string | null; road_id: string; remote_id: string; next_attempt_ms: number | null }[];
  let n = 0;
  for (const d of due) {
    const road = getRoad(sq, d.road_id);
    if (!road || road.state === 'closed') {
      sq.db.prepare("UPDATE deliveries SET state = 'failed', reason = 'The Road is closed', updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state = 'queued'").run(nowIso(), d.message_id, d.recipient_id);
      continue;
    }
    if (!flowing(road) || !sq.pushAllowed({ message_id: d.message_id, recipient_id: d.recipient_id, sender_id: d.sender_id, kind: d.kind as never })) {
      sq.deferPush(d);
      continue;
    }
    const sender = getPrincipal(sq.db, d.sender_id)!;
    const req = d.request_id ? (sq.db.prepare('SELECT * FROM requests WHERE id = ?').get(d.request_id) as { ask_message_id: string | null; message_id: string } | undefined) : sq.requestOfDelivery(d.message_id, d.recipient_id);
    let about: { yours?: string; mine?: string } | undefined;
    if (d.kind === 'answer' && req?.ask_message_id) {
      const link = sq.db.prepare('SELECT remote_message_id FROM road_links WHERE road_id = ? AND local_message_id = ?').get(d.road_id, req.ask_message_id) as { remote_message_id: string } | undefined;
      if (!link) continue;
      about = { yours: link.remote_message_id };
    } else if (d.kind === 'input' && req?.ask_message_id) {
      about = { mine: req.ask_message_id };
    } else if (d.kind !== 'ask') {
      // Posts in a thread don't cross Roads yet (asks, answers and follow-ups do).
      sq.db.prepare("UPDATE deliveries SET state = 'failed', reason = 'Only asks and answers cross a Road', updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state = 'queued'").run(nowIso(), d.message_id, d.recipient_id);
      continue;
    }
    const flags = d.kind === 'answer' ? (sq.db.prepare('SELECT state FROM requests WHERE id = ?').get(d.request_id) as { state: string } | undefined)?.state : undefined;
    const body = {
      road_id: road.peer_road_id,
      kind: d.kind,
      from: { id: sender.id, name: sender.name, vendor: sender.vendor, description: sender.description },
      // Whom it is for over there: an ask, and a follow-up (one ask to two of its agents is two requests, QC10-8).
      ...(d.kind === 'ask' || d.kind === 'input' ? { to: d.remote_id } : {}),
      message_id: d.message_id,
      // How many times the exchange has passed between agents already: it doesn't start again over there (QC12-8).
      hop: d.hop,
      ...(about ? { about } : {}),
      text: sq.versionBody(d.version_id),
      ...(flags === 'needs_input' ? { needs_input: true } : flags === 'declined' ? { decline: true } : {}),
    };
    sq.markPushed(
      d,
      null,
      () => {
        queue(sq, d.road_id, 'message', body, `msg:${d.message_id}:${d.recipient_id}`, { local_message_id: d.message_id, recipient_id: d.recipient_id, version_id: d.version_id });
      },
      'road',
    );
    n++;
  }
  return n;
}

const PATHS = { accept: '/road/v1/accept', state: '/road/v1/state', message: '/road/v1/messages', cancel: '/road/v1/messages', introduce: '/road/v1/introduce' } as const;
// Refusals that won't change by trying again (CONFLICT: the request it answers ended there, QC12-9).
const PERMANENT = new Set(['ROAD_CLOSED', 'NOT_FOUND', 'INVALID_REQUEST', 'FORBIDDEN', 'INVITE_INVALID', 'PAYLOAD_TOO_LARGE', 'STOPPED', 'CONFLICT', 'HOP_LIMIT', 'LOOP_DETECTED']);
/** Tries before an item is given up (about a day and a half at the hourly ceiling). */
const MAX_ATTEMPTS = 60;
const REVIEWED: readonly string[] = ['hold', 'owner_edits'];
const OPEN_REQUEST = ['held', 'queued', 'delivered', 'claimed', 'needs_input'];

interface OutboxRow {
  id: string;
  road_id: string;
  kind: keyof typeof PATHS;
  body: string;
  local_message_id: string | null;
  recipient_id: string | null;
  /** The delivery version it carries (QC59-1); null for one queued before that was kept. */
  version_id: string | null;
  attempts: number;
}

/** When each Road's other side last proved it holds the pinned key (a signed ping answer). */
const proven = new Map<string, number>();

/**
 * Whether a queued message may still cross, against everything as it is now (QC10-3): the Road, both principals, the
 * grants (sender to recipient, Road verbs and exposure included), the request still open and unexpired, the delivery
 * still standing, and the mediation: if it now asks the owner to review this pair and this copy was never reviewed, it
 * goes back to being held. 'send' | 'wait' | a reason to stop.
 */
function stillSendable(sq: Square, road: RoadRow, row: OutboxRow): 'send' | 'wait' | 'held' | string {
  if (!flowing(road) || sq.paused() || sq.journal.lagExceeded()) return 'wait';
  if (!row.local_message_id || !row.recipient_id) return 'gone';
  // Still this very item (QC59-1): another pass may have held it back and deleted it, and the owner released an edit
  // that was queued again as a new item. Then this one is superseded: left alone, never sent, never marked failed.
  if (!sq.db.prepare('SELECT 1 FROM road_outbox WHERE id = ?').get(row.id)) return 'superseded';
  const m = sq.db.prepare('SELECT sender_id, kind FROM messages WHERE id = ?').get(row.local_message_id) as { sender_id: string; kind: string } | undefined;
  const d = sq.db.prepare('SELECT state, mode, reviewed_at, version_id FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(row.local_message_id, row.recipient_id) as { state: string; mode: string; reviewed_at: string | null; version_id: string | null } | undefined;
  if (d && row.version_id !== null && d.version_id !== row.version_id) return 'superseded';
  if (!m || !d || d.state !== 'delivered') return 'withdrawn';
  if (!sq.deliverable(m.sender_id, row.recipient_id, m.kind as never)) return 'narrowed';
  const req = sq.db.prepare('SELECT state, expires_ms FROM requests WHERE (message_id = ? OR ask_message_id = ?) AND (recipient_id = ? OR asker_id = ?) ORDER BY updated_ms DESC LIMIT 1').get(row.local_message_id, row.local_message_id, row.recipient_id, row.recipient_id) as
    | { state: string; expires_ms: number }
    | undefined;
  if (req && m.kind !== 'answer' && (!OPEN_REQUEST.includes(req.state) || req.expires_ms <= sq.now())) return 'request closed';
  // A question asked back (needs input) whose request then ended or expired doesn't cross (QC32-2, as QC31-2); a final
  // answer or a decline leaves its request answered or declined and always may.
  if (m.kind === 'answer') {
    const asked = sq.db
      .prepare("SELECT 1 FROM messages x JOIN requests r ON r.id = x.request_id WHERE x.id = ? AND (r.state IN ('expired','canceled','rejected') OR (r.state NOT IN ('answered','declined') AND r.expires_ms <= ?))")
      .get(row.local_message_id, sq.now());
    if (asked) return 'request closed';
  }
  const mode = sq.effectiveMediation(m.sender_id, row.recipient_id)?.mode ?? 'hold';
  // Released by the owner (QC36-7): reviewed, whatever mode it was held under.
  if (REVIEWED.includes(mode) && !REVIEWED.includes(d.mode) && !d.reviewed_at) return 'held';
  return 'send';
}

/**
 * Sends what waits in the outbox. Each message is checked against the Road as it is now, then admitted to history and
 * custody as an external effect (QC10-5), and checked once more when the connection is up (QC10-4); the
 * other side first proves it holds its pinned key (QC10-7). A message that can't cross any more is marked so: its
 * delivery failed and its request ended, so the sender isn't left waiting (QC10-17).
 */
export async function sendRoadOutbox(sq: Square): Promise<number> {
  const rows = sq.db.prepare('SELECT * FROM road_outbox WHERE next_attempt_ms <= ? ORDER BY created_at LIMIT 20').all(sq.now()) as OutboxRow[];
  let n = 0;
  for (const row of rows) {
    const road = getRoad(sq, row.road_id);
    const later = (ms: number) => sq.db.prepare('UPDATE road_outbox SET attempts = attempts + 1, next_attempt_ms = ? WHERE id = ?').run(sq.now() + ms, row.id);
    const drop = (why: string) => {
      sq.db
        .transaction(() => {
          // Only this very item's (QC59-1): one already gone was superseded, and its delivery is another item's now.
          const mine = sq.db.prepare('DELETE FROM road_outbox WHERE id = ?').run(row.id).changes === 1;
          if (mine && row.kind === 'message' && row.local_message_id && row.recipient_id) {
            const iso = nowIso();
            sq.db.prepare("UPDATE deliveries SET state = 'failed', reason = ?, updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state = 'delivered'").run(`Didn't cross the Road (${why})`, iso, row.local_message_id, row.recipient_id);
            sq.db
              .prepare("UPDATE requests SET state = 'rejected', lease_until_ms = NULL, updated_at = ?, updated_ms = ? WHERE message_id = ? AND recipient_id = ? AND state IN ('queued','delivered','claimed')")
              .run(iso, sq.now(), row.local_message_id, row.recipient_id);
          }
        })
        .immediate();
      if (row.local_message_id) sq.logAfterRestrictive({ type: 'road.message_dropped', actor: sq.ownerIdOrSystem(), chain: [sq.ownerIdOrSystem()], subject: row.local_message_id, payload: { road: row.road_id, why } });
    };
    // Nothing leaves a held Road, of any kind (class R1): the item goes unsent.
    if (road?.state === 'held') {
      sq.db.prepare('DELETE FROM road_outbox WHERE id = ?').run(row.id);
      continue;
    }
    if (!road || (road.state === 'closed' && row.kind !== 'state')) {
      drop('closed');
      continue;
    }
    if (row.attempts >= MAX_ATTEMPTS) {
      drop('gave up');
      continue;
    }
    let check: () => boolean = () => true;
    if (row.kind === 'message') {
      const verdict = stillSendable(sq, road, row);
      if (verdict === 'superseded') continue;
      if (verdict === 'wait') {
        sq.db.prepare('UPDATE road_outbox SET next_attempt_ms = ? WHERE id = ?').run(sq.now() + 30_000, row.id);
        continue;
      }
      if (verdict === 'held') {
        // Mediation tightened since it was queued: back to the owner, as if it had been held from the start.
        sq.db
          .transaction(() => {
            const iso = nowIso();
            const mode = sq.effectiveMediation((sq.db.prepare('SELECT sender_id FROM messages WHERE id = ?').get(row.local_message_id) as { sender_id: string }).sender_id, row.recipient_id!)?.mode ?? 'hold';
            sq.db.prepare("UPDATE deliveries SET state = 'held', mode = ?, updated_at = ? WHERE message_id = ? AND recipient_id = ? AND state = 'delivered'").run(mode, iso, row.local_message_id, row.recipient_id);
            sq.db.prepare("UPDATE requests SET state = 'held', updated_at = ?, updated_ms = ? WHERE message_id = ? AND recipient_id = ? AND state IN ('queued','delivered')").run(iso, sq.now(), row.local_message_id, row.recipient_id);
            sq.db.prepare('DELETE FROM road_outbox WHERE id = ?').run(row.id);
          })
          .immediate();
        continue;
      }
      if (verdict !== 'send') {
        drop(verdict);
        continue;
      }
      // The other side proves it holds its pinned key before it is sent anything (cached a minute).
      if (Date.now() - (proven.get(road.id) ?? 0) > 60_000) {
        try {
          await roadCall(road.peer_origin, '/road/v1/ping', { road_id: road.peer_road_id }, sq.identity, { allowPrivate: sq.config.allowPrivateAgentUrls, nowSec: nowSec(), peerKey: road.peer_key });
          proven.set(road.id, Date.now());
        } catch {
          later(row.attempts < 12 ? Math.min(15_000 * 2 ** row.attempts, 3_600_000) : 3_600_000);
          continue;
        }
      }
      // An external effect: in history and custody before it leaves (no receipt, no send).
      const sender = (sq.db.prepare('SELECT sender_id FROM messages WHERE id = ?').get(row.local_message_id) as { sender_id: string }).sender_id;
      const version = (sq.db.prepare('SELECT version_id FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(row.local_message_id, row.recipient_id) as { version_id: string | null }).version_id;
      try {
        await sq.journal.admitExternal({ type: 'road.delivering', actor: sender, chain: [sender], subject: row.local_message_id, payload: { road: road.id, message: row.local_message_id, recipient: row.recipient_id, version } });
      } catch {
        later(10_000);
        continue;
      }
      check = () => {
        const r = getRoad(sq, row.road_id);
        return !!r && stillSendable(sq, r, row) === 'send';
      };
    } else if (row.kind === 'introduce') {
      // An introduction discloses a name and a purpose: not while the Road or the Square is paused, in history and
      // custody first, and checked again once connected (QC11-3).
      if (!flowing(road) || sq.paused() || sq.journal.lagExceeded()) {
        sq.db.prepare('UPDATE road_outbox SET next_attempt_ms = ? WHERE id = ?').run(sq.now() + 30_000, row.id);
        continue;
      }
      try {
        await sq.journal.admitExternal({ type: 'road.introduction_sending', actor: sq.ownerIdOrSystem(), chain: [sq.ownerIdOrSystem()], subject: road.id, payload: { road: road.id, outbox: row.id } });
      } catch {
        later(10_000);
        continue;
      }
      check = () => {
        const r = getRoad(sq, row.road_id);
        return flowing(r) && !sq.paused();
      };
    }
    try {
      const out = (await roadCall(road.peer_origin, PATHS[row.kind], JSON.parse(row.body), sq.identity, {
        allowPrivate: sq.config.allowPrivateAgentUrls,
        nowSec: nowSec(),
        peerKey: road.peer_key,
        beforeSend: check,
      })) as { message_id?: unknown };
      sq.db
        .transaction(() => {
          sq.db.prepare('DELETE FROM road_outbox WHERE id = ?').run(row.id);
          if (row.kind === 'message' && row.local_message_id && typeof out?.message_id === 'string' && ID.test(out.message_id)) {
            sq.db.prepare('INSERT OR IGNORE INTO road_links (road_id, local_message_id, remote_message_id) VALUES (?, ?, ?)').run(row.road_id, row.local_message_id, out.message_id);
          }
        })
        .immediate();
      n++;
    } catch (e) {
      if (e instanceof RoadCallError && e.code === 'STOPPED') {
        // Changed while connecting: decided again on the next pass, as it is then.
        later(1_000);
        continue;
      }
      if (e instanceof RoadCallError && e.code && PERMANENT.has(e.code)) {
        drop(e.code);
        continue;
      }
      later(row.attempts < 12 ? Math.min(15_000 * 2 ** row.attempts, 3_600_000) : 3_600_000);
    }
  }
  return n;
}

/**
 * Tells the other Square that a request across the Road stopped here (cancelled by whoever asked, or its agent disabled
 * or removed): the request on its side stops too, and anything it runs for it (QC10-9). Only for open requests between
 * one of our agents and one of its; nothing is sent back when the other side cancels (cancelFromRoad).
 */
export function queueRoadCancel(db: DB, requestId: string): void {
  const r = db.prepare('SELECT * FROM requests WHERE id = ?').get(requestId) as { id: string; ask_message_id: string | null; message_id: string; asker_id: string; recipient_id: string; state: string } | undefined;
  if (!r || !['held', 'queued', 'delivered', 'claimed', 'needs_input'].includes(r.state)) return;
  const viaRecipient = db.prepare('SELECT road_id, remote_id FROM road_agents WHERE principal_id = ?').get(r.recipient_id) as { road_id: string; remote_id: string } | undefined;
  const viaAsker = db.prepare('SELECT road_id, remote_id FROM road_agents WHERE principal_id = ?').get(r.asker_id) as { road_id: string; remote_id: string } | undefined;
  const via = viaRecipient ?? viaAsker;
  if (!via || (viaRecipient && viaAsker)) return;
  const road = db.prepare("SELECT * FROM roads WHERE id = ? AND state != 'closed'").get(via.road_id) as RoadRow | undefined;
  if (!road?.peer_road_id) return;
  const ask = r.ask_message_id ?? r.message_id;
  const local = getPrincipal(db, viaRecipient ? r.asker_id : r.recipient_id);
  if (!local) return;
  let about: { mine?: string; yours?: string };
  if (viaRecipient) {
    // Our agent asked theirs: the ask is ours (they hold a copy), for their agent.
    about = { mine: ask };
  } else {
    // Their agent asked ours: the ask is theirs.
    const link = db.prepare('SELECT remote_message_id FROM road_links WHERE road_id = ? AND local_message_id = ?').get(road.id, ask) as { remote_message_id: string } | undefined;
    if (!link) return;
    about = { yours: link.remote_message_id };
  }
  const key = `cancel:${r.id}`;
  db.prepare('INSERT OR IGNORE INTO road_outbox (id, road_id, kind, idempotency_key, body, local_message_id, recipient_id, next_attempt_ms, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, ?)').run(
    newId('outbox'),
    road.id,
    'cancel',
    key,
    JSON.stringify({
      road_id: road.peer_road_id,
      kind: 'cancel',
      idempotency_key: key,
      from: { id: local.id, name: local.name, vendor: local.vendor, description: '' },
      ...(viaRecipient ? { to: via.remote_id } : {}),
      message_id: ask,
      about,
    }),
    nowIso(),
  );
}

// Introductions

/** Ours: introduce someone to the other Square's owner over this Road (it lands in their requests, quarantined). */
export function introduce(sq: Square, owner: Principal, id: string, raw: unknown): { queued: true } {
  if (!isOwner(owner)) throw new SquareError('FORBIDDEN', 'Only the owner can introduce.');
  const r = getRoad(sq, id);
  if (!flowing(r)) throw new SquareError('ROAD_CLOSED', 'This Road is not open.');
  const b = z.object({ name: z.string().trim().min(1).max(60), purpose: z.string().trim().min(1).max(500) }).safeParse(raw);
  if (!b.success) throw new SquareError('INVALID_REQUEST', b.error.issues[0]?.message ?? 'Who, and why?');
  if (findSecrets(`${b.data.name}\n${b.data.purpose}`).length) throw new SquareError('INVALID_REQUEST', 'That contains a password, key or token.');
  const key = `intro:${newId('outbox')}`;
  // It tells the other Square something: admitted to history first (QC11-3), and to custody again when it is sent.
  sq.assertMayExpand();
  sq.log({ type: 'road.introducing', actor: owner.id, chain: [owner.id], subject: id, payload: { road: id, name: b.data.name } });
  queue(sq, id, 'introduce', { road_id: r.peer_road_id, name: b.data.name, purpose: b.data.purpose }, key);
  return { queued: true };
}

/** Theirs: an introduction arrives and waits in the owner's requests, quarantined and granting nothing. */
export function receiveIntroduction(sq: Square, road: RoadRow, raw: unknown): { request_id: string } {
  if (!flowing(road)) throw new SquareError('ROAD_CLOSED', 'This Road is not open.');
  const b = z.object({ name: z.string().trim().min(1).max(60), purpose: z.string().trim().min(1).max(500), idempotency_key: z.string().regex(/^[A-Za-z0-9._:-]{1,120}$/) }).safeParse(raw);
  if (!b.success) throw new SquareError('INVALID_REQUEST', 'Not an introduction.');
  // A key carrying a credential is refused; the key is kept hashed, like a message's (QC11-11).
  if (findSecrets(b.data.idempotency_key).length) throw new SquareError('INVALID_REQUEST', 'That carries a credential.');
  const introKey = sha256hex(`intro:${b.data.idempotency_key}`);
  const seen = sq.db.prepare('SELECT local_message_id FROM road_inbox WHERE road_id = ? AND idempotency_key = ?').get(road.id, introKey) as { local_message_id: string } | undefined;
  if (seen) return { request_id: seen.local_message_id };
  const waiting = (sq.db.prepare("SELECT COUNT(*) AS n FROM connect_requests WHERE state = 'quarantined' AND identity = ?").get(`road:${road.id}`) as { n: number }).n;
  if (waiting >= 5) throw new SquareError('RATE_LIMITED', 'Too many introductions waiting from this Square.', { retryAfterSec: 3600 });
  const id = newId('connect');
  const clean = (s: string) => (findSecrets(s).length ? '[removed]' : s);
  sq.db
    .transaction(() => {
      sq.db
        .prepare("INSERT INTO connect_requests (id, poll_hash, name, purpose, scopes, level, identity, domain, state, created_at, expires_ms) VALUES (?, ?, ?, ?, '[]', 0, ?, NULL, 'quarantined', ?, ?)")
        .run(id, sha256hex(randomBytes(32)), clean(b.data.name), `Introduced by ${road.peer_name}: ${clean(b.data.purpose)}`, `road:${road.id}`, nowIso(), sq.now() + 7 * 86_400_000);
      sq.db.prepare('INSERT INTO road_inbox (road_id, idempotency_key, local_message_id, created_at, created_ms) VALUES (?, ?, ?, ?, ?)').run(road.id, introKey, id, nowIso(), sq.now());
    })
    .immediate();
  sq.logAfterRestrictive({ type: 'road.introduction_received', actor: sq.ownerIdOrSystem(), chain: [sq.ownerIdOrSystem()], subject: id, payload: { road: road.id, request: id } });
  return { request_id: id };
}

export { principalView };

const lastRefresh = new Map<string, number>();

/** Each flowing Road's remote roster, asked for again every ten minutes (and soon after the Road opens). */
export async function refreshRosters(sq: Square): Promise<number> {
  let n = 0;
  for (const r of sq.db.prepare("SELECT id FROM roads WHERE state = 'open' AND peer_paused = 0 AND local_approved_at IS NOT NULL AND peer_approved_at IS NOT NULL").all() as { id: string }[]) {
    if (Date.now() - (lastRefresh.get(r.id) ?? 0) < 10 * 60_000) continue;
    lastRefresh.set(r.id, Date.now());
    try {
      await refreshRemoteRoster(sq, r.id);
      n++;
    } catch {
      // Tried again in ten minutes.
    }
  }
  return n;
}

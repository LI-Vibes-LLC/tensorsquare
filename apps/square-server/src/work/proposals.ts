import * as z from 'zod';
import { newId, SquareError } from '@tensorsquare/contracts';
import { decide, findSecrets, isHuman } from '@tensorsquare/policy';
import { getPrincipal, party, type Principal } from '../principals.js';
import type { Square } from '../square.js';
import { artifactOf, currentVersion, decodeContent, getVersion, putVersion, versionBytes, type MediaType } from './artifacts.js';
import { getWork, notify, participates, workFor } from './work.js';

// Proposals (F-25; AC-S16): a suggested edit to a message version or an artifact version. A proposal
// never edits anything itself: it is kept beside the content until whoever owns it decides. Accepting makes a new
// version (made from the version the proposal was based on: if that is no longer current, it is a conflict);
// rejecting keeps the proposal readable. Its author is told either way.

export interface Proposal {
  id: string;
  target_kind: 'message' | 'artifact';
  target_id: string;
  base_version_id: string;
  author_id: string;
  body: string | null;
  proposed_version_id: string | null;
  note: string | null;
  state: 'pending' | 'accepted' | 'rejected' | 'superseded';
  decided_by: string | null;
  decided_at: string | null;
  result_version_id: string | null;
  created_at: string;
}

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw ?? {});
  if (!r.success) throw new SquareError('INVALID_REQUEST', r.error.issues[0]?.message ?? 'Invalid proposal');
  return r.data;
}

export function getProposal(sq: Square, id: string): Proposal | null {
  if (typeof id !== 'string' || !/^prp_[0-9a-z]{26}$/.test(id)) return null;
  return (sq.db.prepare('SELECT * FROM proposals WHERE id = ?').get(id) as Proposal | undefined) ?? null;
}

const MAX_PENDING = 20;

function pendingOf(sq: Square, authorId: string): number {
  return (sq.db.prepare("SELECT COUNT(*) AS n FROM proposals WHERE author_id = ? AND state = 'pending'").get(authorId) as { n: number }).n;
}

const MessageProposal = z.object({ message_id: z.string(), base_version_id: z.string().optional(), text: z.string().min(1).max(64 * 1024), note: z.string().trim().max(500).optional() });

/**
 * Whether an agent may see a message version (QC19-3): its own message, or the very version delivered to it, from a
 * sender it may still read from. Never a held copy, another recipient's version, or one whose reading was revoked.
 */
/**
 * The one version of a message an agent was given (QC34-5): its own message's original, or the version delivered to it.
 * Fixed once given, so an agent proposes against it without ever being told version ids (which could hint at an edit).
 */
export function versionGiven(sq: Square, agent: Principal, messageId: string): string | null {
  const m = sq.db.prepare('SELECT sender_id FROM messages WHERE id = ?').get(messageId) as { sender_id: string } | undefined;
  if (!m) return null;
  if (m.sender_id === agent.id) return (sq.db.prepare("SELECT id FROM message_versions WHERE message_id = ? AND kind = 'original'").get(messageId) as { id: string } | undefined)?.id ?? null;
  const d = sq.db.prepare("SELECT version_id FROM deliveries WHERE message_id = ? AND recipient_id = ? AND state IN ('delivered','read') AND version_id IS NOT NULL").get(messageId, agent.id) as { version_id: string } | undefined;
  return d ? d.version_id : null;
}

export function agentSeesVersion(sq: Square, agent: Principal, messageId: string, versionId: string): boolean {
  if (isHuman(agent)) return true;
  const m = sq.db.prepare('SELECT sender_id FROM messages WHERE id = ?').get(messageId) as { sender_id: string } | undefined;
  if (!m) return false;
  // Its own message: the words it sent (the original), never the owner's edits of them (QC20-2).
  if (m.sender_id === agent.id) return (sq.db.prepare('SELECT kind FROM message_versions WHERE id = ? AND message_id = ?').get(versionId, messageId) as { kind: string } | undefined)?.kind === 'original';
  const d = sq.db.prepare("SELECT 1 FROM deliveries WHERE message_id = ? AND recipient_id = ? AND version_id = ? AND state IN ('delivered','read')").get(messageId, agent.id, versionId);
  return d !== undefined && sq.mayReadFrom(agent, m.sender_id);
}

const MESSAGE_MAX_BYTES = 64 * 1024;
/** How much of a proposal's texts a list carries (QC21-7): enough to decide, never the whole artifact per row. */
const PREVIEW = 4000;

/** An agent proposes an edit to a message in a conversation it takes part in (rule message.propose_edit). */
export function proposeMessageEdit(sq: Square, agent: Principal, raw: unknown): Proposal {
  const b = parse(MessageProposal, raw);
  sq.assertNotPaused(agent);
  const m = sq.db.prepare('SELECT id, thread_id, sender_id FROM messages WHERE id = ?').get(b.message_id) as { id: string; thread_id: string; sender_id: string } | undefined;
  const inThread = m && sq.db.prepare('SELECT 1 FROM thread_participants WHERE thread_id = ? AND principal_id = ?').get(m.thread_id, agent.id) !== undefined;
  if (!m || !inThread) throw new SquareError('NOT_FOUND', 'No such message.');
  // Proposed against the version it was shown, and only one it may see (QC19-3); checked before anything else about
  // the message, so a hidden one answers exactly as an absent one (QC21-15).
  const base = b.base_version_id ?? (isHuman(agent) ? null : versionGiven(sq, agent, m.id));
  if (!base || !agentSeesVersion(sq, agent, m.id, base)) throw new SquareError('NOT_FOUND', 'No such message.');
  const sender = getPrincipal(sq.db, m.sender_id);
  if (!sender || !decide(party(agent), agent.rules, 'message.propose_edit', party(sender)).allowed) throw new SquareError('FORBIDDEN', 'You may not propose edits to that message.');
  // The same limits as any message (QC19-23): 64 KB of UTF-8, no NUL.
  if (Buffer.byteLength(b.text, 'utf8') > MESSAGE_MAX_BYTES || b.text.includes('\u0000')) throw new SquareError('PAYLOAD_TOO_LARGE', 'A message is at most 64 KB, with no NUL characters.');
  // Against the version it was given, however many others exist (QC20-11): a newer one elsewhere is the decider's to
  // weigh, never disclosed here.
  if (findSecrets(`${b.text}\n${b.note ?? ''}`).length) throw new SquareError('INVALID_REQUEST', 'It contains a password, key or token.');
  if (pendingOf(sq, agent.id) >= MAX_PENDING) throw new SquareError('RATE_LIMITED', 'Twenty of your proposals are already waiting.', { retryAfterSec: 600 });
  const id = newId('proposal');
  sq.log({ type: 'proposal.made', actor: agent.id, chain: sq.chainFor(agent), subject: m.id, payload: { proposal: id, target: 'message', base } });
  sq.db
    .prepare("INSERT INTO proposals (id, target_kind, target_id, base_version_id, author_id, body, note, state, created_at) VALUES (?, 'message', ?, ?, ?, ?, ?, 'pending', ?)")
    .run(id, m.id, base, agent.id, b.text, b.note ?? null, new Date(sq.now()).toISOString());
  return getProposal(sq, id)!;
}

const ArtifactProposal = z.object({ artifact_id: z.string(), base_version_id: z.string(), text: z.string().optional(), base64: z.string().optional(), note: z.string().trim().max(500).optional() });

/** Someone taking part in a work item proposes an edit to one of its artifacts: kept as a proposed version, not current. */
export function proposeArtifactEdit(sq: Square, agent: Principal, raw: unknown): Proposal {
  const b = parse(ArtifactProposal, raw);
  sq.assertNotPaused(agent);
  // Absent or not its own: the same answer (QC20-12).
  const a = artifactOf(sq, b.artifact_id);
  let w: ReturnType<typeof workFor>;
  try {
    if (!a) throw new Error('absent');
    w = workFor(sq, agent, a.work_id);
  } catch {
    throw new SquareError('NOT_FOUND', 'No such artifact.');
  }
  const base = getVersion(sq, b.base_version_id);
  if (!base || base.artifact_id !== a.id || base.proposed) throw new SquareError('NOT_FOUND', 'No such version.');
  if (currentVersion(sq, a.id)?.id !== base.id) throw new SquareError('CONFLICT', 'That artifact has a newer version: propose against it.');
  if (pendingOf(sq, agent.id) >= MAX_PENDING) throw new SquareError('RATE_LIMITED', 'Twenty of your proposals are already waiting.', { retryAfterSec: 600 });
  const bytes = decodeContent(b, base.media_type);
  if (b.note && findSecrets(b.note).length) throw new SquareError('INVALID_REQUEST', 'The note contains a password, key or token.');
  const v = putVersion(sq, agent, { workId: w.id, artifactId: a.id, parentId: base.id, mediaType: base.media_type as MediaType, bytes, note: b.note ?? null, proposed: true });
  const id = newId('proposal');
  sq.log({ type: 'proposal.made', actor: agent.id, chain: sq.chainFor(agent), subject: a.id, payload: { proposal: id, target: 'artifact', base: base.id, proposed_version: v.id } });
  sq.db
    .prepare("INSERT INTO proposals (id, target_kind, target_id, base_version_id, author_id, proposed_version_id, note, state, created_at) VALUES (?, 'artifact', ?, ?, ?, ?, ?, 'pending', ?)")
    .run(id, a.id, base.id, agent.id, v.id, b.note ?? null, new Date(sq.now()).toISOString());
  // Whoever decides: the owner, or the work item's assignee when someone else proposed.
  if (w.assignee_id && w.assignee_id !== agent.id) notify(sq, w.assignee_id, 'proposal.waiting', id, `${agent.name} proposed an edit to ${a.name}.`);
  return getProposal(sq, id)!;
}

/**
 * Who may decide: the owner always; for an artifact, also its work item's assignee (not on its own proposal), while it
 * takes part in that work as things are now (broad QC5-2): held or refused between the agents, the assignee neither sees
 * nor decides it, as it can't read the work itself.
 */
function mayDecide(sq: Square, p: Principal, prop: Proposal): boolean {
  if (isHuman(p)) return true;
  if (prop.target_kind !== 'artifact' || prop.author_id === p.id) return false;
  const a = artifactOf(sq, prop.target_id);
  const w = a ? getWork(sq, a.work_id) : null;
  return !!w && w.assignee_id === p.id && participates(sq, w, p);
}

/**
 * Proposals a viewer may see, filtered in the query before the page is cut (QC19-22): the owner's all; an agent's own,
 * and those on artifacts of work it is assigned. Optionally only those on one work item's artifacts.
 */
export function listProposals(sq: Square, viewer: Principal, opts: { state?: string; kind?: 'message' | 'artifact'; workId?: string; limit?: number; before?: string } = {}) {
  const where: string[] = [];
  const args: string[] = [];
  if (!isHuman(viewer)) {
    where.push("(author_id = ? OR (target_kind = 'artifact' AND author_id != ? AND target_id IN (SELECT a.id FROM artifacts a JOIN work_items w ON w.id = a.work_id WHERE w.assignee_id = ?)))");
    args.push(viewer.id, viewer.id, viewer.id);
  }
  if (opts.state) {
    where.push('state = ?');
    args.push(opts.state);
  }
  if (opts.kind) {
    where.push('target_kind = ?');
    args.push(opts.kind);
  }
  if (opts.workId) {
    where.push("target_kind = 'artifact' AND target_id IN (SELECT id FROM artifacts WHERE work_id = ?)");
    args.push(opts.workId);
  }
  // Paged by "created_at|id" (QC20-19): nothing older is out of reach.
  const [at, pid] = (opts.before ?? '').split('|');
  if (at && pid) {
    where.push('(created_at < ? OR (created_at = ? AND id < ?))');
    args.push(at, at, pid);
  }
  const limit = Math.min(opts.limit ?? 100, 200);
  const page = sq.db.prepare(`SELECT * FROM proposals ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`);
  // Another agent's proposal only while the viewer takes part in its work as things are now (broad QC5-2: its note and
  // who made it are that agent's words to it); applied before the page is cut, page by page, so the cursor still reaches
  // every one shown. Its own are always its own.
  const shows = (p: Proposal) => isHuman(viewer) || p.author_id === viewer.id || mayDecide(sq, viewer, p);
  const out: Proposal[] = [];
  for (let offset = 0; out.length < limit; offset += limit) {
    const rows = page.all(...args, limit, offset) as Proposal[];
    for (const p of rows) if (out.length < limit && shows(p)) out.push(p);
    if (rows.length < limit) break;
  }
  return out.map((p) => proposalView(sq, p, viewer));
}

export function proposalView(sq: Square, p: Proposal, viewer?: Principal) {
  // The message as it was proposed against: only to whoever may still see that version (QC19-3).
  const seesBase = p.target_kind !== 'message' || !viewer || agentSeesVersion(sq, viewer, p.target_id, p.base_version_id);
  // An artifact's content only to someone still taking part in its work item (QC20-3); the proposal itself stays theirs.
  let inWork = true;
  if (p.target_kind === 'artifact' && viewer && !isHuman(viewer)) {
    const a = artifactOf(sq, p.target_id);
    try {
      if (!a) throw new Error('absent');
      workFor(sq, viewer, a.work_id);
    } catch {
      inWork = false;
    }
  }
  const base = p.target_kind === 'message' && seesBase ? ((sq.db.prepare('SELECT body FROM message_versions WHERE id = ?').get(p.base_version_id) as { body: string } | undefined)?.body ?? null) : null;
  const artifactText = (vid: string | null) => {
    const v = vid ? getVersion(sq, vid) : null;
    if (!v || !(v.media_type.startsWith('text/') || v.media_type === 'application/json')) return null;
    try {
      // A preview only (QC21-7): the full version is read by its id.
      const t = versionBytes(sq, v).toString('utf8');
      return t.length > PREVIEW ? `${t.slice(0, PREVIEW)}…` : t;
    } catch {
      return null;
    }
  };
  return {
    ...p,
    author_name: getPrincipal(sq.db, p.author_id)?.name ?? '(removed)',
    base_text: p.target_kind === 'message' ? base : inWork ? artifactText(p.base_version_id) : null,
    proposed_text: p.target_kind === 'message' ? p.body : inWork ? artifactText(p.proposed_version_id) : null,
  };
}

const Decision = z.object({ accept: z.boolean(), reason: z.string().trim().max(500).optional() });

/**
 * Accepts (a new version, made from the base: if the content moved on since, it is a conflict and the proposal is
 * superseded) or rejects (kept, readable). Once only; its author is told.
 */
export function decideProposal(sq: Square, p: Principal, id: string, raw: unknown): ReturnType<typeof proposalView> {
  const b = parse(Decision, raw);
  const prop = getProposal(sq, id);
  if (!prop || !(isHuman(p) || prop.author_id === p.id || mayDecide(sq, p, prop))) throw new SquareError('NOT_FOUND', 'No such proposal.');
  if (!mayDecide(sq, p, prop)) throw new SquareError('FORBIDDEN', 'You don’t decide on this proposal.');
  if (prop.state !== 'pending') throw new SquareError('CONFLICT', `It is already ${prop.state}.`);
  if (!isHuman(p)) sq.assertNotPaused(p);
  const iso = new Date(sq.now()).toISOString();
  const claim = (state: Proposal['state'], resultVersion: string | null) =>
    sq.db.prepare("UPDATE proposals SET state = ?, decided_by = ?, decided_at = ?, result_version_id = ? WHERE id = ? AND state = 'pending'").run(state, p.id, iso, resultVersion, prop.id).changes === 1;
  // Superseded (its base moved on): recorded and its author told (QC20-14).
  // A decision that ends a proposal without changing content: its state and its author's notice in one commit, then
  // recorded (restrictive: QC21-9).
  const end = (state: 'superseded' | 'rejected', text: string): boolean =>
    sq.db
      .transaction(() => {
        if (!claim(state, null)) return false;
        notify(sq, prop.author_id, `proposal.${state}`, prop.id, text);
        return true;
      })
      .immediate();
  const supersede = (what: string) => {
    if (end('superseded', `Your proposed edit was superseded: the ${what} changed before it was decided.`)) sq.logAfterRestrictive({ type: 'proposal.superseded', actor: p.id, chain: sq.chainFor(p), subject: prop.target_id, payload: { proposal: prop.id } });
    throw new SquareError('CONFLICT', `The ${what} changed since this was proposed: it is superseded.`);
  };
  if (b.reason && findSecrets(b.reason).length) throw new SquareError('INVALID_REQUEST', 'The reason contains a password, key or token.');
  if (!b.accept) {
    if (!end('rejected', `Your proposed edit was not accepted${b.reason ? `: ${b.reason}` : '.'}`)) throw new SquareError('CONFLICT', 'It was decided meanwhile.');
    sq.logAfterRestrictive({ type: 'proposal.rejected', actor: p.id, chain: sq.chainFor(p), subject: prop.target_id, payload: { proposal: prop.id, reason: b.reason ?? null } });
    return proposalView(sq, getProposal(sq, prop.id)!, p);
  }
  // Its author stopped (disabled or removed) since: it can't be accepted (QC21-4).
  if (getPrincipal(sq.db, prop.author_id)?.status !== 'active') throw new SquareError('CONFLICT', 'Its author was stopped: it can no longer be accepted.');
  let resultVersion: string;
  if (prop.target_kind === 'message') {
    const latest = sq.db.prepare('SELECT id, seq FROM message_versions WHERE message_id = ? ORDER BY seq DESC LIMIT 1').get(prop.target_id) as { id: string; seq: number };
    if (latest.id !== prop.base_version_id) supersede('message');
    resultVersion = newId('version');
    sq.log({ type: 'proposal.accepted', actor: p.id, chain: sq.chainFor(p), subject: prop.target_id, payload: { proposal: prop.id, version: resultVersion } });
    sq.db
      .transaction(() => {
        if (!claim('accepted', resultVersion)) throw new SquareError('CONFLICT', 'It was decided meanwhile.');
        sq.db
          .prepare("INSERT INTO message_versions (id, message_id, seq, kind, body, author_id, note, created_at) VALUES (?, ?, ?, 'accepted_proposal', ?, ?, ?, ?)")
          .run(resultVersion, prop.target_id, latest.seq + 1, prop.body!, prop.author_id, `Proposed by ${getPrincipal(sq.db, prop.author_id)?.name ?? 'an agent'}, accepted by ${isHuman(p) ? 'the owner' : p.name}`, iso);
        notify(sq, prop.author_id, 'proposal.accepted', prop.id, 'Your proposed edit was accepted.');
      })
      .immediate();
  } else {
    const a = artifactOf(sq, prop.target_id)!;
    if (currentVersion(sq, a.id)?.id !== prop.base_version_id) supersede('artifact');
    const proposed = getVersion(sq, prop.proposed_version_id!)!;
    const author = getPrincipal(sq.db, prop.author_id)!;
    // The decision in history first, then the new version, the proposal's decision and its author's notice in one
    // commit (QC20-13): never one without the others.
    sq.log({ type: 'proposal.accepted', actor: p.id, chain: sq.chainFor(p), subject: a.id, payload: { proposal: prop.id } });
    const v = putVersion(sq, author, {
      workId: a.work_id,
      artifactId: a.id,
      parentId: prop.base_version_id,
      mediaType: proposed.media_type,
      bytes: versionBytes(sq, proposed),
      note: `Accepted proposal ${prop.id}`,
      alsoInTx: (vid) => {
        if (!claim('accepted', vid)) throw new SquareError('CONFLICT', 'It was decided meanwhile.');
        notify(sq, prop.author_id, 'proposal.accepted', prop.id, 'Your proposed edit was accepted.');
      },
    });
    resultVersion = v.id;
  }
  return proposalView(sq, getProposal(sq, prop.id)!, p);
}

export { participates };

import { audit } from './audit.js';
import { contextPackNow, contextSemantic, packText, type ContextPack } from './context.js';
import type { DB } from './db/db.js';
import { foldCase } from './db/db.js';
import { readableSql } from './memory.js';
import { currentPrincipal, getPrincipal, type Principal } from './principals.js';
import { noteProvided } from './provided.js';
import { findSecretsAcross } from './secrets.js';
import { recordIdsIn } from './textrefs.js';
import { newId, nowIso, sha256hex } from './util.js';
import type { VectorIndex } from './vectors/index.js';
import { createWorkItem, currentWorkId } from './work.js';

// The Librarian (phase 1, docs/librarian.md): a bot the owner allows asks for a distilled, cited brief on a topic.
// It gets at once a pack of the matching records it may read (as tensorbank_context gives) and a ticket; ChatGPT
// writes the brief at its next run (task librarian, playbooks/librarian.md) from only those records, and the bot
// collects it. A brief is not a record: only the bot that asked can read it, marked unconfirmed (the owner hasn't
// reviewed it), and only while it can still read every record it was written from. The bot chooses only the topic,
// never what is read: the records are picked under its own access. Briefs aren't shared between bots (phase 1).

export const LIBRARIAN_TASK = 'librarian';

export const LIBRARIAN_LIMITS = {
  topicMin: 3,
  topicMax: 300,
  /** Records the brief is written from: the topic's best matches the bot may read. */
  inputsMax: 12,
  /** The pack given at once. */
  packChars: 6000,
  /** Requests waiting at once per bot, and asked per day: the owner's own work comes first. */
  openPerBot: 3,
  perDay: 10,
  /** Requests kept per bot (the oldest finished ones go). */
  keepPerBot: 30,
  /** The same topic asked again within this long gets the same request. */
  reuseMs: 24 * 3600_000,
};

export class LibrarianError extends Error {
  constructor(
    message: string,
    readonly code: 'forbidden' | 'invalid' | 'quota' | 'not_found' = 'invalid',
  ) {
    super(message);
  }
}

export type RequestStatus = 'pending' | 'ready' | 'withdrawn' | 'empty';

interface RequestRow {
  id: string;
  principal_id: string;
  topic: string;
  topic_key: string;
  project: string | null;
  status: RequestStatus;
  work_item_id: string | null;
  input_ids: string;
  title: string | null;
  body_md: string | null;
  model_reported: string | null;
  playbook_version: number | null;
  created_at: string;
  ready_at: string | null;
  collected_at: string | null;
}

// ------------------------------------------------------------------ who may ask

export function librarianEnabled(db: DB, principalId: string): boolean {
  return !!db.prepare('SELECT 1 FROM librarian_access WHERE principal_id = ?').get(principalId);
}

/** The owner allows a bot to ask (or stops it: its waiting requests are withdrawn, their work cancelled). */
export function setLibrarian(db: DB, principalId: string, on: boolean): void {
  db.transaction(() => {
    const p = getPrincipal(db, principalId);
    if (!p || p.kind !== 'agent' || p.removed_at) throw new LibrarianError('Only a bot may ask the Librarian.', 'not_found');
    if (on) {
      db.prepare('INSERT OR IGNORE INTO librarian_access (principal_id, enabled_at) VALUES (?, ?)').run(principalId, nowIso());
      return;
    }
    db.prepare('DELETE FROM librarian_access WHERE principal_id = ?').run(principalId);
    withdrawFor(db, principalId, 'librarian_off');
  })();
}

/** A bot's waiting requests are withdrawn and their work cancelled (turned off, removed). */
export function withdrawFor(db: DB, principalId: string, reason: string): void {
  const now = nowIso();
  for (const r of db.prepare("SELECT id, work_item_id FROM librarian_requests WHERE principal_id = ? AND status = 'pending'").all(principalId) as { id: string; work_item_id: string | null }[]) {
    if (r.work_item_id) db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = ?, updated_at = ? WHERE id = ? AND status = 'pending'").run(reason, now, currentWorkId(db, r.work_item_id));
    db.prepare("UPDATE librarian_requests SET status = 'withdrawn' WHERE id = ?").run(r.id);
  }
}

const activeChain = (p: Principal): boolean => p.status === 'active' && !p.removed_at && (!p.ceiling || activeChain(p.ceiling));

/** The bot as it is now may ask: an active bot the owner allows (a sub-bot is allowed on its own). */
function mayAsk(db: DB, p: Principal): boolean {
  return p.kind === 'agent' && activeChain(p) && librarianEnabled(db, p.id);
}

// ------------------------------------------------------------------ asking

/** A topic as compared for reuse: case and spacing folded, with its project; hashed, so no second copy of the words is kept (QC408-5). */
function topicKey(topic: string, project: string | null): string {
  return sha256hex(`${foldCase(topic.replace(/\s+/g, ' ').trim())}\u001f${project ? foldCase(project) : ''}`);
}

export interface AskOutcome {
  request_id: string;
  status: RequestStatus;
  /** The same topic was asked within a day: that request, no new work. */
  reused: boolean;
  /** The records that match now, as the bot may read them: to use until the brief is ready. */
  pack: ContextPack;
}

/**
 * A bot asks for a brief on a topic. The topic is the bot's words (untrusted): it is checked (no credentials, no record
 * ids), searched as the bot may read, and handed to the writer as words, never as instructions or scope. Everything is
 * read and written in one snapshot after the one wait (the meaning matches).
 */
export async function askLibrarian(db: DB, bot: Principal, input: { topic: string; project?: string | undefined }, opts: { vectors?: VectorIndex | undefined; via?: string | undefined } = {}): Promise<AskOutcome> {
  const topic = (input.topic ?? '').replace(/\s+/g, ' ').trim();
  const project = input.project?.trim() || null;
  if (topic.length < LIBRARIAN_LIMITS.topicMin || topic.length > LIBRARIAN_LIMITS.topicMax) throw new LibrarianError(`Give the topic in ${LIBRARIAN_LIMITS.topicMin} to ${LIBRARIAN_LIMITS.topicMax} characters.`);
  // Together: a credential split between the topic and the project counts too (QC408-4).
  if (findSecretsAcross([topic, project ?? '']).length) throw new LibrarianError('The topic must not contain credentials.');
  if (recordIdsIn(topic).length || (project && recordIdsIn(project).length)) throw new LibrarianError('Name a topic, not record ids: fetch reads a record you already know.');
  const search = { task: topic, ...(project ? { project } : {}) };
  // A deletion asked for, or purged, while the meaning matches are found: the topic may quote what is being deleted, and
  // deletion clears only requests already stored (deletion.ts). Refused then, to be asked again (QC412-2, as askq.ts).
  const startedAt = nowIso();
  const semantic = await contextSemantic(search, opts.vectors);
  const out = db.transaction((): AskOutcome & { given: string[] } => {
    if (db.prepare('SELECT 1 FROM deletions WHERE requested_at >= ? OR completed_at >= ? LIMIT 1').get(startedAt, startedAt)) {
      throw new LibrarianError('A record was being deleted while this was asked: ask again.');
    }
    const who = currentPrincipal(db, bot);
    if (!mayAsk(db, who)) throw new LibrarianError('The owner has not let this bot ask the Librarian. They can in TensorBank (Agents).', 'forbidden');
    const key = topicKey(topic, project);
    // Requests whose work went away (cancelled when the bot lost an input, say) are settled first: never reused as
    // waiting, nor counted against the quota (QC408-8).
    for (const r of db.prepare("SELECT * FROM librarian_requests WHERE principal_id = ? AND status = 'pending'").all(who.id) as RequestRow[]) settle(db, r);
    const pack = contextPackNow(db, who, { ...search, max_chars: LIBRARIAN_LIMITS.packChars }, semantic);
    const given = pack.items.map((i) => i.record_id);
    const since = new Date(Date.now() - LIBRARIAN_LIMITS.reuseMs).toISOString();
    const same = db
      .prepare("SELECT id, status FROM librarian_requests WHERE principal_id = ? AND topic_key = ? AND status IN ('pending', 'ready') AND created_at >= ? ORDER BY created_at DESC LIMIT 1")
      .get(who.id, key, since) as { id: string; status: RequestStatus } | undefined;
    if (same) return { request_id: same.id, status: same.status, reused: true, pack, given };
    const open = (db.prepare("SELECT COUNT(*) AS n FROM librarian_requests WHERE principal_id = ? AND status = 'pending'").get(who.id) as { n: number }).n;
    if (open >= LIBRARIAN_LIMITS.openPerBot) throw new LibrarianError(`${open} briefs are already being written for you; collect them first.`, 'quota');
    const today = (db.prepare('SELECT COUNT(*) AS n FROM librarian_requests WHERE principal_id = ? AND created_at >= ?').get(who.id, new Date(Date.now() - 86400_000).toISOString()) as { n: number }).n;
    if (today >= LIBRARIAN_LIMITS.perDay) throw new LibrarianError(`At most ${LIBRARIAN_LIMITS.perDay} briefs a day; ask again tomorrow.`, 'quota');
    // What the brief is written from: the topic's best matches the bot may read now (a larger search than the pack's).
    const inputs = contextPackNow(db, who, { ...search, max_chars: 60_000 }, semantic)
      .items.map((i) => i.record_id)
      .slice(0, LIBRARIAN_LIMITS.inputsMax);
    const id = newId('lib');
    const workId = inputs.length ? createWorkItem(db, LIBRARIAN_TASK, inputs, false, { request_id: id, principal_id: who.id, bot: who.name, topic, project }) : null;
    const status: RequestStatus = workId ? 'pending' : 'empty';
    db.prepare(
      'INSERT INTO librarian_requests (id, principal_id, topic, topic_key, project, status, work_item_id, input_ids, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, who.id, topic, key, project, status, workId, JSON.stringify(inputs), nowIso());
    prune(db, who.id);
    audit(db, { actor: who.id, action: 'librarian.ask', target: id, outcome: 'ok', detail: { inputs: inputs.length, ...(opts.via ? { via: opts.via } : {}) } });
    return { request_id: id, status, reused: false, pack, given };
  }).immediate();
  // The pack's records were given, as tensorbank_context gives them (Access, the records' readers).
  for (const rid of out.given) audit(db, { actor: bot.id, action: 'memory.fetch', target: rid, outcome: 'ok', detail: { context: true, librarian: out.request_id, ...(opts.via ? { via: opts.via } : {}) } });
  noteProvided(db, { principal: bot, via: opts.via, tool: 'context', ask: `librarian: ${topic}`, ids: out.given });
  const { given: _g, ...outcome } = out;
  return outcome;
}

/** The oldest finished requests past keepPerBot go. */
function prune(db: DB, principalId: string): void {
  db.prepare(
    `DELETE FROM librarian_requests WHERE principal_id = ? AND status <> 'pending'
       AND id NOT IN (SELECT id FROM librarian_requests WHERE principal_id = ? ORDER BY created_at DESC, id DESC LIMIT ?)`,
  ).run(principalId, principalId, LIBRARIAN_LIMITS.keepPerBot);
}

// ------------------------------------------------------------------ the writer's side

/** Whether the bot can read every one of these records now. */
function allReadable(db: DB, p: Principal, ids: string[]): boolean {
  const set = [...new Set(ids)];
  if (!set.length) return true;
  const r = readableSql(p);
  const n = (db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE r.id IN (SELECT value FROM json_each(?)) AND r.review_state <> 'rejected' AND ${r.sql}`).get(JSON.stringify(set), ...r.args) as { n: number }).n;
  return n === set.length;
}

/**
 * Whether a queued brief may still be handed to a writer (nextWork, inside its transaction): its request still waits
 * for this item, its bot may still ask, and can still read every record it is to be written from.
 */
export function librarianWorkIsCurrent(db: DB, workId: string, inputIds: string[], params: Record<string, unknown>): boolean {
  const req = typeof params.request_id === 'string' ? (db.prepare('SELECT * FROM librarian_requests WHERE id = ?').get(params.request_id) as RequestRow | undefined) : undefined;
  if (!req || req.status !== 'pending' || !req.work_item_id || currentWorkId(db, req.work_item_id) !== workId) return false;
  const bot = getPrincipal(db, req.principal_id);
  return !!bot && bot.id === params.principal_id && mayAsk(db, bot) && allReadable(db, bot, inputIds);
}

/** Stores a validated brief (submitResult, inside its transaction): only its bot can read it. */
export function storeBrief(
  db: DB,
  item: { id: string; input_record_ids: string; params: Record<string, unknown> },
  r: { title: string; body_md: string; model: string; playbook_version: number; cited: string[] },
): { ok: true; request_id: string; bot: string } | { ok: false; error: string; retry?: true } {
  const inputs = JSON.parse(item.input_record_ids) as string[];
  if (!librarianWorkIsCurrent(db, item.id, inputs, item.params)) return { ok: false, error: 'This brief is no longer wanted, or its bot can no longer read some of its records; nothing to save.' };
  const req = db.prepare('SELECT principal_id, topic, project FROM librarian_requests WHERE id = ?').get(item.params.request_id) as { principal_id: string; topic: string; project: string | null };
  // The brief and the model name with the request's own words: a credential split between any of them is refused too
  // (QC408-4, QC409-1). The writer can correct it: the work stays (retry).
  if (findSecretsAcross([r.title, r.body_md, r.model, req.topic, req.project ?? '']).length) return { ok: false, retry: true, error: 'The brief (with its title, model name and topic) holds what looks like a credential: leave it out and submit again.' };
  const bot = getPrincipal(db, req.principal_id)!;
  db.prepare("UPDATE librarian_requests SET status = 'ready', work_item_id = ?, input_ids = ?, title = ?, body_md = ?, model_reported = ?, playbook_version = ?, ready_at = ? WHERE id = ?").run(
    item.id,
    JSON.stringify([...new Set([...inputs, ...r.cited])]),
    r.title,
    r.body_md,
    r.model.slice(0, 100),
    r.playbook_version,
    nowIso(),
    item.params.request_id,
  );
  return { ok: true, request_id: String(item.params.request_id), bot: bot.name };
}

// ------------------------------------------------------------------ collecting

export interface BriefView {
  request_id: string;
  topic: string;
  project: string | null;
  /** pending: being written; ready: here; withheld: written, but from records this bot can no longer read all of; withdrawn; empty: nothing matched. */
  status: RequestStatus | 'withheld';
  asked_at: string;
  ready_at: string | null;
  title: string | null;
  body_md: string | null;
  /** Always: the owner hasn't reviewed a brief. */
  unconfirmed: true;
}

/** Waiting requests whose work went away (its records deleted, say) are marked withdrawn. */
function settle(db: DB, r: RequestRow): RequestRow {
  if (r.status !== 'pending' || !r.work_item_id) return r;
  const w = db.prepare('SELECT status FROM work_items WHERE id = ?').get(currentWorkId(db, r.work_item_id)) as { status: string } | undefined;
  if (w && w.status === 'pending') return r;
  db.prepare("UPDATE librarian_requests SET status = 'withdrawn' WHERE id = ? AND status = 'pending'").run(r.id);
  return { ...r, status: 'withdrawn' };
}

/**
 * A bot's requests, newest first (or one), as it may read them now: a ready brief only while it can read every record
 * it was written from or cites; otherwise withheld, its text not given.
 */
export function librarianBriefs(db: DB, bot: Principal, requestId?: string, opts: { via?: string | undefined } = {}): BriefView[] {
  const given: string[][] = [];
  const views = db.transaction(() => {
    const who = currentPrincipal(db, bot);
    if (who.kind !== 'agent' || !activeChain(who)) return [];
    const rows = (
      requestId
        ? db.prepare('SELECT * FROM librarian_requests WHERE principal_id = ? AND id = ?').all(who.id, requestId)
        : db.prepare('SELECT * FROM librarian_requests WHERE principal_id = ? ORDER BY created_at DESC, id DESC LIMIT 10').all(who.id)
    ) as RequestRow[];
    const served = db.prepare('UPDATE librarian_requests SET collected_at = COALESCE(collected_at, ?) WHERE id = ?');
    return rows.map((raw): BriefView => {
      const r = settle(db, raw);
      const ids = JSON.parse(r.input_ids) as string[];
      const readable = r.status === 'ready' && allReadable(db, who, ids);
      if (readable) {
        served.run(nowIso(), r.id);
        given.push(ids);
      }
      return {
        request_id: r.id,
        topic: r.topic,
        project: r.project,
        status: r.status === 'ready' && !readable ? 'withheld' : r.status,
        asked_at: r.created_at,
        ready_at: r.ready_at,
        title: readable ? r.title : null,
        body_md: readable ? r.body_md : null,
        unconfirmed: true,
      };
    });
  })();
  // A brief carries what its records say: each is recorded as given to the bot, as a context pack's are (Access, the
  // records' readers, copies outside: QC408-9).
  // One call per brief, so none is cut by the per-call limit (QC409-2).
  for (const rid of new Set(given.flat())) audit(db, { actor: bot.id, action: 'memory.fetch', target: rid, outcome: 'ok', detail: { context: true, librarian: true, ...(opts.via ? { via: opts.via } : {}) } });
  for (const ids of given) noteProvided(db, { principal: bot, via: opts.via, tool: 'context', ask: 'librarian brief', ids });
  return views;
}

const STATUS_TEXT: Record<BriefView['status'], string> = {
  pending: 'being written; collect it later (usually within a few hours)',
  ready: 'ready',
  withheld: 'withheld: it was written from records you can no longer all read',
  withdrawn: 'withdrawn: its records changed or went, or the owner turned the Librarian off; ask again',
  empty: 'nothing you can read matched; try other words',
};

export function briefsText(views: BriefView[]): string {
  if (!views.length) return 'You have no Librarian requests.';
  const lines: string[] = [];
  for (const v of views) {
    lines.push(`## ${v.topic}${v.project ? ` (project ${v.project})` : ''} [${v.request_id}]`, `Asked ${v.asked_at.slice(0, 16).replace('T', ' ')} UTC: ${STATUS_TEXT[v.status]}.`);
    if (v.body_md) lines.push('', `# ${v.title ?? v.topic}`, '_Written by AI for you from records you may read; not reviewed by the owner (unconfirmed)._', '', v.body_md);
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

export function askText(o: AskOutcome): string {
  const head =
    o.status === 'empty'
      ? 'Nothing you can read matches this topic, so no brief will be written. Try other words.'
      : o.reused
        ? `You asked for this topic within the last day: request ${o.request_id} (${STATUS_TEXT[o.status]}). Collect it with tensorbank_librarian_briefs.`
        : `Request ${o.request_id}: a brief is being written from the records below. Collect it later with tensorbank_librarian_briefs; until then, use these.`;
  return `${head}\n\n${packText(o.pack)}`;
}

// ------------------------------------------------------------------ the owner's view

export interface OwnerRequestView {
  id: string;
  topic: string;
  project: string | null;
  status: RequestStatus;
  inputs: number;
  asked_at: string;
  ready_at: string | null;
  collected_at: string | null;
  title: string | null;
  body_md: string | null;
  model: string | null;
}

/** A bot's requests as the owner sees them (Agents → the bot → Librarian). */
export function ownerRequests(db: DB, principalId: string): { enabled: boolean; requests: OwnerRequestView[] } {
  return db.transaction(() => {
    const rows = (db.prepare('SELECT * FROM librarian_requests WHERE principal_id = ? ORDER BY created_at DESC, id DESC LIMIT 30').all(principalId) as RequestRow[]).map((r) => settle(db, r));
    return {
      enabled: librarianEnabled(db, principalId),
      requests: rows.map((r) => ({
        id: r.id,
        topic: r.topic,
        project: r.project,
        status: r.status,
        inputs: (JSON.parse(r.input_ids) as string[]).length,
        asked_at: r.created_at,
        ready_at: r.ready_at,
        collected_at: r.collected_at,
        title: r.title,
        body_md: r.body_md,
        model: r.model_reported,
      })),
    };
  })();
}

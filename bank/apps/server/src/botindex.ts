import { agentPolicy, readsPrivateContext, type AgentPolicy } from './agents.js';
import type { DB } from './db/db.js';
import { readableSql } from './memory.js';
import { getPrincipal, listPrincipals, removePrincipal, type Principal } from './principals.js';
import { newId, nowIso, sha256hex } from './util.js';
import { createWorkItem, recordFingerprint, withdrawInvalidPending } from './work.js';
import { getRecords } from './records.js';
import { withdrawFor } from './librarian.js';

// Bot indexes: a short, readable map of what one bot can read, so it knows what TensorBank holds
// for it and which searches pull exactly what it needs. ChatGPT writes each index (task bot-index,
// playbooks/bot-index.md) from only the records that bot can read, guided by the owner's brief.
// An index is not a record: only its bot can read it, and only while it can still read every
// record the index was written from (a policy change or a deletion withholds it until rebuilt).

export const INDEX_TASK = 'bot-index';

export const INDEX_LIMITS = {
  /** Records given to the writer: syntheses first, then confirmed and owner records, then the newest. */
  inputsMax: 120,
  purposeMax: 500,
  briefMax: 2000,
  /** A changed index is rebuilt at most this often... */
  minRebuildMs: 24 * 3600_000,
  /** ...and every index at least this often. */
  maxAgeMs: 7 * 24 * 3600_000,
  /** An index is updated from what changed (rather than written anew) when at most this many records did. */
  updateMaxChanged: 40,
};

export const PLATFORMS = ['chatgpt-dot', 'grok-bot', 'hermes', 'other'] as const;
export type Platform = (typeof PLATFORMS)[number];

export interface AgentProfile {
  principal_id: string;
  platform: Platform;
  purpose: string | null;
  index_brief: string | null;
  connect_until: number | null;
  connected_at: string | null;
  created_at: string;
  updated_at: string;
}

export function getProfile(db: DB, principalId: string): AgentProfile | undefined {
  return db.prepare('SELECT * FROM agent_profiles WHERE principal_id = ?').get(principalId) as AgentProfile | undefined;
}

export function saveProfile(db: DB, principalId: string, p: { platform: Platform; purpose: string | null; index_brief: string | null }): void {
  const now = nowIso();
  db.prepare(
    `INSERT INTO agent_profiles (principal_id, platform, purpose, index_brief, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (principal_id) DO UPDATE SET platform = excluded.platform, purpose = excluded.purpose, index_brief = excluded.index_brief, updated_at = excluded.updated_at`,
  ).run(principalId, p.platform, p.purpose, p.index_brief, now, now);
}

/** Opens (or with 0, closes) the window in which the approval page offers this bot first. */
export function setConnectWindow(db: DB, principalId: string, minutes: number): number | null {
  const until = minutes > 0 ? Math.floor(Date.now() / 1000) + minutes * 60 : null;
  db.prepare('UPDATE agent_profiles SET connect_until = ?, updated_at = ? WHERE principal_id = ?').run(until, nowIso(), principalId);
  return until;
}

/** The bot waiting to connect, if a window is open (the most recently opened one). */
export function waitingBot(db: DB): string | undefined {
  const row = db
    .prepare(
      `SELECT p.id FROM agent_profiles a JOIN principals p ON p.id = a.principal_id
       WHERE a.connect_until > unixepoch() AND p.kind = 'agent' AND p.status = 'active' ORDER BY a.connect_until DESC LIMIT 1`,
    )
    .get() as { id: string } | undefined;
  return row?.id;
}

/**
 * Removes a bot (Agents -> Remove): its connection is revoked, disabled, renamed and hidden
 * (removePrincipal), and its profile, indexes and pending index work go. Records it saved stay.
 */
export function removeBot(db: DB, principalId: string, out?: { revoked: number }): { removed: boolean; saves: number } {
  // Immediate: the write lock comes before the first read, so the removal can't fail half-way (verify-5).
  return db.transaction(() => {
    const saves = (db.prepare("SELECT COUNT(*) AS n FROM records WHERE origin_principal_id = ? AND lifecycle_state <> 'deleted'").get(principalId) as { n: number }).n;
    // Its sub-bots go with it (they act only through its connection); their saves stay too.
    for (const sub of db.prepare('SELECT id FROM principals WHERE parent_id = ? AND removed_at IS NULL').all(principalId) as { id: string }[]) removeBot(db, sub.id, out);
    if (!removePrincipal(db, principalId, out)) return { removed: false, saves };
    db.prepare('DELETE FROM agent_profiles WHERE principal_id = ?').run(principalId);
    db.prepare('DELETE FROM bot_indexes WHERE principal_id = ?').run(principalId);
    // Its Librarian requests: waiting ones withdrawn with their work, then all of them, and its permission (librarian.ts).
    withdrawFor(db, principalId, 'bot_removed');
    db.prepare('DELETE FROM librarian_requests WHERE principal_id = ?').run(principalId);
    db.prepare('DELETE FROM librarian_access WHERE principal_id = ?').run(principalId);
    db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'bot_removed', updated_at = ? WHERE task = ? AND status = 'pending' AND json_extract(params, '$.principal_id') = ?").run(nowIso(), INDEX_TASK, principalId);
    return { removed: true, saves };
  }).immediate();
}

/** After the owner approves a bot's connection: the window closes and the first connection is noted. */
export function markConnected(db: DB, principalId: string): void {
  db.prepare('UPDATE agent_profiles SET connect_until = NULL, connected_at = COALESCE(connected_at, ?), updated_at = ? WHERE principal_id = ?').run(nowIso(), nowIso(), principalId);
}

// ------------------------------------------------------------------ what a bot can read

/**
 * Active, non-fixture, non-rejected records the connection can read, as the index and catalog see
 * them. (readableSql leaves rejected records fetchable by id for the owner's apps; a catalog that
 * recommends records must not.)
 */
function indexableWhere(p: Principal): { sql: string; args: unknown[] } {
  const r = readableSql(p);
  return { sql: `${r.sql} AND r.lifecycle_state = 'active' AND r.is_fixture = 0 AND r.review_state <> 'rejected'`, args: r.args };
}

/** Every record the catalog given to the index writer is computed from. */
function indexableIds(db: DB, p: Principal): string[] {
  const w = indexableWhere(p);
  return (db.prepare(`SELECT r.id FROM records r WHERE ${w.sql} ORDER BY r.id`).all(...w.args) as { id: string }[]).map((r) => r.id);
}

/**
 * What the index depends on: the policy, the brief and purpose, and every readable record's
 * title, text, review state, project and type. A different basis means the index is out of date.
 */
export function indexBasis(db: DB, p: Principal): string {
  const w = indexableWhere(p);
  // Tags too: the index and catalog recommend tag filters.
  const rows = db
    .prepare(
      `SELECT r.id, r.title, r.body_sha256, r.review_state, r.project, r.type,
         (SELECT group_concat(tag, ',') FROM (SELECT t.tag FROM record_tags t WHERE t.record_id = r.id ORDER BY t.tag)) AS tags
       FROM records r WHERE ${w.sql} ORDER BY r.id`,
    )
    .raw()
    .all(...w.args);
  const prof = getProfile(db, p.id);
  return sha256hex(JSON.stringify({ policy: agentPolicy(p), team: p.team, brief: prof?.index_brief ?? null, purpose: prof?.purpose ?? null, rows }));
}

function selectInputs(db: DB, p: Principal): string[] {
  const w = indexableWhere(p);
  return (
    db
      .prepare(
        // Project briefs first (current state), then digests of long histories, other summaries,
        // confirmed records, the rest; a transcript that has a digest comes last (the digest covers it).
        `SELECT r.id FROM records r WHERE ${w.sql}
         ORDER BY CASE WHEN r.type = 'brief' THEN 0 WHEN r.type = 'digest' THEN 1 WHEN r.kind = 'derived' THEN 2
                       WHEN EXISTS (SELECT 1 FROM digests d WHERE d.record_id = r.id) THEN 5
                       WHEN r.review_state = 'confirmed' OR r.origin_kind = 'owner' THEN 3 ELSE 4 END, r.updated_at DESC
         LIMIT ${INDEX_LIMITS.inputsMax}`,
      )
      .all(...w.args) as { id: string }[]
  ).map((r) => r.id);
}

export interface Catalog {
  readable: number;
  projects: { name: string; records: number }[];
  types: { type: string; records: number }[];
  tags: { tag: string; records: number }[];
  /** Topic syntheses and summaries: the best starting points. */
  syntheses: { id: string; title: string }[];
  recent: { id: string; title: string; type: string; project: string | null; date: string }[];
}

/** A live, deterministic overview of what the bot can read (no AI): counts, projects, tags, starting points. */
export function botCatalog(db: DB, p: Principal): Catalog {
  const w = indexableWhere(p);
  const q = <T>(sql: string) => db.prepare(sql).all(...w.args) as T[];
  return {
    readable: (db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE ${w.sql}`).get(...w.args) as { n: number }).n,
    projects: q<{ name: string; records: number }>(
      `SELECT r.project AS name, COUNT(*) AS records FROM records r WHERE ${w.sql} AND r.project IS NOT NULL GROUP BY r.project ORDER BY records DESC, name LIMIT 20`,
    ),
    types: q<{ type: string; records: number }>(`SELECT r.type, COUNT(*) AS records FROM records r WHERE ${w.sql} GROUP BY r.type ORDER BY records DESC, r.type LIMIT 15`),
    tags: q<{ tag: string; records: number }>(
      `SELECT t.tag, COUNT(*) AS records FROM record_tags t JOIN records r ON r.id = t.record_id WHERE ${w.sql} GROUP BY t.tag ORDER BY records DESC, t.tag LIMIT 25`,
    ),
    syntheses: q<{ id: string; title: string }>(`SELECT r.id, r.title FROM records r WHERE ${w.sql} AND r.kind = 'derived' ORDER BY r.updated_at DESC LIMIT 10`),
    recent: q<{ id: string; title: string; type: string; project: string | null; date: string }>(
      `SELECT r.id, r.title, r.type, r.project, COALESCE(r.source_created_at, r.created_at) AS date FROM records r WHERE ${w.sql} ORDER BY date DESC LIMIT 10`,
    ),
  };
}

/** The policy in words, for the index writer (never sent to the bot). */
export function describeAccess(policy: AgentPolicy, team: string | null): string {
  const parts: string[] = [];
  if (policy.read.everything) parts.push('every record bots may read (Gmail and rejected records never are)');
  else {
    if (policy.read.team) parts.push(team ? `records saved by bots in team "${team}"` : 'its own saves');
    for (const r of policy.read.allow) parts.push(`records whose ${r.field} is "${r.value}"`);
    if (!parts.length) parts.push('nothing');
  }
  const deny = policy.read.deny.map((r) => `${r.field} "${r.value}"`);
  return `Reads ${parts.join(', plus ')}${deny.length ? `, except records with ${deny.join(' or ')}` : ''}. ${
    policy.write.perHour > 0 ? `Saves go to project "${policy.write.project}" for the owner to review.` : 'Read only.'
  }`;
}

// ------------------------------------------------------------------ index state

interface IndexRow {
  id: string;
  principal_id: string;
  work_item_id: string;
  title: string;
  body_md: string;
  input_ids: string;
  basis: string;
  model_reported: string;
  playbook_version: number;
  created_at: string;
}

export type IndexState = 'none' | 'ready' | 'stale' | 'withheld';

export interface IndexStatus {
  state: IndexState;
  pending_work_id: string | null;
  built_at: string | null;
  inputs: number;
  model: string | null;
}

function latestIndex(db: DB, principalId: string): IndexRow | undefined {
  return db.prepare('SELECT * FROM bot_indexes WHERE principal_id = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(principalId) as IndexRow | undefined;
}

function pendingIndexWork(db: DB, principalId: string): string | null {
  const row = db
    .prepare("SELECT id FROM work_items WHERE task = ? AND status = 'pending' AND json_extract(params, '$.principal_id') = ? ORDER BY created_at LIMIT 1")
    .get(INDEX_TASK, principalId) as { id: string } | undefined;
  return row?.id ?? null;
}

/** Whether the bot can still read every record an index was written from. */
function stillReadable(db: DB, p: Principal, ids: string[]): boolean {
  if (ids.length === 0) return true;
  const r = readableSql(p);
  const n = (db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE r.id IN (SELECT value FROM json_each(?)) AND ${r.sql}`).get(JSON.stringify(ids), ...r.args) as { n: number }).n;
  return n === new Set(ids).size;
}

export function indexStatus(db: DB, p: Principal): IndexStatus & { row?: IndexRow } {
  const row = latestIndex(db, p.id);
  const pending = pendingIndexWork(db, p.id);
  if (!row) return { state: 'none', pending_work_id: pending, built_at: null, inputs: 0, model: null };
  const ids = JSON.parse(row.input_ids) as string[];
  const state: IndexState = !stillReadable(db, p, ids) ? 'withheld' : row.basis !== indexBasis(db, p) ? 'stale' : 'ready';
  return { state, pending_work_id: pending, built_at: row.created_at, inputs: ids.length, model: row.model_reported, row };
}

/**
 * The index a bot may read now, or null (none yet, or withheld until rebuilt). `since` is when its
 * inputs were read (its work item was queued), not when it was written: anything changed after
 * that is news to the bot (newSince), even if it arrived while the index was being written.
 */
export function readableIndex(db: DB, p: Principal): { title: string; body_md: string; built_at: string; since: string; up_to_date: boolean } | null {
  // Asked for through one of the owner's apps that is limited (or a dot through one): an index is written from the bot's
  // purpose and brief, owner's words no record bounds, so it isn't served there (the live catalog still is).
  // A sub-bot's primary bot (its ceiling) is no such app: what counts is the app above it, if it is asked for through one.
  const app = p.parent_id && p.ceiling?.kind === 'agent' ? p.ceiling.ceiling : p.ceiling;
  if (app && !readsPrivateContext(app)) return null;
  const s = indexStatus(db, p);
  if (!s.row || s.state === 'withheld') return null;
  const queued = (db.prepare('SELECT created_at FROM work_items WHERE id = ?').get(s.row.work_item_id) as { created_at: string } | undefined)?.created_at;
  return { title: s.row.title, body_md: s.row.body_md, built_at: s.row.created_at, since: queued ?? s.row.created_at, up_to_date: s.state === 'ready' };
}

/**
 * Queues an index build for a bot (unless one is pending, or it can read nothing yet). Returns the
 * work id. Inputs, catalog, dependencies and basis are read, and the item written, in one
 * write-locked transaction, so a change from another process (an ingest) can't fall between them.
 */
export function queueIndex(db: DB, p: Principal, reason: string): string | null {
  return db.transaction(() => queueIndexLocked(db, getPrincipal(db, p.id) ?? p, reason)).immediate();
}

function queueIndexLocked(db: DB, p: Principal, reason: string): string | null {
  withdrawUnusableIndexWork(db);
  const pending = pendingIndexWork(db, p.id);
  if (pending) return pending;
  const prof = getProfile(db, p.id);
  const policy = agentPolicy(p);
  const common = {
    principal_id: p.id,
    bot: p.name,
    platform: prof?.platform ?? 'other',
    purpose: prof?.purpose ?? null,
    brief: prof?.index_brief ?? null,
    access: describeAccess(policy, p.team),
    catalog: botCatalog(db, p),
    // The writer may use anything in the catalog (project and tag names, counts), so the index
    // depends on every record behind it, not only the ones it reads in full.
    deps: indexableIds(db, p),
    basis: indexBasis(db, p),
    reason,
  };
  // A few records changed since the last index, the bot as it was: the index is updated from them, not written anew.
  // The weekly refresh is always written anew.
  const update = reason === 'weekly refresh' ? null : updatePlan(db, p, common);
  if (update) {
    return createWorkItem(db, INDEX_TASK, update.inputs, false, { ...common, mode: 'update', previous_index_md: update.previous, prev_fp: update.prevFp, prev_confirmed: update.prevConfirmed });
  }
  const inputs = selectInputs(db, p);
  if (inputs.length === 0) return null;
  return createWorkItem(db, INDEX_TASK, inputs, false, common);
}

/**
 * An update of a bot's index rather than a new one: when its last index is readable, was written for the bot as it is
 * (profile and access unchanged), and at most INDEX_LIMITS.updateMaxChanged records it can read changed since that
 * index was asked for. The writer gets the previous index and those records; what the previous index cites and that
 * hasn't changed may be cited again (prev_fp: each as it was, so a change to one makes the request out of date).
 */
function updatePlan(
  db: DB,
  p: Principal,
  now: { brief: string | null; purpose: string | null; platform: string; access: string; deps: string[] },
): { inputs: string[]; previous: string; prevFp: Record<string, string>; prevConfirmed: string[] } | null {
  const s = indexStatus(db, p);
  if (!s.row || s.state === 'withheld') return null;
  const prev = db.prepare('SELECT created_at, params FROM work_items WHERE id = ?').get(s.row.work_item_id) as { created_at: string; params: string | null } | undefined;
  if (!prev) return null;
  const pp = (prev.params ? JSON.parse(prev.params) : {}) as Record<string, unknown>;
  if ((pp.brief ?? null) !== now.brief || (pp.purpose ?? null) !== now.purpose || (pp.platform ?? 'other') !== now.platform || pp.access !== now.access) return null;
  const w = indexableWhere(p);
  const changed = (
    db.prepare(`SELECT r.id FROM records r WHERE ${w.sql} AND r.type <> 'digest-part' AND r.updated_at > ? ORDER BY r.updated_at DESC LIMIT ?`).all(...w.args, prev.created_at, INDEX_LIMITS.updateMaxChanged + 1) as {
      id: string;
    }[]
  ).map((r) => r.id);
  if (changed.length === 0 || changed.length > INDEX_LIMITS.updateMaxChanged) return null;
  const readable = new Set(now.deps);
  // Everything the previous index was written from (its records and catalog, cited or not: a project name, a count)
  // must still be what the bot reads, so carrying its text keeps it bound to them (they stay in deps); else it is
  // written anew, from what the bot can read now.
  if ((JSON.parse(s.row.input_ids) as string[]).some((id) => !readable.has(id))) return null;
  const cited = [...new Set([...s.row.body_md.matchAll(/\[(rec_[0-9a-z]{26})\]/g)].map((m) => m[1]!))].filter((id) => !changed.includes(id));
  if (cited.some((id) => !readable.has(id))) return null;
  const carried = [...getRecords(db, cited).values()];
  const prevFp = Object.fromEntries(carried.map((r) => [r.id, recordFingerprint(r)]));
  // Which of them are confirmed: the index states their claims without "(unconfirmed)", so a confirmation withdrawn
  // before the update is written makes it out of date (indexWorkIsCurrent), as for any input (work.ts confirmationWithdrawn).
  const prevConfirmed = carried.filter((r) => r.review_state === 'confirmed').map((r) => r.id);
  return { inputs: changed, previous: s.row.body_md, prevFp, prevConfirmed };
}

/**
 * Pending index requests a writer would never be handed (every input gone, or a catalog showing a record the bot can
 * no longer see) are cancelled, so they hold no bot's place: the schedule or a rebuild queues a current one.
 */
function withdrawUnusableIndexWork(db: DB): void {
  withdrawInvalidPending(db, INDEX_TASK);
  const cancel = db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'input_changed', updated_at = ? WHERE id = ? AND status = 'pending'");
  for (const w of db.prepare("SELECT id, params FROM work_items WHERE task = ? AND status = 'pending'").all(INDEX_TASK) as { id: string; params: string | null }[]) {
    if (!indexWorkIsCurrent(db, w.params ? (JSON.parse(w.params) as Record<string, unknown>) : {})) cancel.run(nowIso(), w.id);
  }
}

/**
 * Hourly: queues the indexes that need building. Withheld or missing: now. Changed: at most once a
 * day. Unchanged: after a week. Pending builds for bots that were disabled are cancelled.
 */
export function scheduleIndexes(db: DB, nowMs = Date.now()): string[] {
  db.prepare(
    `UPDATE work_items SET status = 'cancelled', cancel_reason = 'bot_removed', updated_at = ? WHERE task = ? AND status = 'pending'
     AND json_extract(params, '$.principal_id') NOT IN (SELECT id FROM principals WHERE kind = 'agent' AND status = 'active')`,
  ).run(nowIso(), INDEX_TASK);
  withdrawUnusableIndexWork(db);
  const queued: string[] = [];
  // Each as loaded for use: a sub-bot with its primary as ceiling (a bare row reads nothing, so its index would look withheld).
  for (const p of listPrincipals(db).filter((x) => x.kind === 'agent' && x.status === 'active').map((x) => getPrincipal(db, x.id)!)) {
    const s = indexStatus(db, p);
    if (s.pending_work_id) continue;
    const age = s.built_at ? nowMs - Date.parse(s.built_at) : Infinity;
    const due =
      s.state === 'none' || s.state === 'withheld' ? true : age >= INDEX_LIMITS.maxAgeMs || (s.state === 'stale' && age >= INDEX_LIMITS.minRebuildMs);
    if (!due) continue;
    const id = queueIndex(db, p, s.state === 'none' ? 'first index' : s.state === 'withheld' ? 'records changed' : s.state === 'stale' ? 'records changed' : 'weekly refresh');
    if (id) queued.push(id);
  }
  return queued;
}

/**
 * Whether a queued index request may still be handed to the writer: its bot is active and can
 * still see every record behind the catalog the request carries (else the catalog could show a
 * record deleted, rejected or denied since). Called by nextWork inside its transaction.
 */
export function indexWorkIsCurrent(db: DB, params: Record<string, unknown>): boolean {
  const bot = typeof params.principal_id === 'string' ? getPrincipal(db, params.principal_id) : undefined;
  if (!bot || bot.kind !== 'agent' || bot.status !== 'active' || !Array.isArray(params.deps)) return false;
  // What the writer is told about the bot, as it is now: its profile (purpose, brief, platform) and its access. A change
  // to any of them makes the request out of date (Rebuild, a new brief, a changed policy).
  const prof = getProfile(db, bot.id);
  if (
    (params.brief ?? null) !== (prof?.index_brief ?? null) ||
    (params.purpose ?? null) !== (prof?.purpose ?? null) ||
    (params.platform ?? 'other') !== (prof?.platform ?? 'other') ||
    params.access !== describeAccess(agentPolicy(bot), bot.team)
  ) {
    return false;
  }
  // The catalog's project, type and tag names as they are now (their counts and the newest records move with every record
  // that arrives; a renamed or new tag or project is what the writer would describe wrongly).
  const cat = params.catalog as Catalog | null | undefined;
  if (!cat) return false;
  const now = botCatalog(db, bot);
  const names = (c: Catalog) => JSON.stringify([c.projects.map((x) => x.name).sort(), c.types.map((x) => x.type).sort(), c.tags.map((x) => x.tag).sort()]);
  if (names(cat) !== names(now)) return false;
  // And every record the catalog already shows (newest records and syntheses) as it is now: a corrected title, type,
  // project or date would be described wrongly. (Which records are newest, and the counts, may move; that's not checked.)
  const shown = db.prepare('SELECT title, type, project, COALESCE(source_created_at, created_at) AS date FROM records WHERE id = ?');
  for (const r of cat.recent ?? []) {
    const cur = shown.get(r.id) as { title: string; type: string; project: string | null; date: string } | undefined;
    if (!cur || cur.title !== r.title || cur.type !== r.type || (cur.project ?? null) !== (r.project ?? null) || cur.date !== r.date) return false;
  }
  for (const r of cat.syntheses ?? []) {
    const cur = shown.get(r.id) as { title: string } | undefined;
    if (!cur || cur.title !== r.title) return false;
  }
  // An update re-cites what the previous index cited, as it was then (updatePlan): each must be as it was.
  if (params.prev_fp && typeof params.prev_fp === 'object') {
    const fp = params.prev_fp as Record<string, string>;
    const now = getRecords(db, Object.keys(fp));
    if (Object.keys(fp).some((id) => !now.has(id) || recordFingerprint(now.get(id)!) !== fp[id])) return false;
    const confirmed = Array.isArray(params.prev_confirmed) ? (params.prev_confirmed as string[]) : [];
    if (confirmed.some((id) => now.get(id)?.review_state !== 'confirmed')) return false;
  }
  const deps = [...new Set(params.deps as string[])];
  if (deps.length === 0) return true;
  const w = indexableWhere(bot);
  const n = (db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE r.id IN (SELECT value FROM json_each(?)) AND ${w.sql}`).get(JSON.stringify(deps), ...w.args) as { n: number }).n;
  return n === deps.length;
}

/** Replaces an out-of-date index request with a fresh one (inside the caller's transaction). */
export function requeueIndex(db: DB, workId: string, params: Record<string, unknown>): void {
  db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'replaced', updated_at = ? WHERE id = ? AND status = 'pending'").run(nowIso(), workId);
  const bot = typeof params.principal_id === 'string' ? getPrincipal(db, params.principal_id) : undefined;
  if (bot && bot.kind === 'agent' && bot.status === 'active') queueIndexLocked(db, bot, 'records changed');
}

/** Stores a validated index submission (called from submitResult, inside its transaction). */
export function storeIndex(
  db: DB,
  item: { id: string; input_record_ids: string; params: Record<string, unknown> },
  r: { title: string; body_md: string; model: string; playbook_version: number },
): { ok: true; index_id: string; bot: string } | { ok: false; error: string } {
  const principalId = item.params.principal_id;
  const bot = typeof principalId === 'string' ? getPrincipal(db, principalId) : undefined;
  if (!bot || bot.kind !== 'agent' || bot.status !== 'active') return { ok: false, error: 'The bot this index was for is no longer active; nothing to save.' };
  // Without the full list of records behind the catalog, the index could never be safely withheld.
  if (!Array.isArray(item.params.deps)) return { ok: false, error: 'This index request is out of date; a new one will be queued.' };
  const deps = [...new Set([...(JSON.parse(item.input_record_ids) as string[]), ...(item.params.deps as string[])])];
  const id = newId('bix');
  db.prepare(
    'INSERT INTO bot_indexes (id, principal_id, work_item_id, title, body_md, input_ids, basis, model_reported, playbook_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, bot.id, item.id, r.title, r.body_md, JSON.stringify(deps), String(item.params.basis ?? ''), r.model, r.playbook_version, nowIso());
  // Older versions are kept for the owner's view, up to five per bot.
  db.prepare('DELETE FROM bot_indexes WHERE principal_id = ? AND id NOT IN (SELECT id FROM bot_indexes WHERE principal_id = ? ORDER BY created_at DESC, id DESC LIMIT 5)').run(bot.id, bot.id);
  return { ok: true, index_id: id, bot: bot.name };
}

export interface NewRecord {
  id: string;
  title: string;
  type: string;
  project: string | null;
  review_state: string;
  date: string;
  changed: 'added' | 'updated';
}

/**
 * Records the connection can read that were added or changed after `since` (newest first, no AI):
 * what a bot hasn't seen in its index yet. Digest parts are left out.
 */
export function newSince(db: DB, p: Principal, since: string, limit = 25): { items: NewRecord[]; total: number } {
  const w = indexableWhere(p);
  const cond = `${w.sql} AND r.type <> 'digest-part' AND r.updated_at > ?`;
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE ${cond}`).get(...w.args, since) as { n: number }).n;
  const items = (
    db
      .prepare(
        `SELECT r.id, r.title, r.type, r.project, r.review_state, r.updated_at AS date, CASE WHEN r.created_at > ? THEN 'added' ELSE 'updated' END AS changed
         FROM records r WHERE ${cond} ORDER BY r.updated_at DESC LIMIT ?`,
      )
      .all(since, ...w.args, since, limit) as NewRecord[]
  );
  return { items, total };
}

/** The text a bot gets from tensorbank_index: its index (if it may read one) and the live catalog. */
export function indexText(db: DB, p: Principal): { text: string; structured: Record<string, unknown> } {
  const idx = p.kind === 'agent' ? readableIndex(db, p) : null;
  const cat = botCatalog(db, p);
  const lines: string[] = [];
  // What the written index can't know yet: records added or changed since it was written.
  const fresh = idx ? newSince(db, p, idx.since, 10) : null;
  if (idx) {
    lines.push(`# ${idx.title}`, `_Written ${idx.built_at.slice(0, 10)}${idx.up_to_date ? '' : '; some records have changed since, and a refresh is queued'}._`, '', idx.body_md, '');
    if (fresh && fresh.total) {
      lines.push(
        `# New since this index was written (${fresh.total})`,
        ...fresh.items.map((r) => `- [${r.id}] ${r.title} (${r.changed} ${r.date.slice(0, 10)}, ${r.type}${r.project ? `, ${r.project}` : ''}${r.review_state === 'confirmed' ? '' : `, ${r.review_state}`})`),
        fresh.total > fresh.items.length ? `- … and ${fresh.total - fresh.items.length} more: call tensorbank_whats_new.` : '',
        '',
      );
    }
  } else if (p.kind === 'agent') {
    lines.push('# TensorBank index', '_Your written index is being prepared. Until then, use the catalog below._', '');
  }
  lines.push(
    '# Live catalog',
    `You can read ${cat.readable} records.`,
    cat.projects.length ? `Projects: ${cat.projects.map((x) => `${x.name} (${x.records})`).join(', ')}.` : 'No projects yet.',
    cat.types.length ? `Types: ${cat.types.map((x) => `${x.type} (${x.records})`).join(', ')}.` : '',
    cat.tags.length ? `Tags: ${cat.tags.map((x) => `${x.tag} (${x.records})`).join(', ')}.` : '',
  );
  if (cat.syntheses.length) lines.push('', 'Best starting points (summaries):', ...cat.syntheses.map((s) => `- [${s.id}] ${s.title}`));
  if (cat.recent.length) lines.push('', 'Newest:', ...cat.recent.map((s) => `- [${s.id}] ${s.title} (${s.type}${s.project ? `, ${s.project}` : ''}, ${s.date.slice(0, 10)})`));
  lines.push('', 'Use search with keywords and filters (project:NAME, tag:TAG, type:TYPE) to find more, and fetch to read a record in full.');
  return {
    text: lines.filter((l, i, all) => l !== '' || all[i - 1] !== '').join('\n'),
    structured: { index: idx, catalog: cat, new_since_index: fresh },
  };
}

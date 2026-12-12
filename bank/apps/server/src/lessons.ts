import { zonedDate } from './cron.js';
import type { DB } from './db/db.js';
import { lineDiff } from './docpress.js';
import { synthesisReadSql } from './agents.js';
import { getPrincipal, listPrincipals } from './principals.js';
import { insertRecord, onOwnerTextEdit, recordIdsIn, RecordError, syncCitations, type OwnerTextEdit } from './records.js';
import { bankTimeZone } from './scheduler.js';
import { findSecrets, findSecretsAcross } from './secrets.js';
import { getSetting, setSetting } from './settings.js';
import { newId, nowIso, sha256hex } from './util.js';
import { createWorkItem } from './work.js';

// Learning from corrections through reviewable proposals (D, docs/lessons.md). When the owner corrects what AI or a
// bot wrote (edits its text), the correction is kept: only the words the owner added, never what they removed (it may
// be what they took out on purpose), and only while those words are still there (a later edit that takes them out
// takes them out of the correction too). Once a day (sys.lessons), ChatGPT is given a batch of corrections with the
// records as they are now (task `learn`, playbooks/learn.md) and proposes what they teach: a fact, a preference or an
// instruction, scoped to everywhere, a project or one bot. Proposals wait for the owner (Review → Lessons), a few a
// day; the same one proposed again only counts once more, and nothing is ever adopted but by the owner. A proposal
// rests on every record of its batch, whatever it cites; adopting one saves it as the owner's confirmed record citing
// them all; one scoped to a bot is read by that bot alone, of all bots. The owner can mute corrections of one bot's (or
// app's) work, or turn learning off: queued batches are then withdrawn. TensorSquare sends its own correction events
// (an owner's edit of a held message, as a record) through recordCorrection.

export const LEARN_TASK = 'learn';

export const LESSON_LIMITS = {
  /** Corrections given to one learn item. */
  perItem: 20,
  /** Proposals one learn result may make. */
  perResult: 5,
  /** The owner's added words kept per correction. */
  addedMax: 2000,
  noteMax: 300,
  textMax: 300,
  /** A lesson line longer than this isn't one (checked before it is parsed: QC394-6). */
  lineMax: 600,
  /** Evidence shown with a proposal in the list. */
  evidenceShown: 5,
  /** Proposals shown a day, by default (Review → Lessons; 0 turns learning off). */
  perDayDefault: 10,
  perDayMax: 50,
};

const PER_DAY_KEY = 'lessons.per_day';

export function lessonsPerDay(db: DB): number {
  const raw = getSetting(db, PER_DAY_KEY);
  const v = raw === null ? NaN : Number(raw);
  return Number.isInteger(v) && v >= 0 && v <= LESSON_LIMITS.perDayMax ? v : LESSON_LIMITS.perDayDefault;
}

/** Sets how many lessons are shown a day; 0 turns learning off, and any batch waiting for a worker is withdrawn. */
export function setLessonsPerDay(db: DB, n: number): void {
  if (!Number.isInteger(n) || n < 0 || n > LESSON_LIMITS.perDayMax) throw new RecordError(`Between 0 and ${LESSON_LIMITS.perDayMax} a day.`);
  db.transaction(() => {
    setSetting(db, PER_DAY_KEY, String(n));
    if (n === 0) withdrawLearnWork(db, () => true);
  })();
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * The lines of a correction's added text still in a record's text: each a whole line of it, spacing aside (QC397-6: a
 * line the owner has since changed, Ann to Anna, is not); only the last line of text kept cut at LESSON_LIMITS.addedMax
 * may be the start of a line (it was cut there: QC396-11). A blank line never is.
 */
/** A record's text as whole lines, spacing aside: built once per record and pass (CQ399-1). */
interface LineIndex {
  lines: string[];
  whole: Set<string>;
}
const lineIndex = (text: string): LineIndex => {
  const lines = text.split('\n').map(squash).filter(Boolean);
  return { lines, whole: new Set(lines) };
};

const keptLines = (added: string, idx: LineIndex, cut: boolean): { lines: string[]; cut: boolean } => {
  const { lines, whole } = idx;
  const parts = added.split('\n');
  const last = parts.length - 1;
  const keep = parts.map((line, i) => {
    const l = squash(line);
    if (!l) return false;
    if (whole.has(l)) return true;
    return cut && i === last && lines.some((x) => x.startsWith(l));
  });
  // Still cut only while the cut line itself is kept (QC398-6): once it goes, no line left is a prefix of anything.
  return { lines: parts.filter((_, i) => keep[i]), cut: cut && keep[last] === true };
};

function muted(db: DB, principalId: string | null): boolean {
  return !!principalId && !!db.prepare('SELECT 1 FROM lesson_mutes WHERE principal_id = ?').get(principalId);
}

/**
 * Keeps a correction: what the owner added (with how many lines they removed) to a record. Nothing is kept when nothing
 * was added, or when what was added holds a credential. One of a muted connection's work is kept as muted (never sent).
 * Returns its id, or null. Every correction names its record (QC394-10): TensorSquare's held message is saved as one.
 */
export function recordCorrection(db: DB, c: { kind: 'edit' | 'external'; record_id: string; author_principal_id: string | null; added: string; removed_lines?: number; note?: string | null }): string | null {
  const added = c.added.trim().slice(0, LESSON_LIMITS.addedMax);
  if (!squash(added)) return null;
  if (findSecrets(`${added}\n${c.note ?? ''}`).length) return null;
  if (!db.prepare("SELECT 1 FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')").get(c.record_id)) return null;
  const id = newId('cor');
  db.prepare(
    'INSERT INTO corrections (id, kind, record_id, author_principal_id, added_text, truncated, removed_lines, note, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, c.kind, c.record_id, c.author_principal_id, added, c.added.trim().length > LESSON_LIMITS.addedMax ? 1 : 0, c.removed_lines ?? 0, c.note?.trim().slice(0, LESSON_LIMITS.noteMax) || null, muted(db, c.author_principal_id) ? 'muted' : 'pending', nowIso());
  return id;
}

/** Who wrote a record the owner corrected: the bot or app that saved it, or the worker whose result it is. */
function authorOf(db: DB, e: OwnerTextEdit): string | null {
  if (e.origin_principal_id) return e.origin_principal_id;
  return (db.prepare('SELECT principal_id FROM enrichments WHERE record_id = ? ORDER BY created_at DESC LIMIT 1').get(e.id) as { principal_id: string } | undefined)?.principal_id ?? null;
}

/**
 * The record's corrections not yet learned from, kept to what its text still says (QC394-1): a line the owner added and
 * has since taken out leaves the correction; one left with nothing is skipped. A batch already queued with one of them
 * is withdrawn (its copy of them cleared), and queued afresh by the schedule.
 */
function trimCorrections(db: DB, recordId: string, text: string): void {
  const rows = db.prepare("SELECT id, added_text, truncated, status, work_id FROM corrections WHERE record_id = ? AND status IN ('pending', 'queued', 'muted')").all(recordId) as {
    id: string;
    added_text: string;
    truncated: number;
    status: string;
    work_id: string | null;
  }[];
  const idx = rows.length ? lineIndex(text) : null;
  for (const r of rows) {
    const k = keptLines(r.added_text, idx!, r.truncated === 1);
    const kept = k.lines;
    if (kept.join('\n') === r.added_text && k.cut === (r.truncated === 1)) continue;
    if (r.work_id && r.status === 'queued') withdrawLearnWork(db, (id) => id === r.work_id);
    if (kept.some((l) => squash(l))) db.prepare('UPDATE corrections SET added_text = ?, truncated = ? WHERE id = ?').run(kept.join('\n'), k.cut ? 1 : 0, r.id);
    else db.prepare("UPDATE corrections SET added_text = '', status = 'skipped' WHERE id = ?").run(r.id);
  }
}

// The owner's edit of what AI or a bot wrote is a correction (their own notes and a source's records are not). Any
// edit keeps the record's earlier corrections to what it still says.
function onEdit(db: DB, e: OwnerTextEdit): void {
  trimCorrections(db, e.id, `${e.after.title}\n${e.after.body}`);
  if (e.origin_kind !== 'ai' && e.origin_kind !== 'agent') return;
  const before = `${e.before.title}\n${e.before.body}`;
  const after = `${e.after.title}\n${e.after.body}`;
  if (squash(before) === squash(after)) return;
  const diff = lineDiff(before, after);
  // Too large to compare line by line: what is there now stands for what was added.
  const added = diff ? diff.filter((l) => l.op === '+').map((l) => l.line).join('\n') : e.after.body;
  const removed = diff ? diff.filter((l) => l.op === '-').length : 0;
  recordCorrection(db, { kind: 'edit', record_id: e.id, author_principal_id: authorOf(db, e), added, removed_lines: removed });
}

/**
 * Turns correction capture on (CQ395-3): called where a bank is opened to serve (main.ts), by the CLI and by the test
 * fixtures, so whether an edit is captured never depends on what happened to be imported. Idempotent.
 */
export function registerLessonHooks(): void {
  onOwnerTextEdit(onEdit);
}

/**
 * A learn batch withdrawn (or found withdrawn): its corrections wait again, those of records gone skipped; the batch's
 * own copy of them is cleared, so a withdrawn item keeps nothing of what it would have sent (QC394-2, 7).
 */
export function learnWithdrawn(db: DB, workId: string): void {
  db.prepare(
    `UPDATE corrections SET work_id = NULL, status = CASE WHEN EXISTS (SELECT 1 FROM records r WHERE r.id = corrections.record_id AND r.lifecycle_state = 'active') THEN 'pending' ELSE 'skipped' END
      WHERE work_id = ? AND status = 'queued'`,
  ).run(workId);
  db.prepare("UPDATE work_items SET params = json_set(COALESCE(params, '{}'), '$.corrections', json('[]')) WHERE id = ? AND task = ? AND status <> 'pending'").run(workId, LEARN_TASK);
}

/** Withdraws the pending learn batches `which` picks (by id), handing their corrections back. */
function withdrawLearnWork(db: DB, which: (workId: string) => boolean): void {
  for (const { id } of db.prepare("SELECT id FROM work_items WHERE task = ? AND status = 'pending'").all(LEARN_TASK) as { id: string }[]) {
    if (!which(id)) continue;
    db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'input_changed', updated_at = ? WHERE id = ? AND status = 'pending'").run(nowIso(), id);
    learnWithdrawn(db, id);
  }
}

/**
 * Queues a batch of corrections for ChatGPT to learn from (the daily sys.lessons schedule): the oldest pending ones,
 * with their records as they are now; one batch at a time, none while learning is off (0 a day). Corrections whose
 * record is gone are skipped; a batch withdrawn some other way (an input lost) gives its corrections back first.
 */
export function scheduleLessons(db: DB): string | null {
  return db.transaction(() => {
    for (const { work_id } of db
      .prepare("SELECT DISTINCT c.work_id FROM corrections c WHERE c.status = 'queued' AND NOT EXISTS (SELECT 1 FROM work_items w WHERE w.id = c.work_id AND w.status = 'pending')")
      .all() as { work_id: string }[]) {
      learnWithdrawn(db, work_id);
    }
    if (lessonsPerDay(db) === 0) return null;
    // Scheduled work reads what the owner's apps may read and the owner hasn't rejected (agents.ts synthesisReadSql). A
    // pending batch with a record no longer so is withdrawn first, so it can't hold up the queue (QC395-6).
    const cond = synthesisReadSql('r');
    const readableNow = db.prepare(`SELECT 1 FROM records r WHERE r.id = ? AND r.lifecycle_state = 'active' AND ${cond.sql}`);
    const ok = (id: string) => !!readableNow.get(id, ...cond.args);
    const pending = db.prepare("SELECT id, input_record_ids FROM work_items WHERE task = ? AND status = 'pending'").all(LEARN_TASK) as { id: string; input_record_ids: string }[];
    const stale = new Set(pending.filter((w) => (JSON.parse(w.input_record_ids) as string[]).some((r) => !ok(r))).map((w) => w.id));
    withdrawLearnWork(db, (id) => stale.has(id));
    if (pending.some((w) => !stale.has(w.id))) return null;
    // Muted since it was kept: not sent.
    db.prepare("UPDATE corrections SET status = 'muted' WHERE status = 'pending' AND author_principal_id IN (SELECT principal_id FROM lesson_mutes)").run();
    // Read ahead (a bounded page, not an open cursor: other statements run below).
    const candidates = db.prepare("SELECT * FROM corrections WHERE status = 'pending' ORDER BY created_at, rowid LIMIT 500").all() as {
      id: string;
      kind: string;
      record_id: string;
      author_principal_id: string | null;
      added_text: string;
      removed_lines: number;
      truncated: number;
      note: string | null;
    }[];
    const rows: { id: string; kind: string; record_id: string; author_principal_id: string | null; added_text: string; removed_lines: number; note: string | null; truncated: number }[] = [];
    const skip: string[] = [];
    const body = db.prepare('SELECT title, body_md FROM records WHERE id = ?');
    const indexes = new Map<string, LineIndex>();
    for (const c of candidates) {
      if (rows.length >= LESSON_LIMITS.perItem) break;
      // A record scheduled work may not read is left out, for good (QC395-6).
      if (!ok(c.record_id)) {
        skip.push(c.id);
        continue;
      }
      // Only what the record still says goes (QC395-5: a correction kept before trimming, or since).
      // Each record read and indexed once for the batch (CQ399-1).
      let idx = indexes.get(c.record_id);
      if (!idx) {
        const r = body.get(c.record_id) as { title: string; body_md: string };
        idx = lineIndex(`${r.title}\n${r.body_md}`);
        indexes.set(c.record_id, idx);
      }
      const k = keptLines(c.added_text, idx, c.truncated === 1);
      const kept = k.lines.join('\n');
      if (!squash(kept)) {
        skip.push(c.id);
        continue;
      }
      rows.push({ ...c, added_text: kept, truncated: k.cut ? 1 : 0 });
    }
    const skipped = db.prepare("UPDATE corrections SET status = 'skipped', added_text = '' WHERE id = ?");
    for (const id of skip) skipped.run(id);
    if (!rows.length) return null;
    const inputs = [...new Set(rows.map((r) => r.record_id))];
    const author = (p: string | null) => (p ? (getPrincipal(db, p)?.name ?? 'a removed connection') : null);
    const work = createWorkItem(db, LEARN_TASK, inputs, false, {
      corrections: rows.map((r) => ({ id: r.id, record_id: r.record_id, kind: r.kind, added: r.added_text, removed_lines: r.removed_lines, note: r.note, written_by: author(r.author_principal_id) })),
      agents: activeBots(db).map((p) => p.name),
    });
    const mark = db.prepare("UPDATE corrections SET status = 'queued', work_id = ?, added_text = ?, truncated = ? WHERE id = ?");
    for (const r of rows) mark.run(work, r.added_text, r.truncated, r.id);
    return work;
  })();
}

const activeBots = (db: DB) => listPrincipals(db).filter((p) => p.kind === 'agent' && p.status === 'active' && !p.removed_at && !p.parent_id);

export interface LessonProposal {
  kind: 'fact' | 'preference' | 'instruction';
  text: string;
  scope_kind: 'everywhere' | 'project' | 'agent';
  scope_value: string | null;
  /** The records it cites (shown with it). */
  evidence: string[];
}

const KINDS = new Set(['fact', 'preference', 'instruction']);

/**
 * One lesson line, as a learn result writes it: `- instruction · everywhere: Always … [rec_…]`. Parsed by hand, in one
 * pass (QC394-6: no pattern that backtracks): the kind up to the separator, the scope up to the first colon, the rest.
 */
function parseLine(line: string): { kind: string; scope: string; text: string } | null {
  const body = line.replace(/^\s*[-*]\s+/, '');
  const sep = body.search(/[·|]/);
  if (sep < 0) return null;
  const kind = body.slice(0, sep).trim().toLowerCase();
  const rest = body.slice(sep + 1);
  const colon = rest.indexOf(':');
  if (colon < 0) return null;
  return { kind, scope: rest.slice(0, colon).trim(), text: rest.slice(colon + 1).trim() };
}

/**
 * The proposals in a learn result (its summary_md), each checked: its kind and scope, a bot that exists, its text
 * (up to LESSON_LIMITS.textMax, no credentials), citing at least one of the item's records.
 */
export function validateLessons(db: DB, summary: string, inputs: string[]): { errors: string[]; proposals: LessonProposal[] } {
  const errors: string[] = [];
  const proposals: LessonProposal[] = [];
  const agents = new Map(activeBots(db).map((p) => [p.name.toLowerCase(), p.id]));
  const form = 'write "- <fact|preference|instruction> · <everywhere|project NAME|agent NAME>: <the lesson> [rec_…]"';
  for (const [i, line] of summary.split('\n').entries()) {
    if (!/^\s*[-*]\s/.test(line)) continue;
    const at = `Line ${i + 1}`;
    const p = line.length > LESSON_LIMITS.lineMax ? null : parseLine(line);
    if (!p || !KINDS.has(p.kind)) {
      errors.push(`${at} is a list item but not a lesson: ${form}.`);
      continue;
    }
    const sw = p.scope.toLowerCase();
    let scopeKind: LessonProposal['scope_kind'];
    let scopeValue: string | null = null;
    if (sw === 'everywhere') scopeKind = 'everywhere';
    else if (sw.startsWith('project ') && p.scope.slice(8).trim()) {
      scopeKind = 'project';
      scopeValue = p.scope.slice(8).trim().slice(0, 80);
    } else if ((sw.startsWith('agent ') || sw.startsWith('bot ')) && p.scope.slice(sw.indexOf(' ') + 1).trim()) {
      scopeKind = 'agent';
      const name = p.scope.slice(sw.indexOf(' ') + 1).trim();
      scopeValue = agents.get(name.toLowerCase()) ?? null;
      if (!scopeValue) {
        // The name is not said back: it is the reply's own text (it may quote a record: rc2-11).
        errors.push(`${at}: the scope names no active bot; use agent NAME with a bot's exact name.`);
        continue;
      }
    } else {
      errors.push(`${at}: the scope is everywhere, project NAME or agent NAME.`);
      continue;
    }
    const cites = recordIdsIn(p.text);
    const text = squash(p.text.replace(/\[?rec_[0-9a-z]+\]?/gi, ''));
    // A record named any other way (an escaped underscore, an entity: textrefs.ts) stays in the text and would be
    // refused at adoption (QC395-8): refused here.
    if (recordIdsIn(text).length) {
      errors.push(`${at}: cite records only as plain [rec_…] after the lesson.`);
      continue;
    }
    if (!text || text.length > LESSON_LIMITS.textMax) {
      errors.push(`${at}: the lesson must be 1-${LESSON_LIMITS.textMax} characters (record ids aside).`);
      continue;
    }
    if (findSecrets(text).length) {
      errors.push(`${at}: a lesson must not contain credentials.`);
      continue;
    }
    if (!cites.some((c) => inputs.includes(c))) {
      errors.push(`${at}: cite the corrected record it comes from as [rec_…].`);
      continue;
    }
    proposals.push({ kind: p.kind as LessonProposal['kind'], text, scope_kind: scopeKind, scope_value: scopeValue, evidence: [...new Set(cites.filter((c) => inputs.includes(c)))] });
  }
  if (proposals.length > LESSON_LIMITS.perResult) errors.push(`At most ${LESSON_LIMITS.perResult} lessons in one result: the ones that matter most.`);
  return { errors, proposals: proposals.slice(0, LESSON_LIMITS.perResult) };
}

const dedupeKey = (p: Pick<LessonProposal, 'text' | 'scope_kind' | 'scope_value'>) => sha256hex(`${p.scope_kind}\n${p.scope_value ?? ''}\n${squash(p.text).toLowerCase()}`);

/**
 * After a learn result is stored (inside submitResult's transaction): its proposals kept, each waiting for its day and
 * resting on every record of the batch (`inputs`: QC394-5). One proposed before counts once more and takes the new
 * evidence; one the owner declined or adopted isn't proposed again. The result record itself is the owner's only
 * (owner-only: no bot reads it, nor through what links to it: QC394-3) and archived; its corrections are done.
 */
export function afterLearn(db: DB, params: Record<string, unknown>, workId: string, resultId: string, proposals: LessonProposal[], inputs: string[]): void {
  const corrections = Array.isArray(params.corrections) ? (params.corrections as { id: string }[]).map((c) => c.id) : [];
  const now = nowIso();
  const dep = db.prepare('INSERT OR IGNORE INTO proposal_deps (proposal_id, record_id) VALUES (?, ?)');
  for (const p of proposals) {
    const key = dedupeKey(p);
    const prior = db.prepare('SELECT id, status, evidence, corrections FROM memory_proposals WHERE dedupe_key = ? ORDER BY created_at DESC LIMIT 1').get(key) as
      | { id: string; status: string; evidence: string; corrections: string }
      | undefined;
    if (prior && (prior.status === 'declined' || prior.status === 'adopted')) continue;
    let id = prior?.id;
    if (prior) {
      const ev = [...new Set([...(JSON.parse(prior.evidence) as string[]), ...p.evidence])];
      const co = [...new Set([...(JSON.parse(prior.corrections) as string[]), ...corrections])];
      db.prepare('UPDATE memory_proposals SET times = times + 1, evidence = ?, corrections = ? WHERE id = ?').run(JSON.stringify(ev), JSON.stringify(co), prior.id);
    } else {
      id = newId('lsn');
      db.prepare(
        "INSERT INTO memory_proposals (id, kind, text, scope_kind, scope_value, dedupe_key, evidence, corrections, status, from_work_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)",
      ).run(id, p.kind, p.text, p.scope_kind, p.scope_value, key, JSON.stringify(p.evidence), JSON.stringify(corrections), workId, now);
    }
    for (const r of inputs) dep.run(id, r);
  }
  const done = db.prepare("UPDATE corrections SET status = 'done' WHERE id = ? AND status = 'queued'");
  for (const c of corrections) done.run(c);
  db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'owner-only', 'rule', ?) ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule'").run(resultId, now);
  db.prepare("UPDATE records SET lifecycle_state = 'archived', updated_at = ? WHERE id = ? AND lifecycle_state = 'active'").run(now, resultId);
  releaseProposals(db);
}

/** Waiting proposals shown, oldest first, up to the day's allowance (the bank's own day: Settings → Time). */
export function releaseProposals(db: DB, nowMs = Date.now()): number {
  const tz = bankTimeZone(db);
  const today = zonedDate(nowMs, tz);
  const recent = db.prepare('SELECT released_at FROM memory_proposals WHERE released_at > ?').all(new Date(nowMs - 2 * 86400_000).toISOString()) as { released_at: string }[];
  const shown = recent.filter((r) => zonedDate(Date.parse(r.released_at), tz) === today).length;
  const room = lessonsPerDay(db) - shown;
  if (room <= 0) return 0;
  const ids = (db.prepare("SELECT id FROM memory_proposals WHERE status = 'waiting' ORDER BY times DESC, created_at, rowid LIMIT ?").all(room) as { id: string }[]).map((r) => r.id);
  const at = new Date(nowMs).toISOString();
  const show = db.prepare("UPDATE memory_proposals SET status = 'pending', released_at = ? WHERE id = ? AND status = 'waiting'");
  for (const id of ids) show.run(at, id);
  return ids.length;
}

export interface ProposalView {
  id: string;
  kind: LessonProposal['kind'];
  text: string;
  scope_kind: LessonProposal['scope_kind'];
  /** A project's name, or the bot's id. */
  scope_value: string | null;
  scope_label: string;
  evidence: { id: string; title: string }[];
  evidence_total: number;
  times: number;
  /** Who wrote what was corrected (for muting). */
  authors: { id: string; name: string }[];
  status: string;
  created_at: string;
}

/** Proposals the owner has to decide on (shown ones), most repeated first; how many wait for a later day. */
export function listProposals(db: DB): { proposals: ProposalView[]; waiting: number; per_day: number; mutes: { id: string; name: string }[] } {
  const rows = db.prepare("SELECT * FROM memory_proposals WHERE status = 'pending' ORDER BY times DESC, released_at, rowid LIMIT 100").all() as {
    id: string;
    kind: LessonProposal['kind'];
    text: string;
    scope_kind: LessonProposal['scope_kind'];
    scope_value: string | null;
    evidence: string;
    corrections: string;
    times: number;
    status: string;
    created_at: string;
  }[];
  const title = db.prepare("SELECT title FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')");
  const authors = db.prepare('SELECT DISTINCT author_principal_id AS id FROM corrections WHERE id IN (SELECT value FROM json_each(?)) AND author_principal_id IS NOT NULL');
  const names = new Map<string, string>();
  const name = (id: string) => {
    if (!names.has(id)) names.set(id, getPrincipal(db, id)?.name ?? 'a removed connection');
    return names.get(id)!;
  };
  return {
    proposals: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      text: r.text,
      scope_kind: r.scope_kind,
      scope_value: r.scope_value,
      scope_label: r.scope_kind === 'everywhere' ? 'everywhere' : r.scope_kind === 'project' ? `project ${r.scope_value}` : `only ${name(r.scope_value ?? '')}`,
      // A preview (the first few, as the lane shows them: CQ395-2), with how many there are.
      evidence: (JSON.parse(r.evidence) as string[]).slice(0, LESSON_LIMITS.evidenceShown).flatMap((id) => {
        const t = title.get(id) as { title: string } | undefined;
        return t ? [{ id, title: t.title }] : [];
      }),
      evidence_total: (JSON.parse(r.evidence) as string[]).length,
      times: r.times,
      authors: (authors.all(r.corrections) as { id: string }[]).map((a) => ({ id: a.id, name: name(a.id) })),
      status: r.status,
      created_at: r.created_at,
    })),
    waiting: (db.prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE status = 'waiting'").get() as { n: number }).n,
    per_day: lessonsPerDay(db),
    mutes: (db.prepare('SELECT principal_id FROM lesson_mutes ORDER BY created_at').all() as { principal_id: string }[]).map((m) => ({ id: m.principal_id, name: name(m.principal_id) })),
  };
}

/**
 * Adopts a proposal, as the owner edited it (kind, text, scope): saved as the owner's confirmed memory citing every
 * record it rests on (so who may read it follows them all: QC394-5); refused if one of them is being deleted or gone
 * (QC394-4). Scoped to a project, filed there; scoped to a bot, read by that bot (and its sub-bots) alone of all bots.
 */
export function adoptProposal(db: DB, id: string, edit: { kind?: LessonProposal['kind']; text?: string; scope_kind?: LessonProposal['scope_kind']; scope_value?: string | null } = {}): string {
  return db.transaction(() => {
    const p = db.prepare("SELECT * FROM memory_proposals WHERE id = ? AND status = 'pending'").get(id) as
      | { id: string; kind: LessonProposal['kind']; text: string; scope_kind: LessonProposal['scope_kind']; scope_value: string | null }
      | undefined;
    if (!p) throw new RecordError('That lesson was decided already, or isn’t shown yet.', 'not_found');
    const deps = (db.prepare('SELECT record_id FROM proposal_deps WHERE proposal_id = ? ORDER BY record_id').all(id) as { record_id: string }[]).map((d) => d.record_id);
    if (!deps.length || deps.some((d) => !db.prepare("SELECT 1 FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')").get(d))) {
      throw new RecordError('A record this lesson was learned from is being deleted: it can’t be adopted.', 'conflict');
    }
    const kind = edit.kind ?? p.kind;
    const text = squash(edit.text ?? p.text);
    if (!text || text.length > LESSON_LIMITS.textMax) throw new RecordError(`A lesson is 1-${LESSON_LIMITS.textMax} characters.`);
    if (recordIdsIn(text).length) throw new RecordError('Leave record ids out of the lesson: its evidence is kept with it.');
    const scopeKind = edit.scope_kind ?? p.scope_kind;
    const scopeValue = scopeKind === 'everywhere' ? null : (edit.scope_value !== undefined ? edit.scope_value : p.scope_value)?.trim() || null;
    if (scopeKind !== 'everywhere' && !scopeValue) throw new RecordError(scopeKind === 'project' ? 'Name the project.' : 'Choose the bot.');
    if (scopeKind === 'agent') {
      const bot = scopeValue ? getPrincipal(db, scopeValue) : undefined;
      if (!bot || bot.kind !== 'agent' || bot.status !== 'active' || bot.removed_at || bot.parent_id) throw new RecordError('Choose one of your active bots.');
    }
    const label = kind === 'fact' ? 'Fact' : kind === 'preference' ? 'Preference' : 'Instruction';
    const scopeLine = scopeKind === 'everywhere' ? 'Applies everywhere.' : scopeKind === 'project' ? `Applies to project ${scopeValue}.` : `Applies to ${getPrincipal(db, scopeValue!)!.name} only.`;
    const title = `${label}: ${text.slice(0, 120)}`;
    const bodyMd = `${text}\n\n${scopeLine}\n\nLearned from the owner's corrections of ${deps.map((e) => `[${e}]`).join(', ')}.`;
    const project = scopeKind === 'project' ? scopeValue : null;
    // As any note the owner saves (QC395-2): no credentials in what is stored, alone or across its fields.
    if (findSecretsAcross([title, bodyMd, project ?? '']).length) throw new RecordError('A lesson must not contain credentials: remove it and adopt again.');
    const record = insertRecord(db, { kind: 'source', type: 'memory', title, project, source: 'manual', bodyMd, originKind: 'owner', reviewState: 'confirmed', tags: ['lesson', `lesson-${kind}`] });
    // What it rests on bounds who may read it (QC395-1): a citation of every record it was learned from (agents.ts
    // lineage), so a bot denied one, or a deleted one, keeps it from bots.
    syncCitations(db, record, title, bodyMd, { origin: 'owner' });
    if (scopeKind === 'agent') db.prepare('INSERT INTO lesson_scopes (record_id, principal_id) VALUES (?, ?)').run(record, scopeValue);
    db.prepare("UPDATE memory_proposals SET status = 'adopted', decided_at = ?, adopted_record_id = ? WHERE id = ?").run(nowIso(), record, id);
    releaseProposals(db);
    return record;
  })();
}

export function declineProposal(db: DB, id: string): boolean {
  const n = db.prepare("UPDATE memory_proposals SET status = 'declined', decided_at = ? WHERE id = ? AND status IN ('pending', 'waiting')").run(nowIso(), id).changes > 0;
  if (n) releaseProposals(db);
  return n;
}

/**
 * Mutes (or unmutes) corrections of a connection's or bot's work: kept, never sent for learning. A batch waiting for a
 * worker with one of them is withdrawn at once (QC394-9): the rest are queued again without it.
 */
export function setLessonMute(db: DB, principalId: string, mute: boolean): void {
  if (!getPrincipal(db, principalId)) throw new RecordError('No such connection or bot.', 'not_found');
  db.transaction(() => {
    if (!mute) {
      db.prepare('DELETE FROM lesson_mutes WHERE principal_id = ?').run(principalId);
      return;
    }
    db.prepare('INSERT OR IGNORE INTO lesson_mutes (principal_id, created_at) VALUES (?, ?)').run(principalId, nowIso());
    const hit = new Set((db.prepare("SELECT DISTINCT work_id FROM corrections WHERE status = 'queued' AND author_principal_id = ?").all(principalId) as { work_id: string }[]).map((r) => r.work_id));
    withdrawLearnWork(db, (id) => hit.has(id));
    db.prepare("UPDATE corrections SET status = 'muted' WHERE status = 'pending' AND author_principal_id = ?").run(principalId);
  })();
}
